import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { AbsClient } from '../clients/abs.js';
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

function authCookie(config: AppConfig, userId = 'user-1'): string {
  const sealed = sealSession(
    {
      absToken: `token-${userId}`,
      user: { id: userId, username: 'alice', type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('progress proxy routes (app.inject + stubbed AbsClient)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it.each([[100, 200, 60], [200, 100, 80]])(
    'reconciles delayed chapter 8 (%s) against chapter 6 (%s) by change time',
    async (offlineAt, rewindAt, winningPosition) => {
      const config = makeTestConfig();
      let remote = { libraryItemId: 'item-1', currentTime: 70, duration: 100,
        progress: 0.7, isFinished: false, lastUpdate: 50 };
      const abs = {
        getItemProgress: async () => remote,
        updateProgress: async (_token: string, _itemId: string, update: { currentTime: number }) => {
          remote = { ...remote, currentTime: update.currentTime, lastUpdate: Date.now() };
        },
      } as unknown as AbsClient;
      const app = await buildApp({ config, db: openDatabase(':memory:'), abs });
      apps.push(app);

      const save = (currentTime: number, changedAt: number) => app.inject({
        method: 'POST',
        url: '/api/items/item-1/progress',
        headers: { cookie: authCookie(config) },
        payload: { currentTime, duration: 100, changedAt },
      });
      expect((await save(60, rewindAt)).statusCode).toBe(200);
      const result = await save(80, offlineAt);
      expect(result.statusCode).toBe(200);
      expect(result.json().position.currentTime).toBe(winningPosition);
      expect(remote.currentTime).toBe(winningPosition);
    }
  );

  it.each([false, true])('reconciles an interrupted write after restart (subsequent upstream edit: %s)', async (laterUpstreamEdit) => {
    const config = makeTestConfig();
    const directory = mkdtempSync(join(tmpdir(), 'audiostream-progress-'));
    const dbPath = join(directory, 'progress.db');
    let remote = { libraryItemId: 'item-1', currentTime: 70, duration: 100,
      progress: 0.7, isFinished: false, lastUpdate: 50 };
    let failRead = false;
    const abs = {
      getItemProgress: async () => {
        if (failRead) {
          failRead = false;
          throw new Error('Audiobookshelf temporarily unavailable');
        }
        return remote;
      },
      updateProgress: async (_token: string, _libraryItemId: string, update: { currentTime: number }) => {
        remote = { ...remote, currentTime: update.currentTime, lastUpdate: Date.now() };
        failRead = update.currentTime === 60;
      },
    } as unknown as AbsClient;
    let app = await buildApp({ config, db: openDatabase(dbPath), abs });
    apps.push(app);
    const save = (currentTime: number, changedAt: number) => app.inject({
      method: 'POST',
      url: '/api/items/item-1/progress',
      headers: { cookie: authCookie(config) },
      payload: { currentTime, duration: 100, changedAt },
    });

    try {
      expect((await save(60, 100)).statusCode).toBe(502);
      await app.close();
      if (laterUpstreamEdit) remote = { ...remote, lastUpdate: Date.now() + 1000 };
      app = await buildApp({ config, db: openDatabase(dbPath), abs });
      apps.push(app);

      const result = await save(80, 200);
      expect(result.statusCode).toBe(200);
      if (laterUpstreamEdit) {
        expect(result.json()).toMatchObject({
          applied: false, changedAt: remote.lastUpdate, position: { currentTime: 60 },
        });
      } else {
        expect(result.json()).toMatchObject({ applied: true, changedAt: 200, position: { currentTime: 80 } });
      }
    } finally {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not turn missing or invalid progress into a position reset', async () => {
    const config = makeTestConfig();
    const abs = { updateProgress: vi.fn(), syncSession: vi.fn() };
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs: abs as unknown as AbsClient });
    apps.push(app);
    const headers = { cookie: authCookie(config) };
    for (const url of ['/api/items/item-1/progress', '/api/player/session/session-1/sync']) {
      for (const payload of [{}, { currentTime: -1 }, { currentTime: '3' }, { currentTime: 1, duration: -5 }]) {
        expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400);
      }
    }
    for (const payload of [{ progress: 2 }, { isFinished: 'false' }]) {
      const response = await app.inject({
        method: 'POST', url: '/api/items/item-1/progress', headers, payload: { currentTime: 1, ...payload },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(abs.updateProgress).not.toHaveBeenCalled();
    expect(abs.syncSession).not.toHaveBeenCalled();
  });

  it('requires authentication for progress endpoints', async () => {
    const config = makeTestConfig();
    const absStub = {
      updateProgress: vi.fn(),
    } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const finishRes = await app.inject({
      method: 'POST',
      url: '/api/items/item-1/progress/finish',
    });
    expect(finishRes.statusCode).toBe(401);

    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/items/item-1/progress/reset',
    });
    expect(resetRes.statusCode).toBe(401);
    expect(absStub.updateProgress).not.toHaveBeenCalled();
  });

  it('marks an owned LibraryItem as finished via AbsClient', async () => {
    const config = makeTestConfig();
    const updateProgress = vi.fn().mockResolvedValue(undefined);
    const absStub = { updateProgress } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/progress/finish',
      headers: { cookie: authCookie(config, 'user-1') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, isFinished: true });
    expect(updateProgress).toHaveBeenCalledTimes(1);
    expect(updateProgress).toHaveBeenCalledWith('token-user-1', 'item-42', {
      isFinished: true,
    });
  });

  it('resets progress for an owned LibraryItem via AbsClient', async () => {
    const config = makeTestConfig();
    const updateProgress = vi.fn().mockResolvedValue(undefined);
    const absStub = { updateProgress } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/progress/reset',
      headers: { cookie: authCookie(config, 'user-1') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, isFinished: false });
    expect(updateProgress).toHaveBeenCalledTimes(1);
    expect(updateProgress).toHaveBeenCalledWith('token-user-1', 'item-42', {
      isFinished: false,
      currentTime: 0,
      progress: 0,
    });
  });

  it('returns 502 when Audiobookshelf progress update fails', async () => {
    const config = makeTestConfig();
    const updateProgress = vi
      .fn()
      .mockRejectedValue(new Error('ABS progress update failed (500)'));
    const absStub = { updateProgress } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/progress/finish',
      headers: { cookie: authCookie(config, 'user-1') },
    });

    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Failed to update progress' });
  });

  it('removes an owned LibraryItem from Continue Listening via ABS GET /api/me/progress/:id/remove-from-continue-listening', async () => {
    const config = makeTestConfig();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'u1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const abs = new AbsClient(config.absUrl, config.absLibraryId);
      const app = await buildApp({
        config,
        db: openDatabase(':memory:'),
        abs,
      });
      apps.push(app);

      const unauth = await app.inject({
        method: 'POST',
        url: '/api/items/item-42/progress/remove-from-continue-listening',
      });
      expect(unauth.statusCode).toBe(401);

      const res = await app.inject({
        method: 'POST',
        url: '/api/items/item-42/progress/remove-from-continue-listening',
        headers: { cookie: authCookie(config, 'user-1') },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://abs.test/api/me/progress/item-42/remove-from-continue-listening',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ Authorization: 'Bearer token-user-1' }),
        })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns 502 when ABS remove-from-continue-listening fails', async () => {
    const config = makeTestConfig();
    const removeFromContinueListening = vi
      .fn()
      .mockRejectedValue(new Error('ABS error'));
    const absStub = { removeFromContinueListening } as unknown as AbsClient;
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: absStub,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/items/item-42/progress/remove-from-continue-listening',
      headers: { cookie: authCookie(config, 'user-1') },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Failed to remove from Continue Listening' });
  });
});
