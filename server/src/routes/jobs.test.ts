import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('Job routes (/api/jobs/grab and /api/jobs/:id/events)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length) {
      await apps.pop()!.close();
    }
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
      abs: {} as AbsClient,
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

  it('recovers from Spokarr 409 already_requested and streams terminal ready state over SSE', async () => {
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
        return new Response(JSON.stringify({ error: 'already_requested' }), {
          status: 409,
        });
      }
      if (url.endsWith('/api/book/B0GTRMZS3D')) {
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
      abs: {} as AbsClient,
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
        message: 'This audiobook is missing Part 2 of 3. Saved for admin attention.',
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

    const openApp = async () => {
      const app = await buildApp({ config, db: openDatabase(':memory:'), grabPollIntervalMs: 10 });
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

  it('rehydrates grab state on a fresh server instance via GET /api/jobs/:id and SSE when BFF restarts mid-import', async () => {
    const config = makeTestConfig();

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
      db: openDatabase(':memory:'),
      spokarr: spokarrBeforeRestart,
      abs: {} as AbsClient,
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

    // Server instance #2 boots fresh (empty in-memory Map, empty DB) after Spokarr finished importing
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
      db: openDatabase(':memory:'),
      spokarr: spokarrAfterRestart,
      abs: {} as AbsClient,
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

  it('triggers an incremental ABS scan and resolves ready directly from ABS while Spokarr is still processing', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const spokarrStub = {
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
        authors: ['Elizabeth Moon'],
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

    const triggerScan = vi.fn(async () => true);
    const findItemByAsinOrTitle = vi.fn(async () => 'abs-early-item-1');
    const absStub = {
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

    await vi.waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/jobs/${job.id}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().job).toMatchObject({
        status: 'ready',
        libraryItemId: 'abs-early-item-1',
      });
    });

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
});
