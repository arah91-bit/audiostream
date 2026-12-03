const SHELL_CACHE = 'audiostream-shell-v1';
const LEGACY_AUDIO_CACHE = 'audiostream-audio-v1';
const AUDIO_CACHE_PREFIX = 'audiostream-audio-v2:';
const IDB_NAME = 'audiostream-offline-v1';
const IDB_STORE = 'kv';
const LAST_USER_KEY = 'audiostream:offline:last-user';
const SNAPSHOT_KEY_PREFIX = 'audiostream:offline:snapshot:';
const SHELL_ASSETS = ['/', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (/^audiostream-shell-v[0-9]+$/.test(key) && key !== SHELL_CACHE) ||
                (/^audiostream-audio-v[0-9]+$/.test(key) && key !== LEGACY_AUDIO_CACHE)
            )
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function findMediaCache(pathname) {
  return new Promise((resolve) => {
    const open = indexedDB.open(IDB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(IDB_STORE);
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(IDB_STORE, 'readonly');
      db.close();
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
      const store = tx.objectStore(IDB_STORE);
      const active = store.get(LAST_USER_KEY);
      active.onsuccess = () => {
        const userId = active.result?.id;
        if (!userId) {
          resolve(null);
          return;
        }
        const snapshot = store.get(`${SNAPSHOT_KEY_PREFIX}${userId}`);
        snapshot.onsuccess = () => {
          const download = snapshot.result?.downloads?.find(
            (record) => record.trackUrls.includes(pathname) || record.session.coverUrl === pathname
          );
          if (!download) {
            resolve(null);
            return;
          }
          // Earlier versions shared cached bytes. The active listener's own
          // download record is required to read any of those entries.
          resolve(
            download.mediaCacheVersion === 2
              ? `${AUDIO_CACHE_PREFIX}${userId}`
              : LEGACY_AUDIO_CACHE
          );
        };
      };
    };
  });
}

async function openOfflineMediaCache(pathname) {
  try {
    const cacheName = await findMediaCache(pathname);
    if (cacheName) return await caches.open(cacheName);
  } catch {
    // Storage may be unavailable. The request can still use the network.
  }
  return undefined;
}

async function countBodyBytes(body) {
  const reader = body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function sliceBody(body, start, end) {
  const reader = body.getReader();
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          throw new Error('Cached audio ended before the requested range');
        }

        const chunkStart = offset;
        offset += value.byteLength;
        if (offset <= start) continue;

        const from = Math.max(0, start - chunkStart);
        const to = Math.min(value.byteLength, end + 1 - chunkStart);
        controller.enqueue(
          from === 0 && to === value.byteLength ? value : value.slice(from, to)
        );
        if (offset > end) {
          controller.close();
          void reader.cancel().catch(() => {});
        }
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function serveCachedRange(cache, pathname, cachedResponse, rangeHeader) {
  const range = rangeHeader && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!range || (!range[1] && !range[2]) || !cachedResponse.body) {
    return cachedResponse;
  }

  const length = cachedResponse.headers.get('Content-Length');
  let total = length !== null && /^\d+$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(total)) {
    // Old entries without a length need a streaming count before the range
    // can be resolved. Reopen the entry instead of retaining the counted bytes.
    total = await countBodyBytes(cachedResponse.body);
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(total - 1, Number(range[2])) : total - 1;
  if (start >= total || start > end) {
    if (!cachedResponse.bodyUsed) void cachedResponse.body.cancel().catch(() => {});
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }

  if (cachedResponse.bodyUsed) {
    cachedResponse = await cache.match(pathname);
    if (!cachedResponse?.body) return Response.error();
  }
  const headers = new Headers(cachedResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(sliceBody(cachedResponse.body, start, end), {
    status: 206,
    statusText: 'Partial Content',
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Serve cached offline audio streams and covers
  if (
    url.pathname.startsWith('/api/player/stream/') ||
    url.pathname.startsWith('/api/covers/')
  ) {
    event.respondWith(
      (async () => {
        const cache = await openOfflineMediaCache(url.pathname);
        const cached = await cache?.match(url.pathname).catch(() => undefined);
        if (cached) {
          return serveCachedRange(cache, url.pathname, cached, request.headers.get('range'));
        }
        return fetch(request, { cache: 'no-store' });
      })()
    );
    return;
  }

  // App shell navigation: network-first, fallback to cached '/'
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(request);
          if (networkRes.ok) {
            const cache = await caches.open(SHELL_CACHE);
            cache.put('/', networkRes.clone()).catch(() => {});
          }
          return networkRes;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          return (await cache.match('/')) || Response.error();
        }
      })()
    );
    return;
  }

  // Static assets: cache-first with network fallback & update
  if (
    url.pathname.startsWith('/assets/') ||
    SHELL_ASSETS.includes(url.pathname)
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        const networkRes = await fetch(request);
        if (networkRes.ok) {
          cache.put(request, networkRes.clone()).catch(() => {});
        }
        return networkRes;
      })()
    );
  }
});
