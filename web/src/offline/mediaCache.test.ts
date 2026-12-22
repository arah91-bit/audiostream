import { readEbook } from './ebookDownload';
import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthUser, CatalogBook, OfflineDownloadRecord } from '@audiostream/shared';
import { downloadAutomaticAudio, downloadLibraryItem, getOfflinePlaybackSession, reconcileDownloadedSession, readDownloadedTrack, removeDownloadedItem } from './downloadManager';
import { readOfflineSnapshot, setLastKnownUser, writeOfflineSnapshot } from './offlineStore';
import { createIndexedDb } from '../test/indexedDb';
import { offlineStorage, type OfflineWorkerManifest } from './storageContract';

const alice: AuthUser = { id: 'u1', username: 'alice', type: 'user' };
const bob: AuthUser = { id: 'u2', username: 'bob', type: 'user' };
const origin = 'https://audiostream.example';
const trackUrl = '/api/player/stream/item-1/ino-1';
const coverUrl = '/api/covers/item-1';

const book: CatalogBook = {
  id: 'abs::item-1',
  title: 'Shared audiobook',
  subtitle: null,
  authors: [],
  series: [],
  summary: null,
  coverUrl,
  inLibrary: true,
  libraryItemId: 'item-1',
  defaultEdition: {
    asins: ['B000000001'],
    primaryAsin: 'B000000001',
    title: 'Shared audiobook',
    narrators: [],
    isGraphicAudio: false,
    isUnabridged: true,
    isUsaRegion: true,
    releaseDate: null,
    minutes: null,
    partCount: 1,
    coverUrl,
    libraryItemId: 'item-1',
  },
  editions: [],
};

const legacyDownload: OfflineDownloadRecord = {
  libraryItemId: 'item-1',
  book,
  session: {
    sessionId: 'download-session',
    libraryItemId: 'item-1',
    title: 'Shared audiobook',
    authorName: 'Author',
    narratorName: 'Narrator',
    coverUrl,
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
        streamUrl: trackUrl,
      },
    ],
  },
  trackUrls: [trackUrl],
  totalBytes: 8,
  downloadedAt: 1700000000,
};

function createCacheStorage() {
  const entries = new Map<string, Map<string, Response>>();
  return {
    match: async (url: string, { cacheName }: { cacheName: string }) => entries.get(cacheName)?.get(url)?.clone(),
    keys: async () => Array.from(entries.keys()),
    delete: async (name: string) => entries.delete(name),
    open: async (name: string) => {
      const cache = entries.get(name) ?? new Map<string, Response>();
      entries.set(name, cache);
      return {
        put: async (url: string, response: Response) => {
          const headers = Object.fromEntries(response.headers.entries());
          const bytes = response.body ? await response.arrayBuffer() : null;
          cache.set(url, new Response(bytes, { status: response.status, headers }));
        },
        match: async (url: string) => cache.get(url)?.clone(),
        delete: async (url: string) => cache.delete(url),
      };
    },
  };
}


const shellCacheName = `audiostream-shell-v2:${'a'.repeat(64)}`;

