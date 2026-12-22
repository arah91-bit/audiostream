import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'lib-1',
  spokarrUrl: 'http://spokarr.test',
  spokarrAdminUser: 'admin',
  spokarrAdminPass: 'pass',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};
const user = { id: 'user-1', username: 'alice', type: 'user' };

describe('Audiobookshelf authentication', () => {
  let app: FastifyInstance;
  const upstream = vi.fn<typeof fetch>();

  beforeEach(async () => {
    upstream.mockReset();
    vi.stubGlobal('fetch', upstream);
    app = await buildApp({ config });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  async function login() {
    const result = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'secret' },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ user });
    const [cookie] = result.cookies;
    expect(cookie.httpOnly).toBe(true);
    return `${cookie.name}=${cookie.value}`;
  }

  it('requests modern credentials and still uses the static token on legacy servers', async () => {
    upstream.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url === 'http://abs.test/login') {
        expect(headers.get('x-return-tokens')).toBe('true');
        return Response.json({ user: { ...user, token: 'legacy-token' } });
      }
      expect(url).toBe('http://abs.test/api/me');
      expect(headers.get('Authorization')).toBe('Bearer legacy-token');
      return Response.json(user);
    });

    const result = await app.inject({
      url: '/api/auth/me',
      headers: { cookie: await login() },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ user });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('refreshes once across concurrent requests and retries with rotated credentials', async () => {
    let refreshes = 0;
    let expiredRequests = 0;
    let releaseRefresh!: () => void;
    const bothRequestsExpired = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let expireRotatedAccess = false;
    const refreshHeaders: Array<string | null> = [];
    upstream.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url === 'http://abs.test/login') {
        return Response.json({
          user: {
            ...user,
            token: 'legacy-token',
            accessToken: 'access-1',
            refreshToken: 'refresh-1',
          },
        });
      }
      if (url === 'http://abs.test/auth/refresh') {
        refreshes++;
        const generation = refreshes + 1;
        refreshHeaders.push(headers.get('x-refresh-token'));
        if (headers.get('x-refresh-token') === 'refresh-1') {
          await bothRequestsExpired;
        }
        return Response.json({
          user: {
            ...user,
            accessToken: `access-${generation}`,
            refreshToken: `refresh-${generation}`,
          },
        });
      }
      const token = headers.get('Authorization');
      if (
        token === 'Bearer access-1' ||
        (token === 'Bearer access-2' && expireRotatedAccess)
      ) {
        if (token === 'Bearer access-1' && ++expiredRequests === 2) releaseRefresh();
        return new Response(null, { status: 401 });
      }
      expect(token).toBe(`Bearer access-${refreshes + 1}`);
      if (url === 'http://abs.test/api/me') return Response.json(user);
      expect(url).toBe('http://abs.test/api/items/item-1/file/ino-1');
      expect(headers.get('range')).toBe('bytes=0-3');
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 206 });
    });

    const cookie = await login();
    const [profile, stream] = await Promise.all([
      app.inject({ url: '/api/auth/me', headers: { cookie } }),
      app.inject({
        url: '/api/player/stream/item-1/ino-1',
        headers: { cookie, range: 'bytes=0-3' },
      }),
    ]);
    expect(profile.statusCode).toBe(200);
    expect(stream.statusCode).toBe(206);
    expect(refreshHeaders).toEqual(['refresh-1']);

    expireRotatedAccess = true;
    const [rotated] = stream.cookies;
    const nextProfile = await app.inject({
      url: '/api/auth/me',
      headers: { cookie: `${rotated.name}=${rotated.value}` },
    });
    expect(nextProfile.statusCode).toBe(200);
    expect(refreshHeaders).toEqual(['refresh-1', 'refresh-2']);
  });

  it.each(['network', 'server'] as const)(
    'retains the session after a %s failure during checks and refresh',
    async (failure) => {
      let failAt: 'check' | 'refresh' | null = 'check';
      function unavailable() {
        if (failure === 'network') throw new DOMException('Timed out', 'TimeoutError');
        return new Response(null, { status: 500 });
      }
      upstream.mockImplementation(async (url, init) => {
        if (url === 'http://abs.test/login') {
          return Response.json({
            user: { ...user, accessToken: 'access-1', refreshToken: 'refresh-1' },
          });
        }
        if (url === 'http://abs.test/auth/refresh') {
          if (failAt === 'refresh') return unavailable();
          return Response.json({
            user: { ...user, accessToken: 'access-2', refreshToken: 'refresh-2' },
          });
        }
        if (failAt === 'check') return unavailable();
        return new Headers(init?.headers).get('authorization') === 'Bearer access-2'
          ? Response.json(user)
          : new Response(null, { status: 401 });
      });

      const cookie = await login();
      const profile = () => app.inject({ url: '/api/auth/me', headers: { cookie } });
      const failedCheck = await profile();
      expect(failedCheck.statusCode).toBe(503);
      expect(failedCheck.cookies.every((item) => item.value)).toBe(true);

      failAt = 'refresh';
      const failedRefresh = await profile();
      expect(failedRefresh.statusCode).toBe(503);
      expect(failedRefresh.cookies.every((item) => item.value)).toBe(true);

      failAt = null;
      expect((await profile()).statusCode).toBe(200);
    }
  );

  it('clears an explicitly rejected session across protected requests', async () => {
    upstream.mockImplementation(async (url) =>
      url === 'http://abs.test/login'
        ? Response.json({
            user: { ...user, accessToken: 'access-1', refreshToken: 'refresh-1' },
          })
        : new Response(null, { status: 401 })
    );

    const result = await app.inject({
      url: '/api/player/stream/item-1/ino-1',
      headers: { cookie: await login() },
    });
    expect(result.statusCode).toBe(401);
    expect(result.cookies).toHaveLength(1);
    expect(result.cookies[0].value).toBe('');
  });

  it('lists active sessions, revokes a device, and signs out everywhere', async () => {
    const sessions = [
      { id: 'first', current: true, deviceInfo: { browserName: 'Safari' } },
      { id: 'second', current: false, deviceInfo: { browserName: 'Firefox' } },
    ];
    upstream.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url === 'http://abs.test/login') {
        return Response.json({
          user: { ...user, accessToken: 'access-1', refreshToken: 'refresh-1' },
        });
      }
      if (url === 'http://abs.test/logout?allDevices=1') {
        expect(headers.get('x-refresh-token')).toBe('refresh-1');
        sessions.splice(0);
        return Response.json({ redirect_url: null });
      }
      expect(headers.get('authorization')).toBe('Bearer access-1');
      if (url === 'http://abs.test/api/me/sessions/second') {
        expect(init?.method).toBe('DELETE');
        sessions.splice(1);
        return new Response(null, { status: 200 });
      }
      expect(String(url)).toMatch(/^http:\/\/abs.test\/api\/me\/sessions(?:\?|$)/);
      expect(headers.get('x-refresh-token')).toBe('refresh-1');
      return Response.json({ sessions, numPages: 1 });
    });

    const cookie = await login();
    const list = () => app.inject({ url: '/api/auth/sessions', headers: { cookie } });
    expect((await list()).json()).toMatchObject({
      supported: true,
      sessions: [
        { id: 'first', current: true, device: 'Safari' },
        { id: 'second', current: false, device: 'Firefox' },
      ],
    });
    const revoke = await app.inject({
      method: 'DELETE', url: '/api/auth/sessions/second', headers: { cookie },
    });
    expect(revoke.json()).toEqual({ signedOut: false });
    expect((await list()).json().sessions).toHaveLength(1);
    const logout = await app.inject({
      method: 'POST', url: '/api/auth/logout?allDevices=1', headers: { cookie },
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.cookies[0].value).toBe('');
    expect(sessions).toEqual([]);
  });

  it('keeps modern sign-in working when the server predates session management', async () => {
    upstream.mockImplementation(async (url) => {
      if (url === 'http://abs.test/login') {
        return Response.json({
          user: { ...user, accessToken: 'access-1', refreshToken: 'refresh-1' },
        });
      }
      if (String(url).startsWith('http://abs.test/api/me/sessions?')) {
        return new Response(null, { status: 404 });
      }
      throw new Error(`Unexpected request to ${url}`);
    });
    const cookie = await login();
    const list = await app.inject({ url: '/api/auth/sessions', headers: { cookie } });
    expect(list.json()).toEqual({ supported: false, sessions: [] });
    const logout = await app.inject({
      method: 'POST', url: '/api/auth/logout?allDevices=1', headers: { cookie },
    });
    expect(logout.statusCode).toBe(501);
    expect(logout.cookies.every((item) => item.value)).toBe(true);
    expect(upstream.mock.calls.map(([url]) => url)).not.toContain('http://abs.test/logout?allDevices=1');
  });
});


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
