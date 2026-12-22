import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient, AbsRawItem } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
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

  async function setup(status: SpokarrRequest['status'], appConfig = config, scheduleRetries = false) {
    const remote: SpokarrRequest = {
      id: 'request-1',
      asin,
      status,
      progress: 100,
      absId: null,
    };
    const catalog = { items: [] as SpokarrBook[] };
    const createAndApproveRequest = vi.fn(async () => ({ ...remote }));
    const search = vi.fn(async () => catalog.items);
    const spokarr = {
      search,
      createAndApproveRequest,
      getBook: vi.fn(async () => ({
        asin,
        title,
        release: catalog.items.find((book) => book.asin === asin)?.release,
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
    const library = new Map<string, AbsRawItem[]>();
    const getLibraryItems = vi.fn(async (token: string) => library.get(token) ?? []);
    const abs = {
      getAudioManifest: vi.fn(async (_token, id) => ({
        id, asin,
        session: {
          duration: 600,
          tracks: [{ index: 1, ino: 'track1', startOffset: 0, duration: 600 }],
          chapters: [{ id: 1, start: 0, end: 600, title: 'Chapter 1' }],
        },
      })),
      getLibraryItems,
      sessionIsAdmin: async () => true,
      triggerScan,
      findItemByAsinOrTitle,
    } as unknown as AbsClient;
    async function openApp() {
      const db = openDatabase(appConfig.dbPath);
      const app = await buildApp({
        config: appConfig,
        ...(scheduleRetries && { initialInstallationSettings: { absApiKey: 'service-test-key' } }),
        db,
        spokarr,
        abs,
        grabPollIntervalMs: minute,
      });
      apps.push(app);
      return { app, db };
    }
    const { app, db } = await openApp();
    vi.useFakeTimers({
      toFake: scheduleRetries
        ? ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
        : ['Date', 'setTimeout', 'clearTimeout'],
    });
    return { app, remote, triggerScan, db, openApp, library, getLibraryItems, catalog, search, createAndApproveRequest };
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

  it('requires an owned Saved grab to read or subscribe to a job, including after restart', async () => {
    const { app, openApp } = await setup('downloading', pushbulletConfig());
    const bob = sealSession({
      absToken: 'bob-token',
      user: { id: 'bob-id', username: 'bob', type: 'user' },
    }, config.sessionSecret);
    const bobHeaders = { cookie: SESSION_COOKIE_NAME + '=' + bob };
    await startGrab(app);
    const assertPrivate = async (instance: FastifyInstance) => {
      for (const url of [jobUrl, jobUrl + '/events']) {
        expect((await instance.inject({ url, headers: bobHeaders })).statusCode).toBe(404);
      }
      expect((await instance.inject({ url: jobUrl, headers })).statusCode).toBe(200);
    };
    await assertPrivate(app);
    await apps.pop()!.close();
    await assertPrivate((await openApp()).app);
  });

  it('saves unavailable Play requests privately without acquiring for queue entries or invalid inputs', async () => {
    const fetch = vi.fn(async () => { throw new Error('Unexpected provider call'); });
    vi.stubGlobal('fetch', fetch);
    const app = await buildApp({
      config: { ...config, spokarrUrl: '', spokarrAdminUser: '', spokarrAdminPass: '' },
      abs: { sessionIsAdmin: async () => true, getLibraryItems: async () => [] } as unknown as AbsClient,
    });
    apps.push(app);
    const bob = sealSession({
      absToken: 'bob-token',
      user: { id: 'bob-id', username: 'bob', type: 'user' },
    }, config.sessionSecret);
    const bobHeaders = { cookie: SESSION_COOKIE_NAME + '=' + bob };
    const play = (payload: Record<string, unknown>, listener = headers) => app.inject({
      method: 'POST', url: '/api/jobs/grab', headers: listener, payload,
    });
    expect((await play({ title, asins: ['invalid'] })).statusCode).toBe(400);
    expect((await play({ title, asins: [asin], play: false })).statusCode).toBe(409);
    const queue = () => app.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders });
    expect((await queue()).json().requests).toEqual([]);

    const first = (await play({ title, asins: [asin] })).json().job;
    expect(first).toMatchObject({ status: 'failed', message: 'Added to the automatic download queue.' });
    const events = await app.inject({ url: `/api/jobs/${first.id}/events`, headers });
    expect(events.statusCode).toBe(200);
    expect(events.body).toContain('"status":"failed"');
    expect((await app.inject({ url: '/api/saved', headers: bobHeaders })).json().items).toEqual([]);
    expect((await play({ title, asins: [asin] }, bobHeaders)).json().job.id).toBe(first.id);
    const { requests } = (await queue()).json();
    expect(requests).toMatchObject([{ title, deliveryStatus: 'unavailable' }]);
    expect(requests).toHaveLength(1);
    for (const listener of [headers, bobHeaders]) {
      expect((await app.inject({ url: '/api/saved', headers: listener })).json().items).toMatchObject([
        { recordingRequest: { id: requests[0].id }, unstartedGrab: { id: first.id, status: 'failed' } },
      ]);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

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

  it('clears only the requesting listener’s history and shows an explicitly requested title again', async () => {
    const { app } = await setup('downloading');
    const bobHeaders = { cookie: SESSION_COOKIE_NAME + '=' + sealSession({
      absToken: 'bob-token', user: { id: 'bob-id', username: 'bob', type: 'user' },
    }, config.sessionSecret) };
    const submit = (listener: typeof headers) => app.inject({
      method: 'POST', url: '/api/recording-requests', headers: listener, payload: { title, author: 'Elizabeth Moon' },
    });
    const id = (await submit(headers)).json().request.id;
    expect((await submit(bobHeaders)).json().request.id).toBe(id);
    const clear = { method: 'POST' as const, url: '/api/saved/recording-requests/clear', payload: { requestIds: [id] } };
    expect((await app.inject(clear)).statusCode).toBe(401);
    expect((await app.inject({ ...clear, headers })).statusCode).toBe(200);
    const entry = async (listener: typeof headers) => (await app.inject({ url: '/api/saved', headers: listener })).json().items[0].recordingRequest;
    expect((await entry(headers)).hidden).toBe(true);
    expect((await entry(bobHeaders)).hidden).toBeUndefined();
    expect((await app.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders })).json().requests[0].id).toBe(id);
    await submit(headers);
    expect((await entry(headers)).hidden).toBeUndefined();
  });

  it('links an existing request while verifying the item for each requester on Saved refresh', async () => {
    const { app, library } = await setup('downloading');
    const bobHeaders = { cookie: SESSION_COOKIE_NAME + '=' + sealSession({
      absToken: 'bob-token',
      user: { id: 'bob-id', username: 'bob', type: 'user' },
    }, config.sessionSecret) };
    const payload = { title: 'The requested title', author: 'Elizabeth Moon' };
    const submit = (listener = headers) => app.inject({
      method: 'POST', url: '/api/recording-requests', headers: listener, payload,
    });
    const first = (await submit()).json();
    expect((await submit(bobHeaders)).json().request.id).toBe(first.request.id);
    const item = { id: 'library-recording', media: { duration: 600, metadata: { title, authorName: 'Elizabeth Moon' } } };
    library.set('admin-token', [item]);
    library.set('alice-token', [item]);
    const link = (listener: typeof headers) => app.inject({
      method: 'POST', url: `/api/owner/recording-requests/${first.request.id}/link`,
      headers: listener, payload: { libraryItemId: item.id },
    });

    expect((await link(bobHeaders)).statusCode).toBe(401);
    expect((await link(ownerHeaders)).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders })).json()).toEqual({ requests: [] });

    const saved = async (listener: typeof headers) => (await app.inject({ url: '/api/saved', headers: listener })).json().items;
    expect(await saved(headers)).toMatchObject([{
      id: first.item.id, book: { inLibrary: true, libraryItemId: item.id, title },
      recordingRequest: { status: 'fulfilled' },
    }]);
    expect(await saved(bobHeaders)).toMatchObject([{
      book: { inLibrary: false, libraryItemId: null, title: payload.title },
      recordingRequest: { status: 'unavailable' },
    }]);

    library.set('alice-token', []);
    expect(await saved(headers)).toMatchObject([{ book: { libraryItemId: null } }]);
  });

  it('fulfills a request on Saved sync only when a single library recording matches', async () => {
    const { app, library } = await setup('downloading');
    const item = {
      id: 'mary-edition',
      media: { duration: 900, metadata: { title, authorName: 'Elizabeth Moon', narratorName: 'Mary Reader' } },
    };
    const duplicate = { ...item, id: 'second-copy' };
    const payload = { title, author: 'Elizabeth Moon', performance: 'Mary Reader' };
    const { item: original } = (await app.inject({
      method: 'POST', url: '/api/recording-requests', headers, payload,
    })).json();
    const sync = () => app.inject({ method: 'POST', url: '/api/sync', headers, payload: {} });
    library.set('alice-token', [item, duplicate]);
    expect((await sync()).json().saved).toMatchObject([{ book: { inLibrary: false }, recordingRequest: { status: 'open' } }]);
    library.set('alice-token', [item, {
      ...duplicate, media: { ...item.media, metadata: { ...item.media.metadata, narratorName: 'Other Reader' } },
    }]);
    expect((await sync()).json().saved).toMatchObject([{
      id: original.id, book: { inLibrary: true, libraryItemId: item.id },
      recordingRequest: { status: 'fulfilled' },
    }]);
    expect((await app.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders })).json()).toEqual({ requests: [] });
  });

  it('checks the library before catalogs, starts a confident acquisition once, and leaves ambiguity open', async () => {
    const { app, catalog, library, search, getLibraryItems, createAndApproveRequest } = await setup('downloading');
    const payload = { title, author: 'Elizabeth Moon' };
    const submit = async () => (await app.inject({ method: 'POST', url: '/api/recording-requests', headers, payload })).json().request.id;
    const retry = (id: string) => app.inject({
      method: 'POST', url: `/api/owner/recording-requests/${id}/retry`, headers: ownerHeaders,
    });

    const id = await submit();
    library.set('admin-token', [{ id: 'library-1', media: { duration: 600, metadata: { title, authorName: payload.author } } }]);
    expect((await retry(id)).json().outcome).toBe('fulfilled');
    expect(search).not.toHaveBeenCalled();

    const secondId = await submit();
    library.set('admin-token', []);
    catalog.items = [
      { asin, title, authors: [payload.author], narrators: ['Mary Reader'] },
      { asin: 'B003C26RG5', title, authors: [payload.author], narrators: ['Other Reader'] },
    ];
    expect((await retry(secondId)).json().outcome).toBe('open');
    expect(createAndApproveRequest).not.toHaveBeenCalled();

    catalog.items.pop();
    const responses = await Promise.all([retry(secondId), retry(secondId)]);
    expect(responses.map((response) => response.json().outcome)).toEqual(['acquiring', 'acquiring']);
    expect(createAndApproveRequest).toHaveBeenCalledExactlyOnceWith(asin);
    expect(getLibraryItems.mock.invocationCallOrder.at(-1)).toBeLessThan(search.mock.invocationCallOrder.at(-1)!);
    expect(search.mock.invocationCallOrder.at(-1)).toBeLessThan(createAndApproveRequest.mock.invocationCallOrder[0]);
    await vi.advanceTimersByTimeAsync(minute * 3);
    expect(createAndApproveRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the request open until the acquired LibraryItem is visible and remembers the target across restart', async () => {
    const { app, openApp, catalog, remote, library } = await setup('downloading', {
      ...pushbulletConfig(), pushbulletApiKey: '',
    });
    const payload = { title, author: 'Elizabeth Moon' };
    const { request } = (await app.inject({ method: 'POST', url: '/api/recording-requests', headers, payload })).json();
    catalog.items = [{ asin, title, authors: [payload.author] }];
    const retry = await app.inject({
      method: 'POST', url: `/api/owner/recording-requests/${request.id}/retry`, headers: ownerHeaders,
    });
    expect(retry.json().outcome).toBe('acquiring');
    remote.absId = 'acquired-item';
    remote.status = 'available';
    await vi.advanceTimersByTimeAsync(minute);
    const queueUrl = '/api/owner/recording-requests';
    expect((await app.inject({ url: queueUrl, headers: ownerHeaders })).json().requests).toMatchObject([{ id: request.id }]);
    await apps.pop()!.close();

    const { app: restarted } = await openApp();
    library.set('alice-token', [{
      id: remote.absId, media: { duration: 600, metadata: { title: 'Different imported title' } },
    }]);
    expect((await restarted.inject({ url: '/api/saved', headers })).json().items).toMatchObject([{
      book: { libraryItemId: remote.absId }, recordingRequest: { status: 'fulfilled' },
    }]);
    expect((await restarted.inject({ url: queueUrl, headers: ownerHeaders })).json()).toEqual({ requests: [] });
  });

  it('keeps a dismissed request closed across restart and accepts a fresh request for the same recording', async () => {
    const { app, openApp, library, search, createAndApproveRequest } = await setup('downloading', {
      ...pushbulletConfig(), pushbulletApiKey: '',
    });
    const payload = { title, author: 'Elizabeth Moon' };
    const submit = (instance: FastifyInstance) => instance.inject({
      method: 'POST', url: '/api/recording-requests', headers, payload,
    });
    const { request, item } = (await submit(app)).json();
    const url = `/api/owner/recording-requests/${request.id}/dismiss`;
    expect((await app.inject({ method: 'POST', url, headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, headers: ownerHeaders })).statusCode).toBe(200);
    await apps.pop()!.close();

    const { app: reopened } = await openApp();
    library.set('alice-token', [{ id: 'library-1', media: { duration: 600, metadata: { title, authorName: payload.author } } }]);
    expect((await reopened.inject({ url: '/api/saved', headers })).json().items).toMatchObject([{
      id: item.id, book: { libraryItemId: null }, recordingRequest: { status: 'closed' },
    }]);
    expect((await reopened.inject({ url: '/api/owner/recording-requests', headers: ownerHeaders })).json()).toEqual({ requests: [] });
    expect((await submit(reopened)).json().request.id).not.toBe(request.id);
    expect(search).not.toHaveBeenCalled();
    expect(createAndApproveRequest).not.toHaveBeenCalled();
  });

  it('alerts the administrator when Saved recovers a failure that occurred during downtime', async () => {
    const push = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    const { app, remote, openApp } = await setup('downloading', pushbulletConfig());
    await startGrab(app);
    await apps.pop()!.close();
    remote.status = 'not_found';

    const recovered = await openApp();
    expect(await savedGrab(recovered.app)).toMatchObject({
      status: 'failed',
      message: 'Added to the automatic download queue.',
    });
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

  it('queues an unreleased edition for its catalog release without searching for a download', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const { app, catalog, createAndApproveRequest, db, openApp, remote } =
      await setup('not_found', pushbulletConfig(), true);
    vi.setSystemTime(new Date('2099-12-10T12:00:00Z'));
    catalog.items = [{ asin, title, release: '2099-12-15', authors: ['Elizabeth Moon'] }];

    await startGrab(app);

    expect(await savedGrab(app)).toMatchObject({
      message: 'Added to the automatic download queue. It will be available on or soon after December 15, 2099.',
    });
    expect(createAndApproveRequest).not.toHaveBeenCalled();
    expect(db.prepare('SELECT next_attempt_at FROM recording_request_schedule').get()).toMatchObject({
      next_attempt_at: Date.parse('2099-12-15'),
    });

    await apps.pop()!.close();
    const { app: restarted } = await openApp();
    await restarted.ready();
    vi.setSystemTime(Date.parse('2099-12-15') - 2 * minute);
    await vi.advanceTimersByTimeAsync(minute);
    expect(createAndApproveRequest).not.toHaveBeenCalled();

    remote.status = 'downloading';
    await vi.advanceTimersByTimeAsync(minute);
    expect(createAndApproveRequest).toHaveBeenCalledExactlyOnceWith(asin);
    expect(await savedGrab(restarted)).toMatchObject({ status: 'downloading' });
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
        const original = await setup(status, pushbulletConfig());
        const { remote, triggerScan } = original;
        await startGrab(original.app);
        if (recovering) await apps.pop()!.close();
        const { app } = recovering ? await original.openApp() : original;
        triggerScan.mockClear();
        const response = await app.inject({ url: jobUrl, headers });
        expect(response.statusCode).toBe(200);
        expect(response.json().job).toMatchObject({
          status: 'processing',
          libraryItemId: null,
        });
        expect(triggerScan).toHaveBeenCalledTimes(recovering ? 1 : 0);

        await vi.advanceTimersByTimeAsync(minute);
        expect(triggerScan).toHaveBeenCalledTimes(recovering ? 1 : 0);

        remote.status = 'available';
        remote.absId = 'abs-item';
        await vi.advanceTimersByTimeAsync(minute);
        const ready = await app.inject({ url: jobUrl, headers });
        expect(ready.json().job).toMatchObject({
          status: 'ready',
          libraryItemId: 'abs-item',
        });
        expect(triggerScan).toHaveBeenCalledTimes(recovering ? 1 : 0);
        await app.close();
        apps.pop();
        vi.useRealTimers();
      }
    }
  );
});
