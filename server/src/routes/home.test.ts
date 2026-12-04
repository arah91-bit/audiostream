import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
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
            id: 'recent-1',
            title: 'Should Not Appear',
            subtitle: null,
            authorName: 'Author',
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
              status: { state: 'available', absId: 'abs-wok' },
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
            genres: ['Epic Fantasy'],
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
              asin: 'B002PRE001',
              title: 'Mistborn Prequel',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'Mistborn', seq: '0.5' }],
              minutes: 680,
            },
            {
              asin: 'B002UNR001',
              title: 'Unrelated Search Hit',
              authors: ['Another Author'],
              series: [{ title: 'Another Series', seq: '9' }],
              minutes: 600,
            },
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
        if (q === '') {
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
    expect(spokarr.search).toHaveBeenCalledWith('', 20, { genre: 'Epic Fantasy' });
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
  it.each([true, false])('skips missing authors in history (known author: %s)', async (hasKnownAuthor) => {
    const config = makeTestConfig();
    const continueListening = [
      { id: 'unknown', title: 'Anonymous Book', authorName: 'Unknown Author' },
      ...(hasKnownAuthor ? [{ id: 'known', title: 'Dune', authorName: 'Frank Herbert' }] : []),
    ];
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({ continueListening, recentlyAdded: [] }),
      getMeProgress: vi.fn().mockResolvedValue(new Map()),
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;
    const spokarr = {
      discover: vi.fn().mockResolvedValue([]),
      search: vi.fn(async (query: string) => query === 'Frank Herbert'
        ? [{ asin: 'B00DUNE002', title: 'Dune Messiah', authors: ['Frank Herbert'] }]
        : []),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().continueListening).toEqual(continueListening);
    expect(response.json().recommendationRows.map((row: { title: string }) => row.title))
      .toEqual(hasKnownAuthor ? ['More by Frank Herbert'] : []);
    expect(spokarr.search).not.toHaveBeenCalledWith('Unknown Author', expect.anything());
    expect(abs.searchLibrary).not.toHaveBeenCalledWith(expect.anything(), 'Unknown Author');
  });

});
