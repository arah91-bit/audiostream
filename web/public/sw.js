const SHELL_CACHE = 'audiostream-shell-v1';
const AUDIO_CACHE = 'audiostream-audio-v1';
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
            .filter((k) => k !== SHELL_CACHE && k !== AUDIO_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function serveCachedRange(cachedResponse, rangeHeader) {
  if (!rangeHeader) {
    return cachedResponse;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) {
    return cachedResponse;
  }
  const blob = await cachedResponse.blob();
  const total = blob.size;
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  const sliced = blob.slice(start, end + 1);
  const headers = new Headers(cachedResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(sliced.size));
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
        const audioCache = await caches.open(AUDIO_CACHE);
        const cached = await audioCache.match(url.pathname);
        if (cached) {
          return serveCachedRange(cached, request.headers.get('range'));
        }
        return fetch(request);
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