function startWorker(fetch: typeof globalThis.fetch) {
  let handleFetch: (event: {
    request: Request;
    respondWith: (response: Promise<Response>) => void;
  }) => void;
  let activation: Promise<void>;
  runInNewContext(readFileSync('sw.js', 'utf8'), {
    __AUDIOSTREAM_WORKER_MANIFEST__: {
      cacheName: shellCacheName,
      assets: {},
      storage: offlineStorage,
    } satisfies OfflineWorkerManifest,
    self: {
      addEventListener(name: string, callback: typeof handleFetch) {
        if (name === 'fetch') handleFetch = callback;
        if (name === 'activate') {
          (callback as Function)({ waitUntil: (work: Promise<void>) => { activation = work; } });
        }
      },
      location: { origin },
      clients: { claim: async () => {} },
    },
    caches,
    indexedDB,
    fetch,
    URL,
    Response,
    Headers,
    ReadableStream,
  });
  return {
    ready: () => activation,
    navigate() {
      return new Promise<Response>((resolve) => {
        const request = new Request(origin);
        Object.defineProperty(request, 'mode', { value: 'navigate' });
        handleFetch({ request, respondWith: resolve });
      });
    },
    fetch(url: string | Request, headers?: HeadersInit) {
      return new Promise<Response>((resolve) => {
        handleFetch({
          request: typeof url === 'string' ? new Request(new URL(url, origin), { headers }) : url,
          respondWith: resolve,
        });
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('forwards an uncached audio seek with the original browser request', async () => {
  vi.stubGlobal('indexedDB', createIndexedDb());
  vi.stubGlobal('caches', createCacheStorage());
  const network = vi.fn(async () => new Response('tail', {
    status: 206,
    headers: { 'Content-Range': 'bytes 100-103/104' },
  }));
  const worker = startWorker(network);
  await worker.ready();
  const request = new Request(new URL(trackUrl, origin), {
    mode: 'no-cors',
    headers: { Range: 'bytes=100-' },
  });

  const response = await worker.fetch(request);

  expect(network).toHaveBeenCalledWith(request);
  expect(response.status).toBe(206);
  expect(response.headers.get('Content-Range')).toBe('bytes 100-103/104');
});

it('opens the offline shell during a proxy outage and keeps authorization errors intact', async () => {
  vi.stubGlobal('indexedDB', createIndexedDb());
  vi.stubGlobal('caches', createCacheStorage());
  const unavailable = startWorker(async () => new Response('gateway', { status: 502 }));
  await unavailable.ready();
  expect((await unavailable.navigate()).status).toBe(502);
  await (await caches.open(shellCacheName)).put('/', new Response('offline shell'));
  expect(await (await unavailable.navigate()).text()).toBe('offline shell');
  const forbidden = startWorker(async () => new Response('denied', { status: 403 }));
  expect((await forbidden.navigate()).status).toBe(403);
});

it('checks every track size and the per-listener storage limit before automatic downloads', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('indexedDB', createIndexedDb());
  vi.stubGlobal('caches', createCacheStorage());
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, {
    automaticAudioLimit: 12,
    downloads: [{ ...legacyDownload, libraryItemId: 'existing' }],
  });
  let sizeBytes: number | undefined;
  const load = vi.fn(async (url: string) => {
    if (url.endsWith('/download-session')) return Response.json({
      session: { ...legacyDownload.session, tracks: [{ ...legacyDownload.session.tracks[0], sizeBytes }] },
    });
    return new Response('abcd');
  });
  vi.stubGlobal('fetch', load);
  const automatic = () => downloadAutomaticAudio(alice.id, book, 'item-1', 12, vi.fn());
  expect(await automatic()).toBeNull();
  sizeBytes = 5;
  expect(await automatic()).toBeNull();
  expect(load.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/player/item-1/download-session'));
  sizeBytes = 4;
  expect((await automatic())?.totalBytes).toBe(4);
  expect(readOfflineSnapshot(alice.id).downloads.map(item => item.libraryItemId)).toEqual(['item-1', 'existing']);
});

it('uses downloaded tracks with the latest position even when the listener moved backward', async () => {
  vi.stubGlobal('indexedDB', createIndexedDb());
  await setLastKnownUser(alice);
  const session = { ...legacyDownload.session, currentTime: 210, positionChangedAt: 100, audioRevision: 'a' };
  await writeOfflineSnapshot(alice.id, { downloads: [{ ...legacyDownload, session }] });
  const local = () => getOfflinePlaybackSession(alice.id, 'item-1')!;
  const reconcile = (positionChangedAt: number, currentTime: number, audioRevision = 'a') =>
    reconcileDownloadedSession(alice.id, local(), Promise.resolve({
      session: { ...session, sessionId: 'live', positionChangedAt, currentTime, audioRevision },
    }));
  expect(await reconcile(101, 12)).toMatchObject({ sessionId: 'offline-item-1', currentTime: 12 });
  expect(await reconcile(99, 400)).toMatchObject({ sessionId: 'offline-item-1', currentTime: 12 });
  expect(await reconcile(102, 245, 'b')).toMatchObject({ sessionId: 'live', currentTime: 245 });
  expect(local().currentTime).toBe(12);
});

it('opens the download when a remote position check stalls', async () => {
  vi.stubGlobal('indexedDB', createIndexedDb());
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [legacyDownload] });
  const local = getOfflinePlaybackSession(alice.id, 'item-1')!;
  vi.useFakeTimers();
  try {
    const result = reconcileDownloadedSession(alice.id, local, new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(150);
    expect(await result).toBe(local);
  } finally {
    vi.useRealTimers();
  }
});

it('removes obsolete AudioStream caches during activation and preserves other caches', async () => {
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());

  const currentCaches = [
    shellCacheName,
    'audiostream-audio-v1',
    'audiostream-audio-v2:u1',
    'audiostream-audio-v2:u2',
    'sibling-app-shell-v1',
    'audiostream-shell-tools-v1',
    'audiostream-audio-tools-v1',
  ];
  await Promise.all(
    [...currentCaches, 'audiostream-shell-v1', `audiostream-shell-v2:${'b'.repeat(64)}`, 'audiostream-audio-v0'].map((name) =>
      caches.open(name)
    )
  );

  await startWorker(fetch).ready();

  expect(new Set(await caches.keys())).toEqual(new Set(currentCaches));
});

it('uses only the active listener’s cached media and preserves another download of the same book', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  let listener = alice;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/download-session')) {
      return Response.json({ session: legacyDownload.session });
    }
    return new Response(`${listener.username}-${url === coverUrl ? 'cover' : 'audio'}`);
  });
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();

  await setLastKnownUser(alice);
  await downloadLibraryItem(alice.id, book, 'item-1');
  expect(await (await worker.fetch(trackUrl)).text()).toBe('alice-audio');
  expect(await (await readDownloadedTrack(alice.id, 'item-1', trackUrl))?.text()).toBe('alice-audio');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('alice-cover');

  listener = bob;
  await setLastKnownUser(bob);
  expect(await readDownloadedTrack(alice.id, 'item-1', trackUrl)).toBeUndefined();
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);
  await downloadLibraryItem(bob.id, book, 'item-1');
  expect(await (await worker.fetch(trackUrl)).text()).toBe('bob-audio');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('bob-cover');

  await removeDownloadedItem(bob.id, 'item-1');
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);
  await setLastKnownUser(alice);
  const range = await worker.fetch(trackUrl + '?downloaded', { range: 'bytes=0-4' });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe('alice');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('alice-cover');

  await setLastKnownUser(null);
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);
});

