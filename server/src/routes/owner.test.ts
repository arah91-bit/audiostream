import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

let directory: string;
let app: FastifyInstance;
let config: ReturnType<typeof loadConfig>;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'audiostream-owner-'));
  config = { ...loadConfig(), absUrl: 'http://books.test', dbPath: join(directory, 'audiostream.db') };
  app = await buildApp({ config });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  rmSync(directory, { recursive: true, force: true });
});

function host(command: string) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/owner-cli.ts', command], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, DB_PATH: config.dbPath },
    encoding: 'utf8',
  }).trim();
}

function claim(code: string) {
  return app.inject({ method: 'POST', url: '/api/owner/claim', payload: { code } });
}

function session(headers: Record<string, string>) {
  return app.inject({ url: '/api/owner/session', headers });
}

it('claims access once through the browser using a host-issued code', async () => {
  expect((await session({})).statusCode).toBe(401);
  const code = host('code');
  const result = await claim(code);
  expect(result.statusCode).toBe(204);
  expect(result.cookies[0]).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
  const { name, value } = result.cookies[0]!;
  expect((await session({ cookie: name + '=' + value })).statusCode).toBe(204);
  expect((await claim(code)).statusCode).toBe(401);
});

it('establishes access locally while Audiobookshelf listener sessions stay unauthorized', async () => {
  const listener = sealSession({
    absToken: 'listener-token',
    absServer: config.absUrl,
    user: { id: 'listener-1', username: 'listener', type: 'user' },
  }, config.sessionSecret);
  const cookie = SESSION_COOKIE_NAME + '=' + listener;
  expect((await session({ cookie })).statusCode).toBe(401);
  expect((await session({ authorization: 'Bearer ' + host('establish') })).statusCode).toBe(204);
  expect((await session({ cookie })).statusCode).toBe(401);
});

it.each(['admin', 'root'])('lets a signed-in %s open settings until their Audiobookshelf role changes', async (type) => {
  let currentType = type;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) === `${config.absUrl}/login`) {
      return Response.json({ user: { id: 'owner', username: 'books', type, token: 'admin-session' } });
    }
    expect(String(input)).toBe(`${config.absUrl}/api/me`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer admin-session');
    return Response.json({ id: 'owner', username: 'books', type: currentType });
  });
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'books', password: 'test-password' },
  });
  expect(login.statusCode).toBe(200);
  const { name, value } = login.cookies[0]!;
  const headers = { cookie: `${name}=${value}` };
  const url = '/api/owner/configuration';

  expect((await session(headers)).statusCode).toBe(204);
  expect((await app.inject({ url, headers })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'PATCH', url, headers, payload: { listenerUrl: 'https://listen.example.org' },
  })).statusCode).toBe(200);

  currentType = 'user';
  expect((await session(headers)).statusCode).toBe(401);
  expect((await app.inject({ url, headers })).statusCode).toBe(401);
  expect((await app.inject({
    method: 'PATCH', url, headers, payload: { listenerUrl: 'https://different.example.org' },
  })).statusCode).toBe(401);
});

it('recovers owner access on a running server and preserves listener preferences across restarts', async () => {
  const owner = 'Bearer ' + host('establish');
  const listener = sealSession({
    absToken: 'listener-token',
    absServer: config.absUrl,
    user: { id: 'listener-1', username: 'listener', type: 'user' },
  }, config.sessionSecret);
  const listenerHeaders = { cookie: SESSION_COOKIE_NAME + '=' + listener };
  const saved = await app.inject({
    method: 'PUT',
    url: '/api/preferences',
    headers: listenerHeaders,
    payload: { defaultSpeed: 1.5 },
  });
  expect(saved.statusCode).toBe(200);

  const replaced = host('code');
  const recovery = host('code');
  expect((await session({ authorization: owner })).statusCode).toBe(204);
  expect((await claim(replaced)).statusCode).toBe(401);
  const result = await claim(recovery);
  expect(result.statusCode).toBe(204);
  expect((await session({ authorization: owner })).statusCode).toBe(401);

  await app.close();
  app = await buildApp({ config });
  const { name, value } = result.cookies[0]!;
  expect((await session({ cookie: name + '=' + value })).statusCode).toBe(204);
  const prefs = await app.inject({ url: '/api/preferences', headers: listenerHeaders });
  expect(prefs.json().preferences.defaultSpeed).toBe(1.5);
});


