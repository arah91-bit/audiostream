import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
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
});
