import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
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

describe('GET /api/home (app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests and returns continueListening + discoverRows without recentlyAdded', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        progress: new Map(),
        recentlyAdded: [
          {
            id: 'recent-1',
            title: 'Should Not Appear',
            subtitle: null,
            authorName: 'Author',
            narratorName: null,
            seriesName: null,
            duration: 1200,
            coverUrl: '/api/covers/recent-1',
            progress: null,
          },
        ],
      }),
      getMeProgress: vi.fn().mockResolvedValue(new Map()),
      searchLibrary: vi.fn().mockResolvedValue([]),
      getItem: vi.fn().mockResolvedValue(null),
    } as unknown as AbsClient;

    const spokarr = {
      discover: vi.fn().mockResolvedValue([
        {
          id: 'epic-fantasy',
          title: 'Epic Fantasy',
          items: [
            {
              asin: 'B003ZWFO7E',
              title: 'The Way of Kings',
              authors: ['Brandon Sanderson'],
              series: [{ title: 'The Stormlight Archive', seq: '1' }],
              minutes: 2700,
              abridged: false,
              region: 'us',
              release: '2010-08-31',
              status: { state: 'available', absId: 'abs-wok' },
            },
          ],
        },
      ]),
      search: vi.fn().mockResolvedValue([]),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs,
      spokarr,
    });
    apps.push(app);

    const unauth = await app.inject({ method: 'GET', url: '/api/home' });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).not.toHaveProperty('recentlyAdded');
    expect(body.continueListening).toEqual([]);
    expect(body).not.toHaveProperty('recommendationRows');
    expect(body.discoverRows).toHaveLength(1);
    expect(body.discoverRows[0].title).toBe('Epic Fantasy');
    expect(body.discoverRows[0].items[0]).toMatchObject({
      title: 'The Way of Kings',
      inLibrary: true,
      libraryItemId: 'abs-wok',
    });
  });

  it('returns listening history without catalog searches when discovery is unavailable', async () => {
    const config = makeTestConfig();
    const abs = {
      getHomeShelves: vi.fn().mockResolvedValue({
        continueListening: [],
        progress: new Map([
          [
            'abs-dune',
            {
              libraryItemId: 'abs-dune',
              currentTime: 1200,
              duration: 1200,
              progress: 1,
              isFinished: true,
              lastUpdate: 1700000500,
            },
          ],
        ]),
      }),
      getItem: vi.fn().mockResolvedValue({
        id: 'abs-dune',
        title: 'Dune',
        subtitle: null,
        authorName: 'Frank Herbert',
        narratorName: 'Scott Brick',
        seriesName: 'Dune #1',
        duration: 72000,
        coverUrl: '/api/covers/abs-dune',
        progress: {
          currentTime: 72000,
          duration: 72000,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000500,
        },
      }),
      searchLibrary: vi.fn().mockResolvedValue([]),
    } as unknown as AbsClient;

    const spokarr = {
      discover: vi.fn().mockRejectedValue(new Error('Spokarr down')),
      search: vi.fn().mockResolvedValue([]),
    } as unknown as SpokarrClient;

    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs,
      spokarr,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/home',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.continueListening).toEqual([]);
    expect(body.discoverRows).toEqual([]);
    expect(body.listeningHistory).toMatchObject([{ id: 'abs-dune', title: 'Dune' }]);
    expect(body).not.toHaveProperty('recommendationRows');
    expect(spokarr.search).not.toHaveBeenCalled();
    expect(abs.searchLibrary).not.toHaveBeenCalled();
  });
});
