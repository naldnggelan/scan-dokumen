/* ============================================================
   Service Worker — Scan Dokumen
   Agar aplikasi bisa diinstal dan tampilan tetap terbuka walau sinyal lemah.
   Strategi: ambil versi terbaru dari internet dulu (network-first),
   pakai salinan tersimpan bila offline. API GAS & CDN tidak disentuh.
   Naikkan VERSI setiap ada update besar agar cache lama dibersihkan.
   ============================================================ */
const VERSI = 'scan-dokumen-v26';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './config.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSI).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSI).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // GAS, Google, CDN: biarkan browser

  e.respondWith(
    fetch(req)
      .then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(VERSI).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: true })
          .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error()))
      )
  );
});
