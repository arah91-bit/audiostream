import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CatalogBook } from '@audiostream/shared';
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
      absToken: `token-${userId}`,
      absServer: config.absUrl,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

function makeBook(id: string, title: string, seq: string | null = null): CatalogBook {
  const edition = {
    asins: [`ASIN-${id}`],
    primaryAsin: `ASIN-${id}`,
    title,
    narrators: ['Michael Kramer'],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: '2010-08-31',
    minutes: 1200,
    partCount: 1,
    coverUrl: `https://example.com/${id}.jpg`,
    libraryItemId: null,
  };
  return {
    id,
    title,
    subtitle: null,
    authors: ['Brandon Sanderson'],
    series: seq ? [{ title: 'Mistborn', seq }] : [],
    summary: `<p>${title}</p>`,
    coverUrl: `https://example.com/${id}.jpg`,
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: edition,
    editions: [edition],
  };
}

describe('play queue routes (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('requires auth and supports per-user append, reorder/replace, remove, and clear', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/queue' });
    expect(unauth.statusCode).toBe(401);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const bobCookie = authCookie(config, 'bob-id', 'bob');

    // Initial empty state
    const emptyRes = await app.inject({
      method: 'GET',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toEqual({
      items: [],
      overridden: false,
      updatedAt: 0,
    });

    const book1 = makeBook('book-1', 'The Final Empire', '1');
    const book2 = makeBook('book-2', 'The Well of Ascension', '2');
    const book3 = makeBook('book-3', 'The Hero of Ages', '3');

    // Append book1 and book2 for Alice
    const add1 = await app.inject({
      method: 'POST',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
      payload: { book: book1, source: 'manual' },
    });
    expect(add1.statusCode).toBe(200);
    expect(add1.json().items.map((i: { book: CatalogBook }) => i.book.id)).toEqual([
      'book-1',
    ]);
    expect(add1.json().overridden).toBe(true);

    // Duplicate append does not create duplicate entry
    const add1Dup = await app.inject({
      method: 'POST',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
      payload: { book: book1, source: 'manual' },
    });
    expect(add1Dup.statusCode).toBe(200);
    expect(add1Dup.json().items).toHaveLength(1);

    const add2 = await app.inject({
      method: 'POST',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
      payload: { book: book2, source: 'manual' },
    });
    expect(add2.statusCode).toBe(200);
    expect(add2.json().items.map((i: { book: CatalogBook }) => i.book.id)).toEqual([
      'book-1',
      'book-2',
    ]);

    // Bob's queue is isolated
    const bobRes = await app.inject({
      method: 'GET',
      url: '/api/queue',
      headers: { cookie: bobCookie },
    });
    expect(bobRes.statusCode).toBe(200);
    expect(bobRes.json().items).toEqual([]);

    // Replace / reorder via PUT /api/queue
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
      payload: {
        items: [
          { book: book3, edition: book3.defaultEdition, addedAt: 100, source: 'manual' },
          { book: book2, edition: book2.defaultEdition, addedAt: 101, source: 'manual' },
          { book: book1, edition: book1.defaultEdition, addedAt: 102, source: 'manual' },
        ],
        overridden: true,
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().items.map((i: { book: CatalogBook }) => i.book.id)).toEqual([
      'book-3',
      'book-2',
      'book-1',
    ]);

    // Remove middle item
    const delOne = await app.inject({
      method: 'DELETE',
      url: `/api/queue/${encodeURIComponent('book-2')}`,
      headers: { cookie: aliceCookie },
    });
    expect(delOne.statusCode).toBe(200);
    expect(delOne.json().items.map((i: { book: CatalogBook }) => i.book.id)).toEqual([
      'book-3',
      'book-1',
    ]);

    // Clear queue
    const clearRes = await app.inject({
      method: 'DELETE',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toMatchObject({
      ok: true,
      items: [],
      overridden: true,
    });

    // Persisted empty + overridden state
    const afterClear = await app.inject({
      method: 'GET',
      url: '/api/queue',
      headers: { cookie: aliceCookie },
    });
    expect(afterClear.statusCode).toBe(200);
    expect(afterClear.json().items).toEqual([]);
    expect(afterClear.json().overridden).toBe(true);
  });
});
