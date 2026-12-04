import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'library',
  spokarrUrl: 'http://spokarr.test',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'persistent-secret-0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

const listener = { id: 'listener', username: 'alice', type: 'user' };

function token(exp: number) {
  return 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature';
}

afterEach(() => vi.restoreAllMocks());

it('renews a saved listener session across a restart without exposing upstream tokens', async () => {
  const expired = token(1);
  const renewed = token(Math.floor(Date.now() / 1000) + 3600);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url === 'http://abs.test/login' && new Headers(init?.headers).get('x-return-tokens') === 'true') {
      return Response.json({ user: { ...listener, accessToken: expired, refreshToken: 'original-refresh' } });
    }
    if (url === 'http://abs.test/auth/refresh' && new Headers(init?.headers).get('x-refresh-token') === 'original-refresh') {
      return Response.json({ user: { ...listener, accessToken: renewed, refreshToken: 'rotated-refresh' } });
    }
    if (url === 'http://abs.test/api/me' && new Headers(init?.headers).get('authorization') === `Bearer ${renewed}`) {
      return Response.json(listener);
    }
    return new Response(null, { status: 401 });
  });
  const first = await buildApp({ config });
  const login = await first.inject({
    method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'secret' },
  });
  await first.close();
  expect(login.json()).toEqual({ user: listener });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const restarted = await buildApp({ config });
  try {
    const me = () => restarted.inject({ url: '/api/auth/me', headers: { cookie } });
    const responses = await Promise.all([me(), me()]);
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ user: listener });
      expect(response.headers['set-cookie']).toBeDefined();
    }
    expect(fetch.mock.calls.filter(([url]) => url === 'http://abs.test/auth/refresh')).toHaveLength(1);
  } finally {
    await restarted.close();
  }
});