it('serves previously cached media only while the active listener still has its download record', async () => {
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  const cache = await caches.open('audiostream-audio-v1');
  await cache.put(trackUrl, new Response('legacy-audio'));
  await cache.put(coverUrl, new Response('legacy-cover'));
  await writeOfflineSnapshot(alice.id, { downloads: [legacyDownload] });

  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();
  await setLastKnownUser(bob);
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);

  await setLastKnownUser(alice);
  expect(await (await worker.fetch(trackUrl)).text()).toBe('legacy-audio');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('legacy-cover');

  await writeOfflineSnapshot(bob.id, { downloads: [legacyDownload] });
  await removeDownloadedItem(alice.id, 'item-1');
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);

  await setLastKnownUser(bob);
  expect(await (await worker.fetch(trackUrl)).text()).toBe('legacy-audio');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('legacy-cover');
});

it('fails a download without Cache Storage and publishes no completed record', async () => {
  vi.stubGlobal('caches', undefined);
  vi.stubGlobal('indexedDB', createIndexedDb());
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/download-session')
      ? Response.json({ session: legacyDownload.session })
      : new Response('audio')
  );
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });

  await expect(downloadLibraryItem(alice.id, book, 'item-1')).rejects.toThrow(/Cache Storage/);
  expect(readOfflineSnapshot(alice.id).downloads).toEqual([]);
});

