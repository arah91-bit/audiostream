import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { AppConfig } from '../config.js';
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

const cookie = `${SESSION_COOKIE_NAME}=${sealSession({
  absServer: config.absUrl, absToken: 'listener-token',
  user: { id: 'listener', username: 'listener', type: 'user' },
}, config.sessionSecret)}`;

describe('listening statistics endpoints', () => {
  let app: FastifyInstance;
  const upstream = vi.fn<typeof fetch>();

  beforeEach(async () => {
    upstream.mockReset();
    vi.stubGlobal('fetch', upstream);
    app = await buildApp({ config });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  it.each([false, true])('returns the signed-in listener’s totals, activity, and finished books with legacy Audiobookshelf fallback: %s', async (legacy) => {
    upstream.mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer listener-token');
      if (url === 'http://abs.test/api/me/listening-stats') {
        return Response.json({
          totalTime: 5400,
          days: { '2026-11-05': 5400 },
          items: { book: { mediaMetadata: { title: 'The Blue Castle' } } },
        });
      }
      if (legacy && url === 'http://abs.test/api/me/progress') return new Response(null, { status: 404 });
      expect(url).toBe(`http://abs.test/api/me${legacy ? '' : '/progress'}`);
      return Response.json({
        mediaProgress: [
          { libraryItemId: 'book', isFinished: true, finishedAt: 1793923200000 },
          { libraryItemId: 'unfinished', isFinished: false, finishedAt: null },
          { libraryItemId: 'podcast', episodeId: 'episode', isFinished: true, finishedAt: 1793923200000 },
        ],
      });
    });

    const result = await app.inject({ url: '/api/stats/listening', headers: { cookie } });
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.json()).toMatchObject({
      totalTime: 5400,
      days: { '2026-11-05': 5400 },
      finishedBooks: [{ libraryItemId: 'book', title: 'The Blue Castle', finishedAt: 1793923200000 }],
    });
  });
  it('includes a manually finished audiobook with no sessions', async () => {
    upstream.mockImplementation(async (url, init) => {
      if (url === 'http://abs.test/api/me/listening-stats') {
        return Response.json({ totalTime: 0, days: {}, items: {} });
      }
      if (url === 'http://abs.test/api/me/progress') {
        return Response.json({
          mediaProgress: [{ libraryItemId: 'manual', isFinished: true, finishedAt: 1793923200000 }],
        });
      }
      expect(url).toBe('http://abs.test/api/items/batch/get');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ libraryItemIds: ['manual'] });
      return Response.json({ libraryItems: [{ id: 'manual', media: { metadata: { title: 'Persuasion' } } }] });
    });

    const response = await app.inject({ url: '/api/stats/listening', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().finishedBooks).toEqual([
      { libraryItemId: 'manual', title: 'Persuasion', finishedAt: 1793923200000 },
    ]);
  });

  it.each([
    ['/api/stats/year/2025', '/api/me/stats/year/2025', {
      totalListeningTime: 10800,
      numBooksFinished: 2,
      numBooksListened: 4,
      topAuthors: [{ name: 'L. M. Montgomery', time: 7200 }],
    }],
    ['/api/stats/sessions?page=1', '/api/me/listening-sessions?page=1', {
      total: 11, numPages: 2, page: 1, itemsPerPage: 10, sessions: [],
    }],
    ['/api/stats/items/book%20one/sessions?page=2', '/api/me/item/listening-sessions/book%20one?page=2', {
      total: 21, numPages: 3, page: 2, itemsPerPage: 10,
      sessions: [{ id: 's1', date: '2025-03-04', timeListening: 1200, startTime: 0, currentTime: 1200 }],
    }],
  ])('proxies %s using the signed-in listener', async (path, upstreamPath, data) => {
    upstream.mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer listener-token');
      expect(url).toBe(`http://abs.test${upstreamPath}`);
      return Response.json(data);
    });

    const anonymous = await app.inject({ url: path });
    expect(anonymous.statusCode).toBe(401);

    const response = await app.inject({ url: path, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(data);
  });

  it('rejects invalid years and session page numbers before contacting Audiobookshelf', async () => {
    for (const url of ['/api/stats/year/20.25', '/api/stats/sessions?page=-1']) {
      const response = await app.inject({ url, headers: { cookie } });
      expect(response.statusCode).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
});
