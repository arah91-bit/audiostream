import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { BrowseFeed, BrowseCategoryResponse, SearchCatalogResponse } from '@audiostream/shared';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
import { SpokarrClient, type SpokarrBook, type SpokarrDiscoverRow } from '../clients/spokarr.js';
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
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('persists a listening baseline, carries fractions, and caps concurrent rotations', async () => {
    const config = makeTestConfig();
    let hours = 48;
    let prefix = 'Original';
    const abs = {
      getLibraryItems: async () => [{ id: 'seed', media: { metadata: { title: 'Old favorite', genres: ['History'] } } }],
      getListeningSeconds: async () => new Map([['seed', hours * 3600]]),
      getMeProgress: async () => new Map(),
    } as unknown as AbsClient;
    const spokarr = {
      discover: async () => [],
      search: async () => Array.from({ length: 60 }, (_, i) => ({
        asin: prefix + i, title: prefix + ' ' + i, genres: ['History'],
      })),
    } as unknown as SpokarrClient;
    const directory = mkdtempSync(join(tmpdir(), 'browse-'));
    const dbPath = join(directory, 'listener.sqlite');
    const db = openDatabase(dbPath);
    const visit = async (app: FastifyInstance, user = 'alice') => {
      const res = await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config, user) } });
      expect(res.statusCode).toBe(200);
      return res.json<BrowseFeed>().sections.flatMap(row => row.items.map(book => book.id));
    };
    const first = await buildApp({ config, db, abs, spokarr });
    first.addHook('onClose', async () => rmSync(directory, { recursive: true, force: true }));
    apps.push(first);
    const original = await visit(first);
    expect(original).toHaveLength(60);
    const second = await buildApp({ config, db: openDatabase(dbPath), abs, spokarr });
    apps.push(second);
    prefix = 'Next';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 30 * 24 * 3600 * 1000);
      expect(await visit(second)).toEqual(original);
    } finally {
      vi.useRealTimers();
    }
    hours += 1;
    expect(await visit(second)).toEqual(original);
    hours += 10;
    const [a, b] = await Promise.all([visit(first), visit(second)]);
    expect(a).toEqual(b);
    const survivors = a.filter(id => original.includes(id));
    expect(survivors).toHaveLength(55);
    expect(survivors).toEqual(original.filter(id => a.includes(id)));
    prefix = 'Third';
    hours += 1;
    const fractional = await visit(second);
    expect(fractional.filter(id => !a.includes(id))).toHaveLength(1);
    hours += 40;
    const capped = await visit(first);
    expect(capped.filter(id => !fractional.includes(id))).toHaveLength(12);
    expect(await visit(second)).toEqual(capped);
    expect((await visit(second, 'bob')).every(id => id.includes('third'))).toBe(true);
  });

  it('starts a fresh feed and listening baseline when the selected library changes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'browse-library-'));
    for (const library of ['first', 'second']) {
      const config = { ...makeTestConfig(), absLibraryId: library };
      const item = { id: library, media: { metadata: { title: library } } };
      const abs = { getLibraryItems: async () => [item], getListeningSeconds: async () => new Map(),
        getMeProgress: async () => new Map() } as unknown as AbsClient;
      const db = openDatabase(join(directory, 'listener.sqlite'));
      const app = await buildApp({ config, db, abs, spokarr: { discover: async () => [{ id: 'new', title: 'New',
        items: [{ asin: library, title: 'Pick ' + library }] }] } as unknown as SpokarrClient });
      if (library === 'first') app.addHook('onClose', async () => rmSync(directory, { recursive: true, force: true }));
      apps.push(app);
      const response = await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } });
      expect(response.json<BrowseFeed>().sections.flatMap(row => row.items.map(book => book.title))).toEqual(['Pick ' + library]);
    }
  });

  it('preserves sparse picks and earned credit through a failed provider refresh', async () => {
    const config = makeTestConfig();
    let hours = 4;
    const abs = {
      getLibraryItems: async () => [{ id: 'seed', media: { metadata: { title: 'Origin', genres: ['History'] } } }],
      getListeningSeconds: async () => new Map([['seed', hours * 3600]]),
      getMeProgress: async () => new Map(),
    } as unknown as AbsClient;
    const picks = (titles: string[]) => titles.map(title => ({ asin: title, title, genres: ['History'] }));
    const search = vi.fn().mockResolvedValue(picks(['First', 'Second', 'Third']));
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs,
      spokarr: { discover: async () => [], search } as unknown as SpokarrClient });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items.map(book => book.title));
    const original = await visit();
    hours += 8;
    search.mockRejectedValueOnce(new Error('rate limited'));
    expect(await visit()).toEqual(original);
    search.mockResolvedValue(picks(Array.from({ length: 72 }, (_, i) => 'New ' + i)));
    const retried = await visit();
    expect(retried).toHaveLength(60);
    expect(retried.filter(title => original.includes(title))).toEqual([]);
    expect(await visit()).toEqual(retried);
  });

  it('keeps older picks playable and eligible when they leave the discovery response', async () => {
    const config = makeTestConfig();
    const library = [{ id: 'old', media: { metadata: { title: 'Old', asin: 'Old' } } }];
    const progress = new Map<string, { currentTime: number }>();
    const abs = {
      getLibraryItems: async () => library,
      getListeningSeconds: async () => new Map(),
      getMeProgress: async () => progress,
    } as unknown as AbsClient;
    let titles = ['Old', 'Other'];
    const discover = vi.fn(async () => [{ id: 'popular', title: 'Popular', items: titles.map(title => ({ asin: title, title })) }]);
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr: { discover } as unknown as SpokarrClient });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items.map(book => [book.title, book.libraryItemId]));
    expect(await visit()).toEqual([['Old', 'old'], ['Other', null]]);
    titles = ['Fresh'];
    library.splice(0, 1, { id: 'other', media: { metadata: { title: 'Other', asin: 'Other' } } });
    expect(await visit()).toEqual([['Old', null], ['Other', 'other'], ['Fresh', null]]);
    progress.set('other', { currentTime: 32 });
    discover.mockRejectedValueOnce(new Error('upstream unavailable'));
    expect(await visit()).toEqual([['Old', null], ['Fresh', null]]);
    expect(await visit()).toEqual([['Old', null], ['Fresh', null]]);
  });

  it('keeps a retained catalog pick separate from a newly owned different series installment', async () => {
    const config = makeTestConfig();
    const local = { id: 'vol-one', media: { metadata: { title: 'Voyages', authorName: 'Ada',
      asin: 'VOL1', series: [{ name: 'Voyages', sequence: '1' }] } } };
    const abs = { getLibraryItems: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([local]),
      getListeningSeconds: async () => new Map(), getMeProgress: async () => new Map() } as unknown as AbsClient;
    const discover = vi.fn().mockResolvedValueOnce([{ id: 'new', title: 'New', items: [
      { title: 'Voyages', authors: ['Ada'], asin: 'VOL2', series: [{ title: 'Voyages', seq: '2' }] },
    ] }]).mockResolvedValue([{ id: 'new', title: 'New', items: [{ title: 'Unrelated', asin: 'U' }] }]);
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr: { discover } as unknown as SpokarrClient });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items).find(book => book.title === 'Voyages');
    expect((await visit())?.libraryItemId).toBeNull();
    expect((await visit())?.libraryItemId).toBeNull();
  });

  it('keeps a library-only recommendation in place when its catalog recording appears', async () => {
    const config = makeTestConfig();
    const library = [
      { id: 'seed', media: { metadata: { title: 'Seed', authorName: 'Ada' } } },
      { id: 'local', media: { metadata: { title: 'Voyages', authorName: 'Ada' } } },
    ];
    const abs = { getLibraryItems: async () => library, getListeningSeconds: async () => new Map([['seed', 2400]]),
      getMeProgress: async () => new Map() } as unknown as AbsClient;
    const search = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([
      { asin: 'C1', title: 'Voyages', authors: ['Ada'] }, { asin: 'C2', title: 'Expeditions', authors: ['Ada'] },
    ]);
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr: { search } as unknown as SpokarrClient });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items);
    expect((await visit()).map(book => book.id)).toEqual(['abs::local']);
    const refreshed = await visit();
    expect(refreshed.map(book => book.title)).toEqual(['Voyages', 'Expeditions']);
    expect(refreshed[0].editions.flatMap(edition => edition.asins)).toContain('C1');
    expect((await visit()).map(book => book.id)).toEqual(refreshed.map(book => book.id));
  });

  it('reopens Browse with grouped recommendations from a 1,500-work library', async () => {
    const config = makeTestConfig();
    const library = Array.from({ length: 1500 }, (_, index) => ({
      id: String(index), media: { metadata: { title: 'Field Notes ' + index, authorName: 'Ada' } },
    }));
    const abs = { getLibraryItems: async () => library, getListeningSeconds: async () => new Map([['0', 2400]]),
      getMeProgress: async () => new Map() } as unknown as AbsClient;
    const spokarr = { search: async () => [{ asin: 'REMOTE', title: 'Field Notes 1499: A Novel', authors: ['Ada'] }] } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items);
    const initial = await visit();
    expect(initial).toHaveLength(60);
    expect(initial[0]).toMatchObject({ libraryItemId: '1499' });
    expect(initial[0].editions.some(edition => edition.primaryAsin === 'REMOTE')).toBe(true);
    expect(await visit()).toEqual(initial);
  });

  it('introduces verified personal picks gradually and keeps their explanations current', async () => {
    const config = makeTestConfig();
    let genre = 'Fantasy';
    let hours = 0;
    const abs = {
      getLibraryItems: async () => [{ id: 'seed', media: { metadata: { title: 'Seed', genres: [genre] } } }],
      getListeningSeconds: async () => new Map([['seed', hours * 3600]]),
      getMeProgress: async () => new Map(),
    } as unknown as AbsClient;
    const spokarr = {
      discover: async () => [{ id: 'popular', title: 'Popular', items: ['One', 'Two'].map(title => ({ title, asin: title })) }],
      search: async () => [{ asin: genre, title: genre + ' book', genres: [genre] }],
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } })).json<BrowseFeed>();
    expect((await visit()).sections.map(row => row.kind)).toEqual(['discovery']);
    hours = 2;
    expect((await visit()).sections.map(row => row.kind)).toEqual(['discovery', 'personalized']);
    genre = 'History';
    const changed = await visit();
    expect(changed.sections.flatMap(row => row.items.map(book => book.title))).toContain('Fantasy book');
    expect(changed.sections.some(row => row.kind === 'personalized' && row.title.includes('Fantasy'))).toBe(false);
  });

  it('discards a delayed visit that finishes after newer playback and library evidence', async () => {
    const config = makeTestConfig();
    let hours = 2;
    const abs = {
      getLibraryItems: async () => [{ id: 'seed', media: { metadata: { title: 'Origin', genres: ['History'] } } }],
      getListeningSeconds: async () => new Map([['seed', hours * 3600]]),
      getMeProgress: async () => new Map(),
    } as unknown as AbsClient;
    const picks = (titles: string[]) => titles.map(title => ({ asin: title, title, genres: ['History'] }));
    const search = vi.fn().mockResolvedValue(picks(['One', 'Two', 'Three']));
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs,
      spokarr: { discover: async () => [], search } as unknown as SpokarrClient });
    apps.push(app);
    const visit = async () => (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } }))
      .json<BrowseFeed>().sections.flatMap(row => row.items.map(book => book.title));
    const original = await visit();
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    search.mockImplementationOnce(() => new Promise(resolve => {
      started();
      finish = () => resolve(picks(['Stale']));
    }));
    const delayed = visit();
    await pending;
    hours += 2;
    search.mockResolvedValue(picks(['Fresh']));
    const updated = await visit();
    expect(updated.filter(title => !original.includes(title))).toEqual(['Fresh']);
    finish();
    expect(await delayed).toEqual(updated);
    expect(await visit()).toEqual(updated);
  });

  it('explains fleet-battle recommendations from this listener’s sustained playback regardless of ownership', async () => {
    const config = makeTestConfig();
    const seed = { id: 'seed', media: { metadata: { title: 'Engaging the Enemy', genres: ['Fleet Battles'] } } };
    const fleet = { asin: 'FLEET', title: 'Victory at Dawn', authors: ['V. Dawn'], genres: ['Fleet Battles'] };
    const pursuit = { asin: 'PURSUIT', title: 'Last Pursuit', authors: ['R. Sky'], genres: ['Fleet Battles'] };
    const collision = { asin: 'LOVE', title: 'Engaging Hearts', authors: ['R. Love'], genres: ['Romance'] };
    let owned = fleet;
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/items')) return Response.json({ results: [seed,
        { id: 'owned', media: { metadata: { title: owned.title, authorName: owned.authors[0], asin: owned.asin } } },
      ], total: 2 });
      if (url.pathname === '/api/me') return Response.json({ mediaProgress: [
        { libraryItemId: 'seed', currentTime: 30000, isFinished: true },
      ] });
      if (url.pathname === '/api/me/listening-sessions') {
        const sustained = new Headers(init?.headers).get('authorization') === 'Bearer token-fleet';
        const session = { id: 'session', mediaType: 'book', libraryItemId: 'seed', timeListening: sustained ? 3600 : 120 };
        // Two overlapping device reports describe the same ten minutes.
        const overlap = { ...session, timeListening: 610, startedAt: 10000, updatedAt: 620000 };
        const reports = sustained ? [session] : [
          ...Array.from({ length: 10 }, () => session),
          overlap, { ...overlap, id: 'second-device' },
        ];
        return Response.json({ sessions: [...reports, { ...session, id: 'offline', timeListening: null }], numPages: 1 });
      }
      throw new Error(String(input));
    });
    try {
      const app = await buildApp({ config, db: openDatabase(':memory:'), abs,
        spokarr: { discover: async () => [{ id: 'general', title: 'Popular', items: [collision] }], search: async () => [fleet, collision, pursuit] } as unknown as SpokarrClient });
      apps.push(app);
      const browse = async (user: string) => (await app.inject({ url: '/api/browse',
        headers: { cookie: authCookie(config, user) } })).json<BrowseFeed>().sections.filter(row => row.kind === 'personalized');
      const establishedFeed = (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config, 'fleet') } })).json<BrowseFeed>();
      expect(establishedFeed.sections.flatMap(row => row.items.map(book => book.title))).not.toContain('Engaging Hearts');
      const first = await browse('fleet');
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        title: 'Explore Fleet Battles',
        reason: 'Because you listened to Engaging the Enemy',
      });
      expect(first[0].items.map(book => book.title).sort()).toEqual(['Last Pursuit', 'Victory at Dawn']);
      owned = pursuit;
      const second = await browse('fleet');
      expect(second[0].items.map(book => book.id)).toEqual(first[0].items.map(book => book.id));
      expect(second[0].items.find(book => book.inLibrary)?.title).toBe('Last Pursuit');
      expect(await browse('sampler')).toEqual([]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('represents recurring interests alongside a single long listen across sixty distinct picks', async () => {
    const config = makeTestConfig();
    const library = [
      { id: 'fleet', genre: 'Military Science Fiction', title: 'Engaging the Enemy', seconds: 180000 },
      { id: 'rose', genre: 'Romance', title: 'First Rose', seconds: 1800 },
      { id: 'bloom', genre: 'Romance', title: 'Second Bloom', seconds: 1800 },
      { id: 'current', genre: 'Romance', title: 'Currently Reading', seconds: 0 },
    ];
    const abs = {
      getLibraryItems: async () => library.map(({ id, genre, title }) => ({ id, media: { metadata: { title, asin: id, genres: [genre] } } })),
      getListeningSeconds: async () => new Map(library.map(book => [book.id, book.seconds])),
      getMeProgress: async () => new Map([['current', { currentTime: 120 }], ['rose', { isFinished: true }]]),
    } as unknown as AbsClient;
    const search = async (_query: string, _limit: number, { genre }: { genre: string }) => [
      ...library.filter(book => book.genre === genre).map(book => ({ asin: book.id, title: book.title, genres: [genre] })),
      ...Array.from({ length: 60 }, (_, i) => ({ asin: genre + i, title: genre + ' pick ' + i, genres: [genre] })),
    ];
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs,
      spokarr: { discover: async () => [], search } as unknown as SpokarrClient });
    apps.push(app);
    const feed = (await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } })).json<BrowseFeed>();
    expect(feed.categories.slice(0, 2).map(category => category.id)).toEqual(['romance', 'sci-fi']);
    const picks = feed.sections.filter(row => row.kind === 'personalized');
    expect(picks).toMatchObject([
      { title: 'Explore Romance', reason: 'Inspired by 2 books you’ve listened to' },
      { title: 'Explore Military Science Fiction', reason: 'Because you listened to Engaging the Enemy' },
    ]);
    expect(picks[0].items.length).toBeGreaterThanOrEqual(picks[1].items.length);
    const books = picks.flatMap(row => row.items);
    expect(new Set(books.map(book => book.id)).size).toBe(60);
    expect(books.some(book => library.some(seed => seed.title === book.title))).toBe(false);
  });

  it('marks the 501st Audiobookshelf item owned and opens its LibraryItem', async () => {
    const config = makeTestConfig();
    const target = {
      id: 'owned-501',
      media: { metadata: { title: 'The Distant Shore', authorName: 'Robin Miles', asin: 'B000000501' } },
    };
    const libraryItems = [
      ...Array.from({ length: 500 }, (_, i) => ({
        id: `other-${i}`,
        media: { metadata: { title: `Unrelated Book ${i}`, authorName: 'Other Author' } },
      })),
      target,
    ];
    const genreResults: SpokarrBook[] = [
      { asin: 'B000000501', title: 'The Distant Shore', authors: ['Robin Miles'] },
      ...Array.from({ length: 249 }, (_, i) => ({
        asin: `B${String(i).padStart(9, '0')}`,
        title: `Catalog Book ${i}`,
        authors: ['Other Author'],
      })),
    ];
    const upstreamCalls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      upstreamCalls.push(`${url.hostname}${url.pathname}${url.search}`);
      switch (url.pathname) {
        case '/api/auth/login':
          return new Response(null, { headers: { 'Set-Cookie': 'spokarr_session=fixture' } });
        case '/api/search':
          return Response.json(genreResults);
        case '/api/config':
          return Response.json({ region: 'us' });
        case '/1.0/catalog/products/B000000501':
          return Response.json({ product: { category_ladders: [{ ladder: [{ id: '18580607011', name: 'Fantasy' }] }] } });
        case '/1.0/catalog/products': {
          expect(url.host).toBe('api.audible.com');
          expect(url.searchParams.get('category_id')).toBe('18580607011');
          const page = Number(url.searchParams.get('page'));
          const books = page === 4 ? genreResults.slice(200) : page === 5
            ? [genreResults[249], { asin: 'NEXT000251', title: 'Beyond the Window' }] : [];
          return Response.json({ products: books.map(book => ({
            asin: book.asin, title: book.title, content_delivery_type: 'SinglePartBook', language: 'english',
          })) });
        }
        case '/api/libraries/lib-1/search':
          return Response.json({ book: [] });
        case '/api/libraries/lib-1/items': {
          const limit = Number(url.searchParams.get('limit'));
          const page = Number(url.searchParams.get('page'));
          return Response.json({
            results: libraryItems.slice(page * limit, (page + 1) * limit),
            total: libraryItems.length,
            limit,
            page,
          });
        }
        case '/api/items/owned-501':
          return Response.json(target);
        case '/api/me':
          return Response.json({ mediaProgress: [] });
        default:
          throw new Error(`Unexpected upstream request ${url}`);
      }
    });

    try {
      const app = await buildApp({
        config,
        db: openDatabase(':memory:'),
        abs: new AbsClient(config.absUrl, config.absLibraryId),
        spokarr: new SpokarrClient(config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass),
      });
      apps.push(app);
      const headers = { cookie: authCookie(config) };
      const url = '/api/browse/categories/fantasy';

      const coldStart = performance.now();
      const cold = await app.inject({ method: 'GET', url, headers });
      const coldMs = performance.now() - coldStart;
      expect(cold.statusCode).toBe(200);
      const [book] = cold.json<BrowseCategoryResponse>().items;
      expect(book).toMatchObject({ inLibrary: true, libraryItemId: 'owned-501' });
      expect(cold.json<BrowseCategoryResponse>().total).toBe(251);
      const coldCallCount = upstreamCalls.length;
      expect(upstreamCalls.splice(0).map(call => call.startsWith('api.audible.com') ? call.split('?')[0] : call).sort()).toEqual([
        'abs.test/api/libraries/lib-1/items?limit=500&page=0',
        'abs.test/api/libraries/lib-1/items?limit=500&page=1',
        'abs.test/api/libraries/lib-1/search?q=fantasy&limit=25',
        'api.audible.com/1.0/catalog/products',
        'api.audible.com/1.0/catalog/products',
        'api.audible.com/1.0/catalog/products/B000000501',
        'spokarr.test/api/auth/login',
        'spokarr.test/api/config',
        'spokarr.test/api/search?limit=250&genre=fantasy',
      ]);

      const cachedStart = performance.now();
      const cached = await app.inject({ method: 'GET', url, headers });
      const cachedMs = performance.now() - cachedStart;
      expect(cached.statusCode).toBe(200);
      expect(cached.json()).toEqual(cold.json());
      const titles = [];
      for (const offset of [0, 100, 200]) {
        const page = await app.inject({ url: url + '?limit=100&offset=' + offset, headers });
        titles.push(...page.json<BrowseCategoryResponse>().items.map(book => book.title));
      }
      expect(titles).toEqual([...genreResults.map(book => book.title), 'Beyond the Window']);
      expect(upstreamCalls).toEqual([]);

      const item = await app.inject({ method: 'GET', url: `/api/items/${book.libraryItemId}`, headers });
      expect(item.statusCode).toBe(200);
      expect(item.json()).toMatchObject({ item: { id: 'owned-501', title: 'The Distant Shore' } });
      expect(upstreamCalls.sort()).toEqual(['abs.test/api/items/owned-501?expanded=1', 'abs.test/api/me']);

      console.info(
        `251-genre / 501-library fixture: cold ${coldMs.toFixed(2)} ms (${coldCallCount} upstream calls), ` +
        `cached ${cachedMs.toFixed(2)} ms (0 upstream calls)`
      );
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps the listener library browsable while Spokarr is rate limited', async () => {
    const config = makeTestConfig();
    const rateLimited = vi.fn().mockRejectedValue(new Error('Spokarr API request failed (429)'));
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: {
        getLibraryItems: vi.fn().mockResolvedValue([
          { id: 'fantasy-book', media: { metadata: { title: 'Fantasy Book', genres: ['Fantasy'] } } },
          { id: 'history-book', media: { metadata: { title: 'History Book', genres: ['History'] } } },
        ]),
        searchLibrary: vi.fn().mockResolvedValue([]),
      } as unknown as AbsClient,
      spokarr: { discover: rateLimited, search: rateLimited } as unknown as SpokarrClient,
    });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const browse = await app.inject({ url: '/api/browse', headers });
    expect(browse.json().sections).toEqual([
      expect.objectContaining({
        title: 'Your library',
        items: expect.arrayContaining([
          expect.objectContaining({ libraryItemId: 'fantasy-book', inLibrary: true }),
          expect.objectContaining({ libraryItemId: 'history-book', inLibrary: true }),
        ]),
      }),
    ]);
    const category = await app.inject({ url: '/api/browse/categories/fantasy', headers });
    expect(category.json().items).toEqual([
      expect.objectContaining({ libraryItemId: 'fantasy-book', inLibrary: true }),
    ]);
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
    expect(dcc?.inLibrary).toBe(false);
    expect(dcc?.libraryItemId).toBeNull();

    const phm = body.sections[0].items.find(
      (b) => b.title === 'Project Hail Mary'
    );
    expect(phm?.inLibrary).toBe(false);
    expect(phm?.libraryItemId).toBeNull();
  });

  it('uses Search work boundaries, includes related library-only works and excludes playback on any Edition', async () => {
    const config = makeTestConfig();
    const catalog = [
      { asin: 'VOL1', title: 'Voyages', authors: ['Ada'], series: [{ title: 'Voyages', seq: '1' }] },
      { asin: 'VOL2', title: 'Voyages', authors: ['Ada'], series: [{ title: 'Voyages', seq: '2' }] },
      { asin: 'REMOTE', title: 'Distant', authors: ['Ada'], status: { state: 'available', absId: 'private' } },
      { asin: 'ALIAS1', title: 'Returning: A Novel', authors: ['Ada'] },
      { asin: 'ALIAS2', title: 'Returning', subtitle: 'A Novel', authors: ['Ada'] },
    ];
    const local = [
      { id: 'played', media: { metadata: { title: 'Voyages', authorName: 'Ada', asin: 'VOL1', series: [{ name: 'Voyages', sequence: '1' }] } } },
      { id: 'local', media: { metadata: { title: 'Library exclusive', authorName: 'Ada' } } },
      { id: 'copy-a', media: { metadata: { title: 'Returning', authorName: 'Ada', asin: 'ALIAS2' } } },
      { id: 'copy-z', media: { metadata: { title: 'Returning: A Novel', authorName: 'Ada', asin: 'ALIAS1' } } },
    ];
    const abs = { getLibraryItems: async () => local, getListeningSeconds: async () => new Map([['played', 3600]]),
      getMeProgress: async () => new Map([['copy-z', { currentTime: 30 }]]) } as unknown as AbsClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs,
      spokarr: { search: async () => catalog } as unknown as SpokarrClient });
    apps.push(app);
    const response = await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } });
    const { sections } = response.json<BrowseFeed>();
    expect(sections.map(({ title }) => title)).toEqual(['More in Voyages', 'More from Ada']);
    const picks = sections.flatMap(row => row.items);
    expect(picks.map(book => book.title).sort()).toEqual(['Distant', 'Library exclusive', 'Voyages']);
    expect(picks.find(book => book.title === 'Distant')).toMatchObject({ inLibrary: false, libraryItemId: null });
    expect(picks.find(book => book.title === 'Voyages')?.defaultEdition.primaryAsin).toBe('VOL2');
  });

  it('labels discovery and places a work on its first shelf with all Editions', async () => {
    const config = makeTestConfig();
    const first = { asin: 'B000000001', title: 'Elantris', authors: ['Brandon Sanderson'] };
    const second = { ...first, asin: 'B000000002', title: 'Elantris (Dramatized Adaptation)' };
    const other = { asin: 'B000000003', title: 'Other Work', authors: ['Another Author'] };
    const app = await buildApp({
      config, db: openDatabase(':memory:'),
      abs: { getLibraryItems: async () => [] } as unknown as AbsClient,
      spokarr: { discover: async () => [
        { id: 'new', title: 'New', items: [first] },
        { id: 'trending', title: 'Trending', items: [first, other, second] },
      ] } as unknown as SpokarrClient,
    });
    apps.push(app);
    const res = await app.inject({ url: '/api/browse', headers: { cookie: authCookie(config) } });
    expect(res.statusCode).toBe(200);
    const { sections } = res.json<BrowseFeed>();
    expect(sections.map(section => section.items.map(book => book.title))).toEqual([
      ['Elantris'], ['Other Work'],
    ]);
    expect(sections[0].items[0].editions.flatMap(edition => edition.asins).sort()).toEqual([
      first.asin, second.asin,
    ]);
    expect(sections).toEqual([expect.objectContaining({ kind: 'discovery' }), expect.objectContaining({ kind: 'discovery' })]);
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
    expect(searchMock).toHaveBeenCalledWith('', 250, { genre: 'fantasy', continueGenre: true });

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

  it('filters by the complete genre label from a CatalogBook detail sheet', async () => {
    const config = makeTestConfig();
    const genre = 'Space Opera & Adventure';
    const spokarr = {
      search: async (_query: string, _limit: number, options: { genre: string }) =>
        options.genre === genre
          ? [{ asin: 'B00STAR001', title: 'Starbound', genres: [genre] }]
          : [],
    } as unknown as SpokarrClient;
    const abs = {
      getLibraryItems: async () => [],
      searchLibrary: async () => [],
    } as unknown as AbsClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: `/api/browse/categories/${encodeURIComponent(`genre:${genre}`)}`,
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      category: { label: genre },
      items: [{ title: 'Starbound' }],
    });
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

  it('returns one search card for two owned editions and keeps unmatched LibraryItems', async () => {
    const config = makeTestConfig();
    const abs = {
      searchLibrary: vi.fn().mockResolvedValue([
        {
          id: 'abs-dune-unabridged',
          media: { metadata: { title: 'Dune', authorName: 'Frank Herbert', asin: 'DUNE000001' } },
        },
        {
          id: 'abs-dune-dramatized',
          media: {
            metadata: {
              title: 'Dune (Dramatized Adaptation)',
              authorName: 'Frank Herbert',
              asin: 'DUNE000002',
            },
          },
        },
        {
          id: 'abs-dune-messiah',
          media: { metadata: { title: 'Dune Messiah', authorName: 'Frank Herbert' } },
        },
      ]),
    } as unknown as AbsClient;
    const spokarr = {
      search: vi.fn().mockResolvedValue([
        { asin: 'DUNE000001', title: 'Dune', authors: ['Frank Herbert'] },
        {
          asin: 'DUNE000002',
          title: 'Dune (Dramatized Adaptation)',
          authors: ['Frank Herbert'],
        },
      ]),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);

    const preview = await app.inject({
      url: '/api/search?q=Dune&scope=library',
      headers: { cookie: authCookie(config) },
    });
    expect(preview.statusCode).toBe(200);

    const res = await app.inject({
      method: 'GET',
      url: '/api/search?q=Dune',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    const { items, total } = res.json<SearchCatalogResponse>();
    const playTargets = (books: SearchCatalogResponse['items']) =>
      books.map(({ id, libraryItemId, defaultEdition }) => [id, libraryItemId, defaultEdition.id]);
    expect(playTargets(items)).toEqual(playTargets(preview.json<SearchCatalogResponse>().items));
    expect(total).toBe(2);
    expect(items).toHaveLength(2);
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'frankherbert::dune',
        title: 'Dune',
        editions: [
          expect.objectContaining({ primaryAsin: 'DUNE000002', libraryItemId: 'abs-dune-dramatized' }),
          expect.objectContaining({ primaryAsin: 'DUNE000001', libraryItemId: 'abs-dune-unabridged' }),
        ],
      }),
      expect.objectContaining({
        id: 'abs::abs-dune-messiah',
        title: 'Dune Messiah',
        libraryItemId: 'abs-dune-messiah',
      }),
    ]));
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
