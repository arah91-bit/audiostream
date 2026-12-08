import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: 'http://abs.test',
  absLibraryId: 'library',
  spokarrUrl: '',
  spokarrAdminUser: '',
  spokarrAdminPass: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};
const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token',
  user: { id: 'owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}` };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  vi.unstubAllGlobals();
});

it('finds the real Audnexus edition by title alone and preserves that recording in Saved', async () => {
  const realEdition = {
    asin: 'B08G9PRS1K', region: 'us', title: 'Project Hail Mary', language: 'english',
    authors: [{ name: 'Andy Weir' }], narrators: [{ name: 'Ray Porter' }],
    formatType: 'unabridged', runtimeLengthMin: 970, releaseDate: '2021-05-04',
    publisherName: 'Audible Studios', image: 'https://images.example/project-hail-mary.jpg',
  };
  const upstream = vi.fn(async (input: URL) => {
    expect(input.origin + input.pathname).toBe('http://audnexus.test/metadata/books/search');
    expect(input.searchParams.get('q')).toBe('Project Hail Mary');
    expect(input.searchParams.get('region')).toBe('us');
    return Response.json([
      realEdition,
      { ...realEdition, asin: 'B000000002', narrators: [{ name: 'Second Performance' }] },
      { ...realEdition, asin: 'B000000003', runtimeLengthMin: 0 },
    ]);
  });
  vi.stubGlobal('fetch', upstream);
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async () => [],
    } as unknown as AbsClient,
  });
  const url = '/api/search?q=Project%20Hail%20Mary';
  expect((await app.inject({ url, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();

  const settings = await app.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers,
    payload: { audnexusEnabled: 'true', audnexusUrl: 'http://audnexus.test/metadata/' },
  });
  expect(settings.statusCode).toBe(200);
  expect((await app.inject({ url: `${url}&scope=library`, headers })).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();

  const result = await app.inject({ url, headers });
  expect(result.statusCode).toBe(200);
  const { items } = result.json();
  expect(items).toHaveLength(1);
  const [book] = items;
  expect(book).toMatchObject({ title: 'Project Hail Mary', authors: ['Andy Weir'], inLibrary: false });
  expect(book.editions).toHaveLength(2);
  const selected = book.editions.find((edition: { primaryAsin: string }) => edition.primaryAsin === 'B08G9PRS1K');
  expect(selected).toMatchObject({
    id: 'audnexus::us::B08G9PRS1K', asins: ['B08G9PRS1K'], narrators: ['Ray Porter'],
    isUnabridged: true, minutes: 970, releaseDate: '2021-05-04', publisher: 'Audible Studios',
    sources: [{ provider: 'audnexus', recordingId: 'us::B08G9PRS1K' }],
  });
  expect(book.editions).toContainEqual(expect.objectContaining({ narrators: ['Second Performance'] }));
  expect(upstream).toHaveBeenCalledTimes(1);

  const saved = await app.inject({
    method: 'POST', url: '/api/saved', headers, payload: { book: { ...book, defaultEdition: selected } },
  });
  expect(saved.statusCode).toBe(200);
  expect((await app.inject({ url: '/api/saved', headers })).json().items[0].book.defaultEdition).toEqual(selected);
});

it('keeps library search available when Audnexus returns an upstream error', async () => {
  const upstream = vi.fn(async () => new Response(null, { status: 500 }));
  vi.stubGlobal('fetch', upstream);
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true,
      searchLibrary: async () => [{
        id: 'local-recording',
        media: { metadata: { title: 'The Martian', authorName: 'Andy Weir' }, duration: 3600 },
      }],
    } as unknown as AbsClient,
  });
  const settings = await app.inject({
    method: 'PATCH', url: '/api/owner/configuration', headers, payload: { audnexusEnabled: 'true' },
  });
  expect(settings.statusCode).toBe(200);
  const search = await app.inject({ url: '/api/search?q=The%20Martian', headers });
  expect(search.statusCode).toBe(200);
  expect(search.json().items).toEqual([expect.objectContaining({
    title: 'The Martian', libraryItemId: 'local-recording',
  })]);
  expect(upstream).toHaveBeenCalledOnce();
});
