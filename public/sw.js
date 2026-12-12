const CACHE_NAME = 'tiltmate-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll([
        '/',
        '/sounds/tick.wav',
        '/sounds/punch.wav',
      ]);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function putInCache(request, response) {
  if (request.method === 'GET' && response.status === 200) {
    const clone = response.clone();
    caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const immutable =
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/sounds/'));

  if (immutable) {
    // Hashed / immutable files: cache-first.
    event.respondWith(
      caches.match(request).then(
        (cached) => cached || fetch(request).then((res) => putInCache(request, res))
      )
    );
    return;
  }

  // Everything else (index.html, manifest, ...): network-first so new
  // deployments are picked up, falling back to cache when offline.
  event.respondWith(
    fetch(request)
      .then((res) => putInCache(request, res))
      .catch(() => caches.match(request).then((cached) => cached || caches.match('/')))
  );
});
