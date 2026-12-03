import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogBook, HomeFeed } from '@audiostream/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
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

describe('GET /api/home (app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests and returns continueListening + discoverRows without recentlyAdded', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        recentlyAdded: [
          {
            id: 'abs-wok',
            title: 'The Way of Kings',
            subtitle: null,
            authorName: 'Brandon Sanderson',
            narratorName: null,
            seriesName: null,
            duration: 1200,
            coverUrl: '/api/covers/recent-1',
            progress: null,
          },
        ],
      }),
      getMeProgress: vi.fn().mockResolvedValue(new Map()),
      searchLibrary: vi.fn().mockResolvedValue([]),
      getItem: vi.fn().mockResolvedValue(null),
    } as unknown as AbsClient;

    const spokarr = {
      discover: vi.fn().mockResolvedValue([
        {
          id: 'epic-fantasy',
          title: 'Epic Fantasy',
          items: [
            {
              asin: 'B003ZWFO7E',
              title: 'The Way of Kings',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'The Stormlight Archive', seq: '1' }],
              minutes: 2700,
              abridged: false,
              region: 'us',
              release: '2010-08-31',
              status: { state: 'available', absId: null },
            },
          ],
        },
      ]),
      search: vi.fn().mockResolvedValue([]),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs,
      spokarr,
    });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/home' });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).not.toHaveProperty('recentlyAdded');
    expect(body.continueListening).toEqual([]);
    expect(body.recommendationRows).toEqual([]);
    expect(body.discoverRows).toHaveLength(1);
    expect(body.discoverRows[0].title).toBe('Epic Fantasy');
    expect(body.discoverRows[0].items[0]).toMatchObject({
      title: 'The Way of Kings',
      inLibrary: true,
      libraryItemId: 'abs-wok',
    });
  });

  it('finds future releases for listened and bookmarked series by user and earliest release date', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-10T10:00:00Z'));
    const config = makeTestConfig();
    const progress = { libraryItemId: 'history-1', currentTime: 300, duration: 300, progress: 1, isFinished: true, lastUpdate: 1 };
    const abs = {
      getHomeShelves: async () => ({ continueListening: [], recentlyAdded: [] }),
      getMeProgress: async (token: string) => token === 'token-user-1' ? new Map([
        ['recent-1', { ...progress, libraryItemId: 'recent-1', lastUpdate: 4 }],
        ['recent-2', { ...progress, libraryItemId: 'recent-2', lastUpdate: 3 }],
        ['recent-3', { ...progress, libraryItemId: 'recent-3', lastUpdate: 2 }],
        ['history-1', progress],
      ]) : new Map(),
      getItem: async () => null,
      getItems: async () => [
        { id: 'history-1', media: { metadata: { series: [{ name: 'Listened Series', sequence: '1' }] } } },
      ],
      searchLibrary: async () => [],
    } as unknown as AbsClient;
    const release = (title: string, asin: string, seriesTitle: string, date?: string): SpokarrBook => ({
      title, asin, release: date, authors: ['Author'], series: [{ title: seriesTitle, seq: '3' }],
    });
    const spokarr = {
      discover: async () => [],
      search: async (query: string) => ({
        'Listened Series': [
          release('Listened sequel', 'B00SER0001', 'Listened Series', '2026-10-01'),
          release('Today', 'B00SER0002', 'Listened Series', '2026-07-10T21:00:00Z'),
          release('Past', 'B00SER0003', 'Listened Series', '2026-06-03'),
          release('Unknown', 'B00SER0004', 'Listened Series'),
          release('Wrong series', 'B00SER0005', 'Unrelated Series', '2026-08-01'),
          release('Classic (Dramatized Adaptation)', 'B00SER0006', 'Listened Series', '2026-08-21'),
          release('Classic', 'B00SER0007', 'Listened Series', '2020-01-01'),
          { ...release('Already owned', 'B00SER0008', 'Listened Series', '2026-09-01'),
            status: { state: 'available', absId: 'owned' } },
        ],
        'Bookmarked Series': [release('Bookmarked sequel', 'B00SER0009', 'Bookmarked Series', '2026-08-01')],
      }[query] ?? []),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);

    const headers = { cookie: authCookie(config) };
    const savedBook: CatalogBook = {
      id: 'author::saved', title: 'Saved', authors: ['Author'], subtitle: null,
      series: [{ title: 'Bookmarked Series', seq: '1' }], summary: null, coverUrl: null,
      inLibrary: false, libraryItemId: null, editions: [],
      defaultEdition: {
        primaryAsin: 'B00SER0010', asins: ['B00SER0010'], title: 'Saved', narrators: [],
        isGraphicAudio: false, isUnabridged: true, isUsaRegion: true, releaseDate: null,
        minutes: null, partCount: 1, coverUrl: null, libraryItemId: null,
      },
    };
    const saved = await app.inject({ method: 'POST', url: '/api/saved', headers, payload: { book: savedBook } });
    expect(saved.statusCode).toBe(200);

    const home = await app.inject({ method: 'GET', url: '/api/home', headers });
    const row = home.json<HomeFeed>().recommendationRows.find((entry) => entry.title === 'Upcoming in Your Series');
    expect(row?.items.map((book) => book.title)).toEqual(['Bookmarked sequel', 'Listened sequel']);

    const otherHome = await app.inject({ method: 'GET', url: '/api/home', headers: { cookie: authCookie(config, 'user-2') } });
    expect(otherHome.json<HomeFeed>().recommendationRows).toEqual([]);
  });

  it('derives series, author, and similar-title recommendation rows from listening history and marks ABS items inLibrary', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [
          {
            id: 'abs-mistborn-1',
            title: 'Mistborn: The Final Empire',
            subtitle: null,
            authorName: 'Brandon Sanderson',
            narratorName: 'Michael Kramer',
            seriesName: 'Mistborn #1',
            duration: 86400,
            coverUrl: '/api/covers/abs-mistborn-1',
            progress: {
              currentTime: 3600,
              duration: 86400,
              progress: 0.04,
              isFinished: false,
              lastUpdate: 1700000100,
            },
          },
        ],
        recentlyAdded: [],
      }),
      getMeProgress: vi.fn().mockResolvedValue(new Map()),
      getItem: vi.fn().mockResolvedValue(null),
      searchLibrary: vi.fn(async (_token: string, q: string) => {
        if (/Mistborn|Sanderson/i.test(q)) {
          return [
            {
              id: 'abs-mistborn-1',
              media: {
                metadata: {
                  title: 'Mistborn: The Final Empire',
                  authorName: 'Brandon Sanderson',
                },
              },
            },
            {
              id: 'abs-hero',
              media: {
                metadata: {
                  title: 'The Hero of Ages',
                  authorName: 'Brandon Sanderson',
                },
              },
            },
          ];
        }
        return [];
      }),
    } as unknown as AbsClient;

    const spokarr = {
      discover: vi.fn().mockResolvedValue([
        {
          id: 'top-picks',
          title: 'Top Picks',
          items: [
            {
              asin: 'B000000001',
              title: 'Dune',
              authors: ['Frank Herbert'],
              minutes: 1200,
              abridged: false,
              region: 'us',
            },
          ],
        },
      ]),
      search: vi.fn(async (q: string) => {
        if (q === 'Mistborn') {
          return [
            {
              asin: 'B002V0Q001',
              title: 'Mistborn: The Final Empire',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'Mistborn', seq: '1' }],
              minutes: 1440,
            },
            {
              asin: 'B002V0Q002',
              title: 'The Well of Ascension',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'Mistborn', seq: '2' }],
              minutes: 1500,
            },
            {
              asin: 'B002V0Q003',
              title: 'The Hero of Ages',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'Mistborn', seq: '3' }],
              minutes: 1560,
            },
          ];
        }
        if (q === 'Brandon Sanderson') {
          return [
            {
              asin: 'B002V0Q001',
              title: 'Mistborn: The Final Empire',
              authors: ['Brandon Sanderson'],
              minutes: 1440,
            },
            {
              asin: 'B003ZWFO7E',
              title: 'The Way of Kings',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'The Stormlight Archive', seq: '1' }],
              minutes: 2700,
            },
            {
              asin: 'B000ELANT1',
              title: 'Elantris',
              authors: ['Brandon Sanderson'],
              minutes: 1300,
            },
          ];
        }
        if (q === 'Mistborn: The Final Empire') {
          return [
            {
              asin: 'B002V0Q001',
              title: 'Mistborn: The Final Empire',
              authors: ['Brandon Sanderson'],
              minutes: 1440,
            },
            {
              asin: 'B00NAME001',
              title: 'The Name of the Wind',
              authors: ['Patrick Rothfuss'],
              series: [{ title: 'The Kingkiller Chronicle', seq: '1' }],
              minutes: 1680,
            },
          ];
        }
        return [];
      }),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs,
      spokarr,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.continueListening).toHaveLength(1);
    expect(body.continueListening[0].title).toBe('Mistborn: The Final Empire');

    const titles = body.recommendationRows.map((r: { title: string }) => r.title);
    expect(titles).toContain('Next in Mistborn');
    expect(titles).toContain('More by Brandon Sanderson');
    expect(titles).toContain('Because you listened to Mistborn: The Final Empire');

    const seriesRow = body.recommendationRows.find(
      (r: { title: string }) => r.title === 'Next in Mistborn'
    );
    expect(seriesRow.items.map((b: { title: string }) => b.title)).toEqual([
      'The Well of Ascension',
      'The Hero of Ages',
    ]);
    expect(seriesRow.items[0].inLibrary).toBe(false);
    expect(seriesRow.items[1].inLibrary).toBe(true);
    expect(seriesRow.items[1].libraryItemId).toBe('abs-hero');

    const authorRow = body.recommendationRows.find(
      (r: { title: string }) => r.title === 'More by Brandon Sanderson'
    );
    expect(authorRow.items.map((b: { title: string }) => b.title)).toContain(
      'The Way of Kings'
    );
    expect(authorRow.items.map((b: { title: string }) => b.title)).not.toContain(
      'Mistborn: The Final Empire'
    );

    const similarRow = body.recommendationRows.find(
      (r: { title: string }) =>
        r.title === 'Because you listened to Mistborn: The Final Empire'
    );
    expect(similarRow.items.map((b: { title: string }) => b.title)).toEqual([
      'The Name of the Wind',
    ]);
  });

  it('falls back to getMeProgress history when continueListening is empty and tolerates Spokarr errors', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        recentlyAdded: [],
      }),
      getMeProgress: vi.fn().mockResolvedValue(
        new Map([
          [
            'abs-dune',
            {
              libraryItemId: 'abs-dune',
              currentTime: 1200,
              duration: 1200,
              progress: 1,
              isFinished: true,
              lastUpdate: 1700000500,
            },
          ],
        ])
      ),
      getItem: vi.fn().mockResolvedValue({
        id: 'abs-dune',
        title: 'Dune',
        subtitle: null,
        authorName: 'Frank Herbert',
        narratorName: 'Scott Brick',
        seriesName: 'Dune #1',
        duration: 72000,
        coverUrl: '/api/covers/abs-dune',
        progress: {
          currentTime: 72000,
          duration: 72000,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000500,
        },
      }),
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;

    const spokarr = {
      discover: vi.fn().mockRejectedValue(new Error('Spokarr down')),
      search: vi.fn(async (q: string) => {
        if (q === 'Frank Herbert') {
          return [
            {
              asin: 'B00DUNE002',
              title: 'Dune Messiah',
              authors: ['Frank Herbert'],
              series: [{ title: 'Dune', seq: '2' }],
              minutes: 540,
            },
          ];
        }
        return [];
      }),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs,
      spokarr,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.continueListening).toEqual([]);
    expect(body.discoverRows).toEqual([]);
    expect(body.recommendationRows).toHaveLength(1);
    expect(body.recommendationRows[0].title).toBe('More by Frank Herbert');
    expect(body.recommendationRows[0].items[0].title).toBe('Dune Messiah');
  });
});
