const CACHE_NAME = 'card-workbench-pages-v1.1.6';
const NETWORK_ONLY = new Set(['/api/', '/data/', '/user/', '/characters/', '/worlds/']);
const APP_SHELL = ['./', './index.html', './workbench.html', './site.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('card-workbench-pages-') && key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || [...NETWORK_ONLY].some(prefix => url.pathname.startsWith(prefix))) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request, { cache: 'no-store' });
      if (response.ok && event.request.destination !== 'image') {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(event.request, response.clone());
      }
      return response;
    } catch {
      return (await caches.match(event.request)) || caches.match('./workbench.html');
    }
  })());
});