import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthUser, CatalogBook, OfflineDownloadRecord } from '@audiostream/shared';
import { downloadLibraryItem, removeDownloadedItem } from './downloadManager';
import { setLastKnownUser, writeOfflineSnapshot } from './offlineStore';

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
    __AUDIOSTREAM_SHELL__: { cacheName: shellCacheName, assets: {} },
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
