import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
