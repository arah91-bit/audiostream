import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AudioBookmark } from '@audiostream/shared';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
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

function authCookie(config: AppConfig, userId = 'user-1'): string {
  const sealed = sealSession(
    {
      absServer: config.absUrl, absToken: `token-${userId}`,
      user: { id: userId, username: 'alice', type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('bookmark proxy routes (app.inject + stubbed AbsClient)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('renames an existing bookmark in Audiobookshelf without moving its timestamp', async () => {
    const config = makeTestConfig();
    const bookmark = { libraryItemId: 'item-42', title: 'Opening', time: 615.5, createdAt: 1700000000000 };
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(url).toBe('http://abs.test/api/me/item/item-42/bookmark');
      expect(init?.method).toBe('PATCH');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-user-1');
      const update = JSON.parse(String(init?.body));
      expect(update).toEqual({ title: 'Bridge Four', time: 615.5 });
      return Response.json({ ...bookmark, title: update.title });
    });
    const app = await buildApp({ config });
    apps.push(app);
    const url = '/api/items/item-42/bookmarks/615.5';
    const payload = { title: '  Bridge Four  ' };
    expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'PATCH', url, payload: { title: ' ' }, headers: { cookie: authCookie(config) },
    })).statusCode).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const response = await app.inject({ method: 'PATCH', url, payload, headers: { cookie: authCookie(config) } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ bookmark: { ...bookmark, title: 'Bridge Four' } });
  });

  it.each([false, true])('loads only this LibraryItem’s bookmarks with legacy Audiobookshelf fallback: %s', async (legacy) => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const earlier = { libraryItemId: 'item-1', title: 'Earlier', time: 12.57, createdAt: 1 };
    const later = { libraryItemId: 'item-1', title: 'Later', time: 12.89, createdAt: 2 };
    const readAbs = vi.fn(async (url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-user-1');
      if (new URL(url).pathname === '/api/me/bookmarks/item-1') {
        return legacy ? new Response(null, { status: 404 }) : Response.json({ bookmarks: [later, earlier] });
      }
      expect(legacy && new URL(url).pathname === '/api/me').toBe(true);
      return Response.json({ bookmarks: [later, { ...earlier, libraryItemId: 'item-2' }, earlier] });
    });
    vi.stubGlobal('fetch', readAbs);

    const response = await app.inject({ url: '/api/items/item-1/bookmarks', headers: { cookie: authCookie(config) } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ bookmarks: [earlier, later] });
  });

  it('requires authentication for bookmark endpoints', async () => {
    const config = makeTestConfig();
    const absStub = {
      listBookmarks: vi.fn(),
      createBookmark: vi.fn(),
      deleteBookmark: vi.fn(),
    } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/items/item-1/bookmarks',
    });
    expect(listRes.statusCode).toBe(401);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/items/item-1/bookmarks',
      payload: { title: 'Quote', time: 120 },
    });
    expect(createRes.statusCode).toBe(401);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: '/api/items/item-1/bookmarks/120',
    });
    expect(deleteRes.statusCode).toBe(401);
    expect(absStub.listBookmarks).not.toHaveBeenCalled();
  });

  it('lists bookmarks for a LibraryItem via AbsClient', async () => {
    const config = makeTestConfig();
    const bookmarks: AudioBookmark[] = [
      { libraryItemId: 'item-42', title: 'Bridge Four', time: 615, createdAt: 1700000000000 },
    ];
    const listBookmarks = vi.fn().mockResolvedValue(bookmarks);
    const absStub = { listBookmarks } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/items/item-42/bookmarks',
      headers: { cookie: authCookie(config, 'user-1') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ bookmarks });
    expect(listBookmarks).toHaveBeenCalledWith('token-user-1', 'item-42');
  });

  it('creates a bookmark for a LibraryItem and validates timestamp', async () => {
    const config = makeTestConfig();
    const created: AudioBookmark = {
      libraryItemId: 'item-42',
      title: 'Great quote',
      time: 1245,
      createdAt: 1700000001000,
    };
    const createBookmark = vi.fn().mockResolvedValue(created);
    const absStub = { createBookmark } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const badRes = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/bookmarks',
      headers: { cookie: authCookie(config, 'user-1') },
      payload: { title: 'Bad', time: -5 },
    });
    expect(badRes.statusCode).toBe(400);
    expect(createBookmark).not.toHaveBeenCalled();

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/bookmarks',
      headers: { cookie: authCookie(config, 'user-1') },
      payload: { title: '  Great quote  ', time: 1245 },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ bookmark: created });
    expect(createBookmark).toHaveBeenCalledWith(
      'token-user-1',
      'item-42',
      'Great quote',
      1245
    );
  });

  it('deletes a bookmark for a LibraryItem and validates timestamp', async () => {
    const config = makeTestConfig();
    const deleteBookmark = vi.fn().mockResolvedValue(undefined);
    const absStub = { deleteBookmark } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const badRes = await app.inject({
      method: 'DELETE',
      url: '/api/items/item-42/bookmarks/not-a-number',
      headers: { cookie: authCookie(config, 'user-1') },
    });
    expect(badRes.statusCode).toBe(400);
    expect(deleteBookmark).not.toHaveBeenCalled();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/items/item-42/bookmarks/615',
      headers: { cookie: authCookie(config, 'user-1') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(deleteBookmark).toHaveBeenCalledWith('token-user-1', 'item-42', 615);
  });

  it('returns 502 when Audiobookshelf bookmark requests fail', async () => {
    const config = makeTestConfig();
    const absStub = {
      listBookmarks: vi.fn().mockRejectedValue(new Error('ABS error')),
      createBookmark: vi.fn().mockRejectedValue(new Error('ABS error')),
      deleteBookmark: vi.fn().mockRejectedValue(new Error('ABS error')),
    } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/items/item-42/bookmarks',
      headers: { cookie: authCookie(config, 'user-1') },
    });
    expect(listRes.statusCode).toBe(502);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/bookmarks',
      headers: { cookie: authCookie(config, 'user-1') },
      payload: { title: 'Note', time: 10 },
    });
    expect(createRes.statusCode).toBe(502);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: '/api/items/item-42/bookmarks/10',
      headers: { cookie: authCookie(config, 'user-1') },
    });
    expect(deleteRes.statusCode).toBe(502);
  });
});