it('saves the owner’s listener address in readable configuration and restores it after restart', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  const listenerUrl = 'http://192.168.1.50:5058/';
  expect((await app.inject({ method: 'PATCH', url, payload: { listenerUrl } })).statusCode).toBe(401);
  const saved = await app.inject({ method: 'PATCH', url, headers, payload: { listenerUrl } });
  expect(saved.statusCode).toBe(200);
  expect(saved.json().settings).toMatchObject({ listenerUrl });
  expect(JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))).toEqual({ listenerUrl });

  await app.close();
  app = await buildApp({ config });
  expect((await app.inject({ url, headers })).json().settings).toMatchObject({ listenerUrl });
});


it('shows valid file edits and keeps the last valid address after an invalid edit and restart', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const request = { url: '/api/owner/configuration', headers };
  const file = join(directory, 'config.json');
  const listenerUrl = 'https://listen.example.net/';
  writeFileSync(file, JSON.stringify({ listenerUrl }));
  await expect.poll(async () => (await app.inject(request)).json(), { timeout: 3000 }).toMatchObject({
    settings: { listenerUrl },
    diagnostic: null,
  });

  writeFileSync(file, JSON.stringify({ listenerUrl: 'ftp://listen.example.net/' }));
  const expected = {
    settings: { listenerUrl },
    diagnostic: { file, setting: 'listenerUrl', message: expect.stringContaining('HTTP') },
  };
  await expect.poll(async () => (await app.inject(request)).json(), { timeout: 3000 }).toMatchObject(expected);
  await app.close();
  app = await buildApp({ config });
  expect((await app.inject(request)).json()).toMatchObject(expected);
});

it.each([
  'http://192.168.1.50:5058/',
  'http://[fd00::50]:5058/',
  'https://listen.example.net/',
])('encodes the exact pairing address %s in a scannable QR code', async (listenerUrl) => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration/pairing-qr';
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await app.inject({ url, headers })).statusCode).toBe(404);

  await app.inject({ method: 'PATCH', url: '/api/owner/configuration', headers, payload: { listenerUrl } });
  const qr = await app.inject({ url, headers });
  expect(qr.statusCode).toBe(200);
  expect(qr.headers['content-type']).toBe('image/png');
  const image = PNG.sync.read(qr.rawPayload);
  expect(jsQR.default(new Uint8ClampedArray(image.data), image.width, image.height)?.data).toBe(listenerUrl);
});


it('keeps listener login and renewal usable over an explicitly configured HTTP LAN address', async () => {
  await app.close();
  app = await buildApp({ config: { ...config, nodeEnv: 'production' } });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (url === `${config.absUrl}/login`) {
      return Response.json({
        user: { id: 'listener-1', username: 'listener', type: 'user', token: 'abs-token' },
      });
    }
    if (url === `${config.absUrl}/api/me`) return Response.json({ id: 'listener-1' });
    return new Response(null, { status: 404 });
  });
  const headers = { authorization: 'Bearer ' + host('establish') };
  await app.inject({
    method: 'PATCH',
    url: '/api/owner/configuration',
    headers,
    payload: { listenerUrl: 'http://192.168.1.50:5058/' },
  });

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'listener', password: 'password' },
  });
  expect(login.statusCode).toBe(200);
  expect(login.cookies[0]?.secure).toBeFalsy();

  const cookie = SESSION_COOKIE_NAME + '=' + login.cookies[0]!.value;
  const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
  expect(me.json()).toMatchObject({ user: { id: 'listener-1' } });
  expect(me.cookies[0]?.secure).toBeFalsy();

  const secure = await app.inject({ url: '/api/auth/me', headers: { cookie, 'x-forwarded-proto': 'https' } });
  expect(secure.cookies[0]?.secure).toBe(true);
});

