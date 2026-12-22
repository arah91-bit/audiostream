import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
import type { CatalogBook } from '@audiostream/shared';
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests and opens Home without querying catalog discovery', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        progress: new Map(),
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
      discover: vi.fn().mockResolvedValue([]),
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
    expect(body).not.toHaveProperty('recommendationRows');
    expect(body.discoverRows).toEqual([]);
    expect(spokarr.discover).not.toHaveBeenCalled();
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

    const home = await app.inject({ method: 'GET', url: '/api/home/upcoming', headers });
    expect(home.json<{ items: CatalogBook[] }>().items.map((book) => book.title))
      .toEqual(['Bookmarked sequel', 'Listened sequel']);

    const otherHome = await app.inject({ method: 'GET', url: '/api/home/upcoming', headers: { cookie: authCookie(config, 'user-2') } });
    expect(otherHome.json().items).toEqual([]);
  });

  it('resumes the newest unfinished audiobook missing from the personalized shelf', async () => {
    const config = makeTestConfig();
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    const app = await buildApp({ config, abs });
    apps.push(app);
    const item = (id: string) => ({
      id, libraryId: id === 'elsewhere' ? 'lib-2' : 'lib-1', isMissing: id === 'missing',
      media: { duration: 3600, metadata: { title: id } },
    });
    const place = (libraryItemId: string, currentTime: number, lastUpdate: number) => ({
      libraryItemId, currentTime, lastUpdate, duration: 3600, progress: currentTime / 3600, isFinished: false,
    });
    vi.stubGlobal('fetch', async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname === '/api/libraries/lib-1/personalized') {
        return Response.json([{ id: 'continue-listening', entities: [item('old'), item('finished')] }]);
      }
      if (pathname === '/api/me') return Response.json({ mediaProgress: [
        place('old', 900, 100),
        place('new', 411, 200),
        place('elsewhere', 120, 300),
        place('missing', 120, 350),
        { ...place('podcast', 900, 375), episodeId: 'episode' },
        { ...place('hidden', 120, 400), hideFromContinueListening: true },
        { ...place('finished', 3600, 500), isFinished: true },
        place('reset', 0, 600),
      ] });
      return Response.json(item(pathname.split('/').pop()!));
    });

    const response = await app.inject({ url: '/api/home', headers: { cookie: authCookie(config) } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.json().continueListening).toMatchObject([
      { id: 'new', progress: { currentTime: 411, lastUpdate: 200 } },
      { id: 'old' },
    ]);
    expect(response.json().listeningHistory).toMatchObject([{ id: 'finished' }, { id: 'hidden' }]);
  });

  it('finds the last unfinished audiobook even when listening history is full', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, abs: new AbsClient(config.absUrl, config.absLibraryId) });
    apps.push(app);
    const completed = Array.from({ length: 15 }, (_, index) => ({
      libraryItemId: `finished-${index}`, currentTime: 900, lastUpdate: 200 + index, isFinished: true,
    }));
    vi.stubGlobal('fetch', async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname === '/api/libraries/lib-1/personalized') return Response.json([]);
      if (pathname === '/api/me') return Response.json({ mediaProgress: [
        ...completed, { libraryItemId: 'active', currentTime: 30, lastUpdate: 100, isFinished: false },
      ] });
      return Response.json({ id: pathname.split('/').pop() });
    });
    const response = await app.inject({ url: '/api/home', headers: { cookie: authCookie(config) } });
    expect(response.json().continueListening).toMatchObject([{ id: 'active' }]);
    expect(response.json().listeningHistory).toHaveLength(15);
  });

  it('orders Home by listening time across delayed uploads and newer Audiobookshelf rewinds', async () => {
    const config = makeTestConfig();
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    const app = await buildApp({ config, abs });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    let old = { libraryItemId: 'old', currentTime: 10, lastUpdate: 50, duration: 3600, isFinished: false };
    const recent = { ...old, libraryItemId: 'recent', currentTime: 100, lastUpdate: 200 };
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === '/api/me/progress/old') {
        if (init.method === 'PATCH') old = { ...old, currentTime: 900, lastUpdate: Date.now() };
        return Response.json(old);
      }
      if (pathname === '/api/me') return Response.json({ mediaProgress: [old, recent] });
      return Response.json([{ id: 'continue-listening', entities: [{ id: 'old' }, { id: 'recent' }] }]);
    });

    const upload = await app.inject({
      method: 'POST', url: '/api/items/old/progress', headers,
      payload: { currentTime: 900, duration: 3600, changedAt: 100 },
    });
    expect(upload.json().applied).toBe(true);
    const home = async () => (await app.inject({ url: '/api/home', headers })).json();
    expect((await home()).continueListening).toMatchObject([
      { id: 'recent', progress: { lastUpdate: 200 } },
      { id: 'old', progress: { lastUpdate: 100 } },
    ]);

    const otherListener = await app.inject({ url: '/api/home', headers: { cookie: authCookie(config, 'user-2') } });
    expect(otherListener.json().continueListening[0].id).toBe('old');

    old = { ...old, currentTime: 0, lastUpdate: old.lastUpdate + 1 };
    expect((await home()).continueListening[0]).toMatchObject({ id: 'old', progress: { currentTime: 0 } });
  });

  it('returns listening history without catalog searches when discovery is unavailable', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        progress: new Map([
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
        ]),
      }),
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
      search: vi.fn().mockResolvedValue([]),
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
    expect(body.listeningHistory).toMatchObject([{ id: 'abs-dune', title: 'Dune' }]);
    expect(body).not.toHaveProperty('recommendationRows');
    expect(spokarr.search).not.toHaveBeenCalled();
    expect(abs.searchLibrary).not.toHaveBeenCalled();
  });
});
