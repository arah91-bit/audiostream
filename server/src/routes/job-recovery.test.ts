import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SavedStore } from '../db/saved-store.js';
import { openDatabase } from '../db/sqlite.js';
import { SESSION_COOKIE_NAME, sealSession } from '../lib/cookie.js';

const config: AppConfig = {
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

const asin = 'B003C26RG4';
const title = "Sheepfarmer's Daughter";
const jobId = `grab-${asin}`;
const jobUrl = `/api/jobs/${jobId}`;
const minute = 60_000;
const session = sealSession(
  {
    absToken: 'alice-token',
    user: { id: 'alice-id', username: 'alice', type: 'user' },
  },
  config.sessionSecret
);
const headers = { cookie: `${SESSION_COOKIE_NAME}=${session}` };

const ownerHeaders = {
  cookie: SESSION_COOKIE_NAME + '=' + sealSession({
    absToken: 'admin-token',
    user: { id: 'admin-id', username: 'admin', type: 'admin' },
  }, config.sessionSecret),
};

describe('GrabJob recovery', () => {
  const apps: FastifyInstance[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function setup(status: SpokarrRequest['status'], appConfig = config) {
    const remote: SpokarrRequest = {
      id: 'request-1',
      asin,
      status,
      progress: 100,
      absId: null,
    };
    const spokarr = {
      createAndApproveRequest: vi.fn(async () => ({ ...remote })),
      getBook: vi.fn(async () => ({
        asin,
        title,
        request: { ...remote },
        status: { state: remote.status, absId: remote.absId },
      })),
      getRequests: vi.fn(async () => [{ ...remote }]),
    } as unknown as SpokarrClient;
    const triggerScan = vi.fn(async () => true);
    const findItemByAsinOrTitle = vi.fn(async () => {
      if (triggerScan.mock.calls.length === 0) {
        throw new Error('Import lookup performed before the scan');
      }
      return null;
    });
    const abs = {
      sessionIsAdmin: async () => true,
      triggerScan,
      findItemByAsinOrTitle,
    } as unknown as AbsClient;
    async function openApp() {
      const db = openDatabase(appConfig.dbPath);
      const app = await buildApp({
        config: appConfig,
        db,
        spokarr,
        abs,
        grabPollIntervalMs: minute,
      });
      apps.push(app);
      return { app, db };
    }
    const { app, db } = await openApp();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    return { app, remote, triggerScan, db, openApp };
  }

  async function startGrab(app: FastifyInstance) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/jobs/grab',
      headers,
      payload: { title, asins: [asin] },
    });
    expect(response.statusCode).toBe(200);
    await vi.advanceTimersByTimeAsync(0);
  }

  async function savedGrab(app: FastifyInstance) {
    const response = await app.inject({ url: '/api/saved', headers });
    expect(response.statusCode).toBe(200);
    return response.json().items[0].unstartedGrab;
  }

  function pushbulletConfig() {
    const directory = mkdtempSync(join(tmpdir(), 'audiostream-failure-'));
    directories.push(directory);
    return {
      ...config,
      pushbulletApiKey: 'test-key',
      dbPath: join(directory, 'app.sqlite'),
    };
  }

  it('saves a missing recording privately and exposes unavailable delivery', async () => {
    const { app } = await setup('downloading');
    const payload = { query: 'Sheepfarmers daughter', title, author: 'Elizabeth Moon', performance: 'GraphicAudio' };
    const submit = (body = payload) => app.inject({ method: 'POST', url: '/api/recording-requests', headers, payload: body });
    const response = await submit();
    expect(response.statusCode).toBe(200);
    const { request } = response.json();
    expect(request).toMatchObject({ ...payload, deliveryStatus: 'unavailable' });
    const saved = await app.inject({ url: '/api/saved', headers });
    expect(saved.json().items).toMatchObject([{ book: { title }, recordingRequest: { id: request.id } }]);

    const bob = sealSession({
      absToken: 'bob-token',
      user: { id: 'bob-id', username: 'bob', type: 'user' },
    }, config.sessionSecret);
    const bobHeaders = { cookie: SESSION_COOKIE_NAME + '=' + bob };
    expect((await app.inject({ url: '/api/saved', headers: bobHeaders })).json()).toEqual({ items: [] });
    const duplicate = await app.inject({
      method: 'POST', url: '/api/recording-requests', headers: bobHeaders,
      payload: { ...payload, query: 'Different search', title: 'SHEEPFARMER’S DAUGHTER' },
    });
    expect(duplicate.json().request).toMatchObject({ id: request.id, query: 'Different search' });
    expect((await submit({ ...payload, performance: 'Jennifer Van Dyck' })).json().request.id).not.toBe(request.id);
    expect((await app.inject({ url: '/api/owner/recording-requests', headers: bobHeaders })).statusCode).toBe(401);
  });

  it('alerts the administrator when Saved recovers a failure that occurred during downtime', async () => {
    const push = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    const { app, remote, openApp } = await setup('downloading', pushbulletConfig());
    await startGrab(app);
    await apps.pop()!.close();
    remote.status = 'not_found';

    const recovered = await openApp();
    expect(await savedGrab(recovered.app)).toMatchObject({ status: 'failed' });
    const saved = await recovered.app.inject({ url: '/api/saved', headers });
    expect(saved.json().items).toMatchObject([{
      recordingRequest: { deliveryStatus: 'delivered' },
    }]);
    expect(push).toHaveBeenCalledWith(
      'https://api.pushbullet.com/v2/pushes',
      expect.objectContaining({
        body: expect.stringContaining(title),
      })
    );
  });

  it('deduplicates a recording across restarts and new acquisition attempts', async () => {
    const push = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    const { app, remote, openApp } = await setup('downloading', pushbulletConfig());
    await startGrab(app);
    remote.status = 'failed';
    await vi.advanceTimersByTimeAsync(minute);
    expect(await savedGrab(app)).toMatchObject({ status: 'failed' });
    expect(push).toHaveBeenCalledTimes(1);
    await apps.pop()!.close();

    const recovered = await openApp();
    expect((await recovered.app.inject({ url: jobUrl, headers })).statusCode).toBe(200);
    expect(push).toHaveBeenCalledTimes(1);
    await apps.pop()!.close();

    remote.id = 'request-2';
    const nextAttempt = await openApp();
    expect((await nextAttempt.app.inject({ url: jobUrl, headers })).statusCode).toBe(200);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('lets the owner retry delivery for a failed acquisition after restart', async () => {
    const push = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    const { app, remote, openApp } = await setup('downloading', pushbulletConfig());
    await startGrab(app);
    await apps.pop()!.close();
    remote.status = 'failed';

    const recovered = await openApp();
    expect(await savedGrab(recovered.app)).toMatchObject({ status: 'failed' });
    expect(push).toHaveBeenCalledTimes(1);
    await apps.pop()!.close();

    const retry = await openApp();
    expect(await savedGrab(retry.app)).toMatchObject({ status: 'failed' });
    expect(push).toHaveBeenCalledTimes(1);
    const queue = await retry.app.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders });
    expect(queue.json().requests).toMatchObject([{ title, deliveryStatus: 'failed' }]);
    const { id } = queue.json().requests[0];
    const resent = await retry.app.inject({
      method: 'POST', url: '/api/owner/recording-requests/' + id + '/resend', headers: ownerHeaders,
    });
    expect(resent.json().request).toMatchObject({ id, deliveryStatus: 'delivered' });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight alert across concurrent recovery requests', async () => {
    let finishDelivery!: (response: Response) => void;
    const delivery = new Promise<Response>((resolve) => {
      finishDelivery = resolve;
    });
    const push = vi.fn(() => delivery);
    vi.stubGlobal('fetch', push);
    const { app, remote, openApp } = await setup('downloading', pushbulletConfig());
    await startGrab(app);
    await apps.pop()!.close();
    remote.status = 'failed';
    const { app: recovered } = await openApp();
    const first = recovered.inject({ url: jobUrl, headers });
    const second = recovered.inject({ url: jobUrl, headers });

    await vi.advanceTimersByTimeAsync(0);
    const queued = await recovered.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders });
    expect(queued.json().requests).toMatchObject([{ title, deliveryStatus: 'pending' }]);
    const saved = await recovered.inject({ url: '/api/saved', headers });
    expect(saved.json().items).toMatchObject([{
      recordingRequest: { id: queued.json().requests[0].id, deliveryStatus: 'pending' },
    }]);
    finishDelivery(new Response(null, { status: 200 }));
    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.json().job.status)).toEqual([
      'failed',
      'failed',
    ]);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('keeps a Saved GrabJob active past 15 minutes and marks it Ready at minute 16', async () => {
    const { app, remote } = await setup('downloading');
    await startGrab(app);

    await vi.advanceTimersByTimeAsync(15 * minute);
    expect(await savedGrab(app)).toMatchObject({ status: 'downloading' });

    remote.status = 'available';
    remote.absId = 'abs-item';
    await vi.advanceTimersByTimeAsync(minute);
    expect(await savedGrab(app)).toMatchObject({
      status: 'ready',
      libraryItemId: 'abs-item',
    });
  });

  it('recovers a Saved GrabJob persisted as failed by the former local deadline', async () => {
    const { app, remote, db } = await setup('available');
    remote.absId = 'abs-item';
    const edition = {
      asins: [asin],
      primaryAsin: asin,
      title,
      narrators: [],
      isGraphicAudio: false,
      isUnabridged: false,
      isUsaRegion: false,
      releaseDate: null,
      minutes: null,
      partCount: 1,
      coverUrl: null,
      libraryItemId: null,
    };
    new SavedStore(db).startGrab(
      'alice-id',
      {
        id: 'book-1',
        title,
        subtitle: null,
        authors: [],
        series: [],
        summary: null,
        coverUrl: null,
        inLibrary: false,
        libraryItemId: null,
        defaultEdition: edition,
        editions: [edition],
      },
      {
        id: jobId,
        asins: [asin],
        title,
        status: 'failed',
        progress: 100,
        message: 'This download is taking longer than expected. It will finish in the background.',
        libraryItemId: null,
      }
    );

    expect(await savedGrab(app)).toMatchObject({
      status: 'ready',
      libraryItemId: 'abs-item',
    });
  });

  it.each(['processing', 'available'] as const)(
    'scans once during both live polling and restart recovery when Spokarr reports %s without an ABS ID',
    async (status) => {
      for (const recovering of [false, true]) {
        const { app, remote, triggerScan } = await setup(status);
        if (!recovering) await startGrab(app);

        const response = await app.inject({ url: jobUrl, headers });
        expect(response.statusCode).toBe(200);
        expect(response.json().job).toMatchObject({
          status: 'processing',
          libraryItemId: null,
        });
        expect(triggerScan).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(minute);
        expect(triggerScan).toHaveBeenCalledTimes(1);

        remote.status = 'available';
        remote.absId = 'abs-item';
        await vi.advanceTimersByTimeAsync(minute);
        const ready = await app.inject({ url: jobUrl, headers });
        expect(ready.json().job).toMatchObject({
          status: 'ready',
          libraryItemId: 'abs-item',
        });
        expect(triggerScan).toHaveBeenCalledTimes(1);
        await app.close();
        apps.pop();
        vi.useRealTimers();
      }
    }
  );
});
