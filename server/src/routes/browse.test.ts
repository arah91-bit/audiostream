import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient, SpokarrDiscoverRow } from '../clients/spokarr.js';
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
      absToken: `token-${userId}`,
      user: { id: userId, username: 'alice', type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('browse routes (app.inject + stubbed AbsClient/SpokarrClient)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('rechecks library ownership after a category lookup temporarily failed', async () => {
    const config = makeTestConfig();
    const getLibraryItems = vi.fn()
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValue([{ id: 'a1', media: { metadata: { title: 'Night Ferry', authorName: 'Jay Best', asin: 'B123456789' } } }]);
    const app = await buildApp({
      config, db: openDatabase(':memory:'),
      abs: { searchLibrary: async () => [], getLibraryItems } as unknown as AbsClient,
      spokarr: { search: async () => [{ title: 'Night Ferry', authors: ['Jay Best'], asin: 'B123456789' }] } as unknown as SpokarrClient,
    });
    apps.push(app);
    const read = async () => (await app.inject({
      url: '/api/browse/categories/fantasy', headers: { cookie: authCookie(config) },
    })).json().items[0];
    expect(await read()).toMatchObject({ inLibrary: false });
    expect(await read()).toMatchObject({ inLibrary: true, libraryItemId: 'a1' });
    expect(await read()).toMatchObject({ inLibrary: true });
    expect(getLibraryItems).toHaveBeenCalledTimes(2);
  });

  it('requires authentication for browse endpoints', async () => {
    const config = makeTestConfig();
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: {} as unknown as AbsClient,
      spokarr: {} as unknown as SpokarrClient,
    });
    apps.push(app);

    const browseRes = await app.inject({ method: 'GET', url: '/api/browse' });
    expect(browseRes.statusCode).toBe(401);

    const catRes = await app.inject({
      method: 'GET',
      url: '/api/browse/categories/fantasy',
    });
    expect(catRes.statusCode).toBe(401);
  });

  it('serves full-catalog browse categories and discover sections with inLibrary annotation', async () => {
    const config = makeTestConfig();
    const discoverRows: SpokarrDiscoverRow[] = [
      {
        id: 'trending',
        title: 'Trending Audiobooks',
        items: [
          {
            asin: 'B003ZWFO7E',
            title: 'The Way of Kings',
            authors: ['Brandon Sanderson'],
            narrators: ['Michael Kramer'],
            minutes: 2700,
            region: 'us',
            series: [{ title: 'The Stormlight Archive', seq: '1' }],
          },
          {
            asin: 'B09XYZ1234',
            title: 'Project Hail Mary',
            authors: ['Andy Weir'],
            narrators: ['Ray Porter'],
            minutes: 970,
            region: 'us',
          },
          {
            asin: 'B012345678',
            title: 'Dungeon Crawler Carl',
            authors: ['Matt Dinniman'],
            narrators: ['Jeff Hays'],
            minutes: 810,
            region: 'us',
            status: { state: 'available', absId: 'abs-dcc-1' },
          },
        ],
      },
    ];

    const spokarrStub = {
      discover: vi.fn().mockResolvedValue(discoverRows),
    } as unknown as SpokarrClient;

    const absStub = {
      getLibraryItems: vi.fn().mockResolvedValue([
        {
          id: 'abs-wok-99',
          media: {
            metadata: {
              title: 'The Way of Kings',
              authorName: 'Brandon Sanderson',
            },
          },
        },
      ]),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
      spokarr: spokarrStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/browse',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      categories: { id: string; label: string }[];
      sections: {
        id: string;
        title: string;
        items: {
          title: string;
          inLibrary: boolean;
          libraryItemId: string | null;
        }[];
      }[];
    };

    expect(body.categories.length).toBeGreaterThanOrEqual(5);
    expect(body.categories.some((c) => c.id === 'fantasy')).toBe(true);
    expect(body.sections).toHaveLength(1);
    expect(body.sections[0].title).toBe('Trending Audiobooks');

    const wok = body.sections[0].items.find(
      (b) => b.title === 'The Way of Kings'
    );
    expect(wok?.inLibrary).toBe(true);
    expect(wok?.libraryItemId).toBe('abs-wok-99');

    const dcc = body.sections[0].items.find(
      (b) => b.title === 'Dungeon Crawler Carl'
    );
    expect(dcc?.inLibrary).toBe(true);
    expect(dcc?.libraryItemId).toBe('abs-dcc-1');

    const phm = body.sections[0].items.find(
      (b) => b.title === 'Project Hail Mary'
    );
    expect(phm?.inLibrary).toBe(false);
    expect(phm?.libraryItemId).toBeNull();
  });

  it('allows an immediate retry when the Romance catalog times out', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Public catalog unavailable'));
    const config = makeTestConfig();
    const search = vi.fn()
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
      .mockResolvedValueOnce([{ asin: 'B012345678', title: 'Persuasion', authors: ['Jane Austen'] }]);
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: { searchLibrary: async () => [], getLibraryItems: async () => [] } as unknown as AbsClient,
      spokarr: { search } as unknown as SpokarrClient,
    });
    apps.push(app);
    const request = {
      url: '/api/browse/categories/romance',
      headers: { cookie: authCookie(config) },
    };
    expect((await app.inject(request)).statusCode).toBe(503);
    const retry = await app.inject(request);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().items.map((book: { title: string }) => book.title)).toEqual(['Persuasion']);
  });

  it('serves genre/category-filtered CatalogBook lists grouped, ranked, and annotated with inLibrary', async () => {
    const config = makeTestConfig();
    const searchMock = vi.fn().mockResolvedValue([
      {
        asin: 'B00STD1111',
        title: 'Elantris',
        authors: ['Brandon Sanderson'],
        narrators: ['Jack Garrett'],
        minutes: 1600,
        region: 'us',
      },
      {
        asin: 'B00GA22222',
        title: 'Elantris (Dramatized Adaptation)',
        authors: ['Brandon Sanderson'],
        narrators: ['GraphicAudio Cast'],
        publisher: 'GraphicAudio',
        minutes: 1300,
        region: 'us',
      },
      {
        asin: 'B00UNOWNED',
        title: 'The Name of the Wind',
        authors: ['Patrick Rothfuss'],
        narrators: ['Nick Podehl'],
        minutes: 1670,
        region: 'us',
      },
    ]);

    const spokarrStub = {
      search: searchMock,
    } as unknown as SpokarrClient;

    const absStub = {
      getLibraryItems: vi.fn().mockResolvedValue([]),
      searchLibrary: vi.fn().mockResolvedValue([
        {
          id: 'abs-elantris-7',
          media: {
            metadata: {
              title: 'Elantris',
              asin: 'B00GA22222',
              authorName: 'Brandon Sanderson',
            },
          },
        },
      ]),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
      spokarr: spokarrStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/browse/categories/fantasy',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    expect(searchMock).toHaveBeenCalledWith('', 250, { genre: 'fantasy', timeoutMs: 60_000 });

    const body = res.json() as {
      category: { id: string; label: string };
      items: {
        title: string;
        inLibrary: boolean;
        libraryItemId: string | null;
        defaultEdition: { isGraphicAudio: boolean };
        editions: { primaryAsin: string }[];
      }[];
    };

    expect(body.category.id).toBe('fantasy');
    expect(body.items).toHaveLength(2);

    const elantris = body.items.find((b) => b.title === 'Elantris');
    expect(elantris?.inLibrary).toBe(true);
    expect(elantris?.libraryItemId).toBe('abs-elantris-7');
    expect(elantris?.defaultEdition.isGraphicAudio).toBe(true);
    expect(elantris?.editions).toHaveLength(2);

    const notw = body.items.find((b) => b.title === 'The Name of the Wind');
    expect(notw?.inLibrary).toBe(false);
    expect(notw?.libraryItemId).toBeNull();
  });

  it('returns 404 for unknown browse category', async () => {
    const config = makeTestConfig();
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: {} as unknown as AbsClient,
      spokarr: {} as unknown as SpokarrClient,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/browse/categories/unknown-genre',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Category not found' });
  });

  it('paginates category results with offset/limit and hasMore/nextOffset', async () => {
    const config = makeTestConfig();
    const books = Array.from({ length: 30 }, (_, idx) => ({
      asin: `B00SCIFI${String(idx).padStart(2, '0')}`,
      title: `Sci-Fi Book ${idx + 1}`,
      authors: [`Author ${idx + 1}`],
      narrators: ['Narrator'],
      minutes: 600,
      region: 'us',
    }));

    const searchMock = vi.fn().mockResolvedValue(books);
    const spokarrStub = { search: searchMock } as unknown as SpokarrClient;
    const absStub = {
      getLibraryItems: vi.fn().mockResolvedValue([]),
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
      spokarr: spokarrStub,
    });
    apps.push(app);

    const page1 = await app.inject({
      method: 'GET',
      url: '/api/browse/categories/sci-fi?limit=24',
      headers: { cookie: authCookie(config) },
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json() as {
      items: { title: string }[];
      total: number;
      hasMore: boolean;
      nextOffset: number;
    };
    expect(body1.items).toHaveLength(24);
    expect(body1.total).toBe(30);
    expect(body1.hasMore).toBe(true);
    expect(body1.nextOffset).toBe(24);

    const page2 = await app.inject({
      method: 'GET',
      url: `/api/browse/categories/sci-fi?offset=${body1.nextOffset}&limit=24`,
      headers: { cookie: authCookie(config) },
    });
    expect(page2.statusCode).toBe(200);
    const body2 = page2.json() as {
      items: { title: string }[];
      total: number;
      hasMore: boolean;
      nextOffset: number;
    };
    expect(body2.items).toHaveLength(6);
    expect(body2.total).toBe(30);
    expect(body2.hasMore).toBe(false);
    expect(body2.nextOffset).toBe(30);
    expect(searchMock).toHaveBeenCalledTimes(1);
  });

  it('paginates /api/search results with offset/limit and hasMore/nextOffset', async () => {
    const config = makeTestConfig();
    const books = Array.from({ length: 5 }, (_, idx) => ({
      asin: `B00SEARCH${idx}`,
      title: `Dune Book ${idx + 1}`,
      authors: ['Frank Herbert'],
      narrators: ['Scott Brick'],
      minutes: 700,
      region: 'us',
    }));

    const searchMock = vi.fn().mockResolvedValue(books);
    const spokarrStub = { search: searchMock } as unknown as SpokarrClient;
    const absStub = {
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
      spokarr: spokarrStub,
    });
    apps.push(app);

    const page1 = await app.inject({
      method: 'GET',
      url: '/api/search?q=Dune&limit=3',
      headers: { cookie: authCookie(config) },
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json() as {
      items: { title: string }[];
      total: number;
      hasMore: boolean;
      nextOffset: number;
    };
    expect(body1.items).toHaveLength(3);
    expect(body1.total).toBe(5);
    expect(body1.hasMore).toBe(true);
    expect(body1.nextOffset).toBe(3);

    const page2 = await app.inject({
      method: 'GET',
      url: '/api/search?q=Dune&offset=3&limit=3',
      headers: { cookie: authCookie(config) },
    });
    expect(page2.statusCode).toBe(200);
    const body2 = page2.json() as {
      items: { title: string }[];
      total: number;
      hasMore: boolean;
      nextOffset: number;
    };
    expect(body2.items).toHaveLength(2);
    expect(body2.hasMore).toBe(false);
    expect(body2.nextOffset).toBe(5);
    expect(searchMock).toHaveBeenCalledTimes(1);
  });

  it('sorts browse category results across the full cached catalog by rating, length, release date, title, and inLibrary', async () => {
    const config = makeTestConfig();
    const books = [
      {
        asin: 'B001',
        title: 'Gamma Relay',
        authors: ['Author A'],
        minutes: 600,
        rating: 4.2,
        release: '2021-05-01',
        region: 'us',
      },
      {
        asin: 'B002',
        title: 'Alpha Station',
        authors: ['Author B'],
        minutes: 1800,
        rating: 4.9,
        release: '2025-11-10',
        region: 'us',
        status: { state: 'available', absId: 'abs-alpha' },
      },
      {
        asin: 'B003',
        title: 'Beta Colony',
        authors: ['Author C'],
        minutes: 300,
        rating: 4.6,
        release: '2023-02-15',
        region: 'us',
      },
      {
        asin: 'B004',
        title: 'Delta Void',
        authors: ['Author D'],
        minutes: null,
        rating: null,
        release: null,
        region: 'us',
      },
    ];

    const searchMock = vi.fn().mockResolvedValue(books);
    const spokarrStub = { search: searchMock } as unknown as SpokarrClient;
    const absStub = {
      getLibraryItems: vi.fn().mockResolvedValue([]),
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
      spokarr: spokarrStub,
    });
    apps.push(app);

    const getTitles = async (sortParam: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/browse/categories/sci-fi?sort=${sortParam}`,
        headers: { cookie: authCookie(config) },
      });
      expect(res.statusCode).toBe(200);
      return (res.json().items as { title: string }[]).map((b) => b.title);
    };

    expect(await getTitles('rating-desc')).toEqual([
      'Alpha Station',
      'Beta Colony',
      'Gamma Relay',
      'Delta Void',
    ]);
    expect(await getTitles('length-desc')).toEqual([
      'Alpha Station',
      'Gamma Relay',
      'Beta Colony',
      'Delta Void',
    ]);
    expect(await getTitles('length-asc')).toEqual([
      'Beta Colony',
      'Gamma Relay',
      'Alpha Station',
      'Delta Void',
    ]);
    expect(await getTitles('release-desc')).toEqual([
      'Alpha Station',
      'Beta Colony',
      'Gamma Relay',
      'Delta Void',
    ]);
    expect(await getTitles('title-asc')).toEqual([
      'Alpha Station',
      'Beta Colony',
      'Delta Void',
      'Gamma Relay',
    ]);
    expect(await getTitles('in-library')).toEqual([
      'Alpha Station',
      'Gamma Relay',
      'Beta Colony',
      'Delta Void',
    ]);
    // Served from categoryCache across all sort switches without refetching Spokarr
    expect(searchMock).toHaveBeenCalledTimes(1);
  });
});
