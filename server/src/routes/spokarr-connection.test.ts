import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { SpokarrClient } from '../clients/spokarr.js';

const url = '/api/owner/configuration';
const servers: ReturnType<typeof createServer>[] = [];

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
  const server = createServer((request, response) => {
    void handler(request, response).catch(() => response.writeHead(500).end());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function json(request: IncomingMessage) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

function sendJson(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function spokarrFixture(loginLimit = Infinity) {
  const state = {
    username: 'service-account',
    password: 'first-service-password',
    online: true,
    submitted: [] as string[],
    progress: 35,
    logins: 0,
  };
  const requestFor = (asin: string) => ({ id: `request-${asin}`, asin, status: 'downloading', progress: state.progress });
  const address = await serve(async (request, response) => {
    if (!state.online) {
      response.writeHead(503).end();
    } else if (request.url === '/api/auth/login' && request.method === 'POST') {
      const credentials = await json(request);
      if (++state.logins > loginLimit) {
        response.writeHead(429).end();
        return;
      }
      if (credentials.username !== state.username || credentials.password !== state.password) {
        sendJson(response, credentials, 401);
        return;
      }
      response.writeHead(204, { 'set-cookie': `spokarr_session=${state.password}; Path=/` }).end();
    } else if (request.headers.cookie !== `spokarr_session=${state.password}`) {
      response.writeHead(401).end();
    } else if (request.url === '/api/requests' && request.method === 'POST') {
      const { asin } = await json(request);
      state.submitted.push(asin);
      sendJson(response, requestFor(asin));
    } else if (request.url === '/api/requests') {
      sendJson(response, state.submitted.map(requestFor));
    } else if (request.url === '/api/discover') {
      sendJson(response, [{ id: 'fiction', title: 'Fiction', items: [{ asin: 'B000000001', title: 'Catalog audiobook' }] }]);
    } else if (request.url?.startsWith('/api/search?')) {
      sendJson(response, [{ asin: 'B000000001', title: 'Catalog audiobook' }]);
    } else if (request.url?.startsWith('/api/book/')) {
      const asin = request.url.split('/').at(-1)!;
      sendJson(response, { asin, title: 'Catalog audiobook', request: requestFor(asin) });
    } else {
      response.writeHead(404).end();
    }
  });
  return { address, state };
}

async function audiobookshelfFixture() {
  return serve(async (request, response) => {
    if (request.url === '/login' && request.method === 'POST') {
      const credentials = await json(request);
      if (credentials.username === 'alice' && credentials.password === 'listener-password') {
        sendJson(response, { user: { id: 'listener-1', username: 'alice', type: 'user', token: 'listener-token' } });
        return;
      }
      response.writeHead(401).end();
    } else if (request.url === '/api/libraries/books' && request.headers.authorization === 'Bearer owner-api-key') {
      sendJson(response, { id: 'books', mediaType: 'book' });
    } else if (request.url === '/api/items/library-item/file/42' && request.headers.authorization === 'Bearer listener-token') {
      response.writeHead(200, { 'content-type': 'audio/mp4' }).end('audio-fixture');
    } else {
      response.writeHead(404).end();
    }
  });
}
let app: FastifyInstance;
let directory: string;
let headers: { authorization: string };

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'audiostream-spokarr-'));
  const dbPath = join(directory, 'audiostream.db');
  vi.stubEnv('AUDIOSTREAM_MODE', 'migration');
  vi.stubEnv('DB_PATH', dbPath);
  vi.stubEnv('SPOKARR_URL', '');
  vi.stubEnv('SPOKARR_ADMIN_USER', '');
  vi.stubEnv('SPOKARR_ADMIN_PASS', '');
  vi.stubEnv('ABS_URL', '');
  vi.stubEnv('ABS_LIBRARY_ID', '');
  const token = execFileSync(process.execPath, ['--import', 'tsx', 'src/owner-cli.ts', 'establish'], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
  }).trim();
  headers = { authorization: 'Bearer ' + token };
});

afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  rmSync(directory, { recursive: true, force: true });
});

it('saves working Spokarr credentials privately and diagnoses rejected replacements from both lanes', async () => {
  const { state, address: spokarrUrl } = await spokarrFixture();
  const login = { username: state.username, password: state.password };
  app = await buildApp();
  const patch = (payload: Record<string, string>) => app.inject({ method: 'PATCH', url, headers, payload });
  const saved = await patch({
    spokarrUrl, spokarrAdminUser: login.username, spokarrAdminPass: login.password,
  });
  expect(saved.statusCode).toBe(200);
  expect(saved.json().secretsConfigured).toMatchObject({ spokarrAdminUser: true, spokarrAdminPass: true });
  expect(saved.body).not.toContain(login.username);
  expect(saved.body).not.toContain(login.password);

  const configPath = join(directory, 'config.json');
  const secretsPath = join(directory, 'secrets.json');
  const publicSettings = JSON.parse(readFileSync(configPath, 'utf8'));
  expect(publicSettings.spokarrUrl).toBe(spokarrUrl);
  expect(publicSettings).not.toHaveProperty('spokarrAdminUser');
  expect(publicSettings).not.toHaveProperty('spokarrAdminPass');
  const initialSecrets = JSON.parse(readFileSync(secretsPath, 'utf8'));
  expect(initialSecrets).toMatchObject({ spokarrAdminUser: login.username, spokarrAdminPass: login.password });
  expect(statSync(secretsPath).mode & 0o777).toBe(0o600);

  const rejected = await patch({ spokarrAdminPass: 'bad-dashboard-password' });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().diagnostic).toMatchObject({
    file: expect.stringContaining('secrets.json'),
    setting: 'spokarrAdminPass',
    message: expect.stringMatching(/credentials|username|password/i),
  });
  expect(rejected.body).not.toContain('bad-dashboard-password');

  state.password = 'dashboard-replacement';
  const replaced = await patch({ spokarrAdminPass: state.password });
  expect(replaced.statusCode).toBe(200);
  expect(replaced.body).not.toContain(state.password);
  const secrets = JSON.parse(readFileSync(secretsPath, 'utf8'));
  expect(secrets.spokarrAdminPass).toBe(state.password);

  writeFileSync(secretsPath, JSON.stringify({ ...secrets, spokarrAdminPass: 'bad-file-password' }));
  await vi.waitFor(async () => {
    const view = await app.inject({ url, headers });
    expect(view.json().diagnostic).toMatchObject({ setting: 'spokarrAdminPass' });
    expect(view.body).not.toContain('bad-file-password');
    expect(view.body).not.toContain(state.password);
  }, { timeout: 3000 });

  state.password = 'file-replacement';
  writeFileSync(secretsPath, JSON.stringify({ ...secrets, spokarrAdminPass: state.password }));
  await vi.waitFor(async () => {
    const view = await app.inject({ url, headers });
    expect(view.json().diagnostic).toBeNull();
    expect(view.body).not.toContain(state.password);
  }, { timeout: 8000 });
}, 12_000);

