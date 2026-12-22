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
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('preserves unsatisfied byte ranges and releases the upstream error body', async () => {
    const config = makeTestConfig();
    const cancel = vi.fn();
    const fetchAudioStream = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      status: 416, headers: { 'content-range': 'bytes */100' },
    }));
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs: { fetchAudioStream } as unknown as AbsClient });
    apps.push(app);
    const res = await app.inject({
      url: '/api/player/download/item-1/ino-1',
      headers: { cookie: authCookie(config), range: 'bytes=120-' },
    });
    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */100');
    expect(cancel).toHaveBeenCalledOnce();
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
          etag: '"cached-track"',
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
        'if-range': '"cached-track"',
      },
    });

    expect(res.statusCode).toBe(206);
    expect(fetchAudioStream).toHaveBeenCalledWith(
      'token-user-1',
      'item-1',
      'ino-1',
      'bytes=0-7',
      '"cached-track"'
    );
    expect(res.headers['content-type']).toBe('audio/mp4');
    expect(res.headers['content-range']).toBe('bytes 0-7/100');
    expect(res.headers.etag).toBe('"cached-track"');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['cache-control']).toContain('private');
    expect(new Uint8Array(res.rawPayload)).toEqual(audioBytes);
  });

  it('returns download-session without clearing unstarted grabs', async () => {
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
      sessionId: 'sess-1',
      libraryItemId: 'item-1',
      title: 'Book One',
      authorName: 'Author',
      narratorName: null,
      coverUrl: '/api/covers/item-1',
      duration: 3600,
      currentTime: 0,
      chapters: [],
      tracks: [
        {
          index: 0,
          ino: 'ino-1',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mp4',
          streamUrl: '/api/player/stream/item-1/ino-1',
        },
      ],
    };

    const abs = {
      startPlayback: vi.fn().mockResolvedValue(session),
    } as unknown as AbsClient;
    const app = await buildApp({ config, db, abs });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/player/item-1/download-session',
      headers: { cookie: authCookie(config) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ session });
    // Unstarted grab should still be present until playback actually starts
    expect(savedStore.get('user-1', 'author::book-1')?.unstartedGrab?.id).toBe(
      'job-1'
    );
  });

  it('requires supplied chapter metadata for downloads and accepts an empty chapter list', async () => {
    const config = makeTestConfig();
    const app = await buildApp({ config, db: openDatabase(':memory:'), abs: new AbsClient(config.absUrl, config.absLibraryId) });
    apps.push(app);
    const playback = { id: 'sess-1', libraryItemId: 'item-1', audioTracks: [], duration: 3600 };
    const fetchStub = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => Response.json(playback))
      .mockImplementationOnce(async () => Response.json(playback))
      .mockImplementationOnce(async () => Response.json({ ...playback, chapters: [] }));
    const headers = { cookie: authCookie(config) };

    try {
      const live = await app.inject({ method: 'POST', url: '/api/player/item-1/play', headers });
      expect(live.statusCode).toBe(200);
      expect(live.json().session.chapters).toEqual([]);
      const download = () => app.inject({ url: '/api/player/item-1/download-session', headers });
      expect((await download()).statusCode).toBe(502);
      expect((await download()).json().session.chapters).toEqual([]);
    } finally {
      fetchStub.mockRestore();
    }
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
    );

    try {
      const client = new AbsClient('http://abs.test', 'lib-1');
      const session = await client.startPlayback(
        'token-1',
        '9e13b1f9-3bb4-49fd-82fd-438bbb675c78'
      );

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
