import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import type { AbsClient, AbsUserProgress } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient } from '../clients/spokarr.js';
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

function authCookie(config: AppConfig, userId = 'user-1', username = 'alice'): string {
  const sealed = sealSession(
    {
      absToken: `token-${userId}`,
      user: { id: userId, username, type: 'user' },
    },
    config.sessionSecret
  );
  return `${SESSION_COOKIE_NAME}=${sealed}`;
}

describe('author and series catalog routes (app.inject)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('GET /api/authors/:name requires auth and aggregates owned + unowned books with inLibrary and completion status', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const progressMap = new Map<string, AbsUserProgress>([
      [
        'abs-1',
        {
          libraryItemId: 'abs-1',
          currentTime: 3600,
          duration: 3600,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000000,
        },
      ],
    ]);

    const abs = {
      searchLibrary: vi.fn(async () => [
        {
          id: 'abs-1',
          media: {
            duration: 3600,
            metadata: {
              title: 'The Way of Kings',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #1',
            },
          },
        },
        {
          id: 'abs-only-1',
          media: {
            duration: 1800,
            metadata: {
              title: 'Elantris',
              authorName: 'Brandon Sanderson',
            },
          },
        },
      ]),
      getMeProgress: vi.fn(async () => progressMap),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B003ZWFO7E',
        title: 'The Way of Kings',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '1' }],
      },
      {
        asin: 'B00HWF0MHW',
        title: 'Words of Radiance',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2' }],
      },
      {
        asin: 'B0999NOISE',
        title: 'Writing Like Brandon Sanderson',
        authors: ['Someone Else'],
      },
    ];

    const spokarr = {
      search: vi.fn(async () => spokarrBooks),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/authors/Brandon%20Sanderson',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/authors/Brandon%20Sanderson',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.author).toBe('Brandon Sanderson');
    expect(body.items.map((b: { title: string }) => b.title)).toEqual([
      'Elantris',
      'The Way of Kings',
      'Words of Radiance',
    ]);

    const elantris = body.items.find((b: { title: string }) => b.title === 'Elantris');
    expect(elantris.inLibrary).toBe(true);
    expect(elantris.libraryItemId).toBe('abs-only-1');
    expect(elantris.progress).toBeNull();

    const wok = body.items.find((b: { title: string }) => b.title === 'The Way of Kings');
    expect(wok.inLibrary).toBe(true);
    expect(wok.libraryItemId).toBe('abs-1');
    expect(wok.progress).toMatchObject({ isFinished: true, progress: 1 });

    const wor = body.items.find((b: { title: string }) => b.title === 'Words of Radiance');
    expect(wor.inLibrary).toBe(false);
    expect(wor.libraryItemId).toBeNull();
    expect(wor.progress).toBeNull();
  });

  it('GET /api/series/:title orders books by sequence number (#1, #2, #3, ...) and annotates inLibrary and completion status', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');

    const progressMap = new Map<string, AbsUserProgress>([
      [
        'abs-wok',
        {
          libraryItemId: 'abs-wok',
          currentTime: 3600,
          duration: 3600,
          progress: 1,
          isFinished: true,
          lastUpdate: 1700000000,
        },
      ],
    ]);

    const abs = {
      searchLibrary: vi.fn(async () => [
        {
          id: 'abs-wok',
          media: {
            duration: 3600,
            metadata: {
              title: 'The Way of Kings',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #1',
            },
          },
        },
        {
          id: 'abs-row',
          media: {
            duration: 4000,
            metadata: {
              title: 'Rhythm of War',
              authorName: 'Brandon Sanderson',
              seriesName: 'The Stormlight Archive #4',
            },
          },
        },
      ]),
      getMeProgress: vi.fn(async () => progressMap),
    } as unknown as AbsClient;

    const spokarrBooks: SpokarrBook[] = [
      {
        asin: 'B00OATH3',
        title: 'Oathbringer',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '3' }],
      },
      {
        asin: 'B00COMP',
        title: 'Stormlight Companion',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: null }],
      },
      {
        asin: 'B00EDGED25',
        title: 'Edgedancer',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2.5' }],
      },
      {
        asin: 'B003ZWFO7E',
        title: 'The Way of Kings',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '1' }],
      },
      {
        asin: 'B00HWF0MHW',
        title: 'Words of Radiance',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'The Stormlight Archive', seq: '2' }],
      },
      {
        asin: 'B00MIST1',
        title: 'The Final Empire',
        authors: ['Brandon Sanderson'],
        series: [{ title: 'Mistborn', seq: '1' }],
      },
    ];

    const spokarr = {
      search: vi.fn(async () => spokarrBooks),
    } as unknown as SpokarrClient;

    const app = await buildApp({ config, db, abs, spokarr });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/series/The%20Stormlight%20Archive',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/series/The%20Stormlight%20Archive',
      headers: { cookie: authCookie(config) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.series).toBe('The Stormlight Archive');
    expect(body.items.map((b: { title: string }) => b.title)).toEqual([
      'The Way of Kings',
      'Words of Radiance',
      'Edgedancer',
      'Oathbringer',
      'Rhythm of War',
      'Stormlight Companion',
    ]);

    expect(body.items[0].inLibrary).toBe(true);
    expect(body.items[0].progress).toMatchObject({ isFinished: true });
    expect(body.items[1].inLibrary).toBe(false);
    expect(body.items[4].inLibrary).toBe(true);
    expect(body.items[4].libraryItemId).toBe('abs-row');
  });
});