it.each([
  ['returns an HTTP error', () => new Response(null, { status: 503 }), '503'],
  ['ends early', () => new Response('short', { headers: { 'Content-Length': '6' } }), 'size'],
])('keeps partial audio hidden when the second track %s and resumes on retry', async (_description, failedResponse, error) => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  const secondTrackUrl = '/api/player/stream/item-1/ino-2';
  const session = {
    ...legacyDownload.session,
    tracks: [
      ...legacyDownload.session.tracks,
      { ...legacyDownload.session.tracks[0], index: 1, ino: 'ino-2', streamUrl: secondTrackUrl },
    ],
  };
  let secondTrackFails = true;
  const progress: number[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/download-session')) return Response.json({ session });
    if (url.endsWith('/ino-2')) {
      return secondTrackFails ? failedResponse() : new Response('second');
    }
    if (!secondTrackFails && url.endsWith('/ino-1')) {
      return new Response(null, { status: 503 });
    }
    return new Response('first');
  });
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();

  await expect(downloadLibraryItem(alice.id, book, 'item-1', (percent) => progress.push(percent))).rejects.toThrow(error);
  expect(readOfflineSnapshot(alice.id).downloads).toEqual([]);
  expect(progress.at(-1)).toBeGreaterThan(0);
  expect(progress).not.toContain(100);
  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toBeNull();
  expect((await worker.fetch(trackUrl)).status).toBe(503);

  secondTrackFails = false;
  await downloadLibraryItem(alice.id, book, 'item-1');
  expect(readOfflineSnapshot(alice.id).downloads[0].trackUrls).toEqual([trackUrl, secondTrackUrl]);
  expect(await (await worker.fetch(trackUrl)).text()).toBe('first');
  expect(await (await worker.fetch(secondTrackUrl)).text()).toBe('second');
});

it('serves a small late range from a large cached track and stops reading at the range end', async () => {
  vi.stubGlobal('indexedDB', createIndexedDb());
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [legacyDownload] });

  const chunkSize = 64 * 1024;
  const chunkCount = 4096;
  const requestedChunk = chunkCount - 2;
  const start = requestedChunk * chunkSize + 10;
  const end = start + 3;
  const total = chunkCount * chunkSize;
  const padding = new Uint8Array(chunkSize);
  let chunksRead = 0;
  let canceled = false;

  vi.stubGlobal('caches', {
    keys: async () => [],
    open: async () => ({
      match: async () =>
        new Response(new ReadableStream({
          pull(controller) {
            if (chunksRead > requestedChunk) {
              controller.error(new Error('Read beyond the end of the requested range'));
              return;
            }
            const chunk = chunksRead === requestedChunk ? new Uint8Array(chunkSize) : padding;
            if (chunksRead === requestedChunk) chunk.set([11, 22, 33, 44], 10);
            chunksRead++;
            controller.enqueue(chunk);
          },
          cancel() {
            canceled = true;
          },
        }, { highWaterMark: 0 }), {
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': String(total) },
        }),
    }),
  });
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();

  const response = await worker.fetch(trackUrl, { Range: `bytes=${start}-${end}` });
  expect(response.status).toBe(206);
  expect(response.headers.get('Content-Range')).toBe('bytes 268304394-268304397/268435456');
  expect(response.headers.get('Content-Length')).toBe('4');
  expect(response.headers.get('Content-Type')).toBe('audio/mp4');
  expect(response.headers.get('Accept-Ranges')).toBe('bytes');
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(11, 22, 33, 44));
  expect(chunksRead).toBe(4095);
  expect(canceled).toBe(true);
});

