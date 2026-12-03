import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CatalogBook, GrabJob, PlaybackSession } from '@audiostream/shared';
import { buildApp } from '../app.js';
import { AbsClient, mapAbsItem } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SavedStore } from '../db/saved-store.js';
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

function makeBook(): CatalogBook {
  return {
    id: 'author::book-1',
    title: 'Book One',
    subtitle: null,
    authors: ['Author'],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: true,
    libraryItemId: 'item-1',
    defaultEdition: {
      asins: ['B001'],
      primaryAsin: 'B001',
      title: 'Book One',
      narrators: [],
      isGraphicAudio: false,
      isUnabridged: true,
      isUsaRegion: true,
      releaseDate: null,
      minutes: 60,
      partCount: 1,
      coverUrl: null,
      libraryItemId: 'item-1',
    },
    editions: [],
  };
}

describe('player download proxy routes (app.inject)', () => {
  it.each([false, true])('serves a negotiated HLS playlist and its segments for the signed-in listener, forcing transcoding: %s', async (forceTranscode) => {
    const config = makeTestConfig();
    const app = await buildApp({ config });
    apps.push(app);
    const playlist = '#EXTM3U\n#EXTINF:6,\noutput-0.ts\n#EXT-X-ENDLIST';
    let segmentRequested = false;
    const upstream = vi.fn(async (url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-user-1');
      const path = new URL(url).pathname;
      if (path === '/api/items/item-1/play') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ supportedMimeTypes: ['audio/mpeg'], forceTranscode });
        return Response.json({
          id: 'hls-1', libraryItemId: 'item-1', duration: 3600, currentTime: 0,
          audioTracks: [{ index: 1, startOffset: 0, duration: 3600, mimeType: 'application/vnd.apple.mpegurl', contentUrl: '/hls/hls-1/output.m3u8' }],
        });
      }
      if (path === '/hls/hls-1/output.m3u8') return new Response(playlist);
      expect(path).toBe('/hls/hls-1/output-0.ts');
      if (!segmentRequested) {
        segmentRequested = true;
        return new Response(null, { status: 404 }); // The advertised segment is still transcoding
      }
      expect(new Headers(init?.headers).get('range')).toBe('bytes=1-2');
      return new Response(Uint8Array.of(2, 3), { status: 206, headers: { 'content-range': 'bytes 1-2/3' } });
    });
    vi.stubGlobal('fetch', upstream);
    const headers = { cookie: authCookie(config) };

    const response = await app.inject({
      method: 'POST', url: '/api/player/item-1/play', headers,
      payload: { supportedMimeTypes: ['audio/mpeg'], forceTranscode },
    });

    expect(response.statusCode).toBe(200);
    const track = response.json<{ session: PlaybackSession }>().session.tracks[0];
    expect(track).toMatchObject({ mimeType: 'application/vnd.apple.mpegurl', startOffset: 0 });
    const denied = await app.inject({ url: track.streamUrl, headers: { cookie: authCookie(config, 'user-2') } });
    expect(denied.statusCode).toBe(404);
    const manifest = await app.inject({ url: track.streamUrl, headers });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers['content-type']).toContain('application/vnd.apple.mpegurl');
    expect(manifest.body).toBe(playlist);
    const segmentUrl = new URL('output-0.ts', new URL(track.streamUrl, 'http://app.test')).pathname;
    const segment = await app.inject({ url: segmentUrl, headers: { ...headers, range: 'bytes=1-2' } });
    expect(segment.statusCode).toBe(206);
    expect(segment.headers['content-range']).toBe('bytes 1-2/3');
    expect(segment.rawPayload).toEqual(Buffer.from([2, 3]));
  });

  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('reads the signed-in user’s current progress and distinguishes missing progress from an upstream failure', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const progress = { libraryItemId: 'item-1', currentTime: 150, duration: 3600, progress: 150 / 3600, isFinished: false, lastUpdate: 200 };
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-user-1');
      switch (new URL(input).pathname) {
        case '/api/me/progress/item-1': return Response.json(progress);
        case '/api/me/progress/missing': return new Response(null, { status: 404 });
        default: return new Response(null, { status: 503 });
      }
    }));

    const read = (id: string, cookie = authCookie(config)) =>
      app.inject({ method: 'GET', url: `/api/items/${id}/progress`, headers: { cookie } });
    expect((await read('item-1', '')).statusCode).toBe(401);
    expect((await read('item-1')).json()).toEqual({ progress });
    expect((await read('missing')).json()).toEqual({ progress: null });
    expect((await read('failed')).statusCode).toBe(502);
  });

  it('batches authenticated progress writes and only acknowledges items saved by Audiobookshelf', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:') });
    apps.push(app);
    const fetchAbs = vi.fn(async (input: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-user-1');
      const path = new URL(input).pathname;
      if (path === '/api/me/progress/batch/update' && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual([
          { libraryItemId: 'item-1', currentTime: 150, duration: 3600, progress: 150 / 3600, isFinished: false },
          { libraryItemId: 'item-2', currentTime: 250, duration: 3600, progress: 250 / 3600, isFinished: true },
        ]);
        return new Response(null, { status: 200 });
      }
      if (path === '/api/me/progress/item-1' && !init?.method) {
        return Response.json({ currentTime: 150, isFinished: false });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchAbs);

    const response = await app.inject({
      method: 'POST',
      url: '/api/progress/batch',
      headers: { cookie: authCookie(config) },
      payload: { items: [
        { libraryItemId: 'item-1', currentTime: 150, duration: 3600, isFinished: false },
        { libraryItemId: 'item-2', currentTime: 250, duration: 3600, isFinished: true },
      ] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ updatedItemIds: ['item-1'] });
  });

  it.each([
    { currentTime: 1300, isFinished: true },
    { currentTime: 3598, isFinished: false },
  ])('starts a finished or nearly ended LibraryItem from 0:00 (%j)', async (progress) => {
    const config = makeTestConfig();
    const fetchAbs = vi.fn(async (input: string, init?: RequestInit) => {
      const pathname = new URL(input).pathname;
      if (pathname === '/api/me/progress/item-1' && !init?.method) {
        return Response.json({ libraryItemId: 'item-1', duration: 3600, ...progress });
      }
      if (pathname === '/api/items/item-1/play' && init?.method === 'POST') {
        return Response.json({
          id: 'sess-1',
          libraryItemId: 'item-1',
          duration: 3600,
          currentTime: progress.currentTime,
        });
      }
      if (pathname === '/api/me/progress/item-1' && init?.method === 'PATCH') {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected Audiobookshelf request: ${pathname}`);
    });
    vi.stubGlobal('fetch', fetchAbs);
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: new AbsClient(config.absUrl, config.absLibraryId),
    });
    apps.push(app);

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/player/item-1/play',
        headers: { cookie: authCookie(config) },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ session: { currentTime: 0 } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['sync', 'close'])('marks a LibraryItem finished after saving final session progress on %s', async (action) => {
    const config = makeTestConfig();
    const upstreamUpdates: { path: string; payload: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      upstreamUpdates.push({
        path: new URL(input).pathname,
        payload: JSON.parse(String(init?.body)),
      });
      return new Response(null, { status: 200 });
    }));
    const app = await buildApp({
      config,
      db: openDatabase(':memory:'),
      abs: new AbsClient(config.absUrl, config.absLibraryId),
    });
    apps.push(app);
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/player/session/sess-1/${action}`,
        headers: { cookie: authCookie(config) },
        payload: { currentTime: 3350, timeListened: 7, duration: 3600, finishedLibraryItemId: 'item-1' },
      });
      expect(res.statusCode).toBe(200);
      expect(upstreamUpdates).toEqual([
        { path: `/api/session/sess-1/${action}`, payload: { currentTime: 3350, timeListened: 7, duration: 3600 } },
        { path: '/api/me/progress/item-1', payload: { isFinished: true } },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requires auth and proxies downloadable audio files with attachment headers and Range support', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const audioBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const fetchAudioStream = vi.fn().mockResolvedValue(
      new Response(audioBytes, {
        status: 206,
        headers: {
          'content-type': 'audio/mp4',
          'content-length': '8',
          'content-range': 'bytes 0-7/100',
          'accept-ranges': 'bytes',
        },
      })
    );

    const abs = { fetchAudioStream } as unknown as AbsClient;
    const app = await buildApp({ config, db, abs });
    apps.push(app);

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/player/download/item-1/ino-1',
    });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/player/download/item-1/ino-1',
      headers: {
        cookie: authCookie(config),
        range: 'bytes=0-7',
      },
    });

    expect(res.statusCode).toBe(206);
    expect(fetchAudioStream).toHaveBeenCalledWith(
      'token-user-1',
      'item-1',
      'ino-1',
      'bytes=0-7'
    );
    expect(res.headers['content-type']).toBe('audio/mp4');
    expect(res.headers['content-range']).toBe('bytes 0-7/100');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['cache-control']).toContain('private');
    expect(new Uint8Array(res.rawPayload)).toEqual(audioBytes);
  });

  it('closes the authenticated ABS session with its final listening update', async () => {
    const config = makeTestConfig();
    const fetchAbs = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchAbs);
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs });
    apps.push(app);
    const progress = { currentTime: 123, timeListened: 3, duration: 3600 };

    const res = await app.inject({
      method: 'POST',
      url: '/api/player/session/sess-1/close',
      headers: { cookie: authCookie(config) },
      payload: progress,
    });

    expect(res.statusCode).toBe(200);
    expect(fetchAbs.mock.calls).toEqual([[
      'http://abs.test/api/session/sess-1/close',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer token-user-1', 'Content-Type': 'application/json' },
        body: JSON.stringify(progress),
      },
    ]]);
  });

  it('returns offline audio metadata without opening a session or clearing unstarted grabs', async () => {
    const config = makeTestConfig();
    const db = openDatabase(':memory:');
    const savedStore = new SavedStore(db);
    const grab: GrabJob = {
      id: 'job-1',
      title: 'Book One',
      asins: ['B001'],
      status: 'ready',
      progress: 100,
      message: 'Ready',
      libraryItemId: 'item-1',
    };
    savedStore.upsertGrab('user-1', makeBook(), grab);

    const session: PlaybackSession = {
      sessionId: 'offline-item-1',
      libraryItemId: 'item-1',
      title: 'Book One',
      authorName: 'Author',
      authors: ['Author'],
      narratorName: null,
      seriesName: null,
      series: [],
      coverUrl: '/api/covers/item-1',
      duration: 3600,
      currentTime: 25,
      chapters: [],
      tracks: [
        {
          index: 0,
          ino: 'ino-1',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-1/ino-1',
          sizeBytes: 500000000,
        },
      ],
    };

    const fetchAbs = vi.fn().mockResolvedValue(Response.json({
      id: 'item-1',
      userMediaProgress: { currentTime: 25 },
      media: {
        duration: 3600,
        metadata: { title: 'Book One', authorName: 'Author' },
        chapters: [],
        tracks: [{
          index: 0,
          ino: 'ino-1',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mp4',
          metadata: { size: 500000000 },
        }],
      },
    }));
    vi.stubGlobal('fetch', fetchAbs);
    const abs = new AbsClient(config.absUrl, config.absLibraryId);
    const app = await buildApp({ config, db, abs });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/player/item-1/download-session',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ session });
    expect(fetchAbs.mock.calls).toEqual([[
      'http://abs.test/api/items/item-1?expanded=1&include=progress',
      { headers: { Authorization: 'Bearer token-user-1' } },
    ]]);
    // Unstarted grab should still be present until playback actually starts
    expect(savedStore.get('user-1', 'author::book-1')?.unstartedGrab?.id).toBe(
      'job-1'
    );
  });

  it('extracts structured authors, narrators, and series from ABS /play response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'sess-abs-1',
          libraryItemId: '9e13b1f9-3bb4-49fd-82fd-438bbb675c78',
          duration: 44692.5,
          currentTime: 36558.9,
          displayTitle: 'Engaging the Enemy',
          displayAuthor: 'Elizabeth Moon',
          mediaMetadata: {
            title: 'Engaging the Enemy',
            authors: [{ id: 'auth-1', name: 'Elizabeth Moon' }],
            narrators: ['Full Cast'],
            series: [{ id: 'ser-1', name: "Vatta's War", sequence: '3' }],
          },
          chapters: [],
          audioTracks: [],
        }),
        { status: 200 }
      )
    ).mockResolvedValueOnce(Response.json({
      libraryItemId: '9e13b1f9-3bb4-49fd-82fd-438bbb675c78',
      duration: 44692.5,
      currentTime: 36558.9,
      isFinished: false,
    }));

    try {
      const client = new AbsClient('http://abs.test', 'lib-1');
      const session = await client.startPlayback(
        'token-1',
        '9e13b1f9-3bb4-49fd-82fd-438bbb675c78'
      );

      expect(session.currentTime).toBe(36558.9);
      expect(session.authorName).toBe('Elizabeth Moon');
      expect(session.authors).toEqual(['Elizabeth Moon']);
      expect(session.narratorName).toBe('Full Cast');
      expect(session.seriesName).toBe("Vatta's War #3");
      expect(session.series).toEqual([{ title: "Vatta's War", seq: '3' }]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('normalizes empty seriesName strings to null in mapAbsItem', () => {
    const mapped = mapAbsItem({
      id: 'item-no-series',
      media: {
        duration: 1200,
        metadata: {
          title: 'The Art of Living',
          authorName: 'Thich Nhat Hanh',
          seriesName: '',
        },
      },
    });
    expect(mapped.seriesName).toBeNull();
  });
});