it('verifies the owner-selected audiobook library and keeps listener playback and progress on the listener account', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  const absUrl = 'http://books.test/shelf';
  const replacementUrl = 'http://replacement.test';
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const authorization = new Headers(init?.headers).get('authorization');
    switch (String(input)) {
      case absUrl + '/api/libraries/audiobooks':
        expect(authorization).toBe('Bearer owner-check');
        return Response.json({ id: 'audiobooks', mediaType: 'book' });
      case absUrl + '/api/libraries/other-audiobooks':
        expect(authorization).toBe('Bearer owner-check');
        return Response.json({ library: { id: 'other-audiobooks', mediaType: 'book' } });
      case replacementUrl + '/api/libraries/other-audiobooks':
        expect(authorization).toBe('Bearer replacement-check');
        return Response.json({ id: 'other-audiobooks', mediaType: 'book' });
      case absUrl + '/api/libraries/podcasts':
        expect(authorization).toBe('Bearer owner-check');
        return Response.json({ id: 'podcasts', mediaType: 'podcast' });
      case absUrl + '/login':
        expect(JSON.parse(String(init?.body))).toEqual({ username: 'listener', password: 'password' });
        return Response.json({ user: { id: 'listener-1', username: 'listener', type: 'user', token: 'listener-token' } });
      case absUrl + '/api/items/book-1/play':
        expect(authorization).toBe('Bearer listener-token');
        return Response.json({ id: 'play-1', libraryItemId: 'book-1', audioTracks: [], chapters: [], duration: 100, currentTime: 0 });
      case absUrl + '/api/me/progress/book-1':
        expect(authorization).toBe('Bearer listener-token');
        return new Response(null, { status: 204 });
      default:
        throw new Error('Unexpected upstream request: ' + String(input));
    }
  });
  const save = await app.inject({
    method: 'PATCH', url, headers,
    payload: { absUrl, absLibraryId: 'audiobooks', absApiKey: 'owner-check' },
  });
  expect(save.statusCode).toBe(200);
  expect(save.json()).toMatchObject({
    settings: { absUrl, absLibraryId: 'audiobooks' },
    secretsConfigured: { absApiKey: true },
    connections: { audiobookshelf: { status: 'connected' } },
  });
  expect(save.body).not.toContain('owner-check');
  expect(readFileSync(join(directory, 'config.json'), 'utf8')).not.toContain('owner-check');
  expect(JSON.parse(readFileSync(join(directory, 'secrets.json'), 'utf8'))).toMatchObject({ absApiKey: 'owner-check' });

  writeFileSync(join(directory, 'config.json'), JSON.stringify({ absUrl, absLibraryId: 'podcasts' }));
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject({
    settings: { absLibraryId: 'audiobooks' },
    diagnostic: { setting: 'absLibraryId', message: expect.stringContaining('podcast') },
  });

  const login = await app.inject({
    method: 'POST', url: '/api/auth/login',
    payload: { username: 'listener', password: 'password' },
  });
  expect(login.statusCode).toBe(200);
  const listener = { cookie: SESSION_COOKIE_NAME + '=' + login.cookies[0]!.value };
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ absUrl, absLibraryId: 'other-audiobooks' }));
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject({
    settings: { absLibraryId: 'other-audiobooks' },
    diagnostic: null,
  });

  expect((await app.inject({ method: 'POST', url: '/api/player/book-1/play', headers: listener })).statusCode).toBe(200);
  expect((await app.inject({
    method: 'POST', url: '/api/items/book-1/progress', headers: listener,
    payload: { currentTime: 27, duration: 100 },
  })).statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledWith(absUrl + '/api/me/progress/book-1', expect.objectContaining({
    method: 'PATCH', body: expect.stringContaining('"currentTime":27'),
  }));

  const replacement = await app.inject({
    method: 'PATCH', url, headers,
    payload: { absUrl: replacementUrl, absApiKey: 'replacement-check' },
  });
  expect(replacement.statusCode).toBe(200);
  const before = fetch.mock.calls.length;
  expect((await app.inject({ method: 'POST', url: '/api/player/book-1/play', headers: listener })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/auth/me', headers: listener })).statusCode).toBe(401);
  expect(fetch).toHaveBeenCalledTimes(before);
}, 10_000);

it('requires both individually verified dependencies for initial setup readiness', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  const patch = (payload: Record<string, string>) => app.inject({ method: 'PATCH', url, headers, payload });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    switch (String(input)) {
      case 'http://books.test/api/libraries/audiobooks':
        return Response.json({ id: 'audiobooks', mediaType: 'book' });
      case 'http://spokarr.test/api/auth/login':
        return Response.json({}, { headers: { 'set-cookie': 'spokarr_session=fixture; Path=/' } });
      case 'http://spokarr.test/api/requests':
        return Response.json([]);
      default:
        throw new Error('Unexpected upstream request');
    }
  });
  expect((await app.inject({ url, headers })).json()).toMatchObject({
    ready: false,
    connections: { audiobookshelf: { status: 'unconfigured' }, spokarr: { status: 'unconfigured' } },
  });
  expect((await patch({ absUrl: 'http://books.test', absLibraryId: 'audiobooks', absApiKey: 'check-key' })).json())
    .toMatchObject({ ready: false, connections: { audiobookshelf: { status: 'connected' } } });
  expect((await patch({ spokarrUrl: 'http://spokarr.test', spokarrAdminUser: 'service', spokarrAdminPass: 'password' })).json())
    .toMatchObject({ ready: true, connections: { spokarr: { status: 'connected' } } });
});

