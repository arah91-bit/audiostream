import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server, type Socket } from 'socket.io';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions } from '../app.js';
import { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, sealSession, unsealSession } from '../lib/cookie.js';

const config: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  absUrl: '',
  absLibraryId: 'lib-1',
  spokarrUrl: 'http://spokarr.test',
  spokarrAdminUser: 'admin',
  spokarrAdminPass: 'pass',
  sessionSecret: 'test-secret-0123456789abcdef0123456789abcdef',
  pushbulletApiKey: '',
  dbPath: ':memory:',
};

function authCookie(userId: string) {
  return `${SESSION_COOKIE_NAME}=${sealSession({
    absServer: config.absUrl, absToken: `token-${userId}`,
    user: { id: userId, username: userId, type: 'user' },
  }, config.sessionSecret)}`;
}

describe('Audiobookshelf event stream', () => {
  let upstream: Server;
  let app: FastifyInstance;
  const requests: AbortController[] = [];

  afterEach(async () => {
    requests.splice(0).forEach((request) => request.abort());
    await app?.close();
    await upstream?.close();
  });

  async function start({ handleRequest, ...options }: Omit<BuildAppOptions, 'config'> & { handleRequest?: (request: IncomingMessage, response: ServerResponse) => boolean } = {}) {
    const http = createServer((request, response) => {
      if (handleRequest?.(request, response)) return;
      response.statusCode = request.url === '/api/me' && request.headers.authorization?.startsWith('Bearer token-') ? 200 : 401;
      response.end('{}');
    });
    upstream = new Server(http);
    const sockets = new Map<string, Socket>();
    upstream.on('connection', (socket) => {
      socket.on('auth', (token: string) => {
        const userId = token.replace(/^token-/, '');
        sockets.set(userId, socket);
        socket.emit('init', { userId, usersOnline: ['private'] });
      });
    });
    await new Promise<void>((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
    config.absUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    app = await buildApp({ ...options, config: { ...config } });
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    return { sockets, baseUrl };
  }

  async function connect(baseUrl: string, userId: string) {
    const controller = new AbortController();
    requests.push(controller);
    const response = await fetch(`${baseUrl}/api/events`, {
      headers: { cookie: authCookie(userId) },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('set-cookie')).toContain(SESSION_COOKIE_NAME);
    const events: unknown[] = [];
    const reader = response.body!.getReader();
    void (async () => {
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      }
    })().catch(() => {});
    return events;
  }

  it('routes sanitized progress and library updates only to their authenticated account', async () => {
    const { baseUrl, sockets } = await start();
    expect((await fetch(`${baseUrl}/api/events`)).status).toBe(401);
    const wrongAccount = await fetch(`${baseUrl}/api/events?userId=alice`, { headers: { cookie: authCookie('bob') } });
    expect(wrongAccount.status).toBe(409);
    const alice = await connect(baseUrl, 'alice');
    const aliceSecondTab = await connect(baseUrl, 'alice');
    const bob = await connect(baseUrl, 'bob');
    await vi.waitFor(() => {
      expect(alice).toEqual([{ type: 'resync' }]);
      expect(aliceSecondTab).toEqual([{ type: 'resync' }]);
      expect(bob).toEqual([{ type: 'resync' }]);
    });

    const data = { userId: 'alice', libraryItemId: 'book-1', currentTime: 85, lastUpdate: 1700000000000, isFinished: false };
    sockets.get('alice')!.emit('user_item_progress_updated', { data: { ...data, userId: 'bob' } });
    sockets.get('alice')!.emit('user_item_progress_updated', { data: { ...data, episodeId: 'podcast' } });
    sockets.get('alice')!.emit('user_item_progress_updated', { sessionId: 'remote-session', data, deviceDescription: 'private' });
    sockets.get('alice')!.emit('item_added', { id: 'private-other-library-item', libraryId: 'other-library' });
    sockets.get('alice')!.emit('items_added', [{ id: 'new-book', libraryId: 'lib-1', path: '/private' }]);
    const expected = [
      { type: 'resync' },
      { type: 'progress', libraryItemId: 'book-1', currentTime: 85, lastUpdate: 1700000000000, isFinished: false, sessionId: 'remote-session' },
      { type: 'library' },
    ];
    await vi.waitFor(() => {
      expect(alice).toEqual(expected);
      expect(aliceSecondTab).toEqual(expected);
    });
    expect(bob).toEqual([{ type: 'resync' }]);
  });

  it('uses the refreshed access token and returns the rotated encrypted cookie before streaming', async () => {
    const { baseUrl, sockets } = await start({
      handleRequest(request, response) {
        if (request.url !== '/auth/refresh' || request.headers['x-refresh-token'] !== 'old-refresh') return false;
        response.end(JSON.stringify({ user: { id: 'alice', username: 'alice', type: 'user', accessToken: 'token-alice', refreshToken: 'new-refresh' } }));
        return true;
      },
    });
    const session = sealSession({
      absServer: config.absUrl, absToken: 'expired',
      refreshToken: 'old-refresh',
      user: { id: 'alice', username: 'alice', type: 'user' },
    }, config.sessionSecret);
    const controller = new AbortController();
    requests.push(controller);
    const response = await fetch(`${baseUrl}/api/events`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.get('set-cookie')!.split(';')[0].slice(SESSION_COOKIE_NAME.length + 1);
    expect(unsealSession(cookie, config.sessionSecret)).toMatchObject({
      absToken: 'token-alice',
      refreshToken: 'new-refresh',
    });
    await vi.waitFor(() => expect(sockets.get('alice')?.connected).toBe(true));
  });

  it('closes only the signed-out account’s event stream', async () => {
    const { baseUrl, sockets } = await start();
    const alice = await connect(baseUrl, 'alice');
    const bob = await connect(baseUrl, 'bob');
    await vi.waitFor(() => {
      expect(alice).toEqual([{ type: 'resync' }]);
      expect(bob).toEqual([{ type: 'resync' }]);
    });
    const response = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST', headers: { cookie: authCookie('alice') },
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(sockets.get('alice')?.connected).toBe(false));
    expect(sockets.get('bob')?.connected).toBe(true);
  });

  it('reauthenticates the upstream Socket.IO connection after transport loss', async () => {
    const { baseUrl, sockets } = await start();
    const alice = await connect(baseUrl, 'alice');
    await vi.waitFor(() => expect(alice).toEqual([{ type: 'resync' }]));
    const first = sockets.get('alice')!;
    first.conn.close();
    await vi.waitFor(() => expect(alice).toEqual([{ type: 'resync' }, { type: 'resync' }]), { timeout: 4000 });
    expect(sockets.get('alice')!.id).not.toBe(first.id);
    sockets.get('alice')!.emit('item_updated', { id: 'book-1', libraryId: 'lib-1', media: { metadata: { title: 'Latest title' } } });
    await vi.waitFor(() => expect(alice.at(-1)).toEqual({ type: 'library' }));
  });

  it('invalidates Home for a manual progress edit without forwarding the Audiobookshelf user object', async () => {
    const { baseUrl, sockets } = await start();
    const alice = await connect(baseUrl, 'alice');
    await vi.waitFor(() => expect(alice).toEqual([{ type: 'resync' }]));
    sockets.get('alice')!.emit('user_updated', { id: 'bob' });
    sockets.get('alice')!.emit('user_updated', { id: 'alice', mediaProgress: [{ libraryItemId: 'book-1' }], bookmarks: ['private'] });
    await vi.waitFor(() => expect(alice).toEqual([{ type: 'resync' }, { type: 'resync' }]));
  });

  it('immediately rechecks the importing GrabJob for the account that can see the scan', async () => {
    const asin = 'B09CFYHSBQ';
    const title = 'An Imported Audiobook';
    const pending = { id: 'req-1', asin, status: 'processing' as const, progress: 100, absId: null };
    const spokarr = new SpokarrClient(config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass);
    vi.spyOn(spokarr, 'createAndApproveRequest').mockResolvedValue(pending);
    let imported = false;
    vi.spyOn(spokarr, 'getBook').mockImplementation(async () => ({
      asin, title, request: imported ? { ...pending, status: 'available', absId: 'private-import' } : pending,
    }));
    const { baseUrl, sockets } = await start({
      spokarr,
      grabPollIntervalMs: 60_000,
      handleRequest(request, response) {
        if (request.url?.startsWith('/api/items/private-import?')) {
          if (!imported || request.headers.authorization !== 'Bearer token-alice') {
            response.writeHead(403).end();
            return true;
          }
          response.end(JSON.stringify({
            id: 'private-import', media: {
              metadata: { title, asin }, duration: 600, chapters: [],
              tracks: [{ index: 1, ino: 'file-1', startOffset: 0, duration: 600, mimeType: 'audio/mp4' }],
            },
          }));
          return true;
        }
        if (!request.url?.startsWith('/api/libraries/')) return false;
        const canSeeImport = imported && request.headers.authorization === 'Bearer token-alice';
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ book: canSeeImport ? [{ libraryItem: { id: 'private-import', media: { metadata: { title, asin } } } }] : [] }));
        return true;
      },
    });
    const alice = await connect(baseUrl, 'alice');
    const bob = await connect(baseUrl, 'bob');
    await vi.waitFor(() => {
      expect(alice).toEqual([{ type: 'resync' }]);
      expect(bob).toEqual([{ type: 'resync' }]);
    });

    async function startGrab(userId: string) {
      const response = await fetch(`${baseUrl}/api/jobs/grab`, {
        method: 'POST', headers: { cookie: authCookie(userId), 'content-type': 'application/json' },
        body: JSON.stringify({ title, asins: [asin] }),
      });
      expect(response.status).toBe(200);
    }
    async function job(userId: string) {
      const response = await fetch(`${baseUrl}/api/jobs/grab-${asin}`, { headers: { cookie: authCookie(userId) } });
      expect(response.status).toBe(200);
      return (await response.json()).job;
    }

    await startGrab('alice');
    await startGrab('bob');
    await vi.waitFor(async () => {
      expect(await job('alice')).toMatchObject({ status: 'processing', libraryItemId: null });
      expect(await job('bob')).toMatchObject({ status: 'processing', libraryItemId: null });
    });
    imported = true;
    sockets.get('alice')!.emit('item_added', { id: 'private-import', libraryId: 'lib-1' });
    await vi.waitFor(async () => expect(await job('alice')).toMatchObject({ status: 'ready', libraryItemId: 'private-import' }));
    expect(await job('bob')).toMatchObject({ status: 'processing', libraryItemId: null });
  });

});
