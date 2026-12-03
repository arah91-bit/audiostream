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
  config = { ...loadConfig(), dbPath: join(directory, 'audiostream.db') };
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
    user: { id: 'listener-1', username: 'listener', type: 'user' },
  }, config.sessionSecret);
  const cookie = SESSION_COOKIE_NAME + '=' + listener;
  expect((await session({ cookie })).statusCode).toBe(401);
  expect((await session({ authorization: 'Bearer ' + host('establish') })).statusCode).toBe(204);
  expect((await session({ cookie })).statusCode).toBe(401);
});

it('recovers owner access on a running server and preserves listener preferences across restarts', async () => {
  const owner = 'Bearer ' + host('establish');
  const listener = sealSession({
    absToken: 'listener-token',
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