it('keeps the entire accepted configuration when a file edit removes a verified dependency credential', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  const absUrl = 'http://books.test';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ id: 'audiobooks', mediaType: 'book' }));
  expect((await app.inject({
    method: 'PATCH', url, headers,
    payload: { listenerUrl: 'https://listen.example.org/', absUrl, absLibraryId: 'audiobooks', absApiKey: 'owner-check' },
  })).statusCode).toBe(200);
  const secrets = join(directory, 'secrets.json');
  const { absApiKey, ...remainingSecrets } = JSON.parse(readFileSync(secrets, 'utf8'));
  expect(absApiKey).toBe('owner-check');
  writeFileSync(secrets, JSON.stringify(remainingSecrets));
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ listenerUrl: 'https://typo.example.org/', absUrl, absLibraryId: 'audiobooks' }));

  const expected = {
    settings: { listenerUrl: 'https://listen.example.org/' },
    secretsConfigured: { absApiKey: true },
    diagnostic: { setting: 'absApiKey' },
  };
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject(expected);
  await app.close();
  app = await buildApp({ config });
  expect((await app.inject({ url, headers })).json()).toMatchObject(expected);
});

it('persists listener sessions with the generated secret and reports when a replacement needs a restart', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === config.absUrl + '/login') {
      return Response.json({ user: { id: 'listener', username: 'listener', type: 'user', token: 'listener-token' } });
    }
    throw new Error('Unexpected upstream request');
  });
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'listener', password: 'password' },
  });
  expect(login.statusCode).toBe(200);
  const listener = { cookie: SESSION_COOKIE_NAME + '=' + login.cookies[0]!.value };
  const prefs = { url: '/api/preferences', headers: listener };
  await app.close();
  app = await buildApp({ config: { ...config, sessionSecret: 'different-startup-key' } });
  expect((await app.inject(prefs)).statusCode).toBe(200);

  const replacement = 'a-new-session-secret-with-32-characters';
  const saved = await app.inject({ method: 'PATCH', url, headers, payload: { sessionSecret: replacement } });
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ restartRequired: ['sessionSecret'], secretsConfigured: { sessionSecret: true } });
  expect(saved.body).not.toContain(replacement);
  expect((await app.inject(prefs)).statusCode).toBe(200);

  const fileReplacement = 'session-key-replaced-from-the-file-lane';
  const secrets = join(directory, 'secrets.json');
  writeFileSync(secrets, JSON.stringify({ ...JSON.parse(readFileSync(secrets, 'utf8')), sessionSecret: fileReplacement }));
  await expect.poll(async () => (await app.inject({ url, headers })).json().restartRequired, { timeout: 3000 }).toEqual(['sessionSecret']);
  await app.close();
  app = await buildApp({ config });
  expect((await app.inject({ url, headers })).json()).toMatchObject({ restartRequired: [] });
  expect((await app.inject(prefs)).statusCode).toBe(401);
  const rotated = sealSession({
    absToken: 'listener-token',
    absServer: config.absUrl,
    user: { id: 'listener', username: 'listener', type: 'user' },
  }, fileReplacement);
  expect((await app.inject({ url: prefs.url, headers: { cookie: SESSION_COOKIE_NAME + '=' + rotated } })).statusCode).toBe(200);
});