it('serves suffix ranges and rejects unsatisfiable ranges on an older entry without a track length', async () => {
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [legacyDownload] });
  const cache = await caches.open('audiostream-audio-v1');
  await cache.put(trackUrl, new Response('legacy-audio'));

  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();
  const suffix = await worker.fetch(trackUrl, { Range: 'bytes=-5' });
  expect(suffix.status).toBe(206);
  expect(suffix.headers.get('Content-Range')).toBe('bytes 7-11/12');
  expect(suffix.headers.get('Content-Length')).toBe('5');
  expect(await suffix.text()).toBe('audio');

  const unsatisfiable = await worker.fetch(trackUrl, { Range: 'bytes=12-' });
  expect(unsatisfiable.status).toBe(416);
  expect(unsatisfiable.headers.get('Content-Range')).toBe('bytes */12');
});

it('keeps a concurrent retry playable when an earlier attempt rolls back', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  const secondTrackUrl = '/api/player/stream/item-1/ino-2';
  const session = {
    ...legacyDownload.session,
    tracks: [
      ...legacyDownload.session.tracks,
      { ...legacyDownload.session.tracks[0], index: 1, ino: 'ino-2', streamUrl: secondTrackUrl },
    ],
  };
  let failSecondTrack!: (response: Response) => void;
  const failedTrack = new Promise<Response>((resolve) => { failSecondTrack = resolve; });
  let secondTrackRequests = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/download-session')) return Response.json({ session });
    if (url.endsWith('/ino-2')) {
      return ++secondTrackRequests === 1 ? failedTrack : new Response('second');
    }
    return new Response('first');
  });
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });

  const first = downloadLibraryItem(alice.id, book, 'item-1').catch((error) => error);
  await vi.waitFor(() => expect(secondTrackRequests).toBe(1));
  const retry = downloadLibraryItem(alice.id, book, 'item-1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  failSecondTrack(new Response(null, { status: 503 }));
  expect(await first).toBeInstanceOf(Error);
  await retry;

  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();
  expect(await (await worker.fetch(trackUrl)).text()).toBe('first');
  expect(await (await worker.fetch(secondTrackUrl)).text()).toBe('second');
});

it('resumes an interrupted single-track book from the saved byte range', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  const size = 4 * 1024 * 1024;
  const progress: number[] = [];
  const session = {
    ...legacyDownload.session,
    chapters: [{ id: 1, title: 'Beginning', start: 0, end: 3600 }],
  };

  let connected = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/download-session')) return Response.json({ session });
    if (url === coverUrl) return new Response(null, { status: 404 });

    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    if (!connected && range === 'bytes=0-4194303') {
      return new Response(new Uint8Array(size).fill(7), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-4194303/4194306', ETag: '"same-audio"' },
      });
    }
    if (connected && range === 'bytes=4194304-8388607') {
      return new Response(Uint8Array.of(8, 9), {
        status: 206,
        headers: { 'Content-Range': 'bytes 4194304-4194305/4194306', ETag: '"same-audio"' },
      });
    }
    throw new TypeError('Network disconnected');
  });

  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });
  await expect(downloadLibraryItem(alice.id, book, 'item-1', (percent) => progress.push(percent)))
    .rejects.toThrow('Network disconnected');
  expect(progress.at(-1)).toBeGreaterThan(0);
  expect(progress).not.toContain(100);
  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toBeNull();

  connected = true;
  await downloadLibraryItem(alice.id, book, 'item-1');
  const offlineWorker = startWorker(async () => new Response(null, { status: 503 }));
  await offlineWorker.ready();
  const response = await offlineWorker.fetch(trackUrl, { Range: 'bytes=4194303-4194305' });
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(7, 8, 9));
  expect(getOfflinePlaybackSession(alice.id, 'item-1')?.chapters).toEqual(session.chapters);
});

