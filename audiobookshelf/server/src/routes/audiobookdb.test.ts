import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'lib-1',
  spokarrUrl: '',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

const cookie = `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token',
  user: { id: 'test-owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}`;
const query = '/api/search?q=Fixture%20Cup';

const work = {
  id: 'sample-book', title: 'Fixture Cup', releaseCount: 2,
  description: 'Excluded description', image: { url: 'https://example.com/not-retained.jpg' },
  people: [{ role: { name: 'Author' }, person: { name: 'Fixture Author' } }],
};
const release = {
  id: 'sample-rel1', title: 'Fixture Cup', duration: '13:51:20', language: { name: 'English' },
  releaseDate: '2024-02-06T00:00:00Z', disambiguation: 'Unabridged',
  people: [{ role: { name: 'Narrator' }, person: { name: 'Fixture Narrator' } }],
  external: [{ itemId: 'B0C6YM8Q3B', category: { title: 'Audible', url: 'https://www.audible.com' } }],
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
});

async function start(libraryItems: unknown[] = []) {
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async () => libraryItems,
    } as unknown as AbsClient,
    spokarr: { search: async () => [] } as unknown as SpokarrClient,
  });
  return app;
}

it('discovers and saves a credited recording found by title alone after the owner confirms permission', async () => {
  const upstream = vi.fn(async (input: string | URL, options?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(options?.headers);
    expect(headers.get('X-API-Key')).toBe('approved-fixture-key');
    expect(headers.get('User-Agent')).toMatch(/AudioStream\/[\d.]+.*operator@example\.com/);
    expect(url.origin).toBe('https://api.audiobookdb.org');
    if (url.pathname === '/api/search') {
      expect(JSON.parse(String(options?.body))).toMatchObject({ q: 'Fixture Cup', type: 'books' });
      return Response.json([work, { ...work, id: 'book-only', releaseCount: 0 }]);
    }
    expect(url.pathname).toBe('/api/books/sample-book');
    expect(url.searchParams.get('include')).toBe('releasesExternal');
    return Response.json({ id: work.id, title: work.title, releases: [
      release,
      { id: 'unverified1', title: 'Fixture Cup' },
      { ...release, id: 'sample-rel2', external: [], duration: '12:00:00',
        people: [{ role: { name: 'Narrator' }, person: { name: 'Second Narrator' } }] },
    ] });
  });
  vi.stubGlobal('fetch', upstream);
  const server = await start();
  const headers = { cookie };
  expect((await server.inject({ url: query, headers })).json().items).toEqual([]);
  const update = (payload: Record<string, string>) => server.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers, payload,
  });
  expect((await update({ audiobookDbAgreementConfirmed: 'true' })).statusCode).toBe(400);
  expect((await update({ audiobookDbApiKey: 'approved-fixture-key',
    audiobookDbContact: 'operator@example.com' })).statusCode).toBe(200);
  expect((await server.inject({ url: query, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();
  const approved = await update({ audiobookDbApiKey: 'approved-fixture-key', audiobookDbContact: 'operator@example.com',
    audiobookDbAgreementConfirmed: 'true' });
  expect(approved.statusCode).toBe(200);
  expect(approved.json().secretsConfigured.audiobookDbApiKey).toBe(true);
  expect(approved.body).not.toContain('approved-fixture-key');

  const search = await server.inject({ url: query, headers });
  expect(search.statusCode).toBe(200);
  const { items: [book] } = search.json();
  expect(search.json().total).toBe(1);
  expect(book).toMatchObject({
    title: 'Fixture Cup', authors: ['Fixture Author'], inLibrary: false,
    summary: null, coverUrl: null,
    editions: expect.arrayContaining([
      expect.objectContaining({
        id: 'audiobookdb::sample-rel1', primaryAsin: 'B0C6YM8Q3B', asins: ['B0C6YM8Q3B'],
        narrators: ['Fixture Narrator'], minutes: 831,
        sources: [{ provider: 'audiobookdb', workId: 'sample-book', recordingId: 'sample-rel1' }],
      }),
      expect.objectContaining({ id: 'audiobookdb::sample-rel2', narrators: ['Second Narrator'], asins: [] }),
    ]),
  });
  expect(book.editions).toHaveLength(2);

  const saved = await server.inject({ method: 'POST', url: '/api/saved', headers, payload: { book } });
  expect(saved.statusCode).toBe(200);
  expect((await server.inject({ url: '/api/saved', headers })).json().items[0].book).toEqual(book);
});

it('preserves AudiobookDB credit when a verified recording also exists in the library', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) =>
    new URL(input).pathname === '/api/search'
      ? Response.json([work])
      : Response.json({ id: work.id, title: work.title, releases: [release] })));
  const server = await start([{
    id: 'owned-fixture', media: { metadata: {
      title: 'Fixture Cup', authorName: 'Fixture Author', narrators: ['Fixture Narrator'],
      asin: 'B0C6YM8Q3B',
    } },
  }]);
  const headers = { cookie };
  await server.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers,
    payload: { audiobookDbApiKey: 'approved-fixture-key', audiobookDbContact: 'operator@example.com',
      audiobookDbAgreementConfirmed: 'true' },
  });

  const { items } = (await server.inject({ url: query, headers })).json();
  expect(items).toHaveLength(1);
  expect(items[0].editions).toHaveLength(1);
  expect(items[0].defaultEdition).toMatchObject({
    libraryItemId: 'owned-fixture',
    sources: [{ provider: 'audiobookdb', workId: 'sample-book', recordingId: 'sample-rel1' }],
  });
});

it('returns the library Play target while AudiobookDB is pending and keeps it through rate limiting', async () => {
  let resolveUpstream!: (response: Response) => void;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const upstream = vi.fn(() => {
    signalStarted();
    return new Promise<Response>((resolve) => { resolveUpstream = resolve; });
  });
  vi.stubGlobal('fetch', upstream);
  const server = await start([{
    id: 'owned-fixture', media: { metadata: { title: 'Fixture Cup', authorName: 'Fixture Author' } },
  }]);
  const headers = { cookie };
  const approved = await server.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers,
    payload: { audiobookDbApiKey: 'approved-fixture-key', audiobookDbContact: 'operator@example.com',
      audiobookDbAgreementConfirmed: 'true' },
  });
  expect(approved.statusCode).toBe(200);
  const combined = server.inject({ url: query, headers });
  try {
    await started;
    const preview = await server.inject({ url: `${query}&scope=library`, headers });
    expect(preview.json().items[0].defaultEdition.libraryItemId).toBe('owned-fixture');
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    resolveUpstream(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  }

  expect((await combined).json().items[0].defaultEdition.libraryItemId).toBe('owned-fixture');
  expect((await server.inject({ url: query, headers })).json().items[0].defaultEdition.libraryItemId)
    .toBe('owned-fixture');
  expect(upstream).toHaveBeenCalledTimes(1);
});
