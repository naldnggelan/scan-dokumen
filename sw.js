/* ============================================================
   Service Worker — Scan Dokumen
   Agar aplikasi bisa diinstal dan tetap bisa dipakai tanpa internet.
   - File aplikasi (index, css, js): ambil versi terbaru dulu (network-first),
     pakai salinan tersimpan bila offline.
   - v3.20 · Pustaka PDF, deteksi tepi (OpenCV) & huruf: disimpan permanen di
     perangkat (cache-first, cache terpisah yang TIDAK dihapus saat update),
     disiapkan di latar belakang setelah aplikasi terbuka online.
   - API GAS, login Google & Google Drive tidak disentuh.
   Naikkan VERSI setiap ada update besar agar cache lama dibersihkan.
   ============================================================ */
const VERSI = 'scan-dokumen-v49';
const PUSTAKA = 'sd-pustaka-1';                   // naikkan HANYA bila alamat pustaka berubah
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
// Pustaka yang disiapkan untuk offline. cors: server mengizinkan dibaca penuh (bisa dipakai worker/fetch).
const SIAPKAN = [
  { url: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js', cors: true },
  { url: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js', cors: true },
  { url: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js', cors: true },
  { url: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js', cors: true },
  { url: 'https://docs.opencv.org/4.10.0/opencv.js', cors: false }
];
const HOST_CORS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.gstatic.com'];
const HOST_PUSTAKA = HOST_CORS.concat(['docs.opencv.org']);

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSI).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSI && k !== PUSTAKA).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/** Ambil pustaka dari internet: host ber-CORS diminta mode cors agar bisa dipakai di mana saja. */
function ambilPustaka(url, req) {
  const host = new URL(url).host;
  if (HOST_CORS.indexOf(host) !== -1) return fetch(url, { mode: 'cors', credentials: 'omit' });
  return fetch(req || url, req ? undefined : { mode: 'no-cors' });
}
async function pustakaDulu(req) {
  const c = await caches.open(PUSTAKA);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const res = await ambilPustaka(req.url, req);
  if (res && (res.ok || res.type === 'opaque')) c.put(req.url, res.clone()).catch(() => {});
  return res;
}
/** Disiapkan di latar belakang (dipanggil aplikasi setelah terbuka online). */
async function siapkanOffline(hemat) {
  const c = await caches.open(PUSTAKA);
  for (const p of SIAPKAN) {
    if (hemat && /opencv/.test(p.url)) continue;              // mode hemat data: lewati file besar
    if (await c.match(p.url)) continue;
    try {
      const res = await fetch(p.url, p.cors ? { mode: 'cors', credentials: 'omit' } : { mode: 'no-cors' });
      if (res && (res.ok || res.type === 'opaque')) await c.put(p.url, res);
    } catch (err) { /* coba lagi lain kali */ }
  }
}
self.addEventListener('message', e => {
  if (e.data && e.data.t === 'siapkan') e.waitUntil(siapkanOffline(!!e.data.hemat));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Pustaka & huruf dari CDN: simpan permanen, pakai salinan perangkat
  if (HOST_PUSTAKA.indexOf(url.host) !== -1) { e.respondWith(pustakaDulu(req)); return; }
  // CSS huruf Google: ambil terbaru, cadangan salinan bila offline
  if (url.host === 'fonts.googleapis.com') {
    e.respondWith(
      fetch(req).then(res => { const copy = res.clone(); caches.open(PUSTAKA).then(c => c.put(req.url, copy)).catch(() => {}); return res; })
        .catch(() => caches.open(PUSTAKA).then(c => c.match(req.url)).then(hit => hit || Response.error()))
    );
    return;
  }
  if (url.origin !== self.location.origin) return;   // GAS, Google, Drive: biarkan browser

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
