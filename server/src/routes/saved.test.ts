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

  it('reconciles stale processing unstartedGrab in GET /api/saved and POST /api/sync after BFF restart without regressing ready state', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const book = makeBook({
      id: 'elizabeth moon::sheepfarmers daughter',
      title: "Sheepfarmer's Daughter",
      authors: ['Elizabeth Moon'],
      defaultEdition: {
        ...makeBook().defaultEdition,
        asins: ['B003C26RG4'],
        primaryAsin: 'B003C26RG4',
        title: "Sheepfarmer's Daughter",
      },
      editions: [
        {
          ...makeBook().defaultEdition,
          asins: ['B003C26RG4'],
          primaryAsin: 'B003C26RG4',
          title: "Sheepfarmer's Daughter",
        },
      ],
    });

    // Seed SQLite with a grab that was in 'processing' when the previous BFF container died
    db.prepare(
      `INSERT INTO saved_books (
         user_id, book_id, book_json, is_bookmarked, grab_job_id, grab_job_json, grab_library_item_id, saved_at, updated_at
       ) VALUES (?, ?, ?, 0, ?, ?, NULL, ?, ?)`
    ).run(
      'alice-id',
      book.id,
      JSON.stringify(book),
      'grab-B003C26RG4',
      JSON.stringify({
        id: 'grab-B003C26RG4',
        title: book.title,
        asins: ['B003C26RG4'],
        status: 'processing',
        progress: 100,
        message: 'Importing into your library…',
        libraryItemId: null,
      }),
      1000,
      1000
    );

    const spokarrStub = {
      getBook: vi.fn(async (asin: string) => ({
        asin,
        title: book.title,
        request: {
          id: '11e2620ecd',
          asin,
          status: 'available' as const,
          progress: 100,
          absId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
        },
        status: {
          state: 'available',
          absId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
        },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db,
      spokarr: spokarrStub,
      abs: {} as AbsClient,
    });
    apps.push(app);

    const savedRes = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(savedRes.statusCode).toBe(200);
    expect(savedRes.json().items[0]).toMatchObject({
      id: book.id,
      book: {
        inLibrary: true,
        libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
      },
      unstartedGrab: {
        status: 'ready',
        libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
      },
    });

    // A stale client offline snapshot with newer updatedAt but status 'processing' must NOT regress 'ready' back to 'processing'
    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers: { cookie: aliceCookie },
      payload: {
        saved: {
          items: [
            {
              id: book.id,
              book,
              isBookmarked: false,
              unstartedGrab: {
                id: 'grab-B003C26RG4',
                title: book.title,
                asins: ['B003C26RG4'],
                status: 'processing',
                progress: 100,
                message: 'Importing into your library…',
                libraryItemId: null,
              },
              savedAt: 1000,
              updatedAt: Date.now() + 60_000,
            },
          ],
        },
      },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().saved[0]?.unstartedGrab).toMatchObject({
      status: 'ready',
      libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
    });
  });

  it('pins and unpins SavedBooks in SQLite and orders pinned favorites first in GET /api/saved', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const app = await buildApp({ config, db });
    apps.push(app);

    const aliceCookie = authCookie(config, 'alice-id', 'alice');
    const bookOne = makeBook({ id: 'book-1', title: 'First Book' });
    const bookTwo = makeBook({ id: 'book-2', title: 'Second Book' });

    const unauth = await app.inject({
      method: 'PATCH',
      url: `/api/saved/${encodeURIComponent(bookOne.id)}/pin`,
      payload: { pinned: true },
    });
    expect(unauth.statusCode).toBe(401);

    await app.inject({
      method: 'POST',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
      payload: { book: bookOne },
    });
    await app.inject({
      method: 'POST',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
      payload: { book: bookTwo },
    });

    const missingRes = await app.inject({
      method: 'PATCH',
      url: '/api/saved/unknown-book/pin',
      headers: { cookie: aliceCookie },
      payload: { pinned: true },
    });
    expect(missingRes.statusCode).toBe(404);

    const pinRes = await app.inject({
      method: 'PATCH',
      url: `/api/saved/${encodeURIComponent(bookOne.id)}/pin`,
      headers: { cookie: aliceCookie },
      payload: { pinned: true },
    });
    expect(pinRes.statusCode).toBe(200);
    expect(pinRes.json().item).toMatchObject({
      id: bookOne.id,
      isPinned: true,
    });
    expect(typeof pinRes.json().item.pinnedAt).toBe('number');

    const listedPinned = await app.inject({
      method: 'GET',
      url: '/api/saved',
      headers: { cookie: aliceCookie },
    });
    expect(listedPinned.json().items.map((i: { id: string }) => i.id)).toEqual([
      bookOne.id,
      bookTwo.id,
    ]);

    const unpinRes = await app.inject({
      method: 'PATCH',
      url: `/api/saved/${encodeURIComponent(bookOne.id)}/pin`,
      headers: { cookie: aliceCookie },
      payload: { pinned: false },
    });
    expect(unpinRes.statusCode).toBe(200);
    expect(unpinRes.json().item).toMatchObject({
      id: bookOne.id,
      isPinned: false,
      pinnedAt: null,
    });
  });
});
