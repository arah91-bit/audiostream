import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthUser, CatalogBook, OfflineDownloadRecord } from '@audiostream/shared';
import { downloadLibraryItem, removeDownloadedItem } from './downloadManager';
import { readOfflineSnapshot, setLastKnownUser, writeOfflineSnapshot } from './offlineStore';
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
    keys: async () => Array.from(entries.keys()),
    delete: async (name: string) => entries.delete(name),
    open: async (name: string) => {
      const cache = entries.get(name) ?? new Map<string, Response>();
      entries.set(name, cache);
      return {
        put: async (url: string, response: Response) => {
          cache.set(url, response.clone());
        },
        match: async (url: string) => cache.get(url)?.clone(),
        delete: async (url: string) => cache.delete(url),
      };
    },
  };
}

function createIndexedDb() {
  const values = new Map<string, unknown>();
  const db = {
    objectStoreNames: ['kv'],
    close() {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          put(value: unknown, key: string) {
            values.set(key, value);
            queueMicrotask(() => tx.oncomplete());
          },
          get(key: string) {
            const request = { result: values.get(key), onsuccess: () => {} };
            queueMicrotask(() => request.onsuccess());
            return request;
          },
        }),
      };
      return tx;
    },
  };
  return {
    open() {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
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
    fetch(url: string, headers?: HeadersInit) {
      return new Promise<Response>((resolve) => {
        handleFetch({
          request: new Request(new URL(url, origin), { headers }),
          respondWith: resolve,
        });
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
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
  expect(await (await worker.fetch(coverUrl)).text()).toBe('alice-cover');

  listener = bob;
  await setLastKnownUser(bob);
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);
  await downloadLibraryItem(bob.id, book, 'item-1');
  expect(await (await worker.fetch(trackUrl)).text()).toBe('bob-audio');
  expect(await (await worker.fetch(coverUrl)).text()).toBe('bob-cover');

  await removeDownloadedItem(bob.id, 'item-1');
  expect((await worker.fetch(trackUrl)).status).toBe(503);
  expect((await worker.fetch(coverUrl)).status).toBe(503);
  await setLastKnownUser(alice);
  const range = await worker.fetch(trackUrl, { range: 'bytes=0-4' });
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
])('rolls back the first track when the second %s and makes both playable on retry', async (_description, failedResponse, error) => {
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
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/download-session')) return Response.json({ session });
    if (url.endsWith('/ino-2')) {
      return secondTrackFails ? failedResponse() : new Response('second');
    }
    return new Response('first');
  });
  await setLastKnownUser(alice);
  await writeOfflineSnapshot(alice.id, { downloads: [] });
  const worker = startWorker(async () => new Response(null, { status: 503 }));
  await worker.ready();

  await expect(downloadLibraryItem(alice.id, book, 'item-1')).rejects.toThrow(error);
  expect(readOfflineSnapshot(alice.id).downloads).toEqual([]);
  const cache = await caches.open('audiostream-audio-v2:u1');
  expect(await cache.match(trackUrl)).toBeUndefined();
  expect(await cache.match(secondTrackUrl)).toBeUndefined();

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
