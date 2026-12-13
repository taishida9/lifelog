// オフラインでも即起動できるよう、アプリ本体をキャッシュする。
// 起動はキャッシュから（速い）、裏で最新版を取りに行き、次回起動時に反映（stale-while-revalidate）。
// 地図 API（OpenStreetMap）などアプリ外への通信はキャッシュしない。
const CACHE = 'lifelog-shell-v2';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './db.js',
  './places.js',
  './photos.js',
  './zip.js',
  './backup.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = e.request.mode === 'navigate' ? './index.html' : e.request;
      const cached = await cache.match(key, { ignoreSearch: true });
      const update = fetch(e.request)
        .then((res) => {
          if (res.ok) cache.put(key, res.clone());
          return res;
        })
        .catch(() => cached || Response.error());
      if (cached) {
        e.waitUntil(update.then(() => {}, () => {}));
        return cached;
      }
      return update;
    }),
  );
});
