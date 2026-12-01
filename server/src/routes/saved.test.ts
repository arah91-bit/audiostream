import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CatalogBook, PlaybackSession } from '@audiostream/shared';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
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
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

function makeBook(overrides: Partial<CatalogBook> = {}): CatalogBook {
  const edition = {
    asins: ['B003ZWFO7E'],
    primaryAsin: 'B003ZWFO7E',
    title: 'The Way of Kings',
    narrators: ['Michael Kramer', 'Kate Reading'],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: '2010-08-31',
    minutes: 2700,
    partCount: 1,
    coverUrl: 'https://example.com/cover.jpg',
    libraryItemId: null,
  };
  return {
    id: 'brandon sanderson::the way of kings',
    title: 'The Way of Kings',
    subtitle: 'Book One of the Stormlight Archive',
    authors: ['Brandon Sanderson'],
    series: [{ title: 'The Stormlight Archive', seq: '1' }],
    summary: '<p>Roshar</p>',
    coverUrl: 'https://example.com/cover.jpg',
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: edition,
    editions: [edition],
    ...overrides,
  };
}

describe('saved routes & unstarted grab lifecycle (SQLite + app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('rejects unauthenticated requests and supports per-user bookmark CRUD', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/saved' });
    expect(unauth.statusCode).toBe(401);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const bobCookie = authCookie(config, 'bob-id', 'bob');

    const emptyRes = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toEqual({ items: [] });

    const book = makeBook();
    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
      payload: { book },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().item).toMatchObject({
      id: book.id,
      isBookmarked: true,
      unstartedGrab: null,
      book: { id: book.id, title: 'The Way of Kings' },
    });

    // Alice sees it; Bob does not
    const aliceList = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(aliceList.json().items).toHaveLength(1);

    const bobList = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: bobCookie },
    });
    expect(bobList.json().items).toHaveLength(0);

    // Alice unsaves it
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/saved/${encodeURIComponent(book.id)}`,
      headers: { cookie: aliceCookie },
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json()).toEqual({ ok: true, item: null });

    const afterDelete = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(afterDelete.json().items).toEqual([]);
  });

  it('adds triggered GrabJob to Saved, updates it to ready, and clears unstartedGrab when PlaybackSession starts', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    let pollCount = 0;
    const spokarrStub = {
      createAndApproveRequest: vi.fn(async (asin: string) => ({
        id: 101,
        asin,
        status: 'approved',
        progress: 0,
        absId: null,
      })),
      getBook: vi.fn(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            request: {
              id: 101,
              asin: 'B003ZWFO7E',
              status: 'downloading',
              progress: 45,
              absId: null,
            },
            status: { state: 'downloading', absId: null },
          };
        }
        return {
          request: {
            id: 101,
            asin: 'B003ZWFO7E',
            status: 'available',
            progress: 100,
            absId: 'abs-item-77',
          },
          status: { state: 'available', absId: 'abs-item-77' },
        };
      }),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const absStub = {
      startPlayback: vi.fn(
        async (_token: string, itemId: string): Promise<PlaybackSession> => ({
          sessionId: 'sess-77',
          libraryItemId: itemId,
          title: 'The Way of Kings',
          authorName: 'Brandon Sanderson',
          narratorName: 'Michael Kramer',
          coverUrl: '/api/covers/abs-item-77',
          duration: 3600,
          currentTime: 0,
          chapters: [],
          tracks: [],
        })
      ),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db,
      spokarr: spokarrStub,
      abs: absStub,
      grabPollIntervalMs: 10,
    });
    apps.push(app);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const book = makeBook();

    const grabRes = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie: aliceCookie },
      payload: {
        title: book.title,
        asins: book.defaultEdition.asins,
        book,
      },
    });
    expect(grabRes.statusCode).toBe(200);
    const { job } = grabRes.json();
    expect(job.id).toBeTruthy();

    // Wait for orchestrator to reach 'ready'
    await vi.waitFor(async () => {
      const savedRes = await app.inject({
        method: 'GET',
        url: '/api/saved',
        headers: { cookie: aliceCookie },
      });
      const items = savedRes.json().items;
      expect(items).toHaveLength(1);
      expect(items[0].unstartedGrab?.status).toBe('ready');
      expect(items[0].unstartedGrab?.libraryItemId).toBe('abs-item-77');
    });

    // Starting playback on abs-item-77 clears the unstarted grab
    const playRes = await app.inject({
      method: 'POST',
      url: '/api/player/abs-item-77/play',
      headers: { cookie: aliceCookie },
    });
    expect(playRes.statusCode).toBe(200);

    const afterPlay = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(afterPlay.json().items).toEqual([]);
  });

  it('preserves bookmark when unstartedGrab is cleared by playback, and preserves unstartedGrab when unbookmarked', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const spokarrStub = {
      createAndApproveRequest: vi.fn(async (asin: string) => ({
        id: 202,
        asin,
        status: 'available',
        progress: 100,
        absId: 'abs-item-88',
      })),
      getBook: vi.fn(async () => ({
        request: {
          id: 202,
          asin: 'B003ZWFO7E',
          status: 'available',
          progress: 100,
          absId: 'abs-item-88',
        },
        status: { state: 'available', absId: 'abs-item-88' },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const absStub = {
      startPlayback: vi.fn(
        async (_token: string, itemId: string): Promise<PlaybackSession> => ({
          sessionId: 'sess-88',
          libraryItemId: itemId,
          title: 'The Way of Kings',
          authorName: 'Brandon Sanderson',
          narratorName: null,
          coverUrl: '/api/covers/abs-item-88',
          duration: 3600,
          currentTime: 0,
          chapters: [],
          tracks: [],
        })
      ),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db,
      spokarr: spokarrStub,
      abs: absStub,
      grabPollIntervalMs: 10,
    });
    apps.push(app);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const book = makeBook();

    // Bookmark first
    await app.inject({
      method: 'POST',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
      payload: { book },
    });

    // Trigger grab
    await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie: aliceCookie },
      payload: { title: book.title, asins: book.defaultEdition.asins, book },
    });

    await vi.waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/saved',
        headers: { cookie: aliceCookie },
      });
      expect(res.json().items[0]?.unstartedGrab?.status).toBe('ready');
    });

    // Unbookmarking while unstartedGrab exists keeps the unstartedGrab
    const unbookmarkRes = await app.inject({
      method: 'DELETE',
      url: `/api/saved/${encodeURIComponent(book.id)}`,
      headers: { cookie: aliceCookie },
    });
    expect(unbookmarkRes.statusCode).toBe(200);
    expect(unbookmarkRes.json().item).toMatchObject({
      id: book.id,
      isBookmarked: false,
      unstartedGrab: { status: 'ready', libraryItemId: 'abs-item-88' },
    });

    // Re-bookmark, then start playback -> unstartedGrab cleared, bookmark preserved
    await app.inject({
      method: 'POST',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
      payload: { book },
    });

    await app.inject({
      method: 'POST',
      url: '/api/player/abs-item-88/play',
      headers: { cookie: aliceCookie },
    });

    const afterPlay = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(afterPlay.json().items).toHaveLength(1);
    expect(afterPlay.json().items[0]).toMatchObject({
      id: book.id,
      isBookmarked: true,
      unstartedGrab: null,
    });
  });
});
