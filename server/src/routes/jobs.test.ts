import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogBook, GrabJob } from '@audiostream/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
import { SpokarrClient } from '../clients/spokarr.js';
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

function authCookie(config: AppConfig, userId = 'alice-id', username = 'alice'): string {
  const sealed = sealSession(
    {
      absToken: `token-${userId}`,
      absServer: config.absUrl,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

function singleManifest(id: string, asin: string | null) {
  return {
    id, asin,
    session: {
      duration: 600,
      tracks: [{ index: 1, ino: 'track-1', startOffset: 0, duration: 600 }],
      chapters: [{ id: 1, start: 0, end: 600, title: 'Chapter 1' }],
    },
  };
}

describe('Job routes (/api/jobs/grab and /api/jobs/:id/events)', () => {
  const apps: FastifyInstance[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length) {
      await apps.pop()!.close();
    }
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  it('queues only selected missing series books and continues to the next after a failure', async () => {
    const config = makeTestConfig();
    const series = 'Test Saga';
    const asins = { owned: 'B00TEST001', first: 'B00TEST002', second: 'B00TEST003', unselected: 'B00TEST004', future: 'B00TEST005' };
    const seriesBook = (asin: string, title: string, seq: string) => ({
      asin, title, authors: ['Author'], series: [{ title: series, seq }], release: '2020-01-01',
    });
    const catalog = [
      seriesBook(asins.second, 'Second', '3'),
      seriesBook(asins.first, 'First', '2'),
      { ...seriesBook(asins.owned, 'Owned', '1'), status: { state: 'available', absId: 'abs-owned' } },
      seriesBook(asins.unselected, 'Unselected', '4'),
      { ...seriesBook(asins.future, 'Future', '5'), release: '2099-01-01' },
    ];
    const submitted: string[] = [];
    let firstStatus = 'downloading';
    const spokarr = {
      search: async () => catalog,
      createAndApproveRequest: async (asin: string) => {
        submitted.push(asin);
        return { id: asin };
      },
      getBook: async (asin: string) => ({
        asin,
        status: { state: asin === asins.first ? firstStatus : 'available' },
        request: asin === asins.first
          ? { id: asin, asin, status: firstStatus, progress: 42 }
          : { id: asin, asin, status: 'available', progress: 100, absId: 'abs-second' },
      }),
    } as unknown as SpokarrClient;
    const abs = {
      searchLibrary: async () => [],
      getMeProgress: async () => new Map(),
      getAudioManifest: async (_token: string, id: string) => singleManifest(id, asins.second),
    } as unknown as AbsClient;
    const app = await buildApp({
      config, db: openDatabase(':memory:'), abs, spokarr, grabPollIntervalMs: 10,
    });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const grab = (bookIds?: string[]) => app.inject({
      method: 'POST', url: '/api/jobs/grab-series', headers,
      payload: { series, bookIds },
    });
    const load = (id: string) => app.inject({ method: 'GET', url: `/api/jobs/${id}`, headers });

    const response = await grab(['author::second', 'author::owned', 'author::first', 'author::future']);
    expect(response.statusCode).toBe(200);
    const { jobs } = response.json<{ jobs: { book: CatalogBook; job: GrabJob }[] }>();
    expect(jobs.map(({ book }) => book.id)).toEqual(['author::first', 'author::second']);
    const [first, second] = jobs.map(({ job }) => job.id);
    await vi.waitFor(async () => {
      expect((await load(first)).json().job).toMatchObject({ status: 'downloading', progress: 42 });
    });
    expect((await load(second)).json().job).toMatchObject({ status: 'queued', seriesGrabId: second });
    const other = await app.inject({
      method: 'GET', url: `/api/jobs/${second}`, headers: { cookie: authCookie(config, 'bob-id', 'bob') },
    });
    expect(other.statusCode).toBe(404);
    expect(submitted).toEqual([asins.first]);

    const duplicate = await grab(['author::second']);
    expect(duplicate.json().jobs[0].job.id).toBe(second);
    firstStatus = 'not_found';
    await vi.waitFor(async () => {
      expect((await load(second)).json().job).toMatchObject({ status: 'ready', libraryItemId: 'abs-second' });
    });
    expect((await load(first)).json().job).toMatchObject({ status: 'failed', seriesGrabId: first });
    const events = await app.inject({ method: 'GET', url: `/api/jobs/${second}/events`, headers });
    expect(events.body).toContain(`"seriesGrabId":"${second}"`);
    expect(events.body).toContain('"status":"ready"');
    expect(submitted).toEqual([asins.first, asins.second]);
  });

  it('streams terminal failed state over SSE with 200 when job already failed before EventSource connects', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const spokarrStub = {
      createAndApproveRequest: vi.fn(async (asin: string) => ({
        id: 'req-fail',
        asin,
        status: 'not_found' as const,
        progress: 0,
        absId: null,
      })),
      getBook: vi.fn(async (asin: string) => ({
        asin,
        title: 'Unindexed Book',
        request: {
          id: 'req-fail',
          asin,
          status: 'not_found' as const,
          progress: 0,
          absId: null,
        },
        status: { state: 'not_found', absId: null },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db,
      spokarr: spokarrStub,
      abs: { getDownloadSession: vi.fn().mockResolvedValue({}) } as unknown as AbsClient,
      grabPollIntervalMs: 10,
    });
    apps.push(app);

    const cookie = authCookie(config);
    const grabRes = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie },
      payload: {
        title: 'Unindexed Book',
        asins: ['B09CFYHSBQ'],
      },
    });
    expect(grabRes.statusCode).toBe(200);
    const { job } = grabRes.json();

    // Wait until the background job reaches terminal 'failed' state BEFORE opening SSE
    await vi.waitFor(async () => {
      const savedRes = await app.inject({
        method: 'GET',
        url: '/api/saved',
        headers: { cookie },
      });
      expect(savedRes.json().items[0]?.unstartedGrab?.status).toBe('failed');
    });

    const sseRes = await app.inject({
      method: 'GET',
      url: `/api/jobs/${job.id}/events`,
      headers: { cookie },
    });

    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.body).toContain('"status":"failed"');
  });

  it.each(['The Storm of Steel by Sebastian Junger', 'The Storm by Ernst Junger'])(
    'rejects a different title or author before exposing downloaded audio (%s)', async listing => {
      const config = makeTestConfig();
      const asin = 'B0BVSZV941';
      const request = { id: 'remote', asin, status: 'downloading', progress: 15,
        release: { title: listing + ' [ENG / MP3]' } };
      const app = await buildApp({ config, grabPollIntervalMs: 10, spokarr: {
        createAndApproveRequest: async () => request,
        getBook: async () => ({ asin, title: 'The Storm', authors: ['Sebastian Junger'], request }),
        getRequests: async () => [request],
      } as unknown as SpokarrClient, abs: {} as AbsClient });
      apps.push(app);
      const headers = { cookie: authCookie(config) };
      const started = await app.inject({ method: 'POST', url: '/api/jobs/grab', headers, payload: { title: 'The Storm', asins: [asin] } });
      expect(started.statusCode).toBe(200);
      await vi.waitFor(async () => {
        const response = await app.inject({ url: '/api/jobs/' + started.json().job.id, headers });
        expect(response.json().job).toMatchObject({ status: 'failed', queuedForDownload: true, libraryItemId: null });
      });
    });

  it.each(['conflict', 'in-flight'])('reconciles an accepted Spokarr request after %s and streams ready', async (scenario) => {
    let submitted = false;
    let inspected = false;
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'set-cookie': 'spokarr_session=sess123; Path=/; HttpOnly' },
        });
      }
      if (url.endsWith('/api/requests') && init?.method === 'POST') {
        submitted = true;
        if (scenario === 'in-flight') throw new Error('Submission timed out');
        return new Response(JSON.stringify({ error: 'already_requested' }), {
          status: 409,
        });
      }
      if (url.endsWith('/api/book/B0GTRMZS3D')) {
        if (scenario === 'in-flight' && submitted && !inspected) {
          inspected = true;
          return Response.json({ asin: 'B0GTRMZS3D', title: 'A Conspiracy of Charming Monsters',
            request: { id: 'req-holly', asin: 'B0GTRMZS3D' } });
        }
        return new Response(
          JSON.stringify({
            asin: 'B0GTRMZS3D',
            title: 'A Conspiracy of Charming Monsters',
            status: { state: 'available', absId: 'abs-holly-1' },
            request: {
              id: 'req-holly',
              asin: 'B0GTRMZS3D',
              status: 'available',
              progress: 100,
              absId: 'abs-holly-1',
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const spokarr = new SpokarrClient(config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass);
    const app = await buildApp({
      config,
      db,
      spokarr,
      abs: { getAudioManifest: vi.fn(async (_token, id) => singleManifest(id, 'B0GTRMZS3D')) } as unknown as AbsClient,
      grabPollIntervalMs: 10,
    });
    apps.push(app);

    const cookie = authCookie(config);
    const grabRes = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie },
      payload: {
        title: 'A Conspiracy of Charming Monsters',
        asins: ['B0GTRMZS3D'],
      },
    });
    expect(grabRes.statusCode).toBe(200);
    const { job } = grabRes.json();

    await vi.waitFor(async () => {
      const savedRes = await app.inject({
        method: 'GET',
        url: '/api/saved',
        headers: { cookie },
      });
      expect(savedRes.json().items[0]?.unstartedGrab?.status).toBe('ready');
    });

    const sseRes = await app.inject({
      method: 'GET',
      url: `/api/jobs/${job.id}/events`,
      headers: { cookie },
    });

    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.body).toContain('"status":"ready"');
    expect(sseRes.body).toContain('"libraryItemId":"abs-holly-1"');
  });

  it('fails when the requested production omits the middle part', async () => {
    const config = makeTestConfig();
    const asins = ['B000000001', 'B000000003'];
    const upstream = new Map(asins.map((asin, index) => [asin, {
      asin,
      title: `Multipart Audiobook (Part ${index * 2 + 1} of 3)`,
      status: { state: 'available', absId: 'abs-part-1' },
      request: { id: `req-${asin}`, asin, status: 'available', progress: 100, absId: 'abs-part-1' },
    }]));

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/auth/login') {
        return Response.json({}, { headers: { 'set-cookie': 'spokarr_session=token' } });
      }
      if (url.pathname === '/api/requests' && init?.method === 'POST') {
        return Response.json(upstream.get(JSON.parse(String(init.body)).asin)?.request);
      }
      const book = upstream.get(url.pathname.split('/').at(-1)!);
      if (book) return Response.json(book);
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      grabPollIntervalMs: 10,
    });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    const grab = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers,
      payload: { title: 'Multipart Audiobook', asins },
    });
    expect(grab.statusCode).toBe(200);

    await vi.waitFor(async () => {
      const response = await app.inject({
        url: `/api/jobs/${grab.json().job.id}`,
        headers,
      });
      expect(response.json().job).toMatchObject({
        status: 'failed',
        message: 'Added to the automatic download queue.',
        libraryItemId: null,
      });
    });
  });

  it('waits for one ordered item and shares it across simultaneous Play and restart', async () => {
    const config = makeTestConfig();
    const asins = ['B000000001', 'B000000002', 'B000000003'];
    const submissions: string[] = [];
    const requestedParts = new Set<string>();
    let imported = false;
    let completeItem = false;
    let orderedTracks = false;
    let orderedChapters = false;
    const itemId = 'abs-full-production';
    const tracks = [0, 1, 2].map((index) => ({
      index: index + 1,
      ino: `track-${index + 1}`,
      startOffset: 120 * index,
      duration: 120,
      mimeType: 'audio/mpeg',
    }));
    const chapters = [0, 1, 2].map((index) => ({
      id: index,
      start: 120 * index,
      end: 120 * (index + 1),
      title: `Part ${index + 1}`,
    }));
    const requestFor = (asin: string) => ({
      id: `req-${asin}`,
      asin,
      status: imported ? 'available' : 'downloading',
      progress: imported ? 100 : 20,
      absId: imported ? (completeItem ? itemId : `partial-${asin}`) : null,
    });

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/auth/login') {
        return Response.json({}, { headers: { 'set-cookie': 'spokarr_session=token' } });
      }
      if (url.pathname === '/api/requests') {
        if (init?.method !== 'POST') return Response.json([...requestedParts].map(requestFor));
        const { asin } = JSON.parse(String(init.body));
        submissions.push(asin);
        if (requestedParts.has(asin)) return Response.json({}, { status: 409 });
        requestedParts.add(asin);
        return Response.json(requestFor(asin));
      }
      if (url.pathname.startsWith('/api/book/')) {
        const asin = url.pathname.split('/').at(-1)!;
        return Response.json({
          asin,
          title: `Multipart Audiobook (Part ${asins.indexOf(asin) + 1} of 3)`,
          minutes: 2,
          authors: ['An Author'],
          request: requestedParts.has(asin) ? requestFor(asin) : null,
        });
      }
      if (url.pathname === `/api/items/${itemId}`) {
        return Response.json({
          media: {
            duration: 360,
            tracks: orderedTracks ? tracks : [...tracks].reverse(),
            chapters: orderedChapters ? chapters : [...chapters].reverse(),
          },
        });
      }
      if (url.pathname === `/api/items/${itemId}/play`) {
        const authorization = new Headers(init?.headers).get('authorization');
        return Response.json({
          id: 'play-session',
          libraryItemId: itemId,
          currentTime: authorization === 'Bearer token-alice-id' ? 184 : 0,
          duration: 360,
          audioTracks: tracks,
          chapters,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const directory = await mkdtemp(path.join(tmpdir(), 'multipart-reopen-'));
    directories.push(directory);
    const openApp = async () => {
      const app = await buildApp({ config, db: openDatabase(path.join(directory, 'app.sqlite')), grabPollIntervalMs: 10 });
      apps.push(app);
      return app;
    };
    const alice = { cookie: authCookie(config) };
    const bob = { cookie: authCookie(config, 'bob-id', 'bob') };
    const grab = (app: FastifyInstance, headers: typeof alice) => app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers,
      payload: { title: 'Multipart Audiobook', asins },
    });

    const first = await openApp();
    const [aliceGrab, bobGrab] = await Promise.all([grab(first, alice), grab(first, bob)]);
    const jobUrl = `/api/jobs/${aliceGrab.json().job.id}`;
    expect(aliceGrab.statusCode).toBe(200);
    expect(bobGrab.json().job.id).toBe(aliceGrab.json().job.id);
    const readJob = async (app: FastifyInstance) => (await app.inject({ url: jobUrl, headers: alice })).json().job;
    await vi.waitFor(async () => {
      expect(await readJob(first)).toMatchObject({ status: 'downloading', progress: 20, libraryItemId: null });
    });
    imported = true;
    await vi.waitFor(async () => {
      expect(await readJob(first)).toMatchObject({ status: 'processing', libraryItemId: null });
    });
    completeItem = true;

    // Fresh servers recheck the manifest even when Spokarr reports all parts available.
    await first.close();
    apps.pop();
    const restarted = await openApp();
    expect(await readJob(restarted)).toMatchObject({ status: 'processing', libraryItemId: null });
    orderedTracks = true;
    await restarted.close();
    apps.pop();

    const chapterCheck = await openApp();
    expect(await readJob(chapterCheck)).toMatchObject({ status: 'processing', libraryItemId: null });
    orderedChapters = true;
    await vi.waitFor(async () => {
      expect(await readJob(chapterCheck)).toMatchObject({ status: 'ready', libraryItemId: itemId });
    });
    expect((await grab(chapterCheck, alice)).json().job.libraryItemId).toBe(itemId);
    expect(submissions).toEqual(asins);

    const play = async (headers: typeof alice) => (await chapterCheck.inject({
      method: 'POST',
      url: `/api/player/${itemId}/play`,
      headers,
    })).json().session;
    expect(await play(alice)).toMatchObject({
      libraryItemId: itemId,
      currentTime: 184,
      tracks,
      chapters,
    });
    expect(await play(bob)).toMatchObject({ libraryItemId: itemId, currentTime: 0 });
  });

  it('publishes staged Spokarr parts once, in playback order, after a failed transfer and restart', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'multipart-test-'));
    const scratch = path.join(root, 'scratch');
    const target = path.join(root, 'target');
    await Promise.all([mkdir(scratch), mkdir(target)]);
    const multipart = {
      absUrl: 'http://abs.test',
      absToken: 'service-token',
      stagingLibraryId: 'staging',
      targetLibraryId: 'lib-1',
      stagingDirectory: scratch,
      targetDirectory: target,
      absTargetDirectory: '/books',
      spokarrUrl: 'http://staging-spokarr.test',
      spokarrAdminUser: 'admin',
      spokarrAdminPass: 'pass',
    };
    const config = { ...makeTestConfig(), multipart, dbPath: path.join(root, 'audiostream.db') };
    const asins = ['B000000001', 'B000000002', 'B000000003'];
    const files = asins.map((_, i) => execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${400 + i * 100}:duration=2`,
      '-metadata', 'track=1', '-metadata', 'disc=1', '-f', 'mp3', 'pipe:1',
    ]));
    const requestFor = (asin: string) => ({
      id: `request-${asin}`, asin, status: 'available', progress: 100, absId: `staged-${asin}`,
    });
    const submitted: string[] = [];
    let failMiddle = true;
    let transferFailed = false;
    let scanCount = 0;
    let scannerTracksOrdered = false;
    let publishedTracks: unknown[] = [];
    let publishedChapters: unknown[] = [];
    const itemId = 'one-production';

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get('authorization');
      if (url.hostname === 'staging-spokarr.test') {
        if (url.pathname === '/api/auth/login') {
          return Response.json({}, { headers: { 'set-cookie': 'spokarr_session=token' } });
        }
        if (url.pathname === '/api/requests') {
          if (init?.method !== 'POST') return Response.json(submitted.map(requestFor));
          const { asin } = JSON.parse(String(init.body));
          submitted.push(asin);
          return Response.json(requestFor(asin));
        }
        const asin = url.pathname.split('/').at(-1)!;
        return Response.json({
          asin,
          title: `Multipart Audiobook (Part ${asins.indexOf(asin) + 1} of 3)`,
          authors: ['An Author'],
          request: submitted.includes(asin) ? requestFor(asin) : null,
        });
      }
      const item = /^\/api\/items\/staged-(B[0-9]+)(?:\/file\/(.+))?$/.exec(url.pathname);
      if (item) {
        expect(auth).toBe('Bearer service-token');
        const index = asins.indexOf(item[1]);
        if (item[2]) {
          expect(item[2]).toBe(`ino-${index}`);
          if (index === 1 && failMiddle) {
            transferFailed = true;
            return new Response(null, { status: 503 });
          }
          return new Response(Uint8Array.from(files[index]));
        }
        return Response.json({
          id: `staged-${item[1]}`, libraryId: 'staging', path: '/staging',
          media: {
            duration: 2,
            tracks: [{
              index: 1, ino: `ino-${index}`, startOffset: 0, duration: 2,
              mimeType: 'audio/mpeg', metadata: { path: '/staging/source.mp3' },
            }],
            chapters: [{ id: 0, start: 0, end: 2, title: `Chapter ${index + 1}` }],
          },
        });
      }
      if (url.pathname === '/api/libraries/staging' || url.pathname === '/api/libraries/lib-1') {
        expect(auth).toBe('Bearer service-token');
        const id = url.pathname.split('/').at(-1);
        return Response.json({
          id, mediaType: 'book', folders: [{ fullPath: id === 'staging' ? '/staging' : '/books' }],
        });
      }
      const folders = await readdir(target);
      const folder = folders[0];
      if (url.pathname === '/api/libraries/lib-1/scan') {
        expect(auth).toBe('Bearer service-token');
        expect(folders).toHaveLength(1);
        const tracks = (await readdir(path.join(target, folder))).filter((file) => file.endsWith('.mp3')).sort();
        expect(tracks).toHaveLength(3);
        publishedTracks = tracks.map((file, index) => {
          const tags = JSON.parse(execFileSync('ffprobe', [
            '-v', 'error', '-show_entries', 'format_tags=track,disc', '-of', 'json',
            path.join(target, folder, file),
          ], { encoding: 'utf8' })).format.tags;
          expect(tags).toMatchObject({ track: String(index + 1), disc: '1' });
          const audioHash = (input: string, bytes?: Buffer) => execFileSync('ffmpeg', [
            '-v', 'error', '-i', input, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', 'pipe:1',
          ], { input: bytes, encoding: 'utf8' });
          expect(audioHash(path.join(target, folder, file))).toBe(audioHash('pipe:0', files[index]));
          return {
            index: index + 1, ino: `final-${index}`, startOffset: index * 2, duration: 2,
            mimeType: 'audio/mpeg', metadata: { path: `/books/${folder}/${file}` },
          };
        });
        publishedChapters = JSON.parse(await readFile(path.join(target, folder, 'metadata.json'), 'utf8')).chapters;
        scanCount++;
        return Response.json({});
      }
      if (url.pathname === '/api/libraries/lib-1/items') {
        expect(['Bearer service-token', 'Bearer token-alice-id', 'Bearer token-bob-id']).toContain(auth);
        return Response.json({ results: scanCount ? [{ id: itemId, path: `/books/${folder}` }] : [] });
      }
      if (url.pathname === `/api/items/${itemId}`) {
        if (auth === 'Bearer token-bob-id') return new Response(null, { status: 403 });
        return Response.json({
          id: itemId, libraryId: 'lib-1', path: `/books/${folder}`,
          media: { duration: 6, tracks: scannerTracksOrdered ? publishedTracks : [...publishedTracks].reverse(), chapters: publishedChapters },
        });
      }
      if (url.pathname === `/api/items/${itemId}/play`) {
        return Response.json({
          id: 'play-session', libraryItemId: itemId, currentTime: 3, duration: 6,
          audioTracks: publishedTracks, chapters: publishedChapters,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const open = async () => {
      const app = await buildApp({ config, grabPollIntervalMs: 10 });
      apps.push(app);
      return app;
    };
    const alice = { cookie: authCookie(config) };
    const bob = { cookie: authCookie(config, 'bob-id', 'bob') };
    const grab = (app: FastifyInstance, headers: typeof alice) => app.inject({
      method: 'POST', url: '/api/jobs/grab', headers,
      payload: { title: 'Multipart Audiobook', asins },
    });
    const jobUrl = '/api/jobs/grab-B000000001_B000000002_B000000003';
    const read = async (app: FastifyInstance, headers = alice) =>
      (await app.inject({ url: jobUrl, headers })).json().job;
    try {
      let app = await open();
      await Promise.all([grab(app, alice), grab(app, bob)]);
      await vi.waitFor(() => expect(transferFailed).toBe(true));
      expect(await readdir(target)).toEqual([]);
      expect(await read(app)).toMatchObject({ status: 'processing', libraryItemId: null });
      await app.close();
      apps.pop();

      failMiddle = false;
      app = await open();
      await vi.waitFor(async () => {
        const job = await read(app);
        expect(scanCount).toBe(1);
        expect(job).toMatchObject({ status: 'processing', libraryItemId: null });
      }, { timeout: 5000 });
      scannerTracksOrdered = true;
      await vi.waitFor(async () => {
        expect(await read(app)).toMatchObject({ status: 'ready', libraryItemId: itemId });
      }, { timeout: 5000 });
      expect(await read(app, bob)).toMatchObject({ status: 'processing', libraryItemId: null });
      scannerTracksOrdered = false;
      expect(await read(app)).toMatchObject({ status: 'processing', libraryItemId: null });
      scannerTracksOrdered = true;
      expect((await app.inject({ url: '/api/saved', headers: bob })).json().items[0].unstartedGrab)
        .toMatchObject({ status: 'processing', libraryItemId: null });
      const play = await app.inject({ url: `/api/player/${itemId}/play`, method: 'POST', headers: alice });
      expect(play.json().session).toMatchObject({
        libraryItemId: itemId, currentTime: 3,
        tracks: [{ ino: 'final-0' }, { ino: 'final-1' }, { ino: 'final-2' }],
        chapters: [
          { start: 0, end: 2, title: 'Chapter 1' },
          { start: 2, end: 4, title: 'Chapter 2' },
          { start: 4, end: 6, title: 'Chapter 3' },
        ],
      });
      await app.close();
      apps.pop();
      app = await open();
      expect(await read(app)).toMatchObject({ status: 'ready', libraryItemId: itemId });
      expect(submitted).toEqual(asins);
      expect(scanCount).toBe(1);
    } finally {
      while (apps.length) await apps.pop()!.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rehydrates grab state on a fresh server instance via GET /api/jobs/:id and SSE when BFF restarts mid-import', async () => {
    const config = makeTestConfig();
    const directory = await mkdtemp(path.join(tmpdir(), 'legacy-grab-reopen-'));
    directories.push(directory);
    const dbPath = path.join(directory, 'app.sqlite');

    // Server instance #1 starts the grab while Spokarr is still processing
    const spokarrBeforeRestart = {
      createAndApproveRequest: vi.fn(async (asin: string) => ({
        id: 'req-sheep',
        asin,
        status: 'processing' as const,
        progress: 100,
        absId: null,
      })),
      getBook: vi.fn(async (asin: string) => ({
        asin,
        title: "Sheepfarmer's Daughter",
        request: {
          id: 'req-sheep',
          asin,
          status: 'processing' as const,
          progress: 100,
          absId: null,
        },
        status: { state: 'processing', absId: null },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const app1 = await buildApp({
      config,
      db: openDatabase(dbPath),
      spokarr: spokarrBeforeRestart,
      abs: { getAudioManifest: vi.fn(async (_token, id) => singleManifest(id, 'B003C26RG4')) } as unknown as AbsClient,
      grabPollIntervalMs: 50,
    });
    apps.push(app1);

    const cookie = authCookie(config);
    const grabRes = await app1.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie },
      payload: {
        title: "Sheepfarmer's Daughter",
        asins: ['B003C26RG4'],
      },
    });
    expect(grabRes.statusCode).toBe(200);
    const { job } = grabRes.json();
    await app1.close();
    apps.pop();

    // Server instance #2 boots fresh (empty in-memory Map, existing Saved data) after Spokarr finished importing
    const spokarrAfterRestart = {
      getBook: vi.fn(async (asin: string) => ({
        asin,
        title: "Sheepfarmer's Daughter",
        request: {
          id: 'req-sheep',
          asin,
          status: 'available' as const,
          progress: 100,
          absId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
        },
        status: {
          state: 'available',
          absId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
        },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const app2 = await buildApp({
      config,
      db: openDatabase(dbPath),
      spokarr: spokarrAfterRestart,
      abs: { getAudioManifest: vi.fn(async (_token, id) => singleManifest(id, 'B003C26RG4')) } as unknown as AbsClient,
      grabPollIntervalMs: 10,
    });
    apps.push(app2);

    const statusRes = await app2.inject({
      method: 'GET',
      url: `/api/jobs/${job.id}`,
      headers: { cookie },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().job).toMatchObject({
      id: job.id,
      status: 'ready',
      libraryItemId: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
    });

    const sseRes = await app2.inject({
      method: 'GET',
      url: `/api/jobs/${job.id}/events`,
      headers: { cookie },
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.body).toContain('"status":"ready"');
    expect(sseRes.body).toContain(
      '"libraryItemId":"ed745720-17bc-442c-af0d-c8b3243dce8c"'
    );
  });

  it('waits for an available exact request and rechecks the current authorized recording manifest', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    let status: 'processing' | 'available' = 'processing';
    let manifestAsin = 'B000000009';
    let cast = ['Zoë Lee', 'Anne-Marie Park'];
    const spokarrStub = {
      createAndApproveRequest: vi.fn(async (asin: string) => ({
        id: 'req-sheep',
        asin,
        status,
        progress: 100,
        absId: null,
      })),
      getBook: vi.fn(async (asin: string) => ({
        asin,
        title: "Sheepfarmer's Daughter",
        authors: ['Elizabeth Moon'],
        narrators: ['Anne Marie Park', 'Zoe Lee'],
        request: {
          id: 'req-sheep',
          asin,
          status,
          progress: 100,
          absId: null,
        },
        status: { state: status, absId: null },
      })),
      getRequests: vi.fn(async () => []),
    } as unknown as SpokarrClient;

    const triggerScan = vi.fn(async () => true);
    const findItemByAsinOrTitle = vi.fn(async () => 'abs-early-item-1');
    const absStub = {
      getAudioManifest: vi.fn(async (_token, id) => ({ ...singleManifest(id, manifestAsin), narrators: cast })),
      triggerScan,
      findItemByAsinOrTitle,
    } as unknown as AbsClient;

    const app = await buildApp({
      config,
      db,
      spokarr: spokarrStub,
      abs: absStub,
      grabPollIntervalMs: 10,
    });
    apps.push(app);

    const cookie = authCookie(config);
    const grabRes = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers: { cookie },
      payload: {
        title: "Sheepfarmer's Daughter",
        asins: ['B003C26RG4'],
      },
    });
    expect(grabRes.statusCode).toBe(200);
    const { job } = grabRes.json();

    const readJob = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/jobs/${job.id}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      return res.json().job;
    };
    await vi.waitFor(async () => {
      expect(await readJob()).toMatchObject({ status: 'processing', libraryItemId: null });
      expect(triggerScan).toHaveBeenCalledTimes(1);
    });
    expect(findItemByAsinOrTitle).not.toHaveBeenCalled();
    status = 'available';
    await vi.waitFor(() => expect(findItemByAsinOrTitle).toHaveBeenCalled());
    expect(await readJob()).toMatchObject({ status: 'processing', libraryItemId: null });
    manifestAsin = 'B003C26RG4';
    await vi.waitFor(async () => {
      expect(await readJob()).toMatchObject({ status: 'ready', libraryItemId: 'abs-early-item-1' });
    });
    cast = ['Zoe Lee', 'Another Reader'];
    expect(await readJob()).toMatchObject({ status: 'processing', libraryItemId: null });
    cast = ['Zoe Lee', 'Anne Marie Park'];
    manifestAsin = 'B000000009';
    expect(await readJob()).toMatchObject({ status: 'processing', libraryItemId: null });

    expect(triggerScan).toHaveBeenCalledTimes(1);
    expect(findItemByAsinOrTitle).toHaveBeenCalledWith(
      'token-alice-id',
      'B003C26RG4',
      "Sheepfarmer's Daughter",
      ['Elizabeth Moon'],
      false
    );
  });

  it('AbsClient.triggerScan omits force=1 and findItemByAsinOrTitle matches ASIN or normalized (author, title)', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith('/api/libraries/lib-1/scan')) {
          return new Response('', { status: 200 });
        }
        if (url.includes('/api/libraries/lib-1/search')) {
          return new Response(
            JSON.stringify({
              book: [
                {
                  libraryItem: {
                    id: 'ed745720-17bc-442c-af0d-c8b3243dce8c',
                    media: {
                      metadata: {
                        title: "Sheepfarmer's Daughter",
                        authors: [{ name: 'Elizabeth Moon' }],
                        asin: 'B003C26RG4',
                      },
                    },
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const abs = new AbsClient('http://abs.test', 'lib-1');
    expect(await abs.triggerScan('tok-1')).toBe(true);
    expect(urls[0]).toBe('http://abs.test/api/libraries/lib-1/scan');
    expect(urls[0]).not.toContain('force=1');

    const itemId = await abs.findItemByAsinOrTitle(
      'tok-1',
      'B003C26RG4',
      "Sheepfarmer's Daughter: The Deed of Paksenarrion, Book 1",
      ['Elizabeth Moon']
    );
    expect(itemId).toBe('ed745720-17bc-442c-af0d-c8b3243dce8c');
  });

  it('emits periodic heartbeat events on /api/jobs/:id/events while processing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const config = makeTestConfig();
      const db = openDatabase(':memory:');
      let ready = false;

      const spokarrStub = {
        createAndApproveRequest: vi.fn(async (asin: string) => ({
          id: 'req-hb',
          asin,
          status: 'processing' as const,
          progress: 100,
          absId: null,
        })),
        getBook: vi.fn(async (asin: string) => ({
          asin,
          title: 'Heartbeat Book',
          request: {
            id: 'req-hb',
            asin,
            status: ready ? ('available' as const) : ('processing' as const),
            progress: 100,
            absId: ready ? 'abs-hb-1' : null,
          },
          status: {
            state: ready ? 'available' : 'processing',
            absId: ready ? 'abs-hb-1' : null,
          },
        })),
        getRequests: vi.fn(async () => []),
      } as unknown as SpokarrClient;

      const app = await buildApp({
        config,
        db,
        spokarr: spokarrStub,
        abs: { getAudioManifest: async (_token: string, id: string) => singleManifest(id, 'B003ZWFO7E') } as unknown as AbsClient,
        grabPollIntervalMs: 25,
      });
      apps.push(app);

      const cookie = authCookie(config);
      const grabRes = await app.inject({
        method: 'POST',
        url: '/api/jobs/grab',
        headers: { cookie },
        payload: {
          title: 'Heartbeat Book',
          asins: ['B003ZWFO7E'],
        },
      });
      expect(grabRes.statusCode).toBe(200);
      const { job } = grabRes.json();

      const ssePromise = app.inject({
        method: 'GET',
        url: `/api/jobs/${job.id}/events`,
        headers: { cookie },
      });

      await vi.waitFor(() => {
        expect(spokarrStub.getBook).toHaveBeenCalled();
      });

      await vi.advanceTimersByTimeAsync(15_000);
      ready = true;

      const sseRes = await ssePromise;
      expect(sseRes.statusCode).toBe(200);
      expect(sseRes.body).toContain('event: heartbeat\ndata: {}\n\n');
      expect(sseRes.body).toContain('"status":"ready"');
    } finally {
      vi.useRealTimers();
    }
  });
});
