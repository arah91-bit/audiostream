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

describe('book-settings routes (SQLite user_book_settings + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('requires authentication and persists per-LibraryItem playback speed per user', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    expect((await app.inject({ method: 'GET', url: '/api/book-settings' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/book-settings/item-1',
          payload: { speed: 1.35 },
        })
      ).statusCode
    ).toBe(401);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const bobCookie = authCookie(config, 'bob-id', 'bob');

    const initial = await app.inject({
      method: 'GET',
      url: '/api/book-settings',
      headers: { cookie: aliceCookie },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ bookSpeeds: {} });

    const putAlice = await app.inject({
      method: 'PUT',
      url: '/api/book-settings/item-1',
      headers: { cookie: aliceCookie },
      payload: { speed: 1.35 },
    });
    expect(putAlice.statusCode).toBe(200);
    expect(putAlice.json()).toMatchObject({
      libraryItemId: 'item-1',
      speed: 1.35,
      bookSpeeds: { 'item-1': 1.35 },
    });

    const aliceGet = await app.inject({
      method: 'GET',
      url: '/api/book-settings',
      headers: { cookie: aliceCookie },
    });
    expect(aliceGet.json()).toEqual({ bookSpeeds: { 'item-1': 1.35 } });

    const bobGet = await app.inject({
      method: 'GET',
      url: '/api/book-settings',
      headers: { cookie: bobCookie },
    });
    expect(bobGet.json()).toEqual({ bookSpeeds: {} });

    const clearAlice = await app.inject({
      method: 'PUT',
      url: '/api/book-settings/item-1',
      headers: { cookie: aliceCookie },
      payload: { speed: null },
    });
    expect(clearAlice.statusCode).toBe(200);
    expect(clearAlice.json()).toMatchObject({
      libraryItemId: 'item-1',
      speed: null,
      bookSpeeds: {},
    });
  });

  it('rejects out-of-range or invalid speed payloads with 400 and supports DELETE', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'alice-id') };

    for (const bad of [{ speed: 0.2 }, { speed: 3.5 }, { speed: 'fast' }, {}]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/book-settings/item-1',
        headers,
        payload: bad,
      });
      expect(res.statusCode).toBe(400);
    }

    await app.inject({
      method: 'PUT',
      url: '/api/book-settings/item-2',
      headers,
      payload: { speed: 1.65 },
    });
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/book-settings/item-2',
      headers,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, bookSpeeds: {} });
  });

  it('reconciles per-book speeds by updatedAt timestamp via POST /api/sync', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);
    const headers = { cookie: authCookie(config, 'alice-id') };

    // Seed server with item-1 at t=2000 and item-2 cleared at t=3000 via sync
    await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers,
      payload: {
        bookSpeeds: [
          { libraryItemId: 'item-1', speed: 1.4, updatedAt: 2000 },
          { libraryItemId: 'item-2', speed: null, updatedAt: 3000 },
        ],
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers,
      payload: {
        bookSpeeds: [
          { libraryItemId: 'item-1', speed: 1.8, updatedAt: 1500 }, // stale -> keep 1.4
          { libraryItemId: 'item-2', speed: 1.25, updatedAt: 2500 }, // older than clear (3000) -> stay cleared
          { libraryItemId: 'item-3', speed: 1.15, updatedAt: 3500 }, // new -> apply 1.15
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().bookSpeeds).toEqual({
      'item-1': 1.4,
      'item-3': 1.15,
    });
  });
});
