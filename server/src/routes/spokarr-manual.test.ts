import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

it('acquires a verified no-ASIN performance once and links the original Saved edition after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'audiostream-spokarr-'));
  const config: AppConfig = {
    port: 0, nodeEnv: 'test', absUrl: 'http://abs.test', absLibraryId: 'library',
    spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '',
    sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
    pushbulletApiKey: '', dbPath: join(root, 'db.sqlite'),
  };
  const listener = (id: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${sealSession({
    absToken: id, absServer: config.absUrl, user: { id, username: id, type: 'user' },
  }, config.sessionSecret)}` });
  const headers = listener('first');
  const source = { provider: 'audiobookdb', workId: 'work', recordingId: 'recording' };
  const work = { id: 'work', title: 'The Glass Garden', people: [
    { role: { name: 'Author' }, person: { name: 'Ada Writer' } },
  ] };
  const recording = { id: 'recording', title: work.title, duration: '02:00:00',
    language: { name: 'English' }, disambiguation: 'Unabridged', releaseDate: '2024-03-01',
    people: [{ role: { name: 'Narrator' }, person: { name: 'Bea Reader' } }],
  };
  const metadata = { title: work.title, author: 'Ada Writer', narrator: 'Bea Reader',
    language: 'english', abridged: false, requireNarrator: true, year: '2024', kind: 'audiobook' };
  const chosenTitle = 'The Glass Garden - Ada Writer - Bea Reader [Unabridged] M4B';
  const remote = { release: { title: chosenTitle }, id: 'request-id', asin: 'M012345678', progress: 100, status: 'available', absId: 'item-id',
    book: { manual: true, title: work.title, authors: ['Ada Writer'], narrators: ['Bea Reader'],
      language: 'english', abridged: false, release: '2024-01-01', drama: false },
  };
  let submissions = 0;
  let queries = 0;
  let seconds = 70;
  let allowSecond = false;
  let safeRelease = false;
  let submitted = false;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === 'api.audiobookdb.org') {
      if (url.pathname === '/api/search') return Response.json([work]);
      if (url.pathname === '/api/books/work') return Response.json({ ...work, releases: [recording] });
    }
    if (url.hostname === 'spokarr.test') {
      if (url.pathname === '/api/auth/login') {
        return Response.json({}, { headers: { 'Set-Cookie': 'spokarr_session=fixture; Path=/' } });
      }
      if (url.pathname === '/api/search') return Response.json([]);
      if (url.pathname === '/api/requests') return Response.json(submitted ? [remote] : []);
      if (url.pathname === '/api/requests/manual/search') {
        queries++;
        expect(JSON.parse(String(init?.body))).toEqual(metadata);
        const other = { ok: true, plus: ['author', 'narrator', 'unabridged'], minus: [] };
        return Response.json([
          { ...other, guid: 'wrong-narrator', title: 'The Glass Garden - Ada Writer - Lily Reader [Unabridged] M4B' },
          { ...other, guid: 'wrong-narrator-suffix', title: 'The Glass Garden - Ada Writer - Bea Reader Jr [Unabridged] M4B' },
          { ...other, guid: 'partial', title: 'The Glass Garden - Ada Writer - Bea Reader [Unabridged] Part 1 of 2 M4B' },
          { ...other, guid: 'wrong-title', title: 'Beyond The Glass Garden - Ada Writer - Bea Reader [Unabridged] M4B' },
          ...(safeRelease ? [{ ...other, guid: 'server-only-guid', title: chosenTitle }] : []),
        ]);
      }
      if (url.pathname === '/api/requests/manual') {
        submissions++;
        expect(JSON.parse(String(init?.body))).toEqual({ ...metadata, guid: 'server-only-guid' });
        submitted = true;
        throw new Error('Spokarr accepted the request, but the response was lost');
      }
    }
    if (url.hostname === 'abs.test') {
      if (url.pathname === '/api/libraries/library/items') return Response.json({ results: [] });
      if (url.pathname === '/api/items/item-id') {
        if (!allowSecond && new Headers(init?.headers).get('Authorization') === 'Bearer second') {
          return new Response(null, { status: 403 });
        }
        return Response.json({
          id: 'item-id', libraryId: 'library',
          media: { metadata: { title: work.title, authors: [{ name: 'Ada Writer' }], narrators: ['Bea Reader'] },
            duration: seconds, tracks: [{ index: 1, ino: '1', startOffset: 0, duration: seconds }],
            chapters: [{ id: 1, start: 0, end: seconds }],
          },
        });
      }
      if (url.pathname === '/api/me') return Response.json({ mediaProgress: [] });
    }
    throw new Error(`Unexpected fixture request ${url}`);
  });
  const options = {
    config, grabPollIntervalMs: 20,
    spokarr: new SpokarrClient('http://spokarr.test', 'service', 'credential'),
    initialInstallationSettings: { audiobookDbAgreementConfirmed: 'true', audiobookDbApiKey: 'test-key',
      audiobookDbContact: 'operator@example.com' },
  };
  let app: FastifyInstance | undefined;
  try {
    app = await buildApp(options);
    const search = await app.inject({ url: '/api/search?q=The+Glass+Garden', headers });
    const book = search.json().items[0];
    expect(book.defaultEdition).toMatchObject({ id: 'audiobookdb::recording', asins: [], sources: [source] });
    const saved = await app.inject({ method: 'POST', url: '/api/saved', headers, payload: { book } });
    expect(saved.statusCode).toBe(200);
    const start = async (requestHeaders = headers) => {
      const response = await app!.inject({ method: 'POST', url: '/api/jobs/grab', headers: requestHeaders,
        payload: { title: book.title, asins: [], book, source } });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('server-only-guid');
      return response.json().job;
    };
    const job = await start();
    const url = '/api/jobs/' + job.id;
    const poll = (requestHeaders = headers) => app!.inject({ url, headers: requestHeaders });
    await vi.waitFor(async () => expect((await poll()).json().job.status).toBe('failed'));
    expect(submissions).toBe(0);

    safeRelease = true;
    const [retried, second] = await Promise.all([start(), start(listener('second'))]);
    expect(retried.id).toBe(job.id);
    expect(second.id).toBe(job.id);
    await vi.waitFor(async () => expect((await poll()).json().job.status).toBe('processing'));
    expect(submissions).toBe(1);
    await app.close();

    app = await buildApp(options);
    seconds = 7200;
    expect((await poll(listener('third'))).statusCode).toBe(404);
    await vi.waitFor(async () => expect((await poll()).json().job)
      .toMatchObject({ status: 'ready', libraryItemId: 'item-id', asins: [], source }));
    expect((await poll(listener('second'))).json().job)
      .toMatchObject({ status: 'processing', libraryItemId: null });
    allowSecond = true;
    await vi.waitFor(async () => expect((await poll(listener('second'))).json().job.status).toBe('ready'));
    const result = await app.inject({ url: '/api/saved', headers });
    expect(result.body).not.toMatch(/server-only-guid|M012345678|request-id/);
    expect(result.json().items[0]).toMatchObject({ id: book.id, isBookmarked: true, book: {
      id: book.id, libraryItemId: 'item-id',
      defaultEdition: { id: book.defaultEdition.id, libraryItemId: 'item-id' },
    } });
    allowSecond = false;
    expect((await app.inject({ url: '/api/saved', headers: listener('second') })).json().items[0])
      .toMatchObject({ book: { libraryItemId: null, defaultEdition: { libraryItemId: null } },
        unstartedGrab: { status: 'processing', libraryItemId: null } });
    await vi.waitFor(async () => expect((await poll(listener('second'))).json().job.status).toBe('processing'));
    expect(submissions).toBe(1);
    expect(queries).toBe(2);
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