it('keeps migrated listener cookies bound to the imported Audiobookshelf server across restarts', async () => {
  const firstUrl = 'http://legacy-shelf.test';
  const replacementUrl = 'http://replacement-shelf.test';
  const secret = 'the-legacy-installation-session-secret';
  const initialInstallationSettings = { absUrl: firstUrl, absLibraryId: 'library-one', sessionSecret: secret };
  await app.close();
  config = { ...loadConfig(), dbPath: join(directory, 'legacy', 'audiostream.db') };
  app = await buildApp({ config, initialInstallationSettings });
  const owner = { authorization: 'Bearer ' + host('establish') };
  const listener = sealSession({
    absToken: 'listener-token',
    user: { id: 'listener', username: 'listener', type: 'user' },
  }, secret);
  const preferences = {
    url: '/api/preferences',
    headers: { cookie: SESSION_COOKIE_NAME + '=' + listener },
  };
  expect((await app.inject(preferences)).statusCode).toBe(200);

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === replacementUrl + '/api/libraries/library-two') {
      return Response.json({ id: 'library-two', mediaType: 'book' });
    }
    throw new Error('Unexpected upstream request');
  });
  const url = '/api/owner/configuration';
  const patch = (payload: Record<string, string>) => app.inject({ method: 'PATCH', url, headers: owner, payload });
  expect((await patch({ absUrl: replacementUrl })).json()).toMatchObject({ diagnostic: { setting: 'absApiKey' } });
  expect((await patch({ absLibraryId: 'library-two' })).statusCode).toBe(400);
  expect((await patch({ listenerUrl: 'http://listeners.test' })).statusCode).toBe(200);
  expect((await app.inject({ url, headers: owner })).json().settings).toMatchObject({
    absUrl: firstUrl, absLibraryId: 'library-one',
  });
  const configPath = join(directory, 'legacy', 'config.json');
  const acceptedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...acceptedConfig, absLibraryId: 'library-two' }));
  await expect.poll(async () => (await app.inject({ url, headers: owner })).json().diagnostic, { timeout: 3000 })
    .toMatchObject({ setting: 'absApiKey' });
  expect((await app.inject({ url, headers: owner })).json().settings.absLibraryId).toBe('library-one');
  const changed = await app.inject({
    method: 'PATCH', url, headers: owner,
    payload: { absUrl: replacementUrl, absLibraryId: 'library-two', absApiKey: 'replacement-key' },
  });
  expect(changed.statusCode).toBe(200);

  await app.close();
  app = await buildApp({ config, initialInstallationSettings });
  expect((await app.inject({ url, headers: owner })).json().settings).toMatchObject({
    absUrl: replacementUrl, absLibraryId: 'library-two',
  });
  expect((await app.inject(preferences)).statusCode).toBe(401);
});

it('checks Pushbullet key replacements from both lanes and lets the owner disable alerts', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  const firstKey = 'first-key';
  const secondKey = 'second-key';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) !== 'https://api.pushbullet.com/v2/users/me') throw new Error('Unexpected upstream request');
    const token = new Headers(init?.headers).get('Access-Token');
    return token === firstKey || token === secondKey
      ? Response.json({ iden: 'pushbullet-user' })
      : new Response(null, { status: 401 });
  });
  const patch = (pushbulletApiKey: string) => app.inject({ method: 'PATCH', url, headers, payload: { pushbulletApiKey } });
  const saved = await patch(firstKey);
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({
    secretsConfigured: { pushbulletApiKey: true },
    connections: { pushbullet: { status: 'connected' } },
    restartRequired: [],
  });
  expect(saved.body).not.toContain(firstKey);

  const path = join(directory, 'secrets.json');
  const secrets = JSON.parse(readFileSync(path, 'utf8'));
  expect(secrets.pushbulletApiKey).toBe(firstKey);
  writeFileSync(path, JSON.stringify({ ...secrets, pushbulletApiKey: 'invalid-key' }));
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject({
    secretsConfigured: { pushbulletApiKey: true },
    diagnostic: { file: 'secrets.json', setting: 'pushbulletApiKey' },
  });
  writeFileSync(path, JSON.stringify({ ...secrets, pushbulletApiKey: secondKey }));
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject({
    secretsConfigured: { pushbulletApiKey: true }, diagnostic: null,
  });
  expect(fetch).toHaveBeenCalledWith('https://api.pushbullet.com/v2/users/me', expect.objectContaining({
    headers: { 'Access-Token': secondKey },
  }));
  expect((await patch('')).json()).toMatchObject({
    secretsConfigured: { pushbulletApiKey: false },
    connections: { pushbullet: { status: 'unconfigured' } },
  });
});

