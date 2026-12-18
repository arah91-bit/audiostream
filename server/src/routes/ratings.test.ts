import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

function makeTestConfig(): AppConfig {
  return {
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
}

function authCookie(config: AppConfig, userId: string, username = 'alice'): string {
  const sealed = sealSession(
    {
      absServer: config.absUrl, absToken: `token-${userId}`,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('personal ratings routes (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests and persists 1-5 star ratings per user', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/ratings' });
    expect(unauth.statusCode).toBe(401);

    const aliceHeaders = { cookie: authCookie(config, 'alice-id', 'alice') };
    const bobHeaders = { cookie: authCookie(config, 'bob-id', 'bob') };
    const bookId = encodeURIComponent('brandon sanderson::the way of kings');

    const empty = await app.inject({ method: 'GET', url: '/api/ratings', headers: aliceHeaders });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ ratings: [] });

    const setRes = await app.inject({
      method: 'PUT',
      url: `/api/ratings/${bookId}`,
      headers: aliceHeaders,
      payload: { rating: 4 },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().rating).toMatchObject({
      bookId: 'brandon sanderson::the way of kings',
      rating: 4,
    });
    expect(setRes.json().rating.updatedAt).toBeGreaterThan(0);

    const updateRes = await app.inject({
      method: 'PUT',
      url: `/api/ratings/${bookId}`,
      headers: aliceHeaders,
      payload: { rating: 5 },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().rating.rating).toBe(5);

    const aliceList = await app.inject({ method: 'GET', url: '/api/ratings', headers: aliceHeaders });
    expect(aliceList.statusCode).toBe(200);
    expect(aliceList.json().ratings).toHaveLength(1);
    expect(aliceList.json().ratings[0].rating).toBe(5);

    const bobList = await app.inject({ method: 'GET', url: '/api/ratings', headers: bobHeaders });
    expect(bobList.statusCode).toBe(200);
    expect(bobList.json().ratings).toEqual([]);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/ratings/${bookId}`,
      headers: aliceHeaders,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true });

    const afterDelete = await app.inject({ method: 'GET', url: '/api/ratings', headers: aliceHeaders });
    expect(afterDelete.json().ratings).toEqual([]);
  });

  it('rejects invalid rating values with 400', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'alice-id') };

    for (const invalid of [0, 6, -1, 3.5, '5', null]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/ratings/book-1',
        headers,
        payload: { rating: invalid },
      });
      expect(res.statusCode).toBe(400);
    }
  });
});
