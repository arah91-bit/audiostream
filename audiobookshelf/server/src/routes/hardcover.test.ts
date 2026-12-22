import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'lib-1',
  spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '', pushbulletApiKey: '',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  dbPath: ':memory:',
};
const headers = { cookie: `${SESSION_COOKIE_NAME}=${sealSession({
  absToken: 'listener-token',
  user: { id: 'test-owner', username: 'alice', type: 'admin' },
}, config.sessionSecret)}` };

const firstEdition = {
  id: 31878554, title: 'Project Hail Mary', reading_format_id: 2,
  edition_format: 'Audible', asin: 'B08G9PRS1K', audio_seconds: 58253,
  language: { code2: 'en', language: 'English' },
  contributions: [
    { contribution: 'Author', author: { name: 'Andy Weir' } },
    { contribution: 'Narrator', author: { name: 'Ray Porter' } },
  ],
};
const germanEdition = {
  ...firstEdition, id: 33513324, title: 'Der Astronaut', asin: null,
  edition_format: 'Audiobook', audio_seconds: 55800,
  language: { code2: 'de', language: 'German' },
  contributions: [{ contribution: 'Narrator', author: { name: 'Richard Barenberg' } }],
};
const printEdition = {
  ...firstEdition, id: 1, reading_format_id: 1, edition_format: 'Paperback',
  asin: null, audio_seconds: null,
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
});

const startPlayback = vi.fn(async (_token: string, libraryItemId: string) => ({
  sessionId: 'owned-session', libraryItemId, tracks: [],
}));

async function start(libraryItems: unknown[] = []) {
  app = await buildApp({
    config,
    abs: {
      sessionIsAdmin: async () => true, searchLibrary: async () => libraryItems, startPlayback,
    } as unknown as AbsClient,
    spokarr: { search: async () => [] } as unknown as SpokarrClient,
  });
  return app;
}

const enabled = { hardcoverEnabled: 'true', hardcoverToken: 'fixture-token' };
const patch = (server: FastifyInstance, payload: Record<string, string>) =>
  server.inject({ method: 'PATCH', url: '/api/owner/configuration', headers, payload });
const search = (server: FastifyInstance, title: string) =>
  server.inject({ url: `/api/search?q=${encodeURIComponent(title)}`, headers });
const audioTitle = 'Project Hail Mary';
const printTitle = 'Algebraic Geometry';

it('discovers audio editions by title with Hardcover alone and excludes a print-only control', async () => {
  const upstream = vi.fn(async (input: string | URL, options?: RequestInit) => {
    expect(new URL(input).href).toBe('https://api.hardcover.app/v1/graphql');
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-token');
    const { query, variables } = JSON.parse(String(options?.body));
    if (query.includes('search(')) {
      const audio = variables.title === audioTitle;
      return Response.json({ data: { search: { results: { hits: [{ document: {
        id: audio ? '427578' : '632755', title: audio ? audioTitle : printTitle,
        author_names: [audio ? 'Andy Weir' : 'Robin Hartshorne'],
      } }] } } } });
    }
    expect(query).toContain('reading_format_id: {_eq: 2}');
    if (variables.id0 === 427578) return Response.json({ data: { work0: {
      id: 427578, title: audioTitle, editions: [
        firstEdition,
        { ...firstEdition, id: 31747202, edition_format: 'Audiobook', asin: null,
          contributions: [{ contribution: 'Narrator', author: { name: 'Different reader' } }] },
        germanEdition,
        printEdition,
        { ...printEdition, id: 2, reading_format_id: 2, edition_format: null },
      ],
    } } });
    return Response.json({ data: { work0: { id: 632755, title: printTitle, editions: [printEdition] } } });
  });
  vi.stubGlobal('fetch', upstream);
  const server = await start();
  expect((await search(server, audioTitle)).json().items).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();
  expect((await patch(server, { hardcoverEnabled: 'true' })).statusCode).toBe(400);
  const response = await patch(server, enabled);
  expect(response.statusCode).toBe(200);
  expect(response.json().secretsConfigured.hardcoverToken).toBe(true);
  expect(response.body).not.toContain('fixture-token');

  const { items } = (await search(server, audioTitle)).json();
  expect(items).toHaveLength(2);
  const editions = items.flatMap((book: { editions: unknown[] }) => book.editions);
  expect(editions).toHaveLength(3);
  expect(editions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'hardcover::31878554', asins: ['B08G9PRS1K'], minutes: 971,
      language: 'en', narrators: ['Ray Porter'],
      sources: [{ provider: 'hardcover', workId: '427578', recordingId: '31878554' }] }),
    expect.objectContaining({ id: 'hardcover::31747202', asins: [], language: 'en', narrators: ['Different reader'] }),
    expect.objectContaining({ id: 'hardcover::33513324', asins: [], language: 'de', narrators: ['Richard Barenberg'] }),
  ]));
  expect((await search(server, printTitle)).json().items).toEqual([]);
  const repeated = await search(server, audioTitle);
  expect(repeated.json().items).toEqual(items);
  expect(upstream).toHaveBeenCalledTimes(4);
  const saved = await server.inject({ method: 'POST', url: '/api/saved', headers, payload: { book: items[0] } });
  expect(saved.statusCode).toBe(200);
  expect((await server.inject({ url: '/api/saved', headers })).json().items[0].book).toEqual(items[0]);
  const source = { provider: 'hardcover', workId: '427578', recordingId: '33513324' };
  const play = await server.inject({ method: 'POST', url: '/api/jobs/grab', headers,
    payload: { source, title: 'Der Astronaut', book: { id: items[0].id, title: audioTitle }, asins: [] } });
  expect(play.statusCode).toBe(200);
  expect(play.json().job.source).toEqual(source);
  expect(play.json().job.message).not.toContain('could not be verified');
  expect((await patch(server, { hardcoverEnabled: 'false' })).statusCode).toBe(200);
  expect((await search(server, audioTitle)).json().items).toEqual([]);
  expect(upstream).toHaveBeenCalledTimes(4);
});

it('keeps the owned recording playable while Hardcover coalesces searches and honors Retry-After', async () => {
  let respond!: (response: Response) => void;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const upstream = vi.fn(() => {
    signalStarted();
    return new Promise<Response>((resolve) => { respond = resolve; });
  });
  vi.stubGlobal('fetch', upstream);
  const server = await start([{
    id: 'owned-edition', media: { metadata: {
      title: audioTitle, authorName: 'Andy Weir', narrators: ['Ray Porter'], language: 'English',
    } },
  }]);
  expect((await patch(server, enabled)).statusCode).toBe(200);

  const combined = search(server, audioTitle);
  await started;
  const duplicate = search(server, audioTitle);
  try {
    const preview = await server.inject({ url: '/api/search?q=Project%20Hail%20Mary&scope=library', headers });
    expect(preview.json().items[0].defaultEdition.libraryItemId).toBe('owned-edition');
    const playback = await server.inject({ method: 'POST', url: '/api/player/owned-edition/play', headers });
    expect(playback.json().session).toMatchObject({ sessionId: 'owned-session', libraryItemId: 'owned-edition' });
    expect(startPlayback).toHaveBeenCalledWith('listener-token', 'owned-edition', undefined);
  } finally {
    respond(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  }
  for (const result of [await combined, await duplicate, await search(server, 'Project Hail')]) {
    expect(result.json().items[0].defaultEdition.libraryItemId).toBe('owned-edition');
  }
  expect(upstream).toHaveBeenCalledTimes(1);
});