it('reports both connection checks for a rejected file candidate without activating either setting', async () => {
  const headers = { authorization: 'Bearer ' + host('establish') };
  const url = '/api/owner/configuration';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input) === 'http://books.test/api/libraries/audiobooks') {
      return Response.json({ id: 'audiobooks', mediaType: 'book' });
    }
    return new Response(null, { status: 401 });
  });
  const secrets = join(directory, 'secrets.json');
  writeFileSync(secrets, JSON.stringify({
    ...JSON.parse(readFileSync(secrets, 'utf8')),
    absApiKey: 'books-check', spokarrAdminUser: 'service', spokarrAdminPass: 'bad-password',
  }));
  writeFileSync(join(directory, 'config.json'), JSON.stringify({
    absUrl: 'http://books.test', absLibraryId: 'audiobooks', spokarrUrl: 'http://spokarr.test',
  }));
  await expect.poll(async () => (await app.inject({ url, headers })).json(), { timeout: 3000 }).toMatchObject({
    ready: false,
    secretsConfigured: { absApiKey: false, spokarrAdminPass: false },
    candidateConnections: {
      audiobookshelf: { status: 'connected' },
      spokarr: { status: 'unavailable', diagnostic: { setting: 'spokarrAdminPass' } },
    },
  });
});

it('keeps passage sync optional and verifies local models before saving owner settings', async () => {
  const url = '/api/owner/configuration';
  const authorization = `Bearer ${host('establish')}`;
  const headers = { authorization };
  const update = (payload: Record<string, string>) => app.inject({ method: 'PATCH', url, headers, payload });

  expect((await app.inject({ method: 'PATCH', url, payload: { passageSyncMode: 'fine' } })).statusCode).toBe(401);
  const before = (await app.inject({ url, headers })).json();
  expect(before.settings.passageSyncMode).toBe('coarse');
  expect(before.connections.speech.status).toBe('unconfigured');
  expect(before.connections.ollama.status).toBe('unconfigured');

  const fetchModels = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    switch (String(input)) {
      case 'http://ollama.test:11434/api/tags':
        return Response.json({ models: [{ name: 'qwen3:4b-instruct' }] });
      case 'http://speaches.test:8000/v1/models':
        return Response.json({ data: [{ id: 'Systran/faster-whisper-small' }] });
      case 'http://voice.test:8001/health':
        return Response.json({ ok: true, model: 'small' });
      default:
        throw new Error('Unexpected fetch');
    }
  });

  const result = await update({
    passageSyncMode: 'fine',
    speechUrl: 'http://speaches.test:8000/',
    ollamaUrl: 'http://ollama.test:11434',
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().connections).toMatchObject({
    speech: { status: 'connected' },
    ollama: { status: 'connected' },
  });
  expect(result.json().ready).toBe(before.ready);
  expect(JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))).toMatchObject({
    passageSyncMode: 'fine', speechUrl: 'http://speaches.test:8000', ollamaUrl: 'http://ollama.test:11434',
  });

  const missingModel = await update({ ollamaModel: 'missing-model' });
  expect(missingModel.statusCode).toBe(400);
  expect(missingModel.json().diagnostic.setting).toBe('ollamaModel');
  expect((await app.inject({ url, headers })).json().settings.ollamaModel).toBe('qwen3:4b-instruct');

  expect((await update({ speechProvider: 'pilot-voice', speechUrl: 'http://voice.test:8001' })).json().connections.speech.status).toBe('connected');
  const checks = fetchModels.mock.calls.length;
  const disconnected = (await update({ passageSyncMode: 'coarse', speechUrl: '', ollamaUrl: '' })).json();
  expect(disconnected.connections).toMatchObject({
    speech: { status: 'unconfigured' },
    ollama: { status: 'unconfigured' },
  });
  expect(fetchModels).toHaveBeenCalledTimes(checks);
});
