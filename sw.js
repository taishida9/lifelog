// オフラインでも即起動できるよう、アプリ本体を版ごとにまとめてキャッシュする。
// 新しい版は「全ファイルをそろえて取得できたとき」だけ切り替わる（新旧のファイルが混ざって起動しなくなるのを防ぐ）。
// 地図 API（OpenStreetMap）などアプリ外への通信はキャッシュしない。
// ※ アプリのファイルを変えたら VERSION を必ず上げること。
const VERSION = '2026-12-14.2';
const CACHE = `lifelog-shell-${VERSION}`;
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
  './autobackup.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      // HTTP キャッシュを通さず最新を取る。1つでも失敗したら install 失敗 → 旧版のまま動き続ける
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lifelog-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const key = e.request.mode === 'navigate' ? './index.html' : e.request;
      const cached = await cache.match(key, { ignoreSearch: true });
      if (cached) return cached;
      try {
        return await fetch(e.request);
      } catch {
        return Response.error();
      }
    })(),
  );
});