it.each([false, true])('checkpoints an interrupted download with no strong validator (ranges: %s)', async (supportsRange) => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  const size = 4 * 1024 * 1024;
  const progress: number[] = [];
  let interrupted = true;
  const session = { ...legacyDownload.session, chapters: [] };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/download-session')) return Response.json({ session });
    if (url === coverUrl) return new Response(null, { status: 404 });
    const prefix = new Uint8Array(size).fill(interrupted ? 7 : 6);
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    if (supportsRange && range === 'bytes=0-4194303') {
      return new Response(prefix, { status: 206, headers: { 'Content-Range': `bytes 0-${size - 1}/${size + 2}` } });
    }
    let sentPrefix = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentPrefix) {
          controller.enqueue(prefix);
          sentPrefix = true;
        } else if (interrupted) {
          controller.error(new Error('Network disconnected'));
        } else {
          controller.enqueue(Uint8Array.of(8, 9));
          controller.close();
        }
      },
    });
    return new Response(body, supportsRange
      ? { status: 206, headers: { 'Content-Range': `bytes 0-${size + 1}/${size + 2}` } }
      : { headers: { 'Content-Length': String(size + 2) } });
  });

  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });
  await expect(downloadLibraryItem(alice.id, book, 'item-1', (percent) => progress.push(percent)))
    .rejects.toThrow('Network disconnected');
  expect(progress.at(-1)).toBeGreaterThan(0);
  expect(progress).not.toContain(100);
  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toBeNull();

  interrupted = false;
  await downloadLibraryItem(alice.id, book, 'item-1');
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();
  const response = await worker.fetch(trackUrl, { Range: `bytes=${size - 1}-${size + 1}` });
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(6, 8, 9));
});

it('publishes completion only after the offline worker can read the chapter and audio manifest', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  const storage = createIndexedDb();
  vi.stubGlobal('indexedDB', storage);
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/download-session')
      ? Response.json({ session: legacyDownload.session })
      : new Response('audio')
  );
  await setLastKnownUser(alice);

  vi.stubGlobal('indexedDB', undefined);
  await expect(downloadLibraryItem(alice.id, book, 'item-1')).rejects.toThrow(/offline storage/i);
  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toBeNull();

  vi.stubGlobal('indexedDB', storage);
  await downloadLibraryItem(alice.id, book, 'item-1');
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();
  expect(await (await worker.fetch(trackUrl)).text()).toBe('audio');
});

it('preserves the playback timestamp when opening a downloaded audiobook offline', async () => {
  await writeOfflineSnapshot(alice.id, {
    downloads: [legacyDownload],
    playbackPositions: { 'item-1': { currentTime: 1200, changedAt: 1000, lastUpdate: 2000 } },
  });

  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toMatchObject({
    currentTime: 1200, positionChangedAt: 1000, positionLastUpdate: 2000,
  });
  expect(getOfflinePlaybackSession(bob.id, 'item-1')).toBeNull();
});

it('keeps audio when the PDF fails, retries only the ebook, and removes both', async () => {
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('caches', createCacheStorage());
  vi.stubGlobal('indexedDB', createIndexedDb());
  let audioRequests = 0;
  let available = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/download-session')) {
      audioRequests++;
      return Response.json({ session: legacyDownload.session });
    }
    if (url === '/api/ebooks') {
      return Response.json({ items: [{ book, status: 'ready', asset: { format: 'pdf', revision: 'v1' } }] });
    }
    if (url.startsWith('/api/ebooks/file?')) {
      return available ? new Response('pdf', { headers: { 'Content-Type': 'application/pdf' } })
        : new Response(null, { status: 503 });
    }
    return new Response('audio');
  });
  await setLastKnownUser(alice);
  const audio = await downloadLibraryItem(alice.id, book, 'item-1');
  expect(audio.ebook).toBeUndefined();
  expect(getOfflinePlaybackSession(alice.id, 'item-1')).toBeTruthy();
  available = true;
  const both = await downloadLibraryItem(alice.id, book, 'item-1');
  expect(audioRequests).toBe(1);
  expect(both.totalBytes).toBe(audio.totalBytes + 3);
  const ebook = both.ebook!;
  expect(await (await readEbook(alice.id, 'item-1', ebook)).text()).toBe('pdf');
  await setLastKnownUser(bob);
  await expect(readEbook(alice.id, 'item-1', ebook)).rejects.toThrow();
  await setLastKnownUser(alice);
  await removeDownloadedItem(alice.id, 'item-1');
  await expect(readEbook(alice.id, 'item-1', ebook)).rejects.toThrow();
});
