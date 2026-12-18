import { afterEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import type { SearchCatalogResponse } from '@audiostream/shared';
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

  it('retries the catalog after a transient search error on the same query', async () => {
    const config = makeTestConfig();
    const search = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue([
      {asin:'B000000001',title:'Recovered book',authors:['Author']},
    ]);
    const app = await buildApp({config, db:openDatabase(':memory:'),
      abs:{searchLibrary:async () => []} as unknown as AbsClient, spokarr:{search} as unknown as SpokarrClient});
    apps.push(app);
    const request = () => app.inject({url:'/api/search?q=Recovered', headers:{cookie:authCookie(config)}});
    expect((await request()).json().items).toHaveLength(0);
    expect((await request()).json().items).toHaveLength(1);
  });

  it('groups catalog title and author variants while keeping uncertain performances selectable', async () => {
    const config = makeTestConfig();
    const abs = {
      searchLibrary: vi.fn(async () => [{
        id: 'abs-river',
        media: { metadata: {
          title: 'The River’s Edge: A Memoir',
          authors: [{ name: 'Author, Jane M.' }],
          narrators: ['Alex Read'],
        } },
      }]),
    } as unknown as AbsClient;
    const spokarr = {
      search: vi.fn(async () => [{
        asin: 'B000RIVER1',
        title: "The River's Edge",
        subtitle: 'A Memoir',
        authors: ['Jane M Author'],
        narrators: ['Pat Reader'],
      }]),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);
    const response = await app.inject({
      url: '/api/search?q=River',
      headers: { cookie: authCookie(config) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual([expect.objectContaining({
      id: 'abs::abs-river',
      libraryItemId: 'abs-river',
      defaultEdition: expect.objectContaining({ libraryItemId: 'abs-river', narrators: ['Alex Read'] }),
      editions: expect.arrayContaining([
        expect.objectContaining({ libraryItemId: 'abs-river', narrators: ['Alex Read'] }),
        expect.objectContaining({ libraryItemId: null, narrators: ['Pat Reader'] }),
      ]),
    })]);
  });

  it('keeps languages, volumes, and omnibus collections on separate search cards', async () => {
    const config = makeTestConfig();
    const abs = {
      searchLibrary: vi.fn(async () => [{
        id: 'abs-river',
        media: { metadata: {
          title: 'The River’s Edge', authorName: 'Jane Author', language: 'English',
        } },
      }]),
    } as unknown as AbsClient;
    const common = { title: "The River's Edge", authors: ['Jane Author'] };
    const spokarr = {
      search: vi.fn(async () => [
        { ...common, asin: 'B000RIVER1', language: 'en-US' },
        { ...common, asin: 'B000RIVER2', language: 'Spanish' },
        { ...common, asin: 'B000RIVER3', language: 'English', subtitle: 'Volume 2' },
        { ...common, asin: 'B000RIVER4', language: 'English', subtitle: 'Omnibus' },
      ]),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);
    const response = await app.inject({
      url: '/api/search?q=River',
      headers: { cookie: authCookie(config) },
    });

    expect(response.statusCode).toBe(200);
    const { items } = response.json<SearchCatalogResponse>();
    expect(items.map((book) => book.editions.flatMap((edition) => edition.asins)))
      .toEqual(expect.arrayContaining([
        ['B000RIVER1'], ['B000RIVER2'], ['B000RIVER3'], ['B000RIVER4'],
      ]));
    expect(items).toHaveLength(4);
    expect(new Set(items.map((book) => book.id)).size).toBe(4);
    expect(items.find((book) => book.inLibrary)?.editions.flatMap((edition) => edition.asins))
      .toEqual(['B000RIVER1']);
  });

  it('returns the library Play target before a remote catalog responds and preserves it afterward', async () => {
    const config = makeTestConfig();
    const abs = {
      searchLibrary: vi.fn(async () => [{
        id: 'abs-river',
        media: { metadata: { title: 'River', authorName: 'Jane Author' } },
      }]),
    } as unknown as AbsClient;
    let finishCatalog!: (books: SpokarrBook[]) => void;
    const catalog = new Promise<SpokarrBook[]>((resolve) => { finishCatalog = resolve; });
    const spokarr = { search: vi.fn(() => catalog) } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);

    const headers = { cookie: authCookie(config) };
    const combined = app.inject({ url: '/api/search?q=River', headers });
    const request = app.inject({ url: '/api/search?q=River&scope=library', headers });
    let preview;
    try {
      preview = await Promise.race([
        request,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
    } finally {
      finishCatalog([{ asin: 'B000RIVER1', title: 'River (Dramatized Adaptation)', authors: ['Jane Author'] }]);
    }

    const full = await combined;
    expect(preview?.statusCode).toBe(200);
    const expectedTarget = {
      id: 'abs::abs-river',
      libraryItemId: 'abs-river',
      defaultEdition: { id: 'edition::abs::abs-river', libraryItemId: 'abs-river' },
    };
    expect(preview?.json<SearchCatalogResponse>().items).toEqual([expect.objectContaining({
      ...expectedTarget,
      defaultEdition: expect.objectContaining(expectedTarget.defaultEdition),
    })]);
    expect(full.json<SearchCatalogResponse>().items).toEqual([expect.objectContaining({
      ...expectedTarget,
      defaultEdition: expect.objectContaining(expectedTarget.defaultEdition),
      editions: expect.arrayContaining([expect.objectContaining({ primaryAsin: 'B000RIVER1', libraryItemId: null })]),
    })]);
  });

  it('keeps a catalog edition separate when its narrator contradicts the library metadata', async () => {
    const config = makeTestConfig();
    const abs = {
      searchLibrary: vi.fn(async () => [{
        id: 'abs-river',
        media: { metadata: {
          title: 'River', authorName: 'Jane Author', asin: 'B000RIVER1', narrators: ['Alex Read'],
        } },
      }]),
    } as unknown as AbsClient;
    const spokarr = {
      search: vi.fn(async () => [{
        asin: 'B000RIVER1', title: 'River', authors: ['Jane Author'], narrators: ['Pat Reader'],
        status: { state: 'available', absId: 'abs-river' },
      }]),
    } as unknown as SpokarrClient;
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs, spokarr });
    apps.push(app);
    const response = await app.inject({
      url: '/api/search?q=River',
      headers: { cookie: authCookie(config) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual([expect.objectContaining({
      editions: [
        expect.objectContaining({ libraryItemId: 'abs-river', narrators: ['Alex Read'] }),
        expect.objectContaining({ libraryItemId: null, narrators: ['Pat Reader'] }),
      ],
    })]);
  });

  it('GET /api/authors/:name requires auth and aggregates owned + unowned books with inLibrary and completion status', async () => {
    const catalog = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({products: []}));
    onTestFinished(() => catalog.mockRestore());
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

  it('combines configured series catalogs and switches to a single provider', async () => {
    const config = makeTestConfig();
    const title = 'Example Cycle';
    const publicCatalog = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.hostname === 'audnexus.test') return Response.json([{
        asin: 'B000000002', title: 'Second adventure', authors: [{name:'An Author'}],
        narrators: [{name:'A Reader'}], region:'us', runtimeLengthMin:100,
        seriesPrimary:{name:title,position:'2'},
      }]);
      throw new Error('Unselected catalog was requested');
    });
    onTestFinished(() => publicCatalog.mockRestore());
    const search = vi.fn(async () => [{asin:'B000000001',title:'First adventure',
      authors:['An Author'],series:[{title,seq:'1'}]},
      {asin:'B000000002',title:'The Second adventure',authors:['An Author'],series:[{title,seq:'2'}]}]);
    const app = await buildApp({config, db:openDatabase(':memory:'),
      abs:{sessionIsAdmin:async () => true} as unknown as AbsClient,
      spokarr:{search} as unknown as SpokarrClient});
    apps.push(app);
    const headers = {cookie: SESSION_COOKIE_NAME + '=' + sealSession({
      absToken:'owner-token', user:{id:'owner',username:'owner',type:'admin'},
    }, config.sessionSecret)};
    const set = (payload:Record<string,string>) => app.inject({method:'PATCH',url:'/api/owner/configuration',headers,payload});
    const read = async () => (await app.inject({url:'/api/series/Example%20Cycle',headers})).json().items;
    expect((await set({seriesMetadataSources:'spokarr,audnexus',audnexusEnabled:'true',audnexusUrl:'http://audnexus.test'})).statusCode).toBe(200);
    expect((await read()).map((b: {title:string}) => b.title)).toEqual(['First adventure','The Second adventure']);
    expect((await set({seriesMetadataSources:'audnexus'})).statusCode).toBe(200);
    expect((await read()).map((b: {title:string}) => b.title)).toEqual(['Second adventure']);
    expect(search).toHaveBeenCalledTimes(1);
    expect(publicCatalog.mock.calls.every(([url]) => new URL(String(url)).hostname === 'audnexus.test')).toBe(true);
  });

  it('loads the numbered series members when Spokarr is unavailable and the library is empty', async () => {
    const config = makeTestConfig();
    const series = 'The Primal Hunter';
    const links = ['16', '2', '1'].map(sequence => ({
      asin: 'B' + sequence.padStart(9, '0'), sequence, relationship_type: 'series', relationship_to_product: 'child',
    }));
    const fetchCatalog = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.searchParams.has('keywords')) return Response.json({ products: [
        { series: [{ title: series, asin: 'B09MZKWFTB' }] },
      ] });
      if (url.pathname.endsWith('/B09MZKWFTB')) return Response.json({ product: { relationships: links } });
      if (!url.searchParams.has('asins')) throw new Error('Unexpected catalog call');
      return Response.json({ products: links.map(link => ({ asin: link.asin, title: series + ' ' + link.sequence,
        content_delivery_type: 'MultiPartBook', authors: [{name: 'Zogarth'}] })) });
    });
    try {
      const app = await buildApp({ config, db: openDatabase(':memory:'),
        abs: {searchLibrary: async () => [], getMeProgress: async () => new Map()} as unknown as AbsClient,
        spokarr: { search: async () => { throw new Error('Upstream unavailable'); } } as unknown as SpokarrClient });
      apps.push(app);
      const res = await app.inject({ url: '/api/series/The%20Primal%20Hunter', headers: { cookie: authCookie(config) } });
      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((book: {series: {seq:string}[]}) => book.series[0].seq)).toEqual(['1', '2', '16']);
    } finally { fetchCatalog.mockRestore(); }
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
    const publicCatalog = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ products: [] }));
    onTestFinished(() => publicCatalog.mockRestore());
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

  it('GET /api/items/:itemId includes chapters and tracks from Audiobookshelf expanded item metadata', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const abs = new AbsClient(config.absUrl, config.absLibraryId);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'http://abs.test/api/items/item-77?expanded=1') {
        return new Response(
          JSON.stringify({
            id: 'item-77',
            media: {
              duration: 3600,
              metadata: {
                title: 'Fourth Wing',
                authorName: 'Rebecca Yarros',
              },
              chapters: [
                { id: 0, start: 0, end: 1800, title: 'Part 1: Chapter 1' },
                { id: 1, start: 1800, end: 3600, title: 'Part 2: Chapter 2' },
              ],
              tracks: [
                {
                  index: 0,
                  ino: 'ino-p1',
                  startOffset: 0,
                  duration: 1800,
                  mimeType: 'audio/mp4',
                },
                {
                  index: 1,
                  ino: 'ino-p2',
                  startOffset: 1800,
                  duration: 1800,
                  mimeType: 'audio/mp4',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url === 'http://abs.test/api/me/progress') {
        return new Response(JSON.stringify({ libraryItemsInProgress: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const app = await buildApp({ config, db, abs });
      apps.push(app);

      const res = await app.inject({
        method: 'GET',
        url: '/api/items/item-77',
        headers: { cookie: authCookie(config) },
      });

      expect(res.statusCode).toBe(200);
      const { item } = res.json();
      expect(item.chapters).toEqual([
        { id: 0, start: 0, end: 1800, title: 'Part 1: Chapter 1' },
        { id: 1, start: 1800, end: 3600, title: 'Part 2: Chapter 2' },
      ]);
      expect(item.tracks).toHaveLength(2);
      expect(item.tracks[1]).toMatchObject({
        index: 1,
        ino: 'ino-p2',
        startOffset: 1800,
        duration: 1800,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('GET /api/series/:title uses natural numeric ordering for Book 2 before Book 10 across sequences and titles', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const abs = {
      searchLibrary: vi.fn(async () => []),
      getMeProgress: vi.fn(async () => new Map()),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B010',
        title: 'Dresden Files Book 10',
        authors: ['Jim Butcher'],
        series: [{ title: 'Dresden Files', seq: '10' }],
      },
      {
        asin: 'B002',
        title: 'Dresden Files Book 2',
        authors: ['Jim Butcher'],
        series: [{ title: 'Dresden Files', seq: '2' }],
      },
      {
        asin: 'B010U',
        title: 'Side Story Book 10',
        authors: ['Jim Butcher'],
        series: [{ title: 'Dresden Files', seq: null }],
      },
      {
        asin: 'B002U',
        title: 'Side Story Book 2',
        authors: ['Jim Butcher'],
        series: [{ title: 'Dresden Files', seq: null }],
      },
    ];

    const spokarr = {
      search: vi.fn(async () => spokarrBooks),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/series/Dresden%20Files',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((b: { title: string }) => b.title)).toEqual([
      'Dresden Files Book 2',
      'Dresden Files Book 10',
      'Side Story Book 2',
      'Side Story Book 10',
    ]);
  });
});
