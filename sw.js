const CACHE_NAME = 'card-workbench-pages-v1.2.10';
const APP_SHELL = ['./', './index.html', './workbench.html', './site.webmanifest', './icon-192.png', './icon-512.png'];
const SHELL_URLS = new Set(APP_SHELL.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL.map(path => new Request(new URL(path, self.registration.scope), { cache: 'reload' }))))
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
  if (event.request.method !== 'GET') return;
  if (event.request.mode === 'navigate') url.search = '';
  if (!SHELL_URLS.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    let response;
    try {
      response = await fetch(event.request, { cache: 'no-store' });
    } catch { /* Offline. */ }
    if (response?.ok) {
      if (!response.redirected) await cache.put(url, response.clone()).catch(() => {});
      return response;
    }
    return (await cache.match(url)) || response || Response.error();
  })());
});
