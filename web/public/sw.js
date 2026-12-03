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

async function matchOfflineMedia(pathname) {
  try {
    const cacheName = await findMediaCache(pathname);
    if (cacheName) {
      const cache = await caches.open(cacheName);
      return await cache.match(pathname);
    }
  } catch {
    // Storage may be unavailable. The request can still use the network.
  }
  return undefined;
}

async function serveCachedRange(cachedResponse, rangeHeader) {
  if (!rangeHeader) {
    return cachedResponse;
  }
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return cachedResponse;
  }
  const buf = await cachedResponse.arrayBuffer();
  const total = buf.byteLength;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  const sliced = buf.slice(start, end + 1);
  const headers = new Headers(cachedResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(sliced.byteLength));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(sliced, {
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
        const cached = await matchOfflineMedia(url.pathname);
        if (cached) {
          return serveCachedRange(cached, request.headers.get('range'));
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
