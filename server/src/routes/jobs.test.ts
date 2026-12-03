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
      ['Elizabeth Moon']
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
        abs: {} as AbsClient,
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