it('keeps playing LibraryItems during a Spokarr outage and resumes listener acquisition on reconnect', async () => {
  const { address: spokarrUrl, state } = await spokarrFixture();
  const absUrl = await audiobookshelfFixture();
  app = await buildApp({ grabPollIntervalMs: 30 });
  const saved = await app.inject({
    method: 'PATCH', url, headers, payload: {
      absUrl, absLibraryId: 'books', absApiKey: 'owner-api-key',
      spokarrUrl, spokarrAdminUser: state.username, spokarrAdminPass: state.password,
    },
  });
  expect(saved.statusCode).toBe(200);
  expect(saved.json().connections.spokarr.status).toBe('connected');

  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'listener-password' },
  });
  expect(login.statusCode).toBe(200);
  const { name, value } = login.cookies[0]!;
  const listener = { cookie: name + '=' + value };
  const grab = (asin: string) => app.inject({
    method: 'POST', url: '/api/jobs/grab', headers: listener, payload: { asins: [asin], title: 'Catalog audiobook' },
  });
  const status = async (id: string) => (await app.inject({ url: '/api/jobs/' + id, headers: listener })).json().job;
  const active = (await grab('B000000001')).json().job;
  await vi.waitFor(async () => {
    expect(await status(active.id)).toMatchObject({ status: 'downloading', progress: 35 });
  });

  state.online = false;
  const playback = await app.inject({ url: '/api/player/stream/library-item/42', headers: listener });
  expect(playback.statusCode).toBe(200);
  expect(playback.body).toBe('audio-fixture');
  const interrupted = (await grab('B000000002')).json().job;
  await vi.waitFor(async () => expect((await status(interrupted.id)).status).toBe('failed'));
  await vi.waitFor(async () => {
    expect((await app.inject({ url, headers })).json().connections.spokarr.status).toBe('unavailable');
  }, { timeout: 8000 });

  state.online = true;
  state.progress = 70;
  const retried = (await grab('B000000002')).json().job;
  await vi.waitFor(async () => {
    expect(await status(active.id)).toMatchObject({ status: 'downloading', progress: 70 });
    expect(await status(retried.id)).toMatchObject({ status: 'downloading', progress: 70 });
  });
  expect(state.submitted).toEqual(['B000000001', 'B000000002']);
  await vi.waitFor(async () => {
    expect((await app.inject({ url, headers })).json().connections.spokarr.status).toBe('connected');
  }, { timeout: 8000 });
}, 20_000);

it('serves Browse and Search with the verified Spokarr session when logins are rate limited', async () => {
  const { address: spokarrUrl, state } = await spokarrFixture(1);
  const absUrl = await audiobookshelfFixture();
  app = await buildApp();
  const saved = await app.inject({
    method: 'PATCH', url, headers, payload: {
      absUrl, absLibraryId: 'books', absApiKey: 'owner-api-key',
      spokarrUrl, spokarrAdminUser: state.username, spokarrAdminPass: state.password,
    },
  });
  expect(saved.statusCode).toBe(200);
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'listener-password' },
  });
  expect(login.statusCode).toBe(200);
  const { name, value } = login.cookies[0]!;
  const listener = { cookie: `${name}=${value}` };
  const browse = await app.inject({ url: '/api/browse', headers: listener });
  const search = await app.inject({ url: '/api/search?q=Catalog', headers: listener });
  expect(browse.json().sections[0]?.items[0]?.title).toBe('Catalog audiobook');
  expect(search.json().items[0]?.title).toBe('Catalog audiobook');
  expect(state.logins).toBe(1);
});

it('backs off after a rate-limited Spokarr login across catalog requests and health checks', async () => {
  const { address, state } = await spokarrFixture(0);
  const client = new SpokarrClient(address, state.username, state.password);
  await expect(client.discover()).rejects.toMatchObject({ status: 429 });
  await expect(client.search('Catalog', 10)).rejects.toMatchObject({ status: 429 });
  await expect(client.checkConnection(address, state.username, state.password)).rejects.toMatchObject({ status: 429 });
  expect(state.logins).toBe(1);
});
