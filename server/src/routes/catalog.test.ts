import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { AbsClient, type AbsUserProgress } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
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

function authCookie(config: AppConfig, userId = 'user-1', username = 'alice'): string {
  const sealed = sealSession(
    {
      absToken: `token-${userId}`,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('author and series catalog routes (app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('reports missing sources on partial results and distinguishes a valid empty result', async () => {
    const config = makeTestConfig();
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    vi.spyOn(abs, 'getLibraryItems').mockRejectedValue(new Error('unreachable'));
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const search = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue([]);
      const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr: { search } as unknown as SpokarrClient });
      apps.push(app);
      const request = async () => (await app.inject({
        url: '/api/search?q=Ferry', headers: { cookie: authCookie(config) },
      })).json();
      expect((await request()).unavailable?.sort()).toEqual(['catalog', 'library']);
      expect((await request()).unavailable).toEqual(['library']);
      upstream.mockResolvedValueOnce(Response.json({ book: [] }));
      const empty = await request();
      expect(empty.items).toEqual([]);
      expect(empty.unavailable).toBeUndefined();
    } finally {
      upstream.mockRestore();
    }
  });

  it('does not accept unauthenticated debug telemetry', async () => {
    const app = await buildApp({ config: makeTestConfig(), db: openDatabase(':memory:') });
    apps.push(app);
    const response = await app.inject({ method: 'POST', url: '/api/debug/telemetry', payload: { q: 'private' } });
    expect(response.statusCode).toBe(404);
  });

  it('retries failed search sources without losing healthy cached results', async () => {
    const config = makeTestConfig();
    const searchLibrary = vi.fn(async () => [
      { id: 'a1', media: { metadata: { title: 'Dune', authorName: 'Frank Herbert' } } },
    ]);
    const search = vi.fn(async () => [{ asin: 'B123456789', title: 'Dune Messiah', authors: ['Frank Herbert'] }])
      .mockRejectedValueOnce(new Error('offline'));
    const app = await buildApp({
      config, db: openDatabase(':memory:'),
      abs: { searchLibrary } as unknown as AbsClient,
      spokarr: { search } as unknown as SpokarrClient,
    });
    apps.push(app);
    const request = () => app.inject({ method: 'GET', url: '/api/search?q=Dune', headers: { cookie: authCookie(config) } });
    expect((await request()).json().items).toHaveLength(1);
    expect((await request()).json().items).toHaveLength(2);
    expect(searchLibrary).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('GET /api/authors/:name requires auth and aggregates owned + unowned books with inLibrary and completion status', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const progressMap = new Map<string, AbsUserProgress>([
      [
        'abs-1',
        {
          libraryItemId: 'abs-1',
          currentTime: 3600,
          duration: 3600,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000000,
        },
      ],
    ]);

    const abs = {
      searchLibrary: vi.fn(async () => [
        {
          id: 'abs-1',
          media: {
            duration: 3600,
            metadata: {
              title: 'The Way of Kings',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #1',
            },
          },
        },
        {
          id: 'abs-only-1',
          media: {
            duration: 1800,
            metadata: {
              title: 'Elantris',
              authorName: 'Brandon Sanderson',
            },
          },
        },
      ]),
      getMeProgress: vi.fn(async () => progressMap),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B003ZWFO7E',
        title: 'The Way of Kings',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '1' }],
      },
      {
        asin: 'B00HWF0MHW',
        title: 'Words of Radiance',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2' }],
      },
      {
        asin: 'B0999NOISE',
        title: 'Writing Like Brandon Sanderson',
        authors: ['Someone Else'],
      },
    ];

    const spokarr = {
      search: vi.fn(async () => spokarrBooks),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/authors/Brandon%20Sanderson',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/authors/Brandon%20Sanderson',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.author).toBe('Brandon Sanderson');
    expect(body.items.map((b: { title: string }) => b.title)).toEqual([
      'Elantris',
      'The Way of Kings',
      'Words of Radiance',
    ]);

    const elantris = body.items.find((b: { title: string }) => b.title === 'Elantris');
    expect(elantris.inLibrary).toBe(true);
    expect(elantris.libraryItemId).toBe('abs-only-1');
    expect(elantris.progress).toBeNull();

    const wok = body.items.find((b: { title: string }) => b.title === 'The Way of Kings');
    expect(wok.inLibrary).toBe(true);
    expect(wok.libraryItemId).toBe('abs-1');
    expect(wok.progress).toMatchObject({ isFinished: true, progress: 1 });

    const wor = body.items.find((b: { title: string }) => b.title === 'Words of Radiance');
    expect(wor.inLibrary).toBe(false);
    expect(wor.libraryItemId).toBeNull();
    expect(wor.progress).toBeNull();
  });

  it.each([
    { url: '/api/series/Cosmere%20Standalones', directHit: false },
    { url: '/api/series/Cosmere%20Standalones', directHit: true },
    { url: '/api/search?q=Cosmere%20Standalones', directHit: true },
  ])('shows unnumbered series members once via $url (direct hit: $directHit)', async ({ url, directHit }) => {
    const config = makeTestConfig();
    const series = { id: 'cosmere', name: 'Cosmere Standalones' };
    const titles = ['Tress of the Emerald Sea', 'Yumi and the Nightmare Painter'];
    const books = titles.map((title, i) => ({
      id: `book-${i}`, media: { metadata: { title, authors: [], series: [] } },
    }));
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'abs.test') return Response.json({ products: [] });
      if (new Headers(init?.headers).get('authorization') !== 'Bearer token-user-1') {
        return new Response(null, { status: 401 });
      }
      if (url.pathname === '/api/me') return Response.json({ mediaProgress: [] });
      if (url.pathname === '/api/libraries/lib-1/search' && url.searchParams.get('q') === series.name) {
        const book = directHit ? [{ libraryItem: books[0] }] : [];
        return Response.json({ book, series: [{ series, books }] });
      }
      if (url.pathname === '/api/libraries/lib-1/items' && url.searchParams.get('filter') === 'series.Y29zbWVyZQ==') {
        return Response.json({ results: books.map(({ id, media }) => ({
          id, media: { metadata: {
            title: media.metadata.title, authorName: 'Brandon Sanderson',
            seriesName: series.name, series: { ...series, sequence: null },
          } },
        })) });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const abs = new AbsClient(config.absUrl, config.absLibraryId);
      const spokarr = { search: async () => [] } as unknown as SpokarrClient;
      const app = await buildApp({ config, abs, spokarr });
      apps.push(app);
      const headers = { cookie: authCookie(config) };
      const res = await app.inject({ url, headers });
      expect(res.statusCode).toBe(200);
      const items = res.json().items;
      expect(items).toHaveLength(2);
      for (const [i, title] of titles.entries()) {
        expect(items).toContainEqual(expect.objectContaining({
          title, authors: ['Brandon Sanderson'], series: [{ title: series.name, seq: null }],
          inLibrary: true, libraryItemId: `book-${i}`,
        }));
      }
      expect(upstream.mock.calls.some(([input]) => {
        const request = new URL(String(input));
        return request.pathname.endsWith('/items') && !request.searchParams.has('filter');
      })).toBe(false);
    } finally {
      upstream.mockRestore();
    }
  });

  it('GET /api/series/:title orders books by sequence number (#1, #2, #3, ...) and annotates inLibrary and completion status', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const progressMap = new Map<string, AbsUserProgress>([
      [
        'abs-wok',
        {
          libraryItemId: 'abs-wok',
          currentTime: 3600,
          duration: 3600,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000000,
        },
      ],
    ]);

    const abs = {
      searchLibrary: vi.fn(async () => [
        {
          id: 'abs-wok',
          media: {
            duration: 3600,
            metadata: {
              title: 'The Way of Kings',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #1',
            },
          },
        },
        {
          id: 'abs-row',
          media: {
            duration: 4000,
            metadata: {
              title: 'Rhythm of War',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #4',
            },
          },
        },
      ]),
      getMeProgress: vi.fn(async () => progressMap),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B00OATH3',
        title: 'Oathbringer',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '3' }],
      },
      {
        asin: 'B00COMP',
        title: 'Stormlight Companion',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: null }],
      },
      {
        asin: 'B00EDGED25',
        title: 'Edgedancer',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2.5' }],
      },
      {
        asin: 'B003ZWFO7E',
        title: 'The Way of Kings',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '1' }],
      },
      {
        asin: 'B00HWF0MHW',
        title: 'Words of Radiance',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2' }],
      },
      {
        asin: 'B00MIST1',
        title: 'The Final Empire',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'Mistborn', seq: '1' }],
      },
    ];

    const spokarr = {
      search: vi.fn(async () => spokarrBooks),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/series/The%20Stormlight%20Archive',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/series/The%20Stormlight%20Archive',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.series).toBe('The Stormlight Archive');
    expect(body.items.map((b: { title: string }) => b.title)).toEqual([
      'The Way of Kings',
      'Words of Radiance',
      'Edgedancer',
      'Oathbringer',
      'Rhythm of War',
      'Stormlight Companion',
    ]);

    expect(body.items[0].inLibrary).toBe(true);
    expect(body.items[0].progress).toMatchObject({ isFinished: true });
    expect(body.items[1].inLibrary).toBe(false);
    expect(body.items[4].inLibrary).toBe(true);
    expect(body.items[4].libraryItemId).toBe('abs-row');
  });

  it('GET /api/narrators/:name, /api/publishers/:name, and /api/genres/:name aggregate owned + unowned catalog books', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const absItems = [
      {
        id: 'abs-phm',
        media: {
          duration: 58200,
          metadata: {
            title: 'Project Hail Mary',
            authorName: 'Andy Weir',
            narratorName: 'Ray Porter',
            publisher: 'Audible Studios',
            genres: ['Science Fiction & Fantasy > Science Fiction > Hard Science Fiction'],
          },
        },
      },
      {
        id: 'abs-other',
        media: {
          duration: 36000,
          metadata: {
            title: 'Unrelated Book',
            authorName: 'Other Author',
            narratorName: 'Other Narrator',
            publisher: 'Other Press',
            genres: ['Romance'],
          },
        },
      },
    ];

    const abs = {
      searchLibrary: vi.fn(async () => absItems),
      getLibraryItems: vi.fn(async () => absItems),
      getMeProgress: vi.fn(async () => new Map()),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B08G9PRS1K',
        title: 'Project Hail Mary',
        authors: ['Andy Weir'],
        narrators: ['Ray Porter'],
        publisher: 'Audible Studios',
        genres: ['Science Fiction & Fantasy > Science Fiction > Hard Science Fiction'],
        rating: 4.9,
      },
      {
        asin: 'B01N1Z2K1A',
        title: 'We Are Legion (We Are Bob)',
        authors: ['Dennis E. Taylor'],
        narrators: ['Ray Porter'],
        publisher: 'Audible Studios',
        genres: ['Science Fiction & Fantasy > Science Fiction > Adventure'],
        rating: 4.8,
      },
      {
        asin: 'B09NOISE99',
        title: 'Not By Ray Porter',
        authors: ['Someone Else'],
        narrators: ['Different Narrator'],
        publisher: 'Different Publisher',
        genres: ['Mystery, Thriller & Suspense > Mystery'],
      },
    ];

    const spokarr = {
      search: vi.fn(async (_q: string, _limit?: number, opts?: { genre?: string }) => {
        if (opts?.genre === 'Hard Science Fiction') {
          return [spokarrBooks[0]];
        }
        if (opts?.genre) {
          return [];
        }
        return spokarrBooks;
      }),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const narratorRes = await app.inject({
      method: 'GET',
      url: '/api/narrators/Ray%20Porter',
      headers: { cookie: authCookie(config) },
    });
    expect(narratorRes.statusCode).toBe(200);
    const narratorBody = narratorRes.json();
    expect(narratorBody.narrator).toBe('Ray Porter');
    expect(narratorBody.items.map((b: { title: string }) => b.title)).toEqual([
      'Project Hail Mary',
      'We Are Legion (We Are Bob)',
    ]);
    expect(narratorBody.items[0].inLibrary).toBe(true);
    expect(narratorBody.items[1].inLibrary).toBe(false);

    const pubRes = await app.inject({
      method: 'GET',
      url: '/api/publishers/Audible%20Studios',
      headers: { cookie: authCookie(config) },
    });
    expect(pubRes.statusCode).toBe(200);
    const pubBody = pubRes.json();
    expect(pubBody.publisher).toBe('Audible Studios');
    expect(pubBody.items.map((b: { title: string }) => b.title)).toEqual([
      'Project Hail Mary',
      'We Are Legion (We Are Bob)',
    ]);

    // Genre hit directly via Spokarr ?genre=
    const genreRes = await app.inject({
      method: 'GET',
      url: '/api/genres/Hard%20Science%20Fiction',
      headers: { cookie: authCookie(config) },
    });
    expect(genreRes.statusCode).toBe(200);
    const genreBody = genreRes.json();
    expect(genreBody.genre).toBe('Hard Science Fiction');
    expect(genreBody.items.map((b: { title: string }) => b.title)).toEqual([
      'Project Hail Mary',
    ]);
    expect(genreBody.items[0].inLibrary).toBe(true);

    const aliasResponse = await app.inject({
      method: 'GET',
      url: '/api/genres/Sci-Fi',
      headers: { cookie: authCookie(config) },
    });
    expect(aliasResponse.statusCode).toBe(200);
    expect(aliasResponse.json().items).toContainEqual(expect.objectContaining({
      title: 'We Are Legion (We Are Bob)', inLibrary: false,
    }));
    expect(spokarr.search).toHaveBeenCalledWith('', 250, {
      genre: 'Science Fiction', timeoutMs: 60_000,
    });

    // Genre fallback when ?genre= returns empty -> filters search results by genre segment
    const parentGenreRes = await app.inject({
      method: 'GET',
      url: `/api/genres/${encodeURIComponent('Science Fiction & Fantasy')}`,
      headers: { cookie: authCookie(config) },
    });
    expect(parentGenreRes.statusCode).toBe(200);
    expect(
      parentGenreRes.json().items.map((b: { title: string }) => b.title)
    ).toEqual(['Project Hail Mary', 'We Are Legion (We Are Bob)']);
  });
});
