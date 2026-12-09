/*
 * Unifia service worker: keeps the app shell available offline.
 *
 * Network-first on purpose: when the hub is reachable the browser always gets
 * the latest embedded assets (the hub serves them with ETags), and only when
 * it is not do we answer from the cache. The API is never cached.
 */
const CACHE = 'unifia-shell-v1';
const SHELL = ['/', '/app.css', '/app.js', '/lib.js', '/i18n.js', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

const isDynamic = (url) =>
  url.pathname.startsWith('/api/') ||
  url.pathname.startsWith('/remote/') ||
  url.pathname.startsWith('/node/');

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || isDynamic(url)) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then((cached) => {
          if (cached) return cached;
          // Offline deep links fall back to the shell.
          if (request.mode === 'navigate') return caches.match('/');
          return Response.error();
        })
      )
  );
});
