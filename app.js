/* ============================================================
   SCAN DOKUMEN — logika aplikasi (frontend GitHub Pages)
   Alur: Login Google → Beranda → Kamera → Crop → Filter → Simpan PDF
   Backend: Google Apps Script (REST JSON), URL di config.js
   ============================================================ */
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const OPENCV_URL = 'https://docs.opencv.org/4.10.0/opencv.js';
  const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  const LS_TOKEN = 'sd_token';
  const LS_AUTO = 'sd_auto';
  const LS_PREF = 'sd_pref';
  const MAX_SRC = 3200;          // sisi terpanjang foto yang disimpan (px)
  const MAX_DOC = 2200;          // sisi terpanjang hasil luruskan dokumen
  const MAX_KTP = 1600;          // lebar hasil luruskan KTP/kartu
  const KTP_RATIO = 85.6 / 54;
  const PAPER = { A4: [210, 297], F4: [215, 330], Letter: [215.9, 279.4] };
  const QUALITY = { standar: { max: 2200, q: 0.82 }, tinggi: { max: 3000, q: 0.9 } };   // v3.9h: lebih tajam saat dibuka besar (dulu 1600/0.7 & 2400/0.86)
  const FILTERS = [
    { id: 'asli', label: 'Asli' },
    { id: 'ajaib', label: 'Ajaib' },
    { id: 'hp', label: 'Hitam-Putih' },
    { id: 'abu', label: 'Abu-abu' },
    { id: 'hemat', label: 'Hemat Tinta' },
    { id: 'tajam', label: 'Tajam' },
    { id: 'cerah', label: 'Cerah' },
    { id: 'hidup', label: 'Warna Hidup' },
    { id: 'tebal', label: 'Teks Tebal' }
  ];

  const pref = readJSON(LS_PREF, {});
  const S = {
    token: localStorage.getItem(LS_TOKEN) || '',
    me: null, clientId: '', maksUploadMb: 30,
    docs: [], docQuery: '', users: [], userFilter: 'menunggu',
    mode: 'dokumen', autoCapture: localStorage.getItem(LS_AUTO) !== '0',
    pages: [], cur: null, queue: [],
    filterId: pref.filterId || 'ajaib', brightness: 0,
    paper: pref.paper || 'A4', quality: pref.quality || 'standar', ocr: !!pref.ocr,
    ktpFrame: pref.ktpFrame !== false, ktpRound: pref.ktpRound !== false, ktpSide: 'depan',
    screen: 'loading', histPushed: false, lastPdf: null,
    folderFilter: 'Semua', saveFolder: null, mergeSel: [], mergeFolder: 'Semua', afterDrive: null, signPage: 0
  };

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  // ============================================================
  // UTILITAS
  // ============================================================
  function readJSON(k, def) { try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; } }
  function savePref() { localStorage.setItem(LS_PREF, JSON.stringify({ filterId: S.filterId, paper: S.paper, quality: S.quality, ocr: S.ocr, ktpFrame: S.ktpFrame, ktpRound: S.ktpRound })); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function nextFrame() { return new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))); }
  function newCanvas(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function ctx2d(c) { return c.getContext('2d', { willReadFrequently: true }); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function defaultName() { const d = new Date(); return 'Scan_' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()); }
  function fmtDate(iso) {
    const d = new Date(iso); if (isNaN(d)) return '';
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' + pad(d.getHours()) + '.' + pad(d.getMinutes());
  }
  function fmtSize(kb) { return kb >= 1024 ? (kb / 1024).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(kb)) + ' KB'; }

  function downscale(src, maxSide) {
    const s = Math.min(1, maxSide / Math.max(src.width, src.height));
    if (s >= 1 && src instanceof HTMLCanvasElement) return src;
    const c = newCanvas(src.width * s, src.height * s);
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  function canvasToBlob(c, type, q) { return new Promise(r => c.toBlob(r, type || 'image/jpeg', q || 0.92)); }
  async function blobToCanvas(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await loadImage(url);
      const c = newCanvas(img.naturalWidth, img.naturalHeight); c.getContext('2d').drawImage(img, 0, 0);
      return c;
    } finally { URL.revokeObjectURL(url); }
  }
  function loadImage(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Gambar tidak bisa dibuka.')); i.src = src; });
  }
  function abToBase64(buf) {
    const bytes = new Uint8Array(buf); let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function base64ToBlob(b64, type) {
    const bin = atob(b64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: type });
  }
  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.async = true; s.onload = res; s.onerror = () => rej(new Error('Gagal memuat ' + src)); document.head.appendChild(s); });
  }

  // ---------- toast, busy, sheet ----------
  let toastT = null;
  function toast(msg, bad) {
    const t = $('#toast'); t.textContent = msg; t.classList.toggle('bad', !!bad); t.classList.remove('hidden');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), bad ? 4500 : 2600);
  }
  function busy(text, pct) {
    $('#busy').classList.remove('hidden'); $('#busy-text').textContent = text || 'Memproses…';
    const bar = $('#busy-bar'); bar.parentElement.classList.toggle('hidden', pct == null); bar.style.width = (pct || 0) + '%';
  }
  function idle() { $('#busy').classList.add('hidden'); }

  function openSheet(title, bodyHtml) {
    $('#sheet-title').textContent = title; $('#sheet-body').innerHTML = bodyHtml;
    $('#sheet').classList.remove('hidden'); $('#sheet-backdrop').classList.remove('hidden');
  }
  function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheet-backdrop').classList.add('hidden'); }
  function sheetItem(act, label, icon, extra) {
    return '<button class="sheet-item ' + (extra && extra.danger ? 'danger' : '') + '" data-act="' + act + '"' + (extra && extra.attrs ? ' ' + extra.attrs : '') + (extra && extra.disabled ? ' disabled' : '') + '>' + (icon || '') + '<span>' + esc(label) + '</span></button>';
  }
  const IC = {
    down: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>',
    share: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>',
    edit: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    trash: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
    left: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
    right: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>',
    crop: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2"/></svg>'
  };

  // ============================================================
  // NAVIGASI LAYAR + TOMBOL KEMBALI HP
  // ============================================================
  function show(name) {
    const prev = S.screen;
    if (prev === 'camera' && name !== 'camera') stopCamera();
    $$('.screen').forEach(s => s.classList.remove('active'));
    $('#scr-' + name).classList.add('active');
    S.screen = name;
    try { tampilAntre(); tampilNet(); } catch (e) { /* v3.20: belum siap */ }
    window.scrollTo(0, 0);
    if (name !== 'home' && name !== 'login' && name !== 'loading' && !S.histPushed) {
      history.pushState({ sd: 1 }, ''); S.histPushed = true;
    }
  }
  window.addEventListener('popstate', () => {
    S.histPushed = false;
    if (!$('#sheet').classList.contains('hidden')) { closeSheet(); }
    else if (!$('#busy').classList.contains('hidden')) { /* sedang proses: abaikan */ }
    else {
      const back = { camera: 'cam-close', crop: 'crop-back', filter: 'filter-back', save: 'save-back', admin: 'admin-back', 'sign-pad': 'sign-pad-back', 'sign-place': 'sign-place-done', merge: 'merge-back', 'sig-cam': 'sigcam-close', 'sig-result': 'sigres-back', preview: 'pv-back', text: 'tx-back', edoc: 'edok-tutup' }[S.screen];
      if (back) ACT[back]();
    }
    if (['home', 'login', 'loading'].indexOf(S.screen) === -1 && !S.histPushed) { history.pushState({ sd: 1 }, ''); S.histPushed = true; }
  });
  window.addEventListener('beforeunload', e => { if (S.pages.length) { e.preventDefault(); e.returnValue = ''; } });

  // ============================================================
  // API
  // ============================================================
  async function api(action, data) {
    if (navigator.onLine === false) return { success: false, offline: true, message: 'Anda sedang offline. Sambungkan internet lalu coba lagi.' };   // v3.20
    let res;
    try {
      const r = await fetch(CFG.GAS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: action, token: S.token, data: (action === 'app.boot' || action === 'auth.google') ? Object.assign({ perangkat: perangkatInfo() }, data || {}) : (data || {}) })   // v3.17
      });
      res = await r.json();
    } catch (e) {
      return { success: false, message: 'Tidak bisa terhubung ke server. Periksa internet Anda.' };
    }
    if (res && res.nq > 0) scheduleDrain();                 // email antrean dikirim di latar belakang
    if (!res.success && res.code === 'AUTH' && action !== 'auth.google') {
      setToken(''); S.me = null; localStorage.removeItem('sd_me'); localStorage.removeItem('sd_docs'); showLogin('default'); toast(res.message, true);
    }
    return res;
  }
  // Kirim email antrean server tanpa membuat pengguna menunggu (maks 3 putaran).
  let drainTimer = null;
  function scheduleDrain(n) {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(async () => {
      try {
        const r = await fetch(CFG.GAS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'drain', data: {} }) }).then(x => x.json());
        if (r && r.data && r.data.left > 0 && (n || 0) < 2) scheduleDrain((n || 0) + 1);
      } catch (e) { /* server akan mengirim lewat pemanas */ }
    }, 400);
  }
  function setToken(t) { S.token = t; if (t) localStorage.setItem(LS_TOKEN, t); else localStorage.removeItem(LS_TOKEN); }

  // ============================================================
  // LOGIN
  // ============================================================
  const LS_CFG = 'sd_cfg', LS_ME = 'sd_me', LS_DOCS = 'sd_docs';
  function cfgApply(c) { if (c) { S.clientId = c.googleClientId || ''; S.maksUploadMb = c.maksUploadMb || 30; } }

  async function boot() {
    if (!CFG.GAS_URL || /GANTI|XXXX/.test(CFG.GAS_URL)) {
      showLogin('default'); loginError('Konfigurasi belum lengkap: isi GAS_URL di config.js dengan URL Web App Apps Script.');
      return;
    }
    // Konfigurasi login: pakai salinan tersimpan, perbarui di belakang layar
    cfgApply(readJSON(LS_CFG, null));
    const cfgFetch = fetch(CFG.GAS_URL + '?action=auth.config').then(r => r.json())
      .then(j => { if (j.success) { cfgApply(j.data); localStorage.setItem(LS_CFG, JSON.stringify(j.data)); } })
      .catch(() => {});

    if (S.token) {
      const me = readJSON(LS_ME, null);
      if (me) {                                    // buka instan dari data terakhir, segarkan di belakang layar
        enterHome({ me: me, menunggu: 0 }, readJSON(LS_DOCS, []));
        refreshBoot();
        return;
      }
      if (await refreshBoot(true)) return;         // belum ada data tersimpan: tunggu sekali
      if (!S.token) return;                        // sesi berakhir: layar login sudah ditampilkan
    }
    if (!S.clientId) await cfgFetch;
    showLogin('default');
  }

  /** Satu panggilan: profil + dokumen + jumlah pendaftar. Cadangan: cara lama bila backend belum diperbarui. */
  async function refreshBoot(first) {
    let r = await api('app.boot', {});
    if (!r.success && /tidak dikenal/i.test(r.message || '')) {
      const m = await api('auth.me', {});
      if (!m.success) return false;
      const dl = await api('doc.list', {});
      r = { success: true, data: { me: m.data.me, menunggu: m.data.menunggu || 0, docs: dl.success ? dl.data : null } };
    }
    if (!r.success) return false;
    localStorage.setItem(LS_ME, JSON.stringify(r.data.me));
    if (first || ['loading', 'login'].indexOf(S.screen) !== -1) { enterHome(r.data, r.data.docs || []); return true; }
    S.me = r.data.me;
    setMeUI();
    $('#btn-admin').classList.toggle('hidden', S.me.peran !== 'admin');
    $('#hp-bell').classList.toggle('hidden', S.me.peran !== 'admin');   // v3.14
    setAdminBadge(r.data.menunggu || 0);
    if (r.data.docs) { S.docs = r.data.docs; renderDocs(); }
    return true;
  }

  function loginError(msg) { const e = $('#login-error'); e.textContent = msg || ''; e.classList.toggle('hidden', !msg); }

  function showLogin(state) {
    show('login');
    $('#login-state-default').classList.toggle('hidden', state !== 'default');
    $('#login-state-wait').classList.toggle('hidden', state !== 'wait');
    $('#login-state-rejected').classList.toggle('hidden', state !== 'rejected');
    loginError('');
    initGoogle();
  }

  let gisReady = false;
  async function initGoogle() {
    if (navigator.onLine === false) { loginError('Anda sedang offline. Masuk pertama kali butuh internet — sambungkan lalu muat ulang.'); return; }   // v3.20
    if (!S.clientId) {
      if (CFG.GAS_URL && !/GANTI|XXXX/.test(CFG.GAS_URL)) loginError('Login Google belum disiapkan admin (GOOGLE_CLIENT_ID kosong) atau server tidak bisa dihubungi.');
      return;
    }
    for (let i = 0; i < 100 && !(window.google && google.accounts && google.accounts.id); i++) await sleep(100);
    if (!(window.google && google.accounts && google.accounts.id)) { loginError('Layanan login Google tidak termuat. Periksa internet lalu muat ulang halaman.'); return; }
    if (!gisReady) {
      google.accounts.id.initialize({ client_id: S.clientId, callback: onGoogleCredential, ux_mode: 'popup', auto_select: false, itp_support: true });
      gisReady = true;
    }
    const w = Math.min(320, Math.max(220, $('.login-box').clientWidth - 48));
    ['#g-btn', '#g-btn-2'].forEach(sel => {
      const el = $(sel); el.innerHTML = '';
      if (el.offsetParent !== null) google.accounts.id.renderButton(el, { theme: 'filled_blue', size: 'large', shape: 'rectangular', text: 'signin_with', width: w, locale: 'id' });
    });
  }

  async function onGoogleCredential(resp) {
    busy('Memeriksa akun…');
    const r = await api('auth.google', { credential: resp.credential });
    idle();
    if (!r.success) { loginError(r.message); return; }
    const d = r.data;
    if (d.status === 'aktif') { setToken(d.token); enterHome({ me: d.me }); return; }
    if (d.status === 'menunggu') { showLogin('wait'); $('#wait-email').textContent = d.me.email; return; }
    showLogin('rejected');
    $('#rej-title').textContent = d.status === 'ditolak' ? 'Pendaftaran tidak disetujui' : 'Akun dinonaktifkan';
    $('#rej-text').textContent = 'Akun ' + d.me.email + ' tidak bisa masuk. Hubungi App Developer bila ada pertanyaan.';
  }

  // ============================================================
  // BERANDA & DOKUMEN
  // ============================================================
  function enterHome(data, docs) {
    S.me = data.me;
    localStorage.setItem(LS_ME, JSON.stringify(S.me));
    setMeUI();
    $('#btn-admin').classList.toggle('hidden', S.me.peran !== 'admin');
    $('#hp-bell').classList.toggle('hidden', S.me.peran !== 'admin');   // v3.14
    setAdminBadge(data.menunggu || 0);
    goHome();
    segarkanAntre();   // v3.20
    if (docs) { S.docs = docs; renderDocs(); } else loadDocs();
  }
  function setMeUI() {
    try { updateDriveUI(); } catch (e) { /* abaikan */ }
    const nama = S.me.nama || S.me.email || '';
    $('#me-nama').textContent = nama;
    const ini = nama.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';
    $('#me-initial').textContent = ini;
    const foto = $('#me-foto');
    if (S.me.foto) {
      foto.onload = () => { foto.classList.remove('hidden'); $('#me-initial').classList.add('hidden'); };
      foto.onerror = () => { foto.classList.add('hidden'); $('#me-initial').classList.remove('hidden'); };
      foto.src = S.me.foto;
    } else { foto.classList.add('hidden'); $('#me-initial').classList.remove('hidden'); }
    // v3.14: header beranda HP
    $('#hp-nama').textContent = nama; $('#hp-initial').textContent = ini;
    const hf = $('#hp-foto');
    if (S.me.foto) { hf.onload = () => { hf.classList.remove('hidden'); $('#hp-initial').classList.add('hidden'); }; hf.onerror = () => { hf.classList.add('hidden'); $('#hp-initial').classList.remove('hidden'); }; hf.src = S.me.foto; }
    else { hf.classList.add('hidden'); $('#hp-initial').classList.remove('hidden'); }
  }
  function setAdminBadge(n) { const b = $('#admin-badge'); b.textContent = n; b.classList.toggle('hidden', !n); const d = $('#hp-bell-dot'); if (d) d.classList.toggle('hidden', !n); }
  function goHome() { S.edok = false; S.dariEdok = false; show('home'); updateDraftBanner(); }
  function updateDraftBanner() {
    $('#draft-banner').classList.toggle('hidden', !S.pages.length);
    $('#draft-count').textContent = S.pages.length;
  }

  async function loadDocs() {
    if (navigator.onLine === false) { renderDocs(); toast('Offline — menampilkan daftar dokumen terakhir di perangkat.'); return; }   // v3.20
    $('#doc-list').innerHTML = '<div class="empty"><div class="spinner" style="margin:0 auto"></div></div>';
    const r = await api('app.boot', { _fresh: true });     // 1 panggilan: daftar segar + jumlah pendaftar
    if (r.success && r.data && r.data.docs) {
      S.docs = r.data.docs;
      renderDocs();
      if (S.me && S.me.peran === 'admin') setAdminBadge(r.data.menunggu || 0);
      return;
    }
    if (!r.success && r.code === 'AUTH') { $('#doc-list').innerHTML = '<div class="empty">' + esc(r.message) + '</div>'; return; }
    const r2 = await api('doc.list', { _fresh: true });       // cadangan bila server versi lama
    if (!r2.success) { $('#doc-list').innerHTML = '<div class="empty">' + esc(r2.message) + '</div>'; return; }
    S.docs = r2.data || [];
    renderDocs();
    if (S.me && S.me.peran === 'admin') api('auth.me', {}).then(m => { if (m.success) setAdminBadge(m.data.menunggu || 0); });
  }

  function renderDocs() {
    try { localStorage.setItem(LS_DOCS, JSON.stringify(S.docs.slice(0, 300))); } catch (e) { /* penuh: abaikan */ }
    const now = new Date();
    $('#st-docs').textContent = S.docs.length;
    $('#st-pages').textContent = S.docs.reduce((a, d) => a + (Number(d.halaman) || 0), 0);
    $('#st-month').textContent = S.docs.filter(d => { const t = new Date(d.dibuat); return t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth(); }).length;
    const q = S.docQuery.trim().toLowerCase();
    renderFolderChips();
    const list = S.docs.filter(d => (!q || d.nama.toLowerCase().indexOf(q) !== -1) && (S.folderFilter === 'Semua' || folderOf(d) === S.folderFilter));
    if (!list.length) renderDesktop(list);   // v3.7
    if (!list.length) {
      $('#doc-list').innerHTML = '<div class="empty">' + (S.docs.length ? (S.folderFilter !== 'Semua' && !q ? 'Folder ' + esc(S.folderFilter) + ' masih kosong.' : 'Tidak ada dokumen yang cocok.') : 'Belum ada dokumen.<br>Ketuk <b>Scan</b> untuk mulai.') + '</div>';
      return;
    }
    $('#doc-list').innerHTML = list.map(d =>
      '<button class="doc-item" data-act="doc-menu" data-id="' + esc(d.id) + '">' +
        '<span class="doc-bar' + (/ktp|kartu/i.test(d.nama) ? ' gold' : '') + '" aria-hidden="true"></span>' +
        '<span class="doc-meta"><span class="doc-name" style="display:block">' + esc(d.nama.replace(/\.pdf$/i, '')) + '</span>' +
        '<span class="doc-sub" style="display:block">' + esc(fmtDate(d.dibuat)) + ' · ' + d.halaman + ' halaman · ' + fmtSize(d.ukuranKb) + '<span class="ftag">' + esc(folderOf(d)) + '</span>' + (d.ocr ? '<span class="tag">OCR</span>' : '') + '</span></span>' +
        (d.lokasi === 'drive' ? '<span class="doc-tag drive">' + icCloud(11) + 'Drive saya</span>' : '<span class="doc-tag arsip">Arsip aplikasi</span>') +
      '</button>'
    ).join('');
    renderDesktop(list);   // v3.7: tabel tampilan laptop
  }

  async function fetchDocBlob(id) {
    const d = S.docs.find(x => x.id === id);
    if (d && d.lokasi === 'drive') return fetchDriveBlob(d);
    busy('Mengambil dokumen…');
    const r = await api('doc.get', { id: id });
    idle();
    if (!r.success) { toast(r.message, true); return null; }
    return { blob: base64ToBlob(r.data.base64, 'application/pdf'), nama: r.data.nama };
  }

  function downloadBlob(blob, nama) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = nama; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async function shareBlob(blob, nama) {
    const file = new File([blob], nama, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: nama }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    downloadBlob(blob, nama); toast('PDF diunduh ke HP.');
  }

  // ============================================================
  // OPENCV (deteksi tepi) — dimuat saat dibutuhkan
  // ============================================================
  let cvPromise = null, cvReady = false;
  function loadOpenCV() {
    if (cvPromise) return cvPromise;
    cvPromise = new Promise(res => {
      let done = false;
      const finish = ok => { if (!done) { done = true; cvReady = ok; res(ok); } };
      const check = () => window.cv && window.cv.Mat && window.cv.imread;
      const s = document.createElement('script'); s.src = OPENCV_URL; s.async = true;
      s.onload = () => {
        const c = window.cv;
        if (!c) return finish(false);
        if (check()) return finish(true);
        if (typeof Promise !== 'undefined' && c instanceof Promise) { c.then(m => { window.cv = m; finish(!!check()); }); return; }
        c.onRuntimeInitialized = () => finish(!!check());
      };
      s.onerror = () => finish(false);
      document.head.appendChild(s);
      let n = 0; const poll = setInterval(() => { n++; if (check()) { clearInterval(poll); finish(true); } else if (n > 90 || done) { clearInterval(poll); if (!done) finish(false); } }, 500);
    });
    return cvPromise;
  }

  function orderPts(pts) {
    const bySum = pts.slice().sort((a, b) => (a.x + a.y) - (b.x + b.y));
    const byDiff = pts.slice().sort((a, b) => (a.x - a.y) - (b.x - b.y));
    return [bySum[0], byDiff[3], bySum[3], byDiff[0]].map(p => ({ x: p.x, y: p.y }));   // tl, tr, br, bl
  }

  /** Cari 4 sudut dokumen pada canvas kecil. Hasil dalam koordinat canvas itu, atau null. */
  function detectQuad(canvas) {
    if (!cvReady) return null;
    const cv = window.cv;
    let src, gray, edges, kernel, contours, hier;
    try {
      src = cv.imread(canvas); gray = new cv.Mat(); edges = new cv.Mat();
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
      cv.Canny(gray, edges, 40, 120);
      kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
      cv.dilate(edges, edges, kernel);
      contours = new cv.MatVector(); hier = new cv.Mat();
      cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      const minArea = canvas.width * canvas.height * 0.12;
      let best = null, bestArea = 0;
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const area = cv.contourArea(c);
        if (area > minArea && area > bestArea) {
          const approx = new cv.Mat();
          cv.approxPolyDP(c, approx, 0.02 * cv.arcLength(c, true), true);
          if (approx.rows === 4 && cv.isContourConvex(approx)) {
            const d = approx.data32S;
            best = [{ x: d[0], y: d[1] }, { x: d[2], y: d[3] }, { x: d[4], y: d[5] }, { x: d[6], y: d[7] }];
            bestArea = area;
          }
          approx.delete();
        }
        c.delete();
      }
      return best ? orderPts(best) : null;
    } catch (e) {
      return null;
    } finally {
      [src, gray, edges, kernel, contours, hier].forEach(m => { try { m && m.delete(); } catch (e) { /* */ } });
    }
  }

  function detectOnLarge(canvas) {
    const small = downscale(canvas, 640);
    const q = detectQuad(small);
    if (!q) return null;
    const s = canvas.width / small.width;
    return q.map(p => ({ x: p.x * s, y: p.y * s }));
  }
  function fullQuad(c) { return [{ x: 0, y: 0 }, { x: c.width, y: 0 }, { x: c.width, y: c.height }, { x: 0, y: c.height }]; }
  function insetQuad(c, f) { const dx = c.width * f, dy = c.height * f; return [{ x: dx, y: dy }, { x: c.width - dx, y: dy }, { x: c.width - dx, y: c.height - dy }, { x: dx, y: c.height - dy }]; }
  function quadArea(q) { let a = 0; for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; } return Math.abs(a) / 2; }

  // ============================================================
  // KAMERA
  // ============================================================
  let stream = null, track = null, detectTimer = null, torchOn = false;
  let lastQuad = null, lastQuadRel = null, stable = 0, capturing = false, cooldownUntil = 0;
  const detCanvas = newCanvas(1, 1);

  async function openCamera() {
    show('camera');
    setMode(S.mode);
    updateCamCount();
    setAutoBtn();
    camHint('Menyalakan kamera…');
    loadOpenCV();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { camHint('Browser tidak mendukung kamera. Pakai tombol galeri.'); return; }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } } });
      if (S.screen !== 'camera') { stopCamera(); return; }
      const v = $('#cam-video'); v.srcObject = stream; await v.play().catch(() => {});
      track = stream.getVideoTracks()[0];
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.indexOf('continuous') !== -1) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      $('#btn-torch').classList.toggle('hidden', !caps.torch);
      torchOn = false; $('#btn-torch').setAttribute('aria-pressed', 'false');
      camHint(S.mode === 'ktp' ? 'Masukkan kartu ke dalam bingkai' : 'Arahkan kamera ke dokumen');
      lastQuad = null; stable = 0;
      clearInterval(detectTimer); detectTimer = setInterval(detectTick, 400);
    } catch (e) {
      camHint('Kamera tidak bisa dibuka. Izinkan akses kamera, atau pakai galeri.');
    }
  }
  function stopCamera() {
    clearInterval(detectTimer); detectTimer = null;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; track = null;
    const ov = $('#cam-overlay'); ov.getContext('2d').clearRect(0, 0, ov.width, ov.height);
  }
  function camHint(t) { $('#cam-hint').textContent = t; }
  function setAutoBtn() { const b = $('#btn-auto'); b.textContent = 'Auto: ' + (S.autoCapture ? 'ON' : 'OFF'); b.setAttribute('aria-pressed', String(S.autoCapture)); }
  function setMode(m) {
    S.mode = m;
    $$('.mode-tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
    updateKtpUI();
  }
  /** Tampilan bingkai KTP di kamera: judul sisi, langkah, tombol Lewati. */
  function updateKtpUI() {
    const on = S.mode === 'ktp', belakang = S.ktpSide === 'belakang';
    $('#ktp-guide').classList.toggle('hidden', !on);
    $('#ktp-step').classList.toggle('hidden', !on);
    $('#btn-ktp-skip').classList.toggle('hidden', !(on && belakang));
    $('#ktp-step').textContent = 'Langkah ' + (belakang ? 2 : 1) + ' dari 2';
    $('#ktp-title').textContent = belakang ? 'Balik kartu: sisi BELAKANG' : 'Sisi DEPAN KTP';
  }
  /** Posisi bingkai KTP di layar → koordinat pada foto (canvas c). */
  function ktpFrameQuad(c) {
    const v = $('#cam-video'), vf = $('#viewfinder').getBoundingClientRect(), fr = $('#ktp-frame').getBoundingClientRect();
    if (!v.videoWidth || !fr.width) return null;
    const s = Math.max(vf.width / v.videoWidth, vf.height / v.videoHeight);
    const ox = (vf.width - v.videoWidth * s) / 2, oy = (vf.height - v.videoHeight * s) / 2;
    const toC = (px, py) => ({ x: ((px - vf.left - ox) / s) / v.videoWidth * c.width, y: ((py - vf.top - oy) / s) / v.videoHeight * c.height });
    return [toC(fr.left, fr.top), toC(fr.right, fr.top), toC(fr.right, fr.bottom), toC(fr.left, fr.bottom)];
  }
  function updateCamCount() {
    const n = S.pages.length, c = $('#cam-count');
    c.textContent = n; c.classList.toggle('hidden', !n);
    const tc = $('#cam-last-thumb'), x = tc.getContext('2d');
    x.fillStyle = '#1E252E'; x.fillRect(0, 0, tc.width, tc.height);
    if (n) { const img = new Image(); img.onload = () => { const s = Math.max(tc.width / img.width, tc.height / img.height); x.drawImage(img, (tc.width - img.width * s) / 2, (tc.height - img.height * s) / 2, img.width * s, img.height * s); }; img.src = S.pages[n - 1].thumbUrl; }
  }

  function detectTick() {
    const v = $('#cam-video');
    if (!cvReady || !v.videoWidth || capturing || S.screen !== 'camera') { drawOverlay(null); return; }
    const s = Math.min(1, 420 / Math.max(v.videoWidth, v.videoHeight));
    detCanvas.width = Math.round(v.videoWidth * s); detCanvas.height = Math.round(v.videoHeight * s);
    detCanvas.getContext('2d').drawImage(v, 0, 0, detCanvas.width, detCanvas.height);
    const q = detectQuad(detCanvas);
    drawOverlay(q, detCanvas.width, detCanvas.height);
    if (!q || quadArea(q) < detCanvas.width * detCanvas.height * 0.18) {
      stable = 0; lastQuad = null;
      camHint(S.mode === 'ktp' ? (q ? 'Dekatkan kartu sampai pas di bingkai' : 'Masukkan kartu ke dalam bingkai') : S.autoCapture ? 'Arahkan kamera ke dokumen' : 'Ketuk tombol putih untuk memotret');
      return;
    }
    const diag = Math.hypot(detCanvas.width, detCanvas.height);
    const moved = lastQuad ? q.reduce((m, p, i) => Math.max(m, Math.hypot(p.x - lastQuad[i].x, p.y - lastQuad[i].y)), 0) / diag : 1;
    stable = moved < 0.025 ? stable + 1 : 0;
    lastQuad = q;
    lastQuadRel = q.map(p => ({ x: p.x / detCanvas.width, y: p.y / detCanvas.height }));   // relatif 0..1
    if (S.autoCapture) {
      camHint(stable >= 1 ? 'Dokumen terdeteksi — tahan sebentar…' : 'Dokumen terdeteksi');
      if (stable >= 3 && Date.now() > cooldownUntil) capture();
    } else {
      camHint('Dokumen terdeteksi — ketuk tombol putih');
    }
  }

  function drawOverlay(q, w, h) {
    const ov = $('#cam-overlay'), vf = $('#viewfinder'), v = $('#cam-video');
    const dpr = window.devicePixelRatio || 1;
    const cw = vf.clientWidth, ch = vf.clientHeight;
    if (ov.width !== Math.round(cw * dpr) || ov.height !== Math.round(ch * dpr)) { ov.width = Math.round(cw * dpr); ov.height = Math.round(ch * dpr); }
    const x = ov.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, cw, ch);
    if (!q || !v.videoWidth) return;
    const s = Math.max(cw / v.videoWidth, ch / v.videoHeight), ox = (cw - v.videoWidth * s) / 2, oy = (ch - v.videoHeight * s) / 2;
    const k = v.videoWidth / w;
    const pts = q.map(p => ({ x: ox + p.x * k * s, y: oy + p.y * k * s }));
    x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)); x.closePath();
    x.fillStyle = 'rgba(242,183,5,0.14)'; x.fill(); x.lineWidth = 3; x.strokeStyle = '#F2B705'; x.stroke();
    x.fillStyle = '#F2B705'; pts.forEach(p => { x.beginPath(); x.arc(p.x, p.y, 7, 0, Math.PI * 2); x.fill(); });
  }

  async function capture() {
    const v = $('#cam-video');
    if (capturing) return;
    if (!v.videoWidth) { toast('Kamera belum siap.', true); return; }
    capturing = true; cooldownUntil = Date.now() + 2500;
    const fl = $('#cam-flash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
    camHint('Memotret… tahan HP tetap diam');
    const vidRatio = v.videoWidth / v.videoHeight;
    let c = await takeFullPhoto();                         // foto resolusi penuh kamera (lebih tajam)
    if (!c) {                                              // cadangan: ambil dari cuplikan video
      const s = Math.min(1, MAX_SRC / Math.max(v.videoWidth, v.videoHeight));
      c = newCanvas(v.videoWidth * s, v.videoHeight * s);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    }
    let quad = detectOnLarge(c);
    const sameRatio = Math.abs(c.width / c.height - vidRatio) < 0.03;
    if (!quad && sameRatio && lastQuadRel && stable >= 1) quad = lastQuadRel.map(p => ({ x: p.x * c.width, y: p.y * c.height }));
    if (S.mode === 'ktp') {                                // KTP: pakai bingkai bila deteksi tidak cocok dengan bingkai
      const fq = ktpFrameQuad(c);
      if (fq) { const fa = quadArea(fq); if (!quad || quadArea(quad) < fa * 0.45 || quadArea(quad) > fa * 2.2) quad = fq; }
    }
    if (!quad) quad = S.mode === 'ktp' ? insetQuad(c, 0.2) : insetQuad(c, 0.04);
    capturing = false; stable = 0; lastQuadRel = null;
    S.cur = { src: c, quad: quad, ktp: S.mode === 'ktp', side: S.mode === 'ktp' ? S.ktpSide : '', origin: 'camera', editIndex: -1 };
    openCrop();
  }

  /** Foto resolusi penuh lewat ImageCapture (Chrome Android). null bila tidak didukung/gagal. */
  async function takeFullPhoto() {
    if (!track || typeof window.ImageCapture === 'undefined') return null;
    try {
      const ic = new window.ImageCapture(track);
      let opts = {};
      try {
        const pc = await ic.getPhotoCapabilities();
        if (pc && pc.imageWidth && pc.imageWidth.max) opts = { imageWidth: Math.min(pc.imageWidth.max, 4032) };
      } catch (e) { /* abaikan */ }
      const blob = await Promise.race([ic.takePhoto(opts), sleep(6000).then(() => null)]);
      if (!blob) return null;
      const big = await blobToCanvas(blob);
      return downscale(big, MAX_SRC);
    } catch (e) {
      return null;
    }
  }

  async function handleGallery(files) {
    files = Array.from(files || []).filter(f => /^image\//.test(f.type));
    if (!files.length) return;
    busy('Membuka foto…');
    const ready = await Promise.race([loadOpenCV(), sleep(12000).then(() => false)]);
    const items = [];
    for (const f of files) {
      try {
        const bmp = await blobToCanvas(f);
        const c = downscale(bmp, MAX_SRC);
        const isKtp = S.mode === 'ktp' && S.screen === 'camera';
        const side = isKtp ? ((items.length % 2 === 0) === (S.ktpSide === 'depan') ? 'depan' : 'belakang') : '';
        items.push({ src: c, quad: (ready && detectOnLarge(c)) || insetQuad(c, 0.02), ktp: isKtp, side: side, origin: 'gallery', editIndex: -1 });
      } catch (e) { toast('Ada foto yang tidak bisa dibuka.', true); }
    }
    idle();
    if (!items.length) return;
    S.cur = items.shift(); S.queue = items;
    openCrop();
  }

  // ============================================================
  // CROP (sesuaikan tepi)
  // ============================================================
  const CR = { scale: 1, ox: 0, oy: 0, drag: -1 };

  function openCrop() {
    show('crop');
    const total = S.pages.length + 1 + (S.queue ? S.queue.length : 0);
    $('#crop-sub').textContent = S.cur.editIndex >= 0 ? 'Edit halaman ' + (S.cur.editIndex + 1) : 'Halaman ' + (S.pages.length + 1) + (total > S.pages.length + 1 ? ' dari ' + total : '');
    requestAnimationFrame(layoutCrop);
  }

  function layoutCrop() {
    if (S.screen !== 'crop' || !S.cur) return;
    const st = $('#crop-stage'), src = S.cur.src;
    const sw = st.clientWidth, sh = st.clientHeight, pad = 26;
    CR.scale = Math.min((sw - pad * 2) / src.width, (sh - pad * 2 - 20) / src.height);
    const dw = src.width * CR.scale, dh = src.height * CR.scale;
    CR.ox = (sw - dw) / 2; CR.oy = (sh - dh) / 2 - 8;
    const cv = $('#crop-canvas'), dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(dw * dpr); cv.height = Math.round(dh * dpr);
    cv.style.width = dw + 'px'; cv.style.height = dh + 'px'; cv.style.left = CR.ox + 'px'; cv.style.top = CR.oy + 'px';
    const x = cv.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, cv.width, cv.height);
    drawCropQuad();
  }

  function drawCropQuad() {
    const st = $('#crop-stage'), q = S.cur.quad;
    const pts = q.map(p => ({ x: CR.ox + p.x * CR.scale, y: CR.oy + p.y * CR.scale }));
    const W = st.clientWidth, H = st.clientHeight;
    const poly = pts.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ');
    $('#crop-svg').setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    $('#crop-svg').innerHTML =
      '<path d="M0 0H' + W + 'V' + H + 'H0Z M' + pts.map(p => p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' L') + ' Z" fill="rgba(0,0,0,0.55)" fill-rule="evenodd"/>' +
      '<polygon points="' + poly + '" fill="none" stroke="#F2B705" stroke-width="2.5"/>';
    $$('.handle').forEach(h => { const p = pts[+h.dataset.i]; h.style.left = p.x + 'px'; h.style.top = p.y + 'px'; });
  }

  function drawMagnifier(i) {
    const mag = $('#crop-mag'), src = S.cur.src, p = S.cur.quad[i];
    const x = mag.getContext('2d'), zoom = 2.2 * CR.scale, r = mag.width / 2 / zoom;
    x.fillStyle = '#000'; x.fillRect(0, 0, mag.width, mag.height);
    x.drawImage(src, p.x - r, p.y - r, r * 2, r * 2, 0, 0, mag.width, mag.height);
    x.strokeStyle = '#F2B705'; x.lineWidth = 2;
    x.beginPath(); x.moveTo(mag.width / 2, mag.height / 2 - 14); x.lineTo(mag.width / 2, mag.height / 2 + 14); x.moveTo(mag.width / 2 - 14, mag.height / 2); x.lineTo(mag.width / 2 + 14, mag.height / 2); x.stroke();
    const st = $('#crop-stage');
    const screenX = CR.ox + p.x * CR.scale;
    mag.style.left = (screenX < st.clientWidth / 2 ? st.clientWidth - 132 : 12) + 'px';
    mag.classList.remove('hidden');
  }

  function bindCropHandles() {
    $$('.handle').forEach(h => {
      h.addEventListener('pointerdown', e => {
        e.preventDefault(); CR.drag = +h.dataset.i; h.setPointerCapture(e.pointerId); h.classList.add('drag'); drawMagnifier(CR.drag);
      });
      h.addEventListener('pointermove', e => {
        if (CR.drag !== +h.dataset.i) return;
        const r = $('#crop-stage').getBoundingClientRect(), src = S.cur.src;
        const x = (e.clientX - r.left - CR.ox) / CR.scale, y = (e.clientY - r.top - CR.oy) / CR.scale;
        S.cur.quad[CR.drag] = { x: Math.max(0, Math.min(src.width, x)), y: Math.max(0, Math.min(src.height, y)) };
        drawCropQuad(); drawMagnifier(CR.drag);
      });
      const end = () => { CR.drag = -1; h.classList.remove('drag'); $('#crop-mag').classList.add('hidden'); };
      h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
    });
  }

  function rotateCur() {
    const s = S.cur.src, c = newCanvas(s.height, s.width), x = c.getContext('2d');
    x.translate(c.width, 0); x.rotate(Math.PI / 2); x.drawImage(s, 0, 0);
    S.cur.quad = orderPts(S.cur.quad.map(p => ({ x: s.height - p.y, y: p.x })));
    S.cur.src = c;
    layoutCrop();
  }

  // ---------- meluruskan perspektif ----------
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function warpSize(q, ktp) {
    let W = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), H = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    if (ktp) { if (H > W) { const t = W; W = H; H = t; } W = Math.min(W, MAX_KTP); H = W / KTP_RATIO; }
    else { const s = Math.min(1, MAX_DOC / Math.max(W, H)); W *= s; H *= s; }
    return { W: Math.max(10, Math.round(W)), H: Math.max(10, Math.round(H)) };
  }
  function warp(src, quad, ktp) {
    let q = quad;
    if (ktp) {   // kartu difoto tegak: putar urutan sudut agar hasil mendatar
      const w0 = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), h0 = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
      if (h0 > w0) q = [q[3], q[0], q[1], q[2]];
    }
    const { W, H } = warpSize(q, ktp);
    if (cvReady) {
      const cv = window.cv; let s, d, M, a, b;
      try {
        s = cv.imread(src); d = new cv.Mat();
        a = cv.matFromArray(4, 1, cv.CV_32FC2, [q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y]);
        b = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W, 0, W, H, 0, H]);
        M = cv.getPerspectiveTransform(a, b);
        cv.warpPerspective(s, d, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
        const out = newCanvas(W, H); cv.imshow(out, d); return out;
      } catch (e) { /* jatuh ke versi JS */ }
      finally { [s, d, M, a, b].forEach(m => { try { m && m.delete(); } catch (e) { /* */ } }); }
    }
    return warpJS(src, q, W, H);
  }

  function solve(A, b) {
    const n = b.length, M = A.map((r, i) => r.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      const t = M[c]; M[c] = M[piv]; M[piv] = t;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  function homography(from, to) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const x = from[i].x, y = from[i].y, u = to[i].x, v = to[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solve(A, b); h.push(1); return h;
  }
  function warpJS(src, q, W, H) {
    const h = homography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], q);   // tujuan → sumber
    const sw = src.width, sh = src.height;
    const sd = ctx2d(src).getImageData(0, 0, sw, sh).data;
    const out = newCanvas(W, H), oc = ctx2d(out), od = oc.createImageData(W, H), o = od.data;
    let k = 0;
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++, k += 4) {
        const den = h[6] * u + h[7] * v + 1;
        let x = (h[0] * u + h[1] * v + h[2]) / den, y = (h[3] * u + h[4] * v + h[5]) / den;
        x = Math.max(0, Math.min(sw - 1.001, x)); y = Math.max(0, Math.min(sh - 1.001, y));
        const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        for (let c = 0; c < 3; c++) {
          const top = sd[i00 + c] + (sd[i10 + c] - sd[i00 + c]) * fx;
          const bot = sd[i01 + c] + (sd[i11 + c] - sd[i01 + c]) * fx;
          o[k + c] = top + (bot - top) * fy;
        }
        o[k + 3] = 255;
      }
    }
    oc.putImageData(od, 0, 0);
    return out;
  }

  // ============================================================
  // FILTER
  // ============================================================
  /** Peta latar (kertas) per piksel: max-pool per blok → haluskan → perbesar. */
  function backgroundMap(L, w, h) {
    const bs = Math.max(8, Math.round(Math.max(w, h) / 48));
    const gw = Math.ceil(w / bs), gh = Math.ceil(h / bs);
    const g = new Float32Array(gw * gh);
    for (let y = 0; y < h; y++) {
      const gy = (y / bs) | 0, row = y * w;
      for (let x = 0; x < w; x++) {
        const gi = gy * gw + ((x / bs) | 0), v = L[row + x];
        if (v > g[gi]) g[gi] = v;
      }
    }
    // haluskan 2× (rata-rata 3x3)
    let a = g, b = new Float32Array(gw * gh);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        let s = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) { s += a[yy * gw + xx]; n++; }
        }
        b[y * gw + x] = s / n;
      }
      const t = a; a = b; b = t;
    }
    const gc = newCanvas(gw, gh), gx = gc.getContext('2d'), gd = gx.createImageData(gw, gh);
    for (let i = 0; i < gw * gh; i++) { const v = Math.max(1, Math.min(255, a[i])); gd.data[i * 4] = gd.data[i * 4 + 1] = gd.data[i * 4 + 2] = v; gd.data[i * 4 + 3] = 255; }
    gx.putImageData(gd, 0, 0);
    const big = newCanvas(w, h), bx = ctx2d(big);
    bx.imageSmoothingEnabled = true; bx.imageSmoothingQuality = 'high';
    bx.drawImage(gc, 0, 0, gw, gh, -bs / 2, -bs / 2, gw * bs, gh * bs);   // pusat blok sejajar
    const bd = bx.getImageData(0, 0, w, h).data, out = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) out[i] = Math.max(1, bd[i * 4]);
    return out;
  }

  function levels(v, black, white, gamma) {
    let t = (v - black) / (white - black); t = t < 0 ? 0 : t > 1 ? 1 : t;
    return 255 * Math.pow(t, gamma);
  }
  const LUT_AJAIB = new Uint8ClampedArray(256), LUT_ABU = new Uint8ClampedArray(256), LUT_HEMAT = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    LUT_AJAIB[i] = levels(i, 35, 232, 1.25);
    LUT_ABU[i] = levels(i, 20, 240, 1.1);
    LUT_HEMAT[i] = 255 - (255 - levels(i, 35, 232, 1.0)) * 0.55;
  }

  /** Terapkan filter + kecerahan. Mengembalikan canvas baru. */
  function applyFilter(src, id, br) {
    if (FILTER_BARU[id]) return FILTER_BARU[id](src, br || 0);
    br = br || 0;
    const w = src.width, h = src.height, out = newCanvas(w, h), x = ctx2d(out);
    x.drawImage(src, 0, 0);
    if (id === 'asli' && !br) return out;
    const img = x.getImageData(0, 0, w, h), d = img.data, n = w * h;
    if (id === 'asli') {
      for (let i = 0; i < n * 4; i += 4) { d[i] += br; d[i + 1] += br; d[i + 2] += br; }
    } else {
      const L = new Uint8ClampedArray(n);
      for (let i = 0, j = 0; j < n; i += 4, j++) L[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const bg = backgroundMap(L, w, h);
      if (id === 'ajaib') {
        for (let i = 0, j = 0; j < n; i += 4, j++) {
          const k = 255 / bg[j];
          d[i] = LUT_AJAIB[Math.min(255, d[i] * k) | 0] + br;
          d[i + 1] = LUT_AJAIB[Math.min(255, d[i + 1] * k) | 0] + br;
          d[i + 2] = LUT_AJAIB[Math.min(255, d[i + 2] * k) | 0] + br;
        }
      } else {
        const thr = 185 - br * 0.8;
        for (let i = 0, j = 0; j < n; i += 4, j++) {
          const nv = Math.min(255, L[j] * 255 / bg[j]);
          let v;
          if (id === 'hp') v = nv < thr ? 0 : 255;
          else if (id === 'abu') v = LUT_ABU[nv | 0] + br;
          else v = LUT_HEMAT[nv | 0] + br;
          d[i] = d[i + 1] = d[i + 2] = v;
        }
      }
    }
    x.putImageData(img, 0, 0);
    return out;
  }

  // ---------- filter tambahan: Tajam, Cerah, Warna Hidup, Teks Tebal ----------
  function sdEdit(cv, fn) { const x = ctx2d(cv), id = x.getImageData(0, 0, cv.width, cv.height); fn(id.data, cv.width * cv.height); x.putImageData(id, 0, 0); return cv; }
  function sdSharpen(cv, amount) {                     // unsharp mask ringan (blur via skala ½, cepat & hemat memori)
    const w = cv.width, h = cv.height;
    const s = newCanvas(Math.max(1, w / 2), Math.max(1, h / 2)), sx = s.getContext('2d');
    sx.imageSmoothingQuality = 'high'; sx.drawImage(cv, 0, 0, s.width, s.height);
    const b = newCanvas(w, h), bx = ctx2d(b); bx.imageSmoothingQuality = 'high'; bx.drawImage(s, 0, 0, w, h);
    const bd = bx.getImageData(0, 0, w, h).data;
    return sdEdit(cv, d => { for (let i = 0; i < d.length; i += 4) { d[i] += (d[i] - bd[i]) * amount; d[i + 1] += (d[i + 1] - bd[i + 1]) * amount; d[i + 2] += (d[i + 2] - bd[i + 2]) * amount; } });
  }
  function sdAutoLevels(d, n, gamma, br) {             // regangkan kontras tiap warna (1%–99%)
    for (let c = 0; c < 3; c++) {
      const hist = new Uint32Array(256);
      for (let i = c; i < n * 4; i += 4) hist[d[i]]++;
      let lo = 0, hi = 255, acc = 0;
      while (lo < 255 && (acc += hist[lo]) < n * 0.01) lo++;
      acc = 0; while (hi > 0 && (acc += hist[hi]) < n * 0.01) hi--;
      if (hi - lo < 20) { lo = 0; hi = 255; }
      const lut = new Uint8ClampedArray(256);
      for (let v = 0; v < 256; v++) { let t = (v - lo) / (hi - lo); t = t < 0 ? 0 : t > 1 ? 1 : t; lut[v] = 255 * Math.pow(t, gamma) + br; }
      for (let i = c; i < n * 4; i += 4) d[i] = lut[d[i]];
    }
  }
  function sdSaturate(d, n, f) {
    for (let i = 0; i < n * 4; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = l + (d[i] - l) * f; d[i + 1] = l + (d[i + 1] - l) * f; d[i + 2] = l + (d[i + 2] - l) * f;
    }
  }
  const LUT_TEBAL = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) LUT_TEBAL[i] = levels(i, 70, 215, 1.4);
  const FILTER_BARU = {
    tajam: (src, br) => sdSharpen(applyFilter(src, 'ajaib', br), 0.7),
    cerah: (src, br) => sdSharpen(sdEdit(applyFilter(src, 'asli', 0), (d, n) => sdAutoLevels(d, n, 0.85, br)), 0.45),
    hidup: (src, br) => sdSharpen(sdEdit(applyFilter(src, 'asli', 0), (d, n) => { sdAutoLevels(d, n, 0.9, br); sdSaturate(d, n, 1.45); }), 0.45),
    tebal: (src, br) => sdSharpen(sdEdit(applyFilter(src, 'abu', 0), d => { for (let i = 0; i < d.length; i += 4) { const v = LUT_TEBAL[d[i]] + br; d[i] = d[i + 1] = d[i + 2] = v; } }), 0.6)
  };

  const FL = { preview: null, thumbSrc: null, raf: 0 };
  function openFilter() {
    show('filter');
    const base = S.cur.base;
    FL.preview = downscale(base, 1000);
    FL.thumbSrc = downscale(base, 160);
    if (S.cur.ktp && S.cur.filterId == null) S.cur.filterId = 'asli';
    if (S.cur.filterId == null) S.cur.filterId = S.filterId;
    if (S.cur.brightness == null) S.cur.brightness = 0;
    $('#brightness').value = S.cur.brightness;
    $('#filter-strip').innerHTML = FILTERS.map(f =>
      '<button class="f-btn" data-act="pick-filter" data-f="' + f.id + '" aria-pressed="' + (f.id === S.cur.filterId) + '"><canvas width="62" height="80" aria-hidden="true"></canvas>' + f.label + '</button>'
    ).join('');
    $$('#filter-strip .f-btn').forEach(b => {
      const out = applyFilter(FL.thumbSrc, b.dataset.f, 0), c = $('canvas', b);
      c.width = out.width; c.height = out.height; c.getContext('2d').drawImage(out, 0, 0);
    });
    renderFilterPreview();
  }
  function renderFilterPreview() {
    cancelAnimationFrame(FL.raf);
    FL.raf = requestAnimationFrame(() => {
      const out = applyFilter(FL.preview, S.cur.filterId, S.cur.brightness), c = $('#filter-canvas');
      c.width = out.width; c.height = out.height; c.getContext('2d').drawImage(out, 0, 0);
    });
  }

  async function finishPage() {
    busy('Menyimpan halaman…');
    await nextFrame();
    const cur = S.cur;
    const full = applyFilter(cur.base, cur.filterId, cur.brightness);
    const [fullBlob, srcBlob] = await Promise.all([canvasToBlob(full, 'image/jpeg', 0.92), canvasToBlob(cur.src, 'image/jpeg', 0.9)]);
    const page = {
      id: uid(), fullBlob: fullBlob, srcBlob: srcBlob, quad: cur.quad.map(p => ({ x: p.x, y: p.y })),
      ktp: cur.ktp, side: cur.side || '', filterId: cur.filterId, brightness: cur.brightness, w: full.width, h: full.height,
      thumbUrl: downscale(full, 320).toDataURL('image/jpeg', 0.75)
    };
    if (!cur.ktp) { S.filterId = cur.filterId; savePref(); }
    if (cur.editIndex >= 0 && S.pages[cur.editIndex] && S.pages[cur.editIndex].ttd) page.ttd = S.pages[cur.editIndex].ttd;   // tanda tangan ikut
    if (cur.editIndex >= 0 && S.pages[cur.editIndex] && S.pages[cur.editIndex].teks) page.teks = S.pages[cur.editIndex].teks;   // v3.8: teks ikut
    if (cur.editIndex >= 0 && S.pages[cur.editIndex] && S.pages[cur.editIndex].editOf) page.editOf = S.pages[cur.editIndex].editOf;   // v3.4: penanda edit ikut
    if (cur.editIndex >= 0) S.pages[cur.editIndex] = page; else S.pages.push(page);
    S.lastPdf = null;
    idle();
    if (S.queue && S.queue.length) { S.cur = S.queue.shift(); openCrop(); return; }
    S.cur = null;
    if (cur.ktp && cur.origin === 'camera' && cur.editIndex < 0 && cur.side === 'depan') {   // KTP: lanjut ke sisi belakang
      S.ktpSide = 'belakang';
      openCamera();
      return;
    }
    if (cur.ktp) S.ktpSide = 'depan';
    openSave();
  }

  // ============================================================
  // SIMPAN PDF
  // ============================================================
  function openSave() {
    if (S.edok && isLaptop()) { edokTampil(); return; }   // v3.10: dibuka dari Edit Dokumen → kembali ke sana
    show('save');
    if (!S.saveFolder) S.saveFolder = saranFolder();
    renderFolderGrid();
    renderSignCard();
    updateDriveUI();
    if (!$('#file-name').value) $('#file-name').value = defaultName();
    renderPages();
    renderEditBanner();
    setSeg('#seg-paper', 'paper', S.paper);
    setSeg('#seg-quality', 'quality', S.quality);
    $('#ocr-toggle').setAttribute('aria-checked', String(S.ocr));
    $('#ktp-frame-row').classList.toggle('hidden', !S.pages.some(p => p.ktp));
    $('#ktp-frame-toggle').setAttribute('aria-checked', String(S.ktpFrame));
    $('#ktp-round-row').classList.toggle('hidden', !S.pages.some(p => p.ktp));   // v3.5b
    $('#ktp-round-toggle').setAttribute('aria-checked', String(S.ktpRound));
  }
  function setSeg(sel, key, val) { $$(sel + ' button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset[key] === val))); }

  function renderPages() {
    $('#save-count').textContent = S.pages.length;
    $('#pages-grid').innerHTML = S.pages.map((p, i) =>
      '<button class="page-tile" data-act="page-menu" data-i="' + i + '" aria-label="Halaman ' + (i + 1) + '"><img src="' + p.thumbUrl + '" alt=""><span class="no">' + (i + 1) + '</span>' + (p.ktp ? '<span class="kt">KTP</span>' : '') + (p.origin === 'pdf' ? '<span class="pdf">PDF</span>' : '') + (p.ttd && p.ttd.length ? '<span class="ttd">TTD</span>' : '') + (p.teks && p.teks.length ? '<span class="tks">TEKS</span>' : '') + '</button>'
    ).join('') + '<button class="page-add" data-act="scan-more" aria-label="Tambah halaman dari kamera"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>' +
      '<label class="page-add small-add" aria-label="Tambah halaman dari PDF">+ PDF<input type="file" accept="application/pdf,.pdf" class="hidden" data-change="import-pdf"></label>' +
      '<label class="page-add small-add" aria-label="Tambah halaman dari galeri">+ Galeri<input type="file" accept="image/*" multiple class="hidden" data-change="gallery"></label>';
  }

  function pdfKey() { return JSON.stringify([S.pages.map(p => p.id + (p.ttd && p.ttd.length ? ':' + p.ttd.map(t => [t.sid, t.x, t.y, t.w].join(',')).join(';') : '') + (p.teks && p.teks.length ? '|' + JSON.stringify(p.teks) : '')), S.paper, S.quality, S.ocr, S.ktpFrame, S.ktpRound]); }

  /** v3.6: satu proses penyusunan PDF bersama. Penyusunan diam-diam (di latar) bisa "diambil alih" saat tombol ditekan. */
  async function buildPdf() {
    let k = pdfKey();
    if (S.lastPdf && S.lastPdf.key === k) return S.lastPdf.blob;
    const diam = !!S.pdfDiam; S.pdfDiam = false;
    if (S.pdfJalan) {
      if (S.pdfJalan.key === k) { if (S.pdfJalan.diam && !diam) { S.pdfJalan.diam = false; busy('Menyusun PDF…', 50); } return S.pdfJalan.promise; }
      try { await S.pdfJalan.promise; } catch (e) { /* abaikan */ }
      k = pdfKey();
      if (S.lastPdf && S.lastPdf.key === k) return S.lastPdf.blob;
    }
    const job = { key: k, diam: diam };
    S.pdfJalan = job;                                  // dipasang dulu: buildPdfInti langsung memeriksa job.diam
    job.promise = buildPdfInti(k).finally(() => { if (S.pdfJalan === job) S.pdfJalan = null; });
    return job.promise;
  }
  async function buildPdfInti(k0) {
    if (S.lastPdf && S.lastPdf.key === pdfKey()) return S.lastPdf.blob;
    if (!window.jspdf) throw new Error('Pustaka PDF belum termuat. Periksa internet lalu muat ulang.');
    const { jsPDF } = window.jspdf;
    const Q = QUALITY[S.quality];
    const paper = PAPER[S.paper];

    // KTP berurutan digabung 2 per lembar (depan & belakang)
    const groups = [];
    for (let i = 0; i < S.pages.length; i++) {
      const p = S.pages[i];
      if (p.ktp && S.pages[i + 1] && S.pages[i + 1].ktp) { groups.push([p, S.pages[i + 1]]); i++; }
      else groups.push([p]);
    }

    let worker = null;
    if (S.ocr && navigator.onLine === false) toast('Offline: PDF dibuat tanpa OCR (pengenal teks butuh internet).');   // v3.20
    if (S.ocr && navigator.onLine !== false) {
      busy('Menyiapkan pengenal teks…', 2);
      if (!window.Tesseract) await loadScript(TESSERACT_URL);
      worker = await window.Tesseract.createWorker('ind+eng', 1, {
        logger: m => { if (m.status && /loading|initializ/.test(m.status)) busy('Mengunduh data bahasa (sekali saja)…', Math.round((m.progress || 0) * 10)); }
      });
    }

    let doc = null;
    const lapisSimpan = [];   // v3.9d: baris teks tiap lembar, disimpan di dalam PDF agar bisa diedit lagi
    const vektor = [];        // v3.9j: lembar yang disalin dari PDF asli (tetap huruf asli, tidak jadi gambar)
    try {
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        const pct = Math.round(10 + (g / groups.length) * (S.ocr ? 80 : 85));
        if (!(S.pdfJalan && S.pdfJalan.diam)) busy(S.ocr ? 'Mengenali teks halaman ' + (g + 1) + ' dari ' + groups.length + '…' : 'Menyusun PDF halaman ' + (g + 1) + ' dari ' + groups.length + '…', pct);
        await nextFrame();

        const isKtp = grp[0].ktp;
        let pw, ph;
        if (isKtp) { pw = paper[0]; ph = paper[1]; }
        else { const land = grp[0].w > grp[0].h; pw = land ? paper[1] : paper[0]; ph = land ? paper[0] : paper[1]; }
        const orient = pw > ph ? 'l' : 'p';
        if (!doc) doc = new jsPDF({ unit: 'mm', format: [Math.min(pw, ph), Math.max(pw, ph)], orientation: orient, compress: true });
        else doc.addPage([Math.min(pw, ph), Math.max(pw, ph)], orient);

        for (let j = 0; j < grp.length; j++) {
          const p = grp[j];
          if (!isKtp && grp.length === 1 && p.pdfHal && p.pdfHal.bytes && !VEKTOR_MATI) {   // v3.9j
            const s = Math.min(pw / p.w, ph / p.h), Wm = p.w * s, Hm = p.h * s, X = (pw - Wm) / 2, Y = (ph - Hm) / 2;
            vektor[g] = { p: p, X: X, Y: Y, Wm: Wm, Hm: Hm, pw: pw, ph: ph };
            if (p.lapisTeks && p.lapisTeks.length) lapisSimpan[g] = lapisUntukPdf(p, X, Y, Wm, Hm, pw, ph);
            continue;
          }
          // v3.6: gambar siap-PDF tiap halaman disimpan sementara, jadi simpan ulang tidak mengolah foto lagi
          // v3.9g: KTP disimpan penuh (lebar hasil luruskan, 1600 px) dengan mutu JPEG tinggi agar tidak buram saat dibuka besar
          const ktpPx = MAX_KTP, ktpQ = Math.max(Q.q, 0.9), qq = isKtp ? ktpQ : Q.q;
          const ck = (isKtp ? 'k' + (S.ktpRound ? 1 : 0) + '|' + ktpPx : 'n|' + Q.max) + '|' + qq;
          const memo = PDF_IMG.get(p.fullBlob) || {};
          let im = worker ? null : memo[ck], c = null;
          if (!im) {
            c = downscale(await blobToCanvas(p.fullBlob), isKtp ? ktpPx : Q.max);
            im = { data: isKtp && S.ktpRound ? sudutKtp(c, qq) : c.toDataURL('image/jpeg', qq), w: c.width, h: c.height };   // v3.5b: sudut melengkung
            memo[ck] = im; PDF_IMG.set(p.fullBlob, memo);
          }
          const data = im.data;
          let X, Y, Wm, Hm;
          if (isKtp) { Wm = 85.6; Hm = 54; X = (pw - Wm) / 2; Y = 28 + j * (Hm + 24); }
          else { const s = Math.min(pw / im.w, ph / im.h); Wm = im.w * s; Hm = im.h * s; X = (pw - Wm) / 2; Y = (ph - Hm) / 2; }
          doc.addImage(data, 'JPEG', X, Y, Wm, Hm, undefined, 'FAST');
          drawTeks(doc, p, X, Y, Wm, Hm);   // v3.8: teks & tutupan
          if (!isKtp && p.lapisTeks && p.lapisTeks.length) lapisSimpan[g] = lapisUntukPdf(p, X, Y, Wm, Hm, pw, ph);   // v3.9d
          (p.ttd || []).forEach(t => doc.addImage(t.data, 'PNG', X + t.x * Wm, Y + t.y * Hm, t.w * Wm, t.w * Wm / t.ar, undefined, 'FAST'));   // tanda tangan
          if (isKtp) drawKtpFrame(doc, X, Y, Wm, Hm, p.side || (j ? 'belakang' : 'depan'));
          if (worker) {
            const r = await worker.recognize(c);
            addTextLayer(doc, r.data, X, Y, Wm / c.width);
          }
        }
      }
    } finally {
      if (worker) worker.terminate();
    }
    simpanLapisKePdf(doc, lapisSimpan);   // v3.9d
    let blob = doc.output('blob');
    if (vektor.some(Boolean)) {   // v3.9j: tempel halaman asli (vektor) + tutupan/teks/tanda tangan
      try { blob = await pdfVektor(blob, vektor); }
      catch (e) { console.warn('Simpan vektor gagal, memakai gambar:', e); VEKTOR_MATI = true; try { return await buildPdfInti(k0); } finally { VEKTOR_MATI = false; } }
    }
    if (pdfKey() === k0) S.lastPdf = { key: k0, blob: blob };   // v3.6: hanya disimpan bila halaman tidak berubah selama disusun
    return blob;
  }

  // v3.9j · SIMPAN-VEKTOR — halaman dari PDF asli disalin apa adanya (huruf tetap tajam), lalu tutupan, teks & tanda tangan ditempel di atasnya
  let VEKTOR_MATI = false;
  async function pdfVektor(blob, vektor) {
    if (!window.PDFLib) await loadScript(PDFLIB_URL);
    const L = window.PDFLib, k = 72 / 25.4;
    const dasar = await L.PDFDocument.load(await blob.arrayBuffer());
    const out = await L.PDFDocument.create(), n = dasar.getPageCount();
    const salin = await out.copyPages(dasar, Array.from({ length: n }, (_, i) => i));
    const sumber = new Map(), font = {}, png = new Map();
    const ambilFont = async nm => font[nm] || (font[nm] = await out.embedFont(L.StandardFonts[nm]));
    const warna = h => { const c = hexRgb(h); return L.rgb(c[0] / 255, c[1] / 255, c[2] / 255); };
    for (let g = 0; g < n; g++) {
      const v = vektor[g];
      if (!v) { out.addPage(salin[g]); continue; }
      const p = v.p, b = p.pdfHal.bytes;
      let src = sumber.get(b);
      if (!src) { src = await L.PDFDocument.load(b, { ignoreEncryption: true }); sumber.set(b, src); }
      const sp = src.getPage(p.pdfHal.n - 1);
      if (((sp.getRotation().angle || 0) % 360 + 360) % 360) throw new Error('halaman berputar');
      const cb = sp.getCropBox();
      const emb = await out.embedPage(sp, { left: cb.x, bottom: cb.y, right: cb.x + cb.width, top: cb.y + cb.height });
      const PH = v.ph * k, pg = out.addPage([v.pw * k, PH]);
      const X = v.X * k, W = v.Wm * k, H = v.Hm * k, T = v.Y * k;   // T = jarak tepi atas
      pg.drawPage(emb, { x: X, y: PH - T - H, width: W, height: H });
      const teks = p.teks || [];
      teks.forEach(t => { if (t.type === 'cover') pg.drawRectangle({ x: X + t.x * W, y: PH - T - (t.y + t.h) * H, width: t.w * W, height: t.h * H, color: warna(t.bg) }); });
      for (const t of teks) {
        if (t.type !== 'text' || !String(t.text || '').trim()) continue;
        const nm = t.font === 'times' ? (t.bold ? 'TimesRomanBold' : 'TimesRoman') : (t.bold ? 'HelveticaBold' : 'Helvetica');
        const f = await ambilFont(nm), size = Math.max(2, t.fs * v.Wm / 0.3528);
        const x0 = X + t.x * W, y0 = t.bl != null ? PH - T - t.bl * H : PH - T - t.y * H - f.heightAtSize(size, { descender: false });
        const sx = t.sx && t.sx !== 1 ? t.sx : 1;
        try {
          if (sx !== 1) pg.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(sx, 0, 0, 1, x0 * (1 - sx), 0));
          pg.drawText(String(t.text), { x: x0, y: y0, size: size, font: f, color: warna(t.color) });
        } catch (e) { /* karakter tidak didukung */ }
        finally { if (sx !== 1) pg.pushOperators(L.popGraphicsState()); }
      }
      for (const t of (p.ttd || [])) {
        let im = png.get(t.data); if (!im) { im = await out.embedPng(t.data); png.set(t.data, im); }
        const w = t.w * W, h = w / t.ar;
        pg.drawImage(im, { x: X + t.x * W, y: PH - T - t.y * H - h, width: w, height: h });
      }
    }
    const kw = dasar.getKeywords(); if (kw) out.setKeywords([kw]);
    out.setProducer('Scan Dokumen'); out.setCreator('Scan Dokumen');
    return new Blob([await out.save()], { type: 'application/pdf' });
  }

  /** v3.5b · Potong gambar KTP dengan sudut melengkung (jari-jari 3,18 mm dari 85,6 mm); luar lengkungan putih. */
  function sudutKtp(c, q) {
    const w = c.width, h = c.height, r = Math.round(w * 3.18 / 85.6), o = newCanvas(w, h), x = o.getContext('2d');
    x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, w, h);
    x.beginPath();
    x.moveTo(r, 0); x.lineTo(w - r, 0); x.arcTo(w, 0, w, r, r); x.lineTo(w, h - r); x.arcTo(w, h, w - r, h, r);
    x.lineTo(r, h); x.arcTo(0, h, 0, h - r, r); x.lineTo(0, r); x.arcTo(0, 0, r, 0, r); x.closePath();
    x.save(); x.clip(); x.drawImage(c, 0, 0); x.restore();
    return o.toDataURL('image/jpeg', q);
  }
  /** Bingkai KTP di PDF: tepi hitam tipis, garis potong putus-putus. */
  function drawKtpFrame(doc, X, Y, W, H, side) {
    doc.setDrawColor(17, 24, 39); doc.setLineWidth(0.35);
    doc.roundedRect(X, Y, W, H, 3.2, 3.2, 'S');
    if (!S.ktpFrame) return;
    const g = 3.5;
    doc.setDrawColor(156, 163, 175); doc.setLineWidth(0.25);
    if (doc.setLineDashPattern) doc.setLineDashPattern([1.2, 1.2], 0);
    doc.roundedRect(X - g, Y - g, W + g * 2, H + g * 2, 5, 5, 'S');
    if (doc.setLineDashPattern) doc.setLineDashPattern([], 0);
    doc.setDrawColor(0, 0, 0);   // v3.5c: tulisan SISI DEPAN / SISI BELAKANG dihapus
  }

  function addTextLayer(doc, data, X, Y, mmPerPx) {
    const lines = (data && data.lines) || [];
    lines.forEach(l => {
      const text = String(l.text || '').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '').trim();
      if (!text || !l.bbox || (l.confidence != null && l.confidence < 30)) return;
      const b = l.bbox, hMm = (b.y1 - b.y0) * mmPerPx, wMm = (b.x1 - b.x0) * mmPerPx;
      if (hMm <= 0 || wMm <= 0) return;
      const pt = Math.max(2, (hMm / 0.3528) * 0.85);
      doc.setFontSize(pt);
      const tw = doc.getTextWidth(text);
      const cs = text.length > 1 ? (wMm - tw) / (text.length - 1) : 0;
      try { doc.text(text, X + b.x0 * mmPerPx, Y + b.y1 * mmPerPx - hMm * 0.2, { renderingMode: 'invisible', charSpace: cs }); } catch (e) { /* lewati baris bermasalah */ }
    });
  }

  function currentFileName() {
    let n = $('#file-name').value.trim() || defaultName();
    n = n.replace(/[\\/:*?"<>|]/g, ' ').trim();
    return /\.pdf$/i.test(n) ? n : n + '.pdf';
  }

  /** v3.2: PDF disimpan langsung ke Google Drive milik pengguna; server hanya mencatat. */
  async function savePdf() {
    if (!S.pages.length) { toast('Belum ada halaman.', true); return; }
    if (navigator.onLine === false) { await simpanOffline(); return; }   // v3.20: offline → antrean Drive
    if (!driveTokenValid()) {                          // izin diminta langsung dari klik (jendela Google)
      if (!driveInfo()) { S.afterDrive = null; openDriveIntro(); return; }   // pertama kali: penjelasan dulu
      try { await driveRequestToken(); } catch (e) { toast(e.message, true); return; }
    }
    const folderJanji = driveSubfolder(S.saveFolder || 'Lainnya');   // v3.6: berjalan bersamaan dengan menyusun PDF
    folderJanji.catch(() => {});
    let blob;
    try { blob = await buildPdf(); }
    catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); return; }
    if (blob.size > S.maksUploadMb * 1024 * 1024) { idle(); toast('PDF ' + fmtSize(blob.size / 1024) + ' melebihi batas ' + S.maksUploadMb + ' MB. Pilih kualitas Standar.', true); return; }
    const nama = currentFileName();
    const folderNama = S.saveFolder || 'Lainnya';
    let f;
    try {
      busy('Menyiapkan folder di Google Drive Anda…', 0);
      const folder = await folderJanji;
      busy('Mengunggah ke Google Drive Anda…', 0);
      f = await driveUpload(blob, nama, folder, p => busy('Mengunggah ke Google Drive Anda…', Math.round(p * 100)));
    } catch (e) {
      if (jaringanPutus(e)) { await simpanOffline(blob); return; }   // v3.20: koneksi putus → antrean Drive
      idle(); toast(e.message + ' — PDF masih ada di HP, tekan tombol bagikan untuk menyimpan.', true); return;
    }
    const halaman = S.pages.length;
    // v3.6: PDF sudah aman di Drive → kartu "Tersimpan" langsung tampil, riwayat dicatat di latar belakang
    const catat = api('doc.register', {
      driveId: f.id, nama: f.name || nama, halaman: halaman, ocr: S.ocr, kertas: S.paper, ukuranKb: Math.round(blob.size / 1024), folder: folderNama
    });
    idle();
    simpanCache(f.id, blob);
    catat.then(r => {
      if (r && r.success) { S.docs.unshift(r.data); renderDocs(); }
      else toast('PDF sudah tersimpan di Google Drive Anda, tapi belum tercatat di riwayat: ' + ((r && r.message) || 'periksa internet'), true);
    }, () => toast('PDF sudah tersimpan di Google Drive Anda, tapi belum tercatat di riwayat. Periksa internet lalu muat ulang.', true));
    const doc = { nama: f.name || nama };
    try { localStorage.setItem(LS_LASTFOLDER, folderNama); } catch (e) { /* abaikan */ }
    S.pages = []; S.lastPdf = null; S.queue = []; S.saveFolder = null;
    $('#file-name').value = '';
    goHome(); renderDocs();
    showSaved({ blob: blob, nama: doc.nama, driveId: f.id }, halaman, folderNama);
  }
  /** Kartu "Tersimpan di Google Drive Anda" (dipakai simpan & gabung). */
  function showSaved(done, halaman, folderNama) {
    S.justSaved = done;
    toast('Tersimpan ✓');   // v3.6b: kartu "Tersimpan di Google Drive Anda" tidak ditampilkan lagi
  }

  // ============================================================
  // GOOGLE DRIVE PENGGUNA (v3.2) — izin drive.file: aplikasi hanya bisa membuka file buatannya sendiri
  // ============================================================
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
  const LS_DRIVE = 'sd_drive';                     // { email, folderId } — tanda pernah memberi izin
  const DRV = { token: '', exp: 0, client: null, pending: null };
  function icCloud(n) { return '<svg width="' + n + '" height="' + n + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H8a5 5 0 1 1 1.2-9.86A6 6 0 0 1 20.5 11a4 4 0 0 1-3 8z"/><path d="M12 12v5M9.5 14.5 12 12l2.5 2.5"/></svg>'; }
  function driveInfo() { const d = readJSON(LS_DRIVE, null); return d && S.me && d.email === S.me.email ? d : null; }
  function setDriveInfo(o) { localStorage.setItem(LS_DRIVE, JSON.stringify(o)); updateDriveUI(); }
  function driveTokenValid() { return !!DRV.token && Date.now() < DRV.exp - 60000; }
  function updateDriveUI() {
    const info = driveInfo(), email = S.me ? S.me.email : '';
    $('#drive-title').textContent = info ? 'Google Drive Anda' : 'Simpan ke Google Drive Anda';
    $('#drive-sub').textContent = info ? email : 'Belum terhubung — izin diminta saat menyimpan';
    $('#drive-path').classList.toggle('hidden', !info);
    $('#drive-path-folder').textContent = S.saveFolder || 'Lainnya';
    $('#drive-ok').classList.toggle('hidden', !info);
    $('#drive-banner').classList.toggle('hidden', !info);
    $('#drive-banner-sub').textContent = email + ' · folder Scan Dokumen';
  }
  function driveClient() {
    if (DRV.client) return DRV.client;
    if (!(window.google && google.accounts && google.accounts.oauth2) || !S.clientId) return null;
    DRV.client = google.accounts.oauth2.initTokenClient({
      client_id: S.clientId, scope: DRIVE_SCOPE, hint: S.me ? S.me.email : undefined,
      callback: r => {
        const p = DRV.pending; DRV.pending = null; if (!p) return;
        if (r && r.access_token && google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE)) {
          DRV.token = r.access_token; DRV.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000; p.resolve(DRV.token);
        } else p.reject(new Error('Izin Google Drive belum diberikan. Centang izin Google Drive lalu coba lagi.'));
      },
      error_callback: e => {
        const p = DRV.pending; DRV.pending = null;
        if (p) p.reject(new Error(e && e.type === 'popup_closed' ? 'Jendela izin Google ditutup.' : e && e.type === 'popup_failed_to_open' ? 'Jendela izin Google diblokir browser. Izinkan pop-up lalu coba lagi.' : 'Gagal meminta izin Google Drive.'));
      }
    });
    return DRV.client;
  }
  /** Minta token Drive. HARUS dipanggil langsung dari klik pengguna (membuka jendela Google). */
  function driveRequestToken() {
    return new Promise((resolve, reject) => {
      if (navigator.onLine === false) { reject(new Error('Anda sedang offline. Sambungkan internet lalu coba lagi.')); return; }   // v3.20
      const c = driveClient();
      if (!c) { reject(new Error('Layanan Google belum termuat. Periksa internet lalu coba lagi.')); return; }
      DRV.pending = { resolve: resolve, reject: reject };
      c.requestAccessToken({ prompt: '' });
    });
  }
  function ensureDriveToken() { return driveTokenValid() ? Promise.resolve(DRV.token) : driveRequestToken(); }
  async function gfetch(url, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ Authorization: 'Bearer ' + DRV.token }, opts.headers || {});
    let r;
    try { r = await fetch(url, opts); } catch (e) { throw new Error('Tidak bisa terhubung ke Google Drive. Periksa internet.'); }
    if (r.status === 401) { DRV.token = ''; DRV.exp = 0; throw new Error('Izin Google Drive kedaluwarsa. Coba lagi.'); }
    return r;
  }
  /** Folder "Scan Dokumen" di Drive pengguna: pakai yang tersimpan, cari, atau buat baru. */
  async function driveFolder() {
    const info = driveInfo();
    if (info && info.folderId && folderBaruDicek(info.folderId)) return info.folderId;   // v3.6
    if (info && info.folderId) {
      const r = await gfetch(DRIVE_API + '/' + encodeURIComponent(info.folderId) + '?fields=id,trashed');
      if (r.ok) { const j = await r.json(); if (!j.trashed) { tandaiFolder(info.folderId); return info.folderId; } }
    }
    const q = encodeURIComponent("name='Scan Dokumen' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    let r = await gfetch(DRIVE_API + '?q=' + q + '&spaces=drive&pageSize=1&fields=files(id)');
    let id = r.ok ? (((await r.json()).files || [])[0] || {}).id : '';
    if (!id) {
      r = await gfetch(DRIVE_API + '?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name: 'Scan Dokumen', mimeType: 'application/vnd.google-apps.folder' }) });
      if (!r.ok) throw new Error('Gagal membuat folder di Google Drive (' + r.status + ').');
      id = (await r.json()).id;
    }
    setDriveInfo({ email: S.me.email, folderId: id, sub: (info && info.folderId === id && info.sub) || {} });
    return id;
  }
  /** Subfolder (Surat, KTP, …) di dalam folder "Scan Dokumen" milik pengguna. */
  async function driveSubfolder(nama) {
    const root = await driveFolder();
    const info = driveInfo() || {}, sub = info.sub || {};
    if (sub[nama] && folderBaruDicek(sub[nama])) return sub[nama];   // v3.6
    if (sub[nama]) {
      const r = await gfetch(DRIVE_API + '/' + encodeURIComponent(sub[nama]) + '?fields=id,trashed');
      if (r.ok) { const j = await r.json(); if (!j.trashed) { tandaiFolder(sub[nama]); return sub[nama]; } }
    }
    const qn = nama.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent("name='" + qn + "' and mimeType='application/vnd.google-apps.folder' and '" + root + "' in parents and trashed=false");
    let r = await gfetch(DRIVE_API + '?q=' + q + '&spaces=drive&pageSize=1&fields=files(id)');
    let id = r.ok ? (((await r.json()).files || [])[0] || {}).id : '';
    if (!id) {
      r = await gfetch(DRIVE_API + '?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name: nama, mimeType: 'application/vnd.google-apps.folder', parents: [root] }) });
      if (!r.ok) throw new Error('Gagal membuat folder ' + nama + ' di Google Drive (' + r.status + ').');
      id = (await r.json()).id;
    }
    const now = driveInfo() || { email: S.me.email, folderId: root };
    now.sub = Object.assign({}, now.sub || {}); now.sub[nama] = id;
    setDriveInfo(now);
    return id;
  }
  /** Unggah PDF ke Drive pengguna (resumable + progres; cadangan: multipart). */
  async function driveUpload(blob, nama, folderId, onPct) {
    const meta = { name: nama, mimeType: 'application/pdf', parents: [folderId] };
    const up = 'https://www.googleapis.com/upload/drive/v3/files';
    if (blob.size <= 5 * 1024 * 1024) return driveUploadSekali(up, meta, blob, onPct);   // v3.6: ≤ 5 MB cukup 1 permintaan
    const r = await gfetch(up + '?uploadType=resumable&fields=id,name', {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/pdf' }, body: JSON.stringify(meta)
    });
    if (!r.ok) throw new Error('Google Drive menolak unggahan (' + r.status + ').');
    const loc = r.headers.get('Location');
    if (!loc) {
      const b = 'sd' + Date.now();
      const body = new Blob(['--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + b + '\r\nContent-Type: application/pdf\r\n\r\n', blob, '\r\n--' + b + '--']);
      const m = await gfetch(up + '?uploadType=multipart&fields=id,name', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: body });
      if (!m.ok) throw new Error('Unggah ke Google Drive gagal (' + m.status + ').');
      return m.json();
    }
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', loc);
      x.setRequestHeader('Content-Type', 'application/pdf');
      x.upload.onprogress = e => { if (e.lengthComputable && onPct) onPct(e.loaded / e.total); };
      x.onload = () => {
        if (x.status >= 200 && x.status < 300) { try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(new Error('Jawaban Google Drive tidak terbaca.')); } }
        else reject(new Error('Unggah ke Google Drive gagal (' + x.status + ').'));
      };
      x.onerror = () => reject(new Error('Koneksi terputus saat mengunggah.'));
      x.send(blob);
    });
  }
  async function fetchDriveBlob(d) {
    const ada = PDF_CACHE.get(d.driveId);           // v3.6: tidak perlu unduh ulang
    if (ada) return { blob: ada, nama: d.nama };
    if (navigator.onLine === false || driveTokenValid()) {   // v3.20: salinan di perangkat (tanpa membuka jendela Google)
      const loc = await pdfPerangkat(d.driveId);
      if (loc) { PDF_CACHE.set(d.driveId, loc); return { blob: loc, nama: d.nama }; }
      if (navigator.onLine === false) { toast('Anda sedang offline dan dokumen ini belum tersimpan di perangkat. Buka lagi saat online.', true); return null; }
    }
    const tok = ensureDriveToken();                 // dipanggil langsung dari klik
    busy('Mengambil dokumen dari Google Drive…');
    try {
      await tok;
      const r = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?alt=media');
      if (r.status === 404) throw new Error('File tidak ditemukan di Google Drive akun ini. Mungkin sudah dihapus atau Anda memilih akun Google lain.');
      if (!r.ok) throw new Error('Gagal mengambil file dari Google Drive (' + r.status + ').');
      const blob = await r.blob(); idle();
      const pdfBlob = new Blob([blob], { type: 'application/pdf' }); simpanCache(d.driveId, pdfBlob);
      return { blob: pdfBlob, nama: d.nama };
    } catch (e) { idle(); toast(e.message, true); return null; }
  }
  function driveViewUrl(id) { return 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view'; }
  function openDriveIntro() {
    const pt = (ic, html) => '<div>' + ic + '<span>' + html + '</span></div>';
    const ic = d => '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
    openSheet('Simpan ke Google Drive Anda',
      '<div class="drive-intro"><div class="big-ico">' + icCloud(30) + '</div>' +
      '<p>PDF Anda disimpan di Google Drive milik Anda sendiri, bukan di server aplikasi. Izin ini hanya diminta sekali.</p>' +
      '<div class="drive-points">' +
      pt(ic('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'), 'PDF masuk ke folder <b>Drive Saya › Scan Dokumen</b>') +
      pt(ic('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'), 'Aplikasi <b>hanya</b> bisa membuka file yang dibuatnya sendiri, tidak bisa melihat file lain di Drive Anda') +
      pt(ic('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'), 'Hanya Anda yang bisa membuka PDF-nya, admin tidak') +
      '</div><button class="btn btn-primary btn-block" data-act="drive-connect">Hubungkan Google Drive</button>' +
      '<button class="btn btn-ghost btn-block" data-act="sheet-close">Nanti saja</button></div>');
  }

  async function shareLocal() {
    if (!S.pages.length) { toast('Belum ada halaman.', true); return; }
    try { const blob = await buildPdf(); idle(); await shareBlob(blob, currentFileName()); }
    catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); }
  }

  // ============================================================
  // ADMIN
  // ============================================================
  async function loadUsers(segar) {
    $('#user-list').innerHTML = '<div class="empty"><div class="spinner" style="margin:0 auto"></div></div>';
    const r = await api('admin.users', segar ? { _fresh: true } : {});
    if (!r.success) { $('#user-list').innerHTML = '<div class="empty">' + esc(r.message) + '</div>'; return; }
    S.users = r.data || [];
    setAdminBadge(S.users.filter(u => u.status === 'menunggu').length);
    renderUsers();
  }
  function renderUsers() {
    $$('#user-chips button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === S.userFilter)));
    const f = S.userFilter;
    const list = S.users.filter(u => f === 'semua' || (f === 'lain' ? (u.status === 'ditolak' || u.status === 'nonaktif') : u.status === f));
    admRender();   // v3.17: tampilan laptop
    if (!list.length) { $('#user-list').innerHTML = '<div class="empty">' + (f === 'menunggu' ? 'Tidak ada pendaftar yang menunggu.' : 'Tidak ada pengguna.') + '</div>'; return; }
    const tagCls = { aktif: '', menunggu: 'warn', ditolak: 'bad', nonaktif: 'bad' };
    $('#user-list').innerHTML = list.map(u => {
      const self = S.me && u.email === S.me.email;
      const e = ' data-email="' + esc(u.email) + '"';
      let acts = '';
      if (self) acts = '<span class="muted small">Akun Anda</span>';
      else if (u.status === 'menunggu') acts = '<button class="btn btn-primary btn-sm" data-act="user-status" data-status="aktif"' + e + '>Setujui</button><button class="btn btn-danger btn-sm" data-act="user-confirm" data-status="ditolak"' + e + '>Tolak</button>';
      else if (u.status === 'aktif') acts = '<button class="btn btn-ghost btn-sm" data-act="user-role" data-peran="' + (u.peran === 'admin' ? 'user' : 'admin') + '"' + e + '>' + (u.peran === 'admin' ? 'Jadikan pengguna biasa' : 'Jadikan admin') + '</button><button class="btn btn-danger btn-sm" data-act="user-confirm" data-status="nonaktif"' + e + '>Nonaktifkan</button>';
      else acts = '<button class="btn btn-primary btn-sm" data-act="user-status" data-status="aktif"' + e + '>Aktifkan</button>';
      if (!self) acts += '<button class="btn btn-danger btn-sm adm-hapus" data-act="user-hapus"' + e + ' title="Hapus pengguna"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>Hapus</button>';   // v3.16: khusus laptop
      return '<div class="user-card"><div class="user-top">' +
        (u.foto ? '<img class="avatar" src="' + esc(u.foto) + '" alt="" referrerpolicy="no-referrer">' : '<span class="avatar"></span>') +
        '<div class="doc-meta"><div class="doc-name">' + esc(u.nama) + (u.peran === 'admin' ? '<span class="tag">ADMIN</span>' : '') + '<span class="tag ' + tagCls[u.status] + '">' + esc(u.status.toUpperCase()) + '</span></div>' +
        '<div class="doc-sub">' + esc(u.email) + '</div><div class="doc-sub">Daftar ' + esc(fmtDate(u.tgl_daftar)) + ' · ' + (u.jumlahDokumen || 0) + ' dokumen</div></div></div>' +
        '<div class="user-actions">' + acts + '</div></div>';
    }).join('');
  }

  // ---------- v3.17 · KELOLA PENGGUNA LAPTOP: daftar + panel detail, terakhir online & perangkat ----------
  S.admQ = ''; S.admSel = '';
  function perangkatInfo() {
    const ua = navigator.userAgent || '';
    let os = 'Lainnya', jenis = 'Laptop';
    if (/Android/i.test(ua)) { os = 'Android'; jenis = /Mobile/i.test(ua) ? 'HP' : 'Tablet'; }
    else if (/iPhone/i.test(ua)) { os = 'iPhone'; jenis = 'HP'; }
    else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) { os = 'iPad'; jenis = 'Tablet'; }
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/CrOS/i.test(ua)) os = 'Chromebook';
    else if (/Mac OS X/i.test(ua)) os = 'Mac';
    else if (/Linux/i.test(ua)) os = 'Linux';
    const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
    let app = false; try { app = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; } catch (e) { /* abaikan */ }
    return [jenis, os, br, app ? 'app' : 'web'].join(';');
  }
  function perangkatTeks(p) {
    if (!p) return null;
    const a = String(p).split(';'), jenis = a[0] || '', os = a[1] || '';
    return { hp: jenis === 'HP' || jenis === 'Tablet', judul: (jenis === 'Laptop' ? 'Laptop ' : jenis + ' ') + os, sub: (a[2] || '') + (a[3] === 'app' ? ' · aplikasi terpasang' : ' · lewat browser') };
  }
  function lalu(iso) {
    const t = Date.parse(iso || ''); if (!t) return '';
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 2) return 'Baru saja'; if (m < 60) return m + ' menit lalu';
    const j = Math.round(m / 60); if (j < 24) return j + ' jam lalu';
    const h = Math.round(j / 24); return h === 1 ? 'Kemarin' : h < 30 ? h + ' hari lalu' : fmtDate(iso);
  }
  const ADM_IC = {
    hp: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>',
    lap: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>',
    mail: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>',
    chev: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>'
  };
  const ADM_ST = { aktif: ['ok', 'Aktif'], menunggu: ['wait', 'Menunggu'], ditolak: ['bad', 'Ditolak'], nonaktif: ['bad', 'Nonaktif'] };
  function admTag(s) { const t = ADM_ST[s] || ['', s]; return '<span class="adm-tag ' + t[0] + '">' + esc(t[1]) + '</span>'; }
  function admAv(u, cls) {
    const ini = String(u.nama || u.email || '?').split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
    return '<span class="adm-av ' + (cls || '') + '">' + (u.foto ? '<img src="' + esc(u.foto) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()">' : '') + '<i>' + esc(ini) + '</i></span>';
  }
  function admOnline(u) {
    const t = Date.parse(u.aktif_terakhir || '') || 0, d = perangkatTeks(u.perangkat);
    if (!t) return '<span class="adm-ol">' + (u.status === 'menunggu' ? 'Belum pernah masuk' : 'Belum ada data') + '</span>';
    const baru = Date.now() - t < 15 * 60000;
    return '<span class="adm-ol' + (baru ? ' on' : '') + '">' + (baru ? '● ' : '') + esc(lalu(u.aktif_terakhir)) + (d ? ' · ' + (d.hp ? ADM_IC.hp : ADM_IC.lap) : '') + '</span>';
  }
  function admRender() {
    const box = $('#adm-list'); if (!box) return;
    const n = f => S.users.filter(u => f === 'semua' || (f === 'lain' ? (u.status === 'ditolak' || u.status === 'nonaktif') : u.status === f)).length;
    $('#adm-chips').innerHTML = [['semua', 'Semua'], ['menunggu', 'Menunggu'], ['aktif', 'Aktif'], ['lain', 'Ditolak/Nonaktif']].map(c => '<button data-act="adm-filter" data-filter="' + c[0] + '" aria-pressed="' + (S.userFilter === c[0]) + '">' + c[1] + ' <b>' + n(c[0]) + '</b></button>').join('');
    const q = S.admQ.trim().toLowerCase(), f = S.userFilter;
    const list = S.users.filter(u => (f === 'semua' || (f === 'lain' ? (u.status === 'ditolak' || u.status === 'nonaktif') : u.status === f)) && (!q || (String(u.nama) + ' ' + u.email).toLowerCase().indexOf(q) !== -1));
    if (!list.some(u => u.email === S.admSel)) S.admSel = list.length ? list[0].email : '';
    box.innerHTML = list.length ? list.map(u => '<button class="adm-row' + (u.email === S.admSel ? ' on' : '') + '" data-act="adm-pilih" data-email="' + esc(u.email) + '">' + admAv(u) +
      '<span class="adm-rt"><b>' + esc(u.nama || u.email) + '</b><span>' + esc(u.email) + '</span>' + admOnline(u) + '</span>' + admTag(u.status) + '</button>').join('')
      : '<div class="adm-kosong">' + (q ? 'Tidak ada yang cocok dengan "' + esc(S.admQ) + '".' : f === 'menunggu' ? 'Tidak ada pendaftar yang menunggu.' : 'Tidak ada pengguna.') + '</div>';
    admDetail();
  }
  function admDetail() {
    const el = $('#adm-det'), u = S.users.find(x => x.email === S.admSel);
    if (!u) { el.innerHTML = '<div class="adm-kosong">Pilih pengguna di sebelah kiri.</div>'; return; }
    const self = S.me && u.email === S.me.email, d = perangkatTeks(u.perangkat), e = ' data-email="' + esc(u.email) + '"';
    const t = Date.parse(u.aktif_terakhir || '') || 0, baru = t && Date.now() - t < 15 * 60000;
    const kotak = (a, b, c) => '<div class="adm-kt"><span>' + a + '</span><b>' + b + '</b>' + (c ? '<small>' + c + '</small>' : '') + '</div>';
    const tindak = (act, ikon, warna, judul, ket, extra) => '<button class="adm-act ' + warna + '" data-act="' + act + '"' + e + (extra || '') + '><span class="adm-ai">' + ikon + '</span><span class="adm-at"><b>' + judul + '</b><small>' + ket + '</small></span>' + ADM_IC.chev + '</button>';
    const IC = p => '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
    let acts = '';
    if (self) acts = '<div class="adm-self">Ini akun Anda. Peran dan status akun sendiri tidak bisa diubah dari sini.</div>';
    else {
      if (u.status === 'menunggu') acts += tindak('user-status', IC('<path d="M20 6L9 17l-5-5"/>'), 'hijau', 'Setujui pendaftaran', 'Pengguna bisa langsung masuk & memakai aplikasi', ' data-status="aktif"') + tindak('user-confirm', IC('<path d="M18 6L6 18M6 6l12 12"/>'), 'merah', 'Tolak pendaftaran', 'Pengguna mendapat email bahwa pendaftarannya tidak disetujui', ' data-status="ditolak"');
      else if (u.status === 'aktif') acts += tindak('user-role', IC('<path d="M12 2l8 4v6c0 5-3.5 9-8 10-4.5-1-8-5-8-10V6z"/>'), 'biru', u.peran === 'admin' ? 'Jadikan pengguna biasa' : 'Jadikan admin', u.peran === 'admin' ? 'Tidak bisa lagi mengelola pengguna lain' : 'Bisa menyetujui & mengelola pengguna lain', ' data-peran="' + (u.peran === 'admin' ? 'user' : 'admin') + '"') + tindak('user-confirm', IC('<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>'), 'emas', 'Nonaktifkan', 'Tidak bisa masuk sampai diaktifkan lagi; dokumen tetap ada', ' data-status="nonaktif"');
      else acts += tindak('user-status', IC('<circle cx="12" cy="12" r="9"/><path d="M10 8l6 4-6 4z"/>'), 'hijau', 'Aktifkan kembali', 'Pengguna bisa masuk lagi seperti biasa', ' data-status="aktif"');
      acts += tindak('user-hapus', IC('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'), 'merah hapus', 'Hapus pengguna', 'Akun dihapus permanen; daftar dokumen tetap tersimpan');
    }
    el.innerHTML = '<div class="adm-prof">' + admAv(u, 'besar') + '<div><b class="adm-nm">' + esc(u.nama || u.email) + '</b><div class="adm-em">' + ADM_IC.mail + esc(u.email) + '</div><div class="adm-tg">' + admTag(u.status) + (u.peran === 'admin' ? '<span class="adm-tag adm">Admin</span>' : '<span class="adm-tag">Pengguna</span>') + '</div></div></div>' +
      '<div class="adm-grid">' +
        kotak('Terakhir online', t ? (baru ? '<i class="adm-dot"></i>' : '') + esc(lalu(u.aktif_terakhir)) : '<span class="adm-na">Belum ada data</span>', t ? esc(fmtDate(u.aktif_terakhir)) : '') +
        kotak('Perangkat terakhir', d ? (d.hp ? ADM_IC.hp : ADM_IC.lap).replace(/13/g, '17') + esc(d.judul) : '<span class="adm-na">Belum ada data</span>', d ? esc(d.sub) : '') +
        kotak('Dokumen', (u.jumlahDokumen || 0) + ' dokumen', u.dok_terakhir ? 'Terakhir ' + esc(fmtDate(u.dok_terakhir)) : '') +
        kotak('Terdaftar', esc(fmtDate(u.tgl_daftar)), '') +
        kotak(u.status === 'ditolak' ? 'Ditolak oleh' : u.status === 'nonaktif' ? 'Diubah oleh' : 'Disetujui oleh', u.diputuskan_oleh ? esc(u.diputuskan_oleh) : '–', u.tgl_diputuskan ? esc(fmtDate(u.tgl_diputuskan)) : '') +
        kotak('Login terakhir', u.login_terakhir ? esc(fmtDate(u.login_terakhir)) : '–', '') +
      '</div><div class="adm-lbl">TINDAKAN</div><div class="adm-acts">' + acts + '</div>';
  }
  document.addEventListener('input', e => { if (e.target.dataset && e.target.dataset.input === 'adm-q') { S.admQ = e.target.value; admRender(); } });
  async function setUserStatus(email, status) {
    busy('Menyimpan…');
    const r = await api('admin.setStatus', { email: email, status: status });
    idle();
    toast(r.message, !r.success);
    if (r.success) { const u = S.users.find(x => x.email === email); if (u) u.status = status; setAdminBadge(S.users.filter(x => x.status === 'menunggu').length); renderUsers(); }
  }

  // ============================================================
  // AKSI (event delegation)
  // ============================================================
  const ACT = {
    'login-reset': () => { if (window.google && google.accounts) google.accounts.id.disableAutoSelect(); showLogin('default'); },
    'logout': () => {
      openSheet('Keluar dari aplikasi?', (S.pages.length ? '<p class="muted">' + S.pages.length + ' halaman yang belum disimpan akan hilang.</p>' : '') +
        '<div class="sheet-list">' + sheetItem('logout-yes', 'Keluar', IC.left, { danger: true }) + sheetItem('logout-all', 'Keluar dari semua perangkat', IC.left, { danger: true }) + '</div>');
    },
    'logout-yes': () => { closeSheet(); doLogout(); },
    'logout-all': async () => { closeSheet(); busy('Keluar…'); await api('auth.logoutAll', {}); idle(); doLogout(); },
    'sheet-close': () => closeSheet(),

    'scan-new': () => { S.queue = []; S.mode = 'dokumen'; openCamera(); },
    'scan-ktp': () => { S.queue = []; S.mode = 'ktp'; S.ktpSide = 'depan'; openCamera(); },
    'scan-more': () => { S.queue = []; openCamera(); },
    'reload-docs': () => loadDocs(),
    'open-save': () => { if (S.pages.length) openSave(); else toast('Belum ada halaman yang difoto.'); },
    'open-admin': () => { show('admin'); if (isLaptop()) { S.admQ = ''; const q = $('#adm-q'); if (q) q.value = ''; } loadUsers(); },
    'admin-back': () => goHome(),
    'reload-users': () => loadUsers(true),

    'drive-connect': () => {
      driveRequestToken().then(() => {             // jendela izin Google (langsung dari klik)
        if (!driveInfo()) setDriveInfo({ email: S.me.email, folderId: '' });
        closeSheet();
        const lanjut = S.afterDrive || savePdf; S.afterDrive = null; lanjut();
      }).catch(e => toast(e.message, true));
    },
    'saved-open-drive': () => { closeSheet(); if (S.justSaved && S.justSaved.driveId) window.open(driveViewUrl(S.justSaved.driveId), '_blank', 'noopener'); },
    'doc-open-drive': () => { closeSheet(); if (S.menuDoc && S.menuDoc.driveId) window.open(driveViewUrl(S.menuDoc.driveId), '_blank', 'noopener'); },
    'doc-menu': el => {
      const d = S.docs.find(x => x.id === el.dataset.id); if (!d) return;
      S.menuDoc = d;
      const diDrive = d.lokasi === 'drive';
      openSheet(d.nama, '<p class="muted small">' + d.halaman + ' halaman · ' + fmtSize(d.ukuranKb) + ' · ' + esc(fmtDate(d.dibuat)) + (diDrive ? ' · Google Drive Anda' : ' · Arsip aplikasi') + '</p><div class="sheet-list">' + sheetItem('doc-preview', 'Pratinjau', IC_EYE) + sheetItem('doc-edit', 'Edit dokumen', IC.edit) +
        (diDrive ? sheetItem('doc-open-drive', 'Buka di Google Drive', icCloud(20)) + sheetItem('doc-open', 'Unduh ke HP', IC.down) : sheetItem('doc-open', 'Buka / Unduh', IC.down)) + sheetItem('doc-share', 'Bagikan', IC.share) +
        sheetItem('doc-move-menu', 'Pindahkan ke folder (' + folderOf(d) + ')', IC_FOLDER) +
        sheetItem('doc-rename', 'Ganti nama', IC.edit) + sheetItem('doc-delete', 'Hapus', IC.trash, { danger: true }) + '</div>');
    },
    'doc-open': async () => { closeSheet(); const f = await fetchDocBlob(S.menuDoc.id); if (f) downloadBlob(f.blob, f.nama); },
    'doc-share': async () => { closeSheet(); const f = await fetchDocBlob(S.menuDoc.id); if (f) shareBlob(f.blob, f.nama); },
    'doc-rename': () => {
      const base = S.menuDoc.nama.replace(/\.pdf$/i, '');
      openSheet('Ganti nama', '<div class="field"><label for="rename-input">Nama file</label><input id="rename-input" type="text" value="' + esc(base) + '" autocomplete="off"></div>' +
        '<button class="btn btn-primary btn-block" data-act="doc-rename-save">Simpan</button>');
      setTimeout(() => { const i = $('#rename-input'); i.focus(); i.select(); }, 50);
    },
    'doc-rename-save': async () => {
      const nama = $('#rename-input').value.trim(); if (!nama) return;
      const d = S.menuDoc, diDrive = d.lokasi === 'drive';
      const tok = diDrive ? ensureDriveToken() : null;   // langsung dari klik
      closeSheet(); busy('Menyimpan…');
      if (diDrive) {
        try {
          await tok;
          const g = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name: /\.pdf$/i.test(nama) ? nama : nama + '.pdf' }) });
          if (!g.ok && g.status !== 404) throw new Error('Gagal mengganti nama di Google Drive (' + g.status + ').');
        } catch (e) { idle(); toast(e.message, true); return; }
      }
      const r = await api('doc.rename', { id: d.id, nama: nama });
      idle(); toast(r.message, !r.success);
      if (r.success) { const i = S.docs.findIndex(x => x.id === r.data.id); if (i >= 0) S.docs[i] = r.data; renderDocs(); }
    },
    'doc-delete': () => {
      openSheet('Hapus dokumen?', '<p class="muted">' + esc(S.menuDoc.nama) + ' akan dipindahkan ke sampah ' + (S.menuDoc.lokasi === 'drive' ? 'Google Drive Anda.' : 'Google Drive.') + '</p>' +
        '<div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="doc-delete-yes">Hapus</button></div>');
    },
    'doc-delete-yes': async () => {
      const d = S.menuDoc, diDrive = d.lokasi === 'drive';
      const tok = diDrive ? ensureDriveToken() : null;   // langsung dari klik
      closeSheet(); busy('Menghapus…');
      if (diDrive) {
        try {
          await tok;
          const g = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ trashed: true }) });
          if (!g.ok && g.status !== 404) throw new Error('Gagal menghapus di Google Drive (' + g.status + ').');
        } catch (e) { idle(); toast(e.message, true); return; }
      }
      const r = await api('doc.delete', { id: d.id });
      idle(); toast(r.message, !r.success);
      if (r.success) { S.docs = S.docs.filter(x => x.id !== S.menuDoc.id); renderDocs(); }
    },
    'saved-share': () => { closeSheet(); if (S.justSaved) shareBlob(S.justSaved.blob, S.justSaved.nama); },
    'saved-download': () => { closeSheet(); if (S.justSaved) downloadBlob(S.justSaved.blob, S.justSaved.nama); },

    // kamera
    'cam-close': () => { stopCamera(); S.ktpSide = 'depan'; if (S.pages.length) openSave(); else goHome(); },
    'ktp-skip': () => { stopCamera(); S.ktpSide = 'depan'; if (S.pages.length) openSave(); else goHome(); },
    'ktp-frame-toggle': el => { S.ktpFrame = !S.ktpFrame; el.setAttribute('aria-checked', String(S.ktpFrame)); S.lastPdf = null; savePref(); },
    'ktp-round-toggle': el => { S.ktpRound = !S.ktpRound; el.setAttribute('aria-checked', String(S.ktpRound)); S.lastPdf = null; savePref(); },   // v3.5b
    'torch': async () => {
      if (!track) return; torchOn = !torchOn;
      try { await track.applyConstraints({ advanced: [{ torch: torchOn }] }); } catch (e) { torchOn = false; }
      $('#btn-torch').setAttribute('aria-pressed', String(torchOn));
    },
    'auto-toggle': () => { S.autoCapture = !S.autoCapture; localStorage.setItem(LS_AUTO, S.autoCapture ? '1' : '0'); setAutoBtn(); stable = 0; },
    'capture': () => capture(),

    // crop
    'crop-back': () => {
      if (S.cur && S.cur.editIndex >= 0) { S.cur = null; openSave(); return; }
      if (S.cur && S.cur.origin === 'camera') { S.cur = null; S.queue = []; openCamera(); return; }
      S.cur = null; S.queue = [];
      if (S.pages.length) openSave(); else goHome();
    },
    'crop-retake': () => ACT['crop-back'](),
    'crop-rotate': () => rotateCur(),
    'crop-auto': async () => {
      busy('Mencari tepi dokumen…');
      const ok = await Promise.race([loadOpenCV(), sleep(12000).then(() => false)]);
      const q = ok ? detectOnLarge(S.cur.src) : null;
      idle();
      if (q) { S.cur.quad = q; drawCropQuad(); } else toast(ok ? 'Tepi tidak terdeteksi. Geser titik sudut secara manual.' : 'Deteksi otomatis belum siap. Geser titik sudut secara manual.', true);
    },
    'crop-full': () => { S.cur.quad = fullQuad(S.cur.src); drawCropQuad(); },
    'crop-next': async () => {
      busy('Meluruskan dokumen…'); await nextFrame();
      try { S.cur.base = warp(S.cur.src, S.cur.quad, S.cur.ktp); }
      catch (e) { idle(); toast('Gagal meluruskan: ' + e.message, true); return; }
      idle();
      openFilter();
    },

    // filter
    'filter-back': () => { openCrop(); },
    'pick-filter': el => { S.cur.filterId = el.dataset.f; $$('#filter-strip .f-btn').forEach(b => b.setAttribute('aria-pressed', String(b === el))); renderFilterPreview(); },
    'filter-done': () => finishPage(),

    // simpan
    'save-back': () => { if (S.dariEdok && isLaptop()) { edokBuka(); return; } goHome(); },   // v3.10
    'page-menu': el => {
      const i = +el.dataset.i; S.menuPage = i;
      openSheet('Halaman ' + (i + 1), '<div class="sheet-list">' +
        sheetItem('page-left', 'Pindah ke kiri', IC.left, { disabled: i === 0 }) +
        sheetItem('page-right', 'Pindah ke kanan', IC.right, { disabled: i === S.pages.length - 1 }) +
        (isLaptop() && S.pages[i].origin === 'pdf' ? sheetItem('page-text', S.pages[i].lapisTeks && S.pages[i].lapisTeks.length ? 'Edit teks' : 'Edit teks (PDF ini tidak berisi teks)', IC_T, { disabled: !(S.pages[i].lapisTeks && S.pages[i].lapisTeks.length) }) : '') +
        sheetItem('page-edit', 'Edit tepi & filter', IC.crop) +
        sheetItem('page-rotate', 'Putar 90°', IC_ROT) +
        sheetItem('page-del', 'Hapus halaman', IC.trash, { danger: true }) + '</div>');
    },
    'page-left': () => movePage(-1),
    'page-right': () => movePage(1),
    'page-del': () => { closeSheet(); S.pages.splice(S.menuPage, 1); S.lastPdf = null; renderPages(); updateCamCount(); if (!S.pages.length) goHome(); },
    'page-edit': async () => {
      closeSheet(); busy('Membuka halaman…');
      const p = S.pages[S.menuPage], src = await blobToCanvas(p.srcBlob);
      idle();
      S.queue = [];
      S.cur = { src: src, quad: p.quad.map(q => ({ x: q.x, y: q.y })), ktp: p.ktp, side: p.side || '', origin: 'edit', editIndex: S.menuPage, filterId: p.filterId, brightness: p.brightness };
      openCrop();
    },
    'ocr-toggle': el => { S.ocr = !S.ocr; el.setAttribute('aria-checked', String(S.ocr)); savePref(); },
    'save-pdf': () => savePdf(),
    'share-local': () => shareLocal(),

    // admin
    'user-status': el => setUserStatus(el.dataset.email, el.dataset.status),
    'user-confirm': el => {
      const st = el.dataset.status, em = el.dataset.email;
      S.menuUser = { email: em, status: st };
      openSheet(st === 'ditolak' ? 'Tolak pendaftaran?' : 'Nonaktifkan pengguna?',
        '<p class="muted">' + esc(em) + (st === 'nonaktif' ? ' tidak bisa masuk lagi sampai diaktifkan kembali. Dokumennya tetap tersimpan.' : ' akan mendapat email bahwa pendaftarannya tidak disetujui.') + '</p>' +
        '<div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="user-confirm-yes">' + (st === 'ditolak' ? 'Tolak' : 'Nonaktifkan') + '</button></div>');
    },
    'user-confirm-yes': () => { closeSheet(); setUserStatus(S.menuUser.email, S.menuUser.status); },
    // v3.16 · HAPUS PENGGUNA (akun saja; dokumen tetap tersimpan)
    'user-hapus': el => {
      const u = S.users.find(x => x.email === el.dataset.email); if (!u) return;
      S.menuUser = { email: u.email };
      openSheet('Hapus pengguna?', '<p class="muted"><b>' + esc(u.nama || u.email) + '</b><br>' + esc(u.email) + '</p>' +
        '<p class="muted small">Akun dihapus permanen dan langsung keluar dari aplikasi. ' + (u.jumlahDokumen ? 'Daftar ' + u.jumlahDokumen + ' dokumennya tetap tersimpan. ' : '') + 'Bila ia masuk lagi dengan Google, ia harus disetujui ulang.</p>' +
        '<div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="user-hapus-yes">Hapus permanen</button></div>');
    },
    'user-hapus-yes': async () => {
      const email = S.menuUser && S.menuUser.email; if (!email) return;
      closeSheet(); busy('Menghapus pengguna…');
      const r = await api('admin.deleteUser', { email: email });
      idle();
      if (!r.success && /tidak dikenal/i.test(r.message || '')) { toast('Server belum diperbarui. Deploy ulang Apps Script dulu.', true); return; }
      toast(r.message, !r.success);
      if (r.success) { S.users = S.users.filter(x => x.email !== email); setAdminBadge(S.users.filter(x => x.status === 'menunggu').length); renderUsers(); }
    },
    'user-role': async el => {
      busy('Menyimpan…');
      const r = await api('admin.setRole', { email: el.dataset.email, peran: el.dataset.peran });
      idle(); toast(r.message, !r.success);
      if (r.success) { const u = S.users.find(x => x.email === el.dataset.email); if (u) u.peran = el.dataset.peran; renderUsers(); }
    }
  };

  function movePage(dir) {
    closeSheet();
    const i = S.menuPage, j = i + dir;
    if (j < 0 || j >= S.pages.length) return;
    const t = S.pages[i]; S.pages[i] = S.pages[j]; S.pages[j] = t;
    S.lastPdf = null; renderPages();
  }

  function doLogout() {
    DRV.token = ''; DRV.exp = 0; DRV.client = null;   // token Drive hanya di memori; izin Google tetap (tidak diminta ulang)
    setToken(''); S.me = null; S.docs = []; S.pages = []; S.lastPdf = null;
    localStorage.removeItem(LS_ME); localStorage.removeItem(LS_DOCS);
    if (window.google && google.accounts) google.accounts.id.disableAutoSelect();
    showLogin('default');
  }

  // ============================================================
  // v3.3 · FOLDER / KATEGORI DOKUMEN
  // ============================================================
  const FOLDER_BAWAAN = ['Surat', 'KTP', 'Nota'];
  const LS_FOLDERS = 'sd_folders', LS_LASTFOLDER = 'sd_lastfolder', LS_TTD = 'sd_ttd';
  const WARNA_FOLDER = { Surat: '#0B3B6F', KTP: '#B45309', Nota: '#16A34A', Lainnya: '#64748B' };
  const IC_FOLDER = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  function folderOf(d) { return (d && d.folder) || 'Lainnya'; }
  function folderKu() { const a = readJSON(LS_FOLDERS, {}); return (S.me && a[S.me.email]) || []; }
  function simpanFolderKu(list) { const a = readJSON(LS_FOLDERS, {}); a[S.me.email] = list; localStorage.setItem(LS_FOLDERS, JSON.stringify(a)); }
  /** Folder bawaan + buatan sendiri + yang ada di riwayat; "Lainnya" selalu terakhir. */
  function daftarFolder() {
    const out = [];
    const add = f => { if (f && f !== 'Lainnya' && out.indexOf(f) === -1) out.push(f); };
    FOLDER_BAWAAN.forEach(add); folderKu().forEach(add); S.docs.forEach(d => add(folderOf(d)));
    out.push('Lainnya');
    return out;
  }
  function warnaFolder(f) { return WARNA_FOLDER[f] || '#7C3AED'; }
  function folderIcon(f) { return IC_FOLDER.replace('stroke="currentColor"', 'stroke="' + warnaFolder(f) + '"').replace('width="20" height="20"', 'width="22" height="22"'); }
  function namaFolderAman(f) { return String(f || '').replace(/[\u0000-\u001f'"\\\/<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40); }
  function saranFolder() {
    if (S.pages.some(p => p.ktp)) return 'KTP';
    const last = localStorage.getItem(LS_LASTFOLDER);
    return last && daftarFolder().indexOf(last) !== -1 ? last : 'Surat';
  }
  function renderFolderChips() {
    const el = $('#folder-chips'); if (!el) return;
    const fs = daftarFolder();
    if (S.folderFilter !== 'Semua' && fs.indexOf(S.folderFilter) === -1) S.folderFilter = 'Semua';
    const n = f => S.docs.filter(d => folderOf(d) === f).length;
    el.innerHTML = '<button class="fchip" data-act="folder-filter" data-f="Semua" aria-pressed="' + (S.folderFilter === 'Semua') + '">Semua <span>' + S.docs.length + '</span></button>' +
      fs.map(f => '<button class="fchip" data-act="folder-filter" data-f="' + esc(f) + '" aria-pressed="' + (S.folderFilter === f) + '">' + esc(f) + ' <span>' + n(f) + '</span></button>').join('');
  }
  function renderFolderGrid() {
    $('#folder-hint').innerHTML = 'Disarankan: <b>' + esc(saranFolder()) + '</b>';
    $('#folder-grid').innerHTML = daftarFolder().map(f =>
      '<button class="ftile" data-act="folder-pick" data-f="' + esc(f) + '" aria-pressed="' + (S.saveFolder === f) + '">' + folderIcon(f) + esc(f) + '</button>').join('') +
      '<button class="ftile add" data-act="folder-new">+ Folder baru</button>';
    const pf = $('#drive-path-folder'); if (pf) pf.textContent = S.saveFolder || 'Lainnya';
  }
  function tambahFolder(nama) {
    nama = namaFolderAman(nama);
    if (!nama) { toast('Nama folder masih kosong.', true); return null; }
    const ada = daftarFolder().find(f => f.toLowerCase() === nama.toLowerCase());
    if (ada) return ada;
    simpanFolderKu(folderKu().concat(nama));
    return nama;
  }
  function openFolderNew(mode) {
    S.folderNewMode = mode;
    openSheet('Folder baru', '<div class="field"><label for="folder-new-input">Nama folder</label><input id="folder-new-input" type="text" maxlength="40" autocomplete="off" placeholder="mis. Undangan, Kwitansi"></div>' +
      '<div class="row gap10" style="margin-top:14px"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-primary grow" data-act="folder-new-save">Buat</button></div>');
    setTimeout(() => { const i = $('#folder-new-input'); if (i) i.focus(); }, 250);
  }
  function openFolderManage() {
    const fs = daftarFolder(), ku = folderKu();
    const n = f => S.docs.filter(d => folderOf(d) === f).length;
    openSheet('Kelola folder', '<div>' + fs.map(f =>
      '<div class="folder-row"><span class="folder-dot" style="background:' + warnaFolder(f) + '"></span><span class="grow">' + esc(f) + '</span><span class="muted small">' + n(f) + ' dokumen</span>' +
      (ku.indexOf(f) !== -1 && !n(f) ? '<button class="btn-link" data-act="folder-del" data-f="' + esc(f) + '">Hapus</button>' : '') + '</div>').join('') + '</div>' +
      '<p class="muted small">Folder bawaan dan folder yang masih berisi dokumen tidak bisa dihapus. Untuk memindah dokumen: ketuk dokumen → Pindahkan ke folder.</p>' +
      '<button class="btn btn-primary btn-block" data-act="folder-new-manage">+ Folder baru</button>');
  }

  // ============================================================
  // v3.3 · TANDA TANGAN (disimpan di HP ini saja)
  // ============================================================
  const SIG = { ink: '#0B3B6F', width: 4, dirty: false, sel: null, mode: 'add', active: -1, last: null, mid: null, drawing: false, ctx: null, dpr: 1 };
  let DRAG = null, placeUrl = null;
  function ttdList() { const a = readJSON(LS_TTD, {}); return (S.me && a[S.me.email]) || []; }
  function ttdSimpan(list) {
    const a = readJSON(LS_TTD, {}); a[S.me.email] = list.slice(0, 6);
    try { localStorage.setItem(LS_TTD, JSON.stringify(a)); return true; } catch (e) { toast('Memori HP penuh. Hapus tanda tangan lama dulu.', true); return false; }
  }
  function renderSignCard() {
    const ada = []; S.pages.forEach((p, i) => (p.ttd || []).forEach(() => ada.push(i + 1)));
    const hal = ada.filter((v, i) => ada.indexOf(v) === i);
    $('#sign-sub').textContent = ada.length ? ada.length + ' tanda tangan di halaman ' + hal.join(', ') : 'Belum ada tanda tangan';
    $('#sign-act').textContent = ada.length ? 'Ubah' : 'Tambah';
  }
  function openSignPad(mode) {
    SIG.mode = mode || 'add';
    const list = ttdList(); SIG.sel = list.length ? list[0].id : null;
    show('sign-pad');
    setupSignCanvas(); renderSavedSigs();
  }
  function setupSignCanvas() {
    const c = $('#sign-canvas'), r = c.getBoundingClientRect();
    SIG.dpr = Math.min(3, window.devicePixelRatio || 1);
    c.width = Math.max(1, Math.round(r.width * SIG.dpr)); c.height = Math.max(1, Math.round(r.height * SIG.dpr));
    SIG.ctx = c.getContext('2d', { willReadFrequently: true }); SIG.ctx.clearRect(0, 0, c.width, c.height); SIG.dirty = false;
  }
  function renderSavedSigs() {
    const list = ttdList();
    $('#sign-saved').innerHTML = list.map(t => '<button class="sig-item' + (t.src === 'foto' ? ' foto' : '') + '" data-act="sign-pick" data-id="' + esc(t.id) + '" aria-pressed="' + (SIG.sel === t.id && !SIG.dirty) + '" aria-label="Pilih tanda tangan tersimpan"><img src="' + t.data + '" alt="">' + (t.src === 'foto' ? '<span class="sig-foto">FOTO</span>' : '') + '<span class="sig-del" data-act="sign-del" data-id="' + esc(t.id) + '" role="button" aria-label="Hapus tanda tangan ini">×</span></button>').join('') ||
      '<p class="muted small">Belum ada. Tanda tangan yang Anda buat akan tersimpan di sini.</p>';
  }
  function sigPos(e) { const r = $('#sign-canvas').getBoundingClientRect(); return { x: (e.clientX - r.left) * SIG.dpr, y: (e.clientY - r.top) * SIG.dpr }; }
  /** Potong tanda tangan ke tepi coretan → PNG transparan (maks lebar 700 px). */
  function trimSig() {
    const c = $('#sign-canvas'), d = SIG.ctx.getImageData(0, 0, c.width, c.height).data;
    let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
    for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
      if (d[(y * c.width + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return null;
    const pd = Math.round(6 * SIG.dpr);
    x0 = Math.max(0, x0 - pd); y0 = Math.max(0, y0 - pd); x1 = Math.min(c.width - 1, x1 + pd); y1 = Math.min(c.height - 1, y1 + pd);
    const w = x1 - x0 + 1, h = y1 - y0 + 1, s = Math.min(1, 700 / w);
    const o = newCanvas(w * s, h * s); o.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, o.width, o.height);
    return { id: uid(), data: o.toDataURL('image/png'), ar: o.width / o.height };
  }
  function useSig() {
    let sig;
    if (SIG.dirty) {
      sig = trimSig();
      if (!sig) { toast('Kotak tanda tangan masih kosong.', true); return; }
      const list = ttdList(); list.unshift(sig); ttdSimpan(list);
    } else {
      sig = ttdList().find(t => t.id === SIG.sel);
      if (!sig) { toast('Tanda tangan dulu di kotak putih.', true); return; }
    }
    if (SIG.dariEdok) { SIG.dariEdok = false; edokTampil(); edTambahTtd(sig); return; }   // v3.10b: dari Edit Dokumen
    if (SIG.dariTeks) { txDariTtd(sig); return; }   // v3.9f: dipilih dari layar Edit Teks
    const p = S.pages[S.signPage]; if (!p) { show('save'); return; }
    p.ttd = p.ttd || [];
    const rec = { sid: sig.id, data: sig.data, ar: sig.ar };
    if (SIG.mode === 'replace' && p.ttd[SIG.active]) Object.assign(p.ttd[SIG.active], rec);
    else {
      const w = 0.38, hF = w * p.w / sig.ar / p.h;
      p.ttd.push(Object.assign(rec, { w: w, x: 0.56, y: Math.max(0, Math.min(1 - hF, 0.74)) }));
      SIG.active = p.ttd.length - 1;
    }
    S.lastPdf = null;
    openPlace();
  }
  function openPlace() {
    show('sign-place');
    const p = S.pages[S.signPage];
    $('#sign-page-no').textContent = (S.signPage + 1) + '/' + S.pages.length;
    if (placeUrl) URL.revokeObjectURL(placeUrl);
    placeUrl = URL.createObjectURL(p.fullBlob);
    const img = $('#place-img'); img.onload = renderSigBoxes; img.src = placeUrl;
    renderSigBoxes();
  }
  function renderSigBoxes() {
    const p = S.pages[S.signPage]; if (!p) return;
    $('#place-layer').innerHTML = (p.ttd || []).map((t, i) => {
      const hF = t.w * p.w / t.ar / p.h;
      return '<div class="sig-box' + (i === SIG.active ? ' active' : '') + '" data-i="' + i + '" style="left:' + (t.x * 100) + '%;top:' + (t.y * 100) + '%;width:' + (t.w * 100) + '%;height:' + (hF * 100) + '%">' +
        '<img src="' + t.data + '" alt="Tanda tangan"><button class="h-del" data-act="sign-remove" data-i="' + i + '" aria-label="Hapus tanda tangan ini">×</button><span class="h-res" aria-hidden="true"></span></div>';
    }).join('');
  }
  function startSigDrag(e, box) {
    e.preventDefault();
    const i = +box.dataset.i, p = S.pages[S.signPage], t = p.ttd[i];
    SIG.active = i; $$('.sig-box').forEach(b => b.classList.toggle('active', b === box));
    const r = $('#place-layer').getBoundingClientRect();
    DRAG = { i: i, box: box, resize: !!e.target.closest('.h-res'), sx: e.clientX, sy: e.clientY, x: t.x, y: t.y, w: t.w, W: r.width, H: r.height };
    try { box.setPointerCapture(e.pointerId); } catch (er) { /* abaikan */ }
  }
  function moveSigDrag(e) {
    const p = S.pages[S.signPage], t = p && p.ttd[DRAG.i]; if (!t) return;
    const dx = (e.clientX - DRAG.sx) / DRAG.W, dy = (e.clientY - DRAG.sy) / DRAG.H;
    if (DRAG.resize) t.w = Math.max(0.08, Math.min(1 - t.x, DRAG.w + dx));
    else { const h0 = t.w * p.w / t.ar / p.h; t.x = Math.max(0, Math.min(1 - t.w, DRAG.x + dx)); t.y = Math.max(0, Math.min(1 - h0, DRAG.y + dy)); }
    const hF = t.w * p.w / t.ar / p.h;
    if (t.y + hF > 1) t.y = Math.max(0, 1 - hF);
    Object.assign(DRAG.box.style, { left: t.x * 100 + '%', top: t.y * 100 + '%', width: t.w * 100 + '%', height: hF * 100 + '%' });
    S.lastPdf = null;
  }
  document.addEventListener('pointerdown', e => {
    if (e.target.id === 'sign-canvas') {
      e.preventDefault();
      try { e.target.setPointerCapture(e.pointerId); } catch (er) { /* abaikan */ }
      SIG.drawing = true; SIG.last = sigPos(e); SIG.mid = SIG.last;
      const x = SIG.ctx; x.strokeStyle = SIG.ink; x.fillStyle = SIG.ink; x.lineWidth = SIG.width * SIG.dpr; x.lineCap = 'round'; x.lineJoin = 'round';
      x.beginPath(); x.arc(SIG.last.x, SIG.last.y, x.lineWidth / 2, 0, Math.PI * 2); x.fill();
      if (!SIG.dirty) { SIG.dirty = true; renderSavedSigs(); }
      return;
    }
    const box = e.target.closest && e.target.closest('.sig-box');
    if (box && !e.target.closest('.h-del')) startSigDrag(e, box);
  });
  document.addEventListener('pointermove', e => {
    if (SIG.drawing) {
      const p = sigPos(e), x = SIG.ctx, m = { x: (SIG.last.x + p.x) / 2, y: (SIG.last.y + p.y) / 2 };
      x.beginPath(); x.moveTo(SIG.mid.x, SIG.mid.y); x.quadraticCurveTo(SIG.last.x, SIG.last.y, m.x, m.y); x.stroke();
      SIG.last = p; SIG.mid = m;
      return;
    }
    if (DRAG) moveSigDrag(e);
  });
  const endPointer = () => { SIG.drawing = false; DRAG = null; };
  document.addEventListener('pointerup', endPointer);
  document.addEventListener('pointercancel', endPointer);

  // ============================================================
  // v3.3 · IMPOR PDF (halaman PDF jadi halaman biasa) & GABUNG DOKUMEN
  // ============================================================
  const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
  const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  const MAX_IMPORT = 3000;      // sisi terpanjang halaman hasil impor (px) — v3.9h: dulu 2000
  async function importPdf(file) {
    if (!file) return;
    if (file.size > 60 * 1024 * 1024) { toast('PDF terlalu besar (maks 60 MB).', true); return; }
    busy('Membuka PDF…', 0);
    let pdf = null, simpanPdf = false;   // v3.9i
    const awal = S.pages.length;       // v3.9k: dokumen baru → pakai nama asli file
    try {
      if (!window.pdfjsLib) await loadScript(PDFJS_URL);
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      const mentah = new Uint8Array(await file.arrayBuffer());   // v3.9j: byte asli disimpan untuk simpan-vektor
      try { pdf = await window.pdfjsLib.getDocument({ data: mentah.slice() }).promise; }
      catch (e) { throw new Error(e && e.name === 'PasswordException' ? 'PDF ini dikunci sandi.' : 'File bukan PDF yang bisa dibaca.'); }
      const n = pdf.numPages;
      if (n > 60) throw new Error('PDF berisi ' + n + ' halaman (maks 60).');
      const LAPTOP = isLaptop(); let dariApl = false;   // v3.9: lapisan teks untuk Edit teks (laptop saja)
      rapikanPdfHidup();   // v3.9i
      let lapisPdf = null;   // v3.9d: baris teks yang disimpan aplikasi di dalam PDF
      if (LAPTOP) { try { const md = await pdf.getMetadata(); dariApl = /jsPDF/i.test((md && md.info && md.info.Producer) || ''); lapisPdf = bacaLapisDariPdf(md && md.info && md.info.Keywords); } catch (e) { /* abaikan */ } }
      for (let i = 1; i <= n; i++) {
        busy('Mengimpor halaman ' + i + ' dari ' + n + '…', Math.round((i - 1) / n * 100));
        await nextFrame();
        const pg = await pdf.getPage(i), v1 = pg.getViewport({ scale: 1 });
        const vp = pg.getViewport({ scale: Math.min(3, MAX_IMPORT / Math.max(v1.width, v1.height)) });
        const c = newCanvas(vp.width, vp.height), x = c.getContext('2d');
        x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, c.width, c.height);
        await pg.render({ canvasContext: x, viewport: vp }).promise;
        let lapis = null;
        if (LAPTOP) { try { lapis = lapisPdf && lapisPdf[i - 1] ? lapisPdf[i - 1] : await bacaLapisTeks(pg, v1, dariApl); } catch (e) { lapis = null; } }
        const blob = await canvasToBlob(c, 'image/jpeg', 0.9);
        S.pages.push({
          id: uid(), fullBlob: blob, srcBlob: blob, quad: [{ x: 0, y: 0 }, { x: c.width, y: 0 }, { x: c.width, y: c.height }, { x: 0, y: c.height }],
          ktp: false, side: '', filterId: 'asli', brightness: 0, w: c.width, h: c.height,
          thumbUrl: downscale(c, 320).toDataURL('image/jpeg', 0.75), origin: 'pdf'
        });
        if (lapis && lapis.length) { const pp = S.pages[S.pages.length - 1]; pp.lapisTeks = lapis; pp.pdfHal = { pdf: pdf, n: i, bytes: mentah }; simpanPdf = true; }   // v3.9i: sumber tajam untuk Edit Teks
        if (pg.cleanup) pg.cleanup();
      }
      S.lastPdf = null;
      idle();
      toast(file.name + ' diimpor: ' + n + ' halaman');
      if (!S.editDoc && awal === 0) { const nm = String(file.name || '').replace(/\.pdf$/i, '').trim(); if (nm) $('#file-name').value = nm; }   // v3.9k
      openSave();
    } catch (e) {
      idle(); toast('Gagal membuka PDF: ' + (e && e.message || e), true);
    } finally {
      if (pdf && pdf.destroy && !simpanPdf) pdf.destroy();
      if (simpanPdf && PDF_HIDUP.indexOf(pdf) === -1) PDF_HIDUP.push(pdf);
    }
  }
  // v3.9i · dokumen PDF asli yang disimpan sementara untuk Edit Teks; dilepas bila halamannya sudah tidak ada
  const PDF_HIDUP = [];
  function rapikanPdfHidup() {
    for (let k = PDF_HIDUP.length - 1; k >= 0; k--) {
      const d = PDF_HIDUP[k];
      if (!S.pages.some(p => p.pdfHal && p.pdfHal.pdf === d)) { try { d.destroy(); } catch (e) { /* abaikan */ } PDF_HIDUP.splice(k, 1); }
    }
  }
  function renderMerge() {
    $('#merge-chips').innerHTML = ['Semua'].concat(daftarFolder()).map(f =>
      '<button class="fchip" data-act="merge-chip" data-f="' + esc(f) + '" aria-pressed="' + (S.mergeFolder === f) + '">' + esc(f) + '</button>').join('');
    const list = S.docs.filter(d => S.mergeFolder === 'Semua' || folderOf(d) === S.mergeFolder);
    $('#merge-list').innerHTML = list.map(d => {
      const k = S.mergeSel.indexOf(d.id);
      return '<button class="merge-item" data-act="merge-pick" data-id="' + esc(d.id) + '" aria-pressed="' + (k >= 0) + '"><span class="merge-no">' + (k >= 0 ? k + 1 : '') + '</span>' +
        '<span class="doc-meta"><span class="doc-name" style="display:block">' + esc(d.nama.replace(/\.pdf$/i, '')) + '</span><span class="doc-sub" style="display:block">' + esc(fmtDate(d.dibuat)) + ' · ' + d.halaman + ' halaman<span class="ftag">' + esc(folderOf(d)) + '</span></span></span></button>';
    }).join('') || '<div class="empty">Folder ini kosong.</div>';
    const sel = S.mergeSel.map(id => S.docs.find(d => d.id === id)).filter(Boolean);
    $('#merge-count').textContent = sel.length + ' dokumen dipilih';
    $('#merge-pages').textContent = sel.reduce((a, d) => a + (Number(d.halaman) || 0), 0) + ' halaman';
    $('#merge-go').disabled = sel.length < 2;
  }
  async function ambilBytesDok(d) {
    if (d.lokasi === 'drive' && PDF_CACHE.has(d.driveId)) return new Uint8Array(await PDF_CACHE.get(d.driveId).arrayBuffer());   // v3.6
    if (d.lokasi === 'drive') {   // v3.20: salinan di perangkat
      const loc = await pdfPerangkat(d.driveId);
      if (loc) return new Uint8Array(await loc.arrayBuffer());
      if (navigator.onLine === false) throw new Error(d.nama + ' belum tersimpan di perangkat — butuh internet untuk mengambilnya.');
    }
    if (d.lokasi === 'drive') {
      const r = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?alt=media');
      if (r.status === 404) throw new Error(d.nama + ' tidak ditemukan di Google Drive akun ini.');
      if (!r.ok) throw new Error('Gagal mengambil ' + d.nama + ' (' + r.status + ').');
      const buf = await r.arrayBuffer(); simpanCache(d.driveId, new Blob([buf], { type: 'application/pdf' }));
      return new Uint8Array(buf);
    }
    const r = await api('doc.get', { id: d.id });
    if (!r.success) throw new Error(r.message);
    const bin = atob(r.data.base64), a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  /** Gabungkan dokumen terpilih (urut sesuai nomor) jadi 1 PDF baru di Drive pengguna. */
  async function mergeGo() {
    const docs = S.mergeSel.map(id => S.docs.find(d => d.id === id)).filter(Boolean);
    if (docs.length < 2) { toast('Pilih minimal 2 dokumen.', true); return; }
    const offline = navigator.onLine === false;   // v3.20
    if (!offline && !driveTokenValid()) {                       // jendela izin Google langsung dari klik
      if (!driveInfo()) { S.afterDrive = mergeGo; openDriveIntro(); return; }
      try { await driveRequestToken(); } catch (e) { toast(e.message, true); return; }
    }
    try {
      busy('Menyiapkan penggabung PDF…', 0);
      if (!window.PDFLib) await loadScript(PDFLIB_URL);
      const out = await window.PDFLib.PDFDocument.create();
      for (let i = 0; i < docs.length; i++) {
        busy('Mengambil dokumen ' + (i + 1) + ' dari ' + docs.length + '…', Math.round(i / docs.length * 70));
        const bytes = await ambilBytesDok(docs[i]);
        let src;
        try { src = await window.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true }); }
        catch (e) { throw new Error(docs[i].nama + ' tidak bisa dibaca sebagai PDF.'); }
        (await out.copyPages(src, src.getPageIndices())).forEach(pg => out.addPage(pg));
      }
      busy('Menyusun PDF gabungan…', 75);
      const blob = new Blob([await out.save()], { type: 'application/pdf' });
      if (blob.size > S.maksUploadMb * 1024 * 1024) throw new Error('PDF gabungan ' + fmtSize(blob.size / 1024) + ' melebihi batas ' + S.maksUploadMb + ' MB.');
      const folderNama = folderOf(docs[0]);
      const nama = 'Gabungan_' + defaultName().replace(/^Scan_/, '') + '.pdf';
      if (offline || navigator.onLine === false) {   // v3.20: offline → antrean Drive
        const hq = out.getPageCount(); idle();
        await masukAntre(blob, { nama: nama, folder: folderNama, halaman: hq, ocr: false, kertas: docs[0].kertas || 'A4' });
        S.mergeSel = []; goHome(); renderDocs();
        toast('Offline — PDF gabungan disimpan di perangkat, masuk antrean Drive ✓');
        return;
      }
      busy('Menyiapkan folder di Google Drive Anda…', 80);
      const folderId = await driveSubfolder(folderNama);
      const f = await driveUpload(blob, nama, folderId, p => busy('Mengunggah ke Google Drive Anda…', 80 + Math.round(p * 18)));
      busy('Mencatat di riwayat…', 100);
      const halaman = out.getPageCount();
      const r = await api('doc.register', { driveId: f.id, nama: f.name || nama, halaman: halaman, ocr: false, kertas: docs[0].kertas || 'A4', ukuranKb: Math.round(blob.size / 1024), folder: folderNama });
      idle();
      if (r.success) S.docs.unshift(r.data);
      else toast('PDF gabungan sudah tersimpan di Google Drive Anda, tapi belum tercatat di riwayat: ' + r.message, true);
      S.mergeSel = [];
      goHome(); renderDocs();
      showSaved({ blob: blob, nama: r.success ? r.data.nama : nama, driveId: f.id }, halaman, folderNama);
    } catch (e) {
      idle(); toast('Gagal menggabungkan: ' + (e && e.message || e), true);
    }
  }

  Object.assign(ACT, {
    // folder
    'folder-filter': el => { S.folderFilter = el.dataset.f; renderDocs(); },
    'folder-manage': () => openFolderManage(),
    'folder-pick': el => { S.saveFolder = el.dataset.f; renderFolderGrid(); },
    'folder-new': () => openFolderNew('save'),
    'folder-new-manage': () => openFolderNew('manage'),
    'folder-new-save': () => {
      const f = tambahFolder($('#folder-new-input').value); if (!f) return;
      closeSheet();
      if (S.folderNewMode === 'save') { S.saveFolder = f; renderFolderGrid(); } else { renderDocs(); openFolderManage(); }
      toast('Folder ' + f + ' siap dipakai.');
    },
    'folder-del': el => { simpanFolderKu(folderKu().filter(f => f !== el.dataset.f)); if (S.folderFilter === el.dataset.f) S.folderFilter = 'Semua'; renderDocs(); openFolderManage(); },
    'doc-move-menu': () => {
      const d = S.menuDoc, cur = folderOf(d);
      openSheet('Pindahkan ke folder', '<div class="sheet-list">' + daftarFolder().map(f =>
        sheetItem('doc-move', f + (f === cur ? ' (sekarang)' : ''), folderIcon(f), { disabled: f === cur, attrs: 'data-f="' + esc(f) + '"' })).join('') + '</div>');
    },
    'doc-move': el => {
      const d = S.menuDoc, f = el.dataset.f, diDrive = d.lokasi === 'drive';
      const tok = diDrive ? ensureDriveToken() : null;     // langsung dari klik
      closeSheet(); busy('Memindahkan…');
      (async () => {
        try {
          if (diDrive) {
            await tok;
            const to = await driveSubfolder(f);
            const g = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?fields=parents');
            if (g.ok) {
              const par = ((await g.json()).parents || []).filter(x => x !== to);
              const u = DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?addParents=' + encodeURIComponent(to) + (par.length ? '&removeParents=' + encodeURIComponent(par.join(',')) : '') + '&fields=id';
              const m = await gfetch(u, { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: '{}' });
              if (!m.ok) throw new Error('Gagal memindah file di Google Drive (' + m.status + ').');
            }
          }
          const r = await api('doc.setFolder', { id: d.id, folder: f });
          idle();
          if (!r.success) { toast(r.message, true); return; }
          Object.assign(d, r.data); renderDocs();
          toast('Dipindahkan ke folder ' + f + '.');
        } catch (e) { idle(); toast(e.message, true); }
      })();
    },
    // tanda tangan
    'sign-open': () => {
      if (!S.pages.length) return;
      const i = S.pages.findIndex(p => p.ttd && p.ttd.length);
      S.signPage = i >= 0 ? i : S.pages.length - 1; SIG.active = -1;
      if (i >= 0) openPlace(); else openSignPad('add');
    },
    'sign-pad-back': () => {
      if (SIG.dariEdok) { SIG.dariEdok = false; edokTampil(); return; }   // v3.10b
      if (SIG.dariTeks) { txDariTtd(null); return; }   // v3.9f
      const p = S.pages[S.signPage];
      if (p && p.ttd && p.ttd.length) openPlace(); else { show('save'); renderPages(); renderSignCard(); }
    },
    'sign-clear': () => { setupSignCanvas(); renderSavedSigs(); },
    'sign-ink': el => { SIG.ink = el.dataset.ink; $$('.ink').forEach(b => b.setAttribute('aria-pressed', String(b === el))); },
    'sign-pick': el => { SIG.sel = el.dataset.id; if (SIG.dirty) setupSignCanvas(); renderSavedSigs(); },
    'sign-del': el => {
      ttdSimpan(ttdList().filter(t => t.id !== el.dataset.id));
      if (SIG.sel === el.dataset.id) { const l = ttdList(); SIG.sel = l.length ? l[0].id : null; }
      renderSavedSigs();
    },
    'sign-use': () => useSig(),
    'sign-add': () => openSignPad('add'),
    'sign-replace': () => {
      const p = S.pages[S.signPage];
      if (!p.ttd || !p.ttd.length) { openSignPad('add'); return; }
      if (!p.ttd[SIG.active]) SIG.active = p.ttd.length - 1;
      openSignPad('replace');
    },
    'sign-remove': el => { const p = S.pages[S.signPage]; p.ttd.splice(+el.dataset.i, 1); SIG.active = -1; S.lastPdf = null; renderSigBoxes(); },
    'sign-prev': () => { if (S.signPage > 0) { S.signPage--; SIG.active = -1; openPlace(); } },
    'sign-next': () => { if (S.signPage < S.pages.length - 1) { S.signPage++; SIG.active = -1; openPlace(); } },
    'sign-place-done': () => { if (placeUrl) { URL.revokeObjectURL(placeUrl); placeUrl = null; } show('save'); renderPages(); renderSignCard(); },
    // gabung
    'merge-open': () => {
      if (S.docs.length < 2) { toast('Butuh minimal 2 dokumen untuk digabung.', true); return; }
      S.mergeSel = []; S.mergeFolder = 'Semua'; show('merge'); renderMerge();
    },
    'merge-back': () => goHome(),
    'merge-chip': el => { S.mergeFolder = el.dataset.f; renderMerge(); },
    'merge-pick': el => { const id = el.dataset.id, i = S.mergeSel.indexOf(id); if (i >= 0) S.mergeSel.splice(i, 1); else S.mergeSel.push(id); renderMerge(); },
    'merge-go': () => mergeGo()
  });

  // ============================================================
  // v3.4 · SCAN TANDA TANGAN — foto kertas → PNG transparan (diproses di HP)
  // ============================================================
  const SCAN = { stream: null, track: null, torch: false, prep: null, out: null, ink: 'navy', clean: 50, thick: 2, raf: 0, from: 'camera', home: false };
  const SCAN_INK = { navy: [11, 59, 111], hitam: [15, 23, 42] };

  function sigTab(t) {
    $$('.sign-tabs [data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === t)));
    $('#sign-draw-pane').classList.toggle('hidden', t !== 'draw');
    $('#sign-photo-pane').classList.toggle('hidden', t !== 'foto');
    if (t === 'draw' && $('#sign-canvas').width <= 1) { setupSignCanvas(); renderSavedSigs(); }
  }
  async function sigCamOpen() {
    show('sig-cam');
    const hint = $('#sigcam-hint'); hint.classList.add('hidden');
    $('#sigcam-torch').classList.add('hidden'); $('#sigcam-torch-sp').classList.remove('hidden');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { hint.textContent = 'Browser tidak mendukung kamera. Pakai tombol galeri.'; hint.classList.remove('hidden'); return; }
    try {
      SCAN.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } } });
      if (S.screen !== 'sig-cam') { sigCamStop(); return; }
      const v = $('#sigcam-video'); v.srcObject = SCAN.stream; await v.play().catch(() => {});
      SCAN.track = SCAN.stream.getVideoTracks()[0];
      const caps = SCAN.track.getCapabilities ? SCAN.track.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.indexOf('continuous') !== -1) SCAN.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      SCAN.torch = false; $('#sigcam-torch').setAttribute('aria-pressed', 'false');
      $('#sigcam-torch').classList.toggle('hidden', !caps.torch); $('#sigcam-torch-sp').classList.toggle('hidden', !!caps.torch);
    } catch (e) {
      hint.textContent = 'Kamera tidak bisa dibuka. Izinkan akses kamera, atau pakai galeri.'; hint.classList.remove('hidden');
    }
  }
  function sigCamStop() {
    if (SCAN.stream) SCAN.stream.getTracks().forEach(t => t.stop());
    SCAN.stream = null; SCAN.track = null;
    const v = $('#sigcam-video'); if (v) v.srcObject = null;
  }
  /** Ambil isi bingkai dari video (object-fit: cover). */
  function sigCamGrab() {
    const v = $('#sigcam-video');
    if (!v.videoWidth) return null;
    const vf = $('#sigcam-vf').getBoundingClientRect(), fr = $('#sigcam-frame').getBoundingClientRect();
    const s = Math.max(vf.width / v.videoWidth, vf.height / v.videoHeight);
    const ox = (vf.width - v.videoWidth * s) / 2, oy = (vf.height - v.videoHeight * s) / 2;
    let x = (fr.left - vf.left - ox) / s, y = (fr.top - vf.top - oy) / s, w = fr.width / s, h = fr.height / s;
    x = Math.max(0, x); y = Math.max(0, y); w = Math.min(v.videoWidth - x, w); h = Math.min(v.videoHeight - y, h);
    const c = newCanvas(w, h); c.getContext('2d').drawImage(v, x, y, w, h, 0, 0, c.width, c.height);
    return c;
  }

  /** Siapkan data: abu-abu → ratakan cahaya (hapus bayangan) → tingkat gelap tinta. */
  function sigPrep(src) {
    // PNG transparan: tempel dulu di atas putih, agar latar transparan tidak terbaca sebagai tinta hitam
    const s0 = Math.min(1, 1600 / Math.max(src.width, src.height)), c = newCanvas(src.width * s0, src.height * s0), w = c.width, h = c.height;
    { const cx = c.getContext('2d'); cx.fillStyle = '#FFFFFF'; cx.fillRect(0, 0, w, h); cx.imageSmoothingQuality = 'high'; cx.drawImage(src, 0, 0, w, h); }
    const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data, n = w * h;
    const g = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
    // perkiraan warna kertas: nilai paling terang per blok, lalu dihaluskan
    const B = Math.max(8, Math.round(Math.max(w, h) / 40)), bw = Math.ceil(w / B), bh = Math.ceil(h / B);
    let bg = new Float32Array(bw * bh);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const hist = new Uint32Array(64); let cnt = 0;
      for (let y = by * B; y < Math.min(h, by * B + B); y++) for (let x = bx * B; x < Math.min(w, bx * B + B); x++) { hist[g[y * w + x] >> 2]++; cnt++; }
      let acc = 0, k = 63; const lim = cnt * 0.1;           // persentil 90 (abaikan tinta & kilap)
      for (; k > 0; k--) { acc += hist[k]; if (acc >= lim) break; }
      bg[by * bw + bx] = k * 4 + 2;
    }
    for (let pass = 0; pass < 2; pass++) {
      const t = new Float32Array(bw * bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        let s2 = 0, m = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) { s2 += bg[yy * bw + xx]; m++; } }
        t[y * bw + x] = Math.max(bg[y * bw + x], s2 / m);
      }
      bg = t;
    }
    const dark = new Uint8Array(n), bgPx = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(bh - 1, Math.max(0, (y + 0.5) / B - 0.5)), y0 = Math.floor(fy), y1 = Math.min(bh - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(bw - 1, Math.max(0, (x + 0.5) / B - 0.5)), x0 = Math.floor(fx), x1 = Math.min(bw - 1, x0 + 1), tx = fx - x0;
        const b = (bg[y0 * bw + x0] * (1 - tx) + bg[y0 * bw + x1] * tx) * (1 - ty) + (bg[y1 * bw + x0] * (1 - tx) + bg[y1 * bw + x1] * tx) * ty;
        const i = y * w + x, bb = Math.max(40, b);
        bgPx[i] = bb;
        dark[i] = Math.max(0, Math.min(255, Math.round(255 - g[i] / bb * 255)));
      }
    }
    // Otsu: batas antara kertas dan tinta
    const hist = new Uint32Array(256); for (let i = 0; i < n; i++) hist[dark[i]]++;
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, T = 60;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break;
      sB += t * hist[t]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; T = t; }
    }
    return { w: w, h: h, px: px, dark: dark, bgPx: bgPx, T: Math.max(28, Math.min(150, T)) };
  }

  /** Buat PNG transparan dari data siap pakai sesuai pengaturan. */
  function sigRender() {
    const P = SCAN.prep; if (!P) return;
    const w = P.w, h = P.h, n = w * h, d = P.dark;
    const center = P.T * (0.55 + 0.9 * SCAN.clean / 100), lo = center * 0.7, hi = center * 1.3 + 6;
    let a = new Float32Array(n);
    for (let i = 0; i < n; i++) { const v = (d[i] - lo) / (hi - lo); a[i] = v <= 0 ? 0 : v >= 1 ? 1 : v; }
    // buang bintik kecil (komponen terhubung)
    const lab = new Int32Array(n), stack = new Int32Array(n), minArea = Math.max(6, Math.round(n * (0.00002 + SCAN.clean * 0.000002)));
    let L = 0;
    for (let s0 = 0; s0 < n; s0++) {
      if (a[s0] < 0.5 || lab[s0]) continue;
      L++; let sp = 0, top = 0; stack[top++] = s0; lab[s0] = L; const mem = [];
      while (top) {
        const p = stack[--top]; mem.push(p); sp++;
        const x = p % w, y = (p - x) / w;
        if (x > 0 && !lab[p - 1] && a[p - 1] >= 0.5) { lab[p - 1] = L; stack[top++] = p - 1; }
        if (x < w - 1 && !lab[p + 1] && a[p + 1] >= 0.5) { lab[p + 1] = L; stack[top++] = p + 1; }
        if (y > 0 && !lab[p - w] && a[p - w] >= 0.5) { lab[p - w] = L; stack[top++] = p - w; }
        if (y < h - 1 && !lab[p + w] && a[p + w] >= 0.5) { lab[p + w] = L; stack[top++] = p + w; }
      }
      if (sp < minArea) for (const p of mem) { a[p] = 0; lab[p] = -1; }
    }
    // tepi halus hanya dipertahankan bila menempel ke goresan yang dipakai
    for (let i = 0; i < n; i++) if (a[i] > 0 && a[i] < 0.5) {
      const x = i % w; let ok = false;
      if (x > 0 && lab[i - 1] > 0) ok = true; else if (x < w - 1 && lab[i + 1] > 0) ok = true; else if (i >= w && lab[i - w] > 0) ok = true; else if (i + w < n && lab[i + w] > 0) ok = true;
      if (!ok) a[i] = 0;
    }
    // ketebalan
    if (SCAN.thick === 1) for (let i = 0; i < n; i++) a[i] = a[i] * a[i];
    for (let k = 2; k < SCAN.thick; k++) {
      const t = new Float32Array(n);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let m = 0;
        for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx >= 0 && xx < w && a[yy * w + xx] > m) m = a[yy * w + xx]; } }
        t[y * w + x] = m;
      }
      a = t;
    }
    // batas tanda tangan
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (a[y * w + x] > 0.15) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) { SCAN.out = null; return; }
    // warna tinta
    let col = SCAN_INK[SCAN.ink];
    if (!col) {
      let r = 0, gg = 0, b = 0, m = 0;
      for (let i = 0; i < n; i++) if (a[i] > 0.9) { const j = i * 4, k = 255 / P.bgPx[i]; r += Math.min(255, P.px[j] * k); gg += Math.min(255, P.px[j + 1] * k); b += Math.min(255, P.px[j + 2] * k); m++; }
      col = m ? [r / m, gg / m, b / m].map(v => Math.round(v * 0.8)) : SCAN_INK.navy;  // sedikit dipekatkan
    }
    const pad = Math.round(Math.max(6, (x1 - x0) * 0.03));
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1, full = newCanvas(cw, ch), fx = full.getContext('2d'), img = fx.createImageData(cw, ch), o = img.data;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const i = (y + y0) * w + (x + x0), j = (y * cw + x) * 4;
      o[j] = col[0]; o[j + 1] = col[1]; o[j + 2] = col[2]; o[j + 3] = Math.round(a[i] * 255);
    }
    fx.putImageData(img, 0, 0);
    const sc = Math.min(1, 900 / cw), out = newCanvas(cw * sc, ch * sc), ox = out.getContext('2d');
    ox.imageSmoothingQuality = 'high'; ox.drawImage(full, 0, 0, out.width, out.height);
    SCAN.out = out;
  }
  function sigShowResult() {
    sigRender();
    if (!SCAN.out) { $('#sigres-img').removeAttribute('src'); $('#sigres-size').textContent = 'Tanda tangan tidak terdeteksi'; return; }
    $('#sigres-img').src = SCAN.out.toDataURL('image/png');
    $('#sigres-size').textContent = SCAN.out.width + ' × ' + SCAN.out.height + ' px';
  }
  function sigQueueRender() { cancelAnimationFrame(SCAN.raf); SCAN.raf = requestAnimationFrame(() => sigShowResult()); }
  async function sigProcess(src, from) {
    SCAN.from = from;
    busy('Menghapus latar belakang…');
    await sleep(30);
    try { SCAN.prep = sigPrep(src); } catch (e) { idle(); toast('Foto tidak bisa diproses.', true); return; }
    idle();
    show('sig-result');
    $$('#sigres-ink [data-ink]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.ink === SCAN.ink)));
    $('#sigres-clean').value = SCAN.clean; $('#sigres-thick').value = SCAN.thick;
    $('#sigres-use-label').textContent = SCAN.home ? 'Simpan Tanda Tangan' : 'Simpan & Pakai';
    sigShowResult();
    if (!SCAN.out) toast('Tanda tangan tidak terlihat. Coba foto ulang dengan cahaya lebih terang.', true);
  }
  function sigBackToPad() {
    if (SCAN.home) { goHome(); return; }
    if (SIG.dariEdok) { SIG.dariEdok = false; edokTampil(); return; }   // v3.10b
    if (SIG.dariTeks) { txDariTtd(null); return; }   // v3.9f
    show('sign-pad');
    sigTab('foto'); renderSavedSigs();
  }

  Object.assign(ACT, {
    'sign-tab': el => sigTab(el.dataset.tab),
    'sigcam-open': () => { SCAN.home = false; sigCamOpen(); },
    'sigscan-home': () => { if (!S.me) return; SCAN.home = true; sigCamOpen(); },
    'sigcam-close': () => { sigCamStop(); sigBackToPad(); },
    'sigcam-torch': () => {
      if (!SCAN.track) return; SCAN.torch = !SCAN.torch;
      SCAN.track.applyConstraints({ advanced: [{ torch: SCAN.torch }] }).catch(() => {});
      $('#sigcam-torch').setAttribute('aria-pressed', String(SCAN.torch));
    },
    'sigcam-shot': () => {
      const c = sigCamGrab();
      if (!c) { toast('Kamera belum siap.', true); return; }
      const f = $('#sigcam-flash'); f.classList.add('on'); setTimeout(() => f.classList.remove('on'), 60);
      sigCamStop();
      sigProcess(c, 'camera');
    },
    'sigres-back': () => sigBackToPad(),
    'sigres-retake': () => { SCAN.prep = null; SCAN.out = null; sigCamOpen(); },
    'sigres-ink': el => { SCAN.ink = el.dataset.ink; $$('#sigres-ink [data-ink]').forEach(b => b.setAttribute('aria-pressed', String(b === el))); sigQueueRender(); },
    'sigres-download': () => {
      if (!SCAN.out) { toast('Belum ada tanda tangan.', true); return; }
      SCAN.out.toBlob(b => {
        if (!b) return;
        const d = new Date(), p2 = v => String(v).padStart(2, '0');
        const a = document.createElement('a'); a.href = URL.createObjectURL(b);
        a.download = 'TandaTangan_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + '.png';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        toast('PNG tersimpan di folder Unduhan.');
      }, 'image/png');
    },
    'sigres-use': () => {
      if (!SCAN.out) { toast('Belum ada tanda tangan.', true); return; }
      const sig = { id: uid(), data: SCAN.out.toDataURL('image/png'), ar: SCAN.out.width / SCAN.out.height, src: 'foto' };
      const list = ttdList(); list.unshift(sig);
      if (!ttdSimpan(list)) return;
      SCAN.prep = null; SCAN.out = null;
      SIG.sel = sig.id; SIG.dirty = false;
      if (SCAN.home) { goHome(); toast('Tanda tangan tersimpan. Bisa dipakai saat menyimpan dokumen.'); return; }
      if (!S.pages[S.signPage]) { sigBackToPad(); toast('Tanda tangan tersimpan.'); return; }
      useSig();
    }
  });
  document.addEventListener('change', e => {
    if (e.target.dataset.change !== 'sig-gallery') return;
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (e.target.closest('#sign-photo-pane')) SCAN.home = false;
    sigCamStop();
    blobToCanvas(f).then(c => sigProcess(c, 'gallery')).catch(() => toast('Foto tidak bisa dibuka.', true));
  });
  document.addEventListener('input', e => {
    const k = e.target.dataset.sinput; if (!k) return;
    SCAN[k] = +e.target.value; sigQueueRender();
  });

  // ============================================================
  // v3.4 · EDIT DOKUMEN TERSIMPAN — PDF dibuka jadi halaman, lalu ditimpa / disimpan baru
  // ============================================================
  const IC_ROT = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>';
  function isEditing() { return !!S.editDoc && S.pages.some(p => p.editOf === S.editDoc.id); }
  function renderEditBanner() {
    const on = isEditing();
    $('#edit-banner').classList.toggle('hidden', !on);
    if (on) $('#edit-banner-name').textContent = S.editDoc.nama;
    $('#scr-save .bar-title').textContent = on ? 'Edit Dokumen' : 'Simpan Dokumen';
  }
  function startEdit(d) {
    const tok = d.lokasi === 'drive' && !PDF_CACHE.has(d.driveId) ? ensureDriveToken() : null;   // langsung dari klik
    closeSheet(); busy('Mengambil dokumen…');
    (async () => {
      try {
        if (tok) await tok;
        const bytes = await ambilBytesDok(d);
        idle();
        S.editDoc = d;
        $('#file-name').value = String(d.nama || '').replace(/\.pdf$/i, '');
        S.saveFolder = folderOf(d);
        if (['A4', 'F4', 'Letter'].indexOf(d.kertas) !== -1) S.paper = d.kertas;
        const n0 = S.pages.length;
        await importPdf(new File([bytes], d.nama, { type: 'application/pdf' }));
        if (S.pages.length === n0) { S.editDoc = null; return; }
        S.pages.slice(n0).forEach(p => { p.editOf = d.id; });
        renderEditBanner();
      } catch (e) { idle(); toast(e.message, true); }
    })();
  }
  function bersihkanDraf() {
    S.pages = []; S.lastPdf = null; S.queue = []; S.saveFolder = null; S.editDoc = null;
    $('#file-name').value = ''; updateDraftBanner();
  }
  function openEditSave() {
    const d = S.editDoc, diDrive = d.lokasi === 'drive';
    if (!S.editMode || !diDrive) S.editMode = diDrive ? 'timpa' : 'baru';
    const opt = (m, judul, ket, dis) => '<button class="edit-opt" data-act="edit-mode" data-m="' + m + '" aria-pressed="' + (S.editMode === m) + '"' + (dis ? ' disabled' : '') + '><span class="edit-radio"></span><span class="grow"><b>' + judul + '</b><span class="muted small">' + ket + '</span></span></button>';
    const base = String(d.nama || '').replace(/\.pdf$/i, '');
    openSheet('Simpan perubahan',
      '<p class="muted small">' + S.pages.length + ' halaman · ' + esc(S.paper) + '</p><div class="edit-opts">' +
      opt('timpa', 'Timpa file lama', diDrive ? 'Nama &amp; link Drive tetap sama. Versi sebelumnya masih bisa dipulihkan dari riwayat versi Google Drive.' : 'Tidak tersedia: dokumen ini tersimpan di arsip aplikasi, bukan di Google Drive Anda.', !diDrive) +
      opt('baru', 'Simpan sebagai dokumen baru', 'File lama tidak diubah. Nama baru: <b>' + esc(base) + ' (edit).pdf</b>', false) +
      '</div><button class="btn btn-primary btn-block" data-act="edit-go">' + icCloud(20) + ' Simpan ke Drive Saya</button>');
  }
  async function timpaDok(tok) {
    const d = S.editDoc;
    try { await tok; } catch (e) { toast(e.message, true); return; }
    let blob;
    try { blob = await buildPdf(); }
    catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); return; }
    if (blob.size > S.maksUploadMb * 1024 * 1024) { idle(); toast('PDF ' + fmtSize(blob.size / 1024) + ' melebihi batas ' + S.maksUploadMb + ' MB. Pilih kualitas Standar.', true); return; }
    const nama = currentFileName(), folderNama = S.saveFolder || 'Lainnya', halaman = S.pages.length;
    try {
      busy('Menimpa file di Google Drive Anda…', 30);
      const b = 'sd' + Date.now();
      const body = new Blob(['--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name: nama }) + '\r\n--' + b + '\r\nContent-Type: application/pdf\r\n\r\n', blob, '\r\n--' + b + '--']);
      const up = await gfetch('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(d.driveId) + '?uploadType=multipart&fields=id,name', { method: 'PATCH', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: body });
      if (up.status === 404) throw new Error('File lama tidak ditemukan di Google Drive akun ini. Pilih "Simpan sebagai dokumen baru".');
      if (!up.ok) throw new Error('Google Drive menolak perubahan (' + up.status + ').');
      if (folderNama !== folderOf(d)) {
        busy('Memindahkan ke folder ' + folderNama + '…', 80);
        const to = await driveSubfolder(folderNama);
        const g = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?fields=parents');
        if (g.ok) {
          const par = ((await g.json()).parents || []).filter(x => x !== to);
          const u = DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?addParents=' + encodeURIComponent(to) + (par.length ? '&removeParents=' + encodeURIComponent(par.join(',')) : '') + '&fields=id';
          await gfetch(u, { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: '{}' });
        }
      }
    } catch (e) { idle(); toast(e.message, true); return; }
    // v3.6: file di Drive sudah diperbarui → riwayat diperbarui langsung di layar, dicatat ke server di latar belakang
    idle();
    simpanCache(d.driveId, blob);
    const i0 = S.docs.findIndex(x => x.id === d.id);
    if (i0 >= 0) S.docs[i0] = Object.assign({}, S.docs[i0], { nama: /\.pdf$/i.test(nama) ? nama : nama + '.pdf', halaman: halaman, ukuranKb: Math.round(blob.size / 1024), kertas: S.paper, folder: folderNama });
    api('doc.update', { id: d.id, nama: nama, halaman: halaman, ukuranKb: Math.round(blob.size / 1024), kertas: S.paper, ocr: S.ocr, folder: folderNama }).then(r => {
      if (r && r.success) { const i = S.docs.findIndex(x => x.id === d.id); if (i >= 0) { S.docs[i] = r.data; renderDocs(); } }
      else toast('File di Google Drive sudah diperbarui, tapi riwayat belum: ' + ((r && r.message) || 'periksa internet'), true);
    }, () => toast('File di Google Drive sudah diperbarui, tapi riwayat belum. Periksa internet lalu muat ulang.', true));
    const r = { success: i0 >= 0, data: S.docs[i0] };
    try { localStorage.setItem(LS_LASTFOLDER, folderNama); } catch (e) { /* abaikan */ }
    bersihkanDraf();
    goHome(); renderDocs();
    showSaved({ blob: blob, nama: r.success ? r.data.nama : nama, driveId: d.driveId }, halaman, folderNama);
  }
  async function putarHalaman(i) {
    const p = S.pages[i]; if (!p) return;
    busy('Memutar halaman…'); await nextFrame();
    try {
      const c = await blobToCanvas(p.fullBlob), r = newCanvas(c.height, c.width), x = r.getContext('2d');
      x.translate(r.width, 0); x.rotate(Math.PI / 2); x.drawImage(c, 0, 0);
      const blob = await canvasToBlob(r, 'image/jpeg', 0.92), W0 = p.w, H0 = p.h, W1 = r.width, H1 = r.height;
      (p.ttd || []).forEach(t => {                       // tanda tangan tetap tegak, posisinya ikut berputar
        const wpx = t.w * W0, hpx = wpx / t.ar, cx = t.x * W0 + wpx / 2, cy = t.y * H0 + hpx / 2;
        const ncx = H0 - cy, ncy = cx;
        t.w = Math.min(1, wpx / W1);
        t.x = Math.max(0, Math.min(1 - t.w, (ncx - wpx / 2) / W1));
        t.y = Math.max(0, Math.min(1 - hpx / H1, (ncy - hpx / 2) / H1));
      });
      (p.teks || []).forEach(t => {                      // v3.8: tutupan ikut berputar, teks tetap tegak
        if (t.type === 'cover') { const X0 = t.x * W0, Y0 = t.y * H0, w0 = t.w * W0, h0 = t.h * H0; t.x = (H0 - (Y0 + h0)) / W1; t.y = X0 / H1; t.w = h0 / W1; t.h = w0 / H1; }
        else { const px = t.x * W0, py = t.y * H0, f = t.fs * W0; t.x = Math.max(0, Math.min(0.95, (H0 - py - f) / W1)); t.y = Math.max(0, Math.min(0.97, px / H1)); t.fs = f / W1; }
      });
      delete p.lapisTeks; delete p.pdfHal; (p.teks || []).forEach(t => { delete t.bl; delete t.src; });   // v3.9
      Object.assign(p, { id: uid(), fullBlob: blob, srcBlob: blob, quad: [{ x: 0, y: 0 }, { x: W1, y: 0 }, { x: W1, y: H1 }, { x: 0, y: H1 }], filterId: 'asli', brightness: 0, w: W1, h: H1, thumbUrl: downscale(r, 320).toDataURL('image/jpeg', 0.75) });
      S.lastPdf = null;
    } catch (e) { toast('Halaman tidak bisa diputar.', true); }
    idle(); renderPages();
  }
  Object.assign(ACT, {
    'doc-edit': () => {
      const d = S.menuDoc; if (!d) return;
      if (S.editDoc && S.editDoc.id === d.id && isEditing()) { closeSheet(); openSave(); return; }
      if (S.pages.length) {
        openSheet('Ada draf yang belum disimpan', '<p class="muted">Masih ada ' + S.pages.length + ' halaman yang belum disimpan. Buang draf itu lalu edit <b>' + esc(d.nama) + '</b>?</p>' +
          '<div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="doc-edit-discard">Buang &amp; edit</button></div>');
        return;
      }
      startEdit(d);
    },
    'doc-edit-discard': () => { const d = S.menuDoc; bersihkanDraf(); startEdit(d); },
    'page-rotate': () => { closeSheet(); putarHalaman(S.menuPage); },
    'save-pdf': () => { if (isEditing()) openEditSave(); else savePdf(); },
    'edit-mode': el => { S.editMode = el.dataset.m; $$('.edit-opt').forEach(b => b.setAttribute('aria-pressed', String(b === el))); },
    'edit-go': () => {
      if (!isEditing()) { closeSheet(); return; }
      if (S.editMode === 'timpa' && S.editDoc.lokasi === 'drive') {
        if (navigator.onLine === false) { toast('Sedang offline: menimpa file di Drive butuh internet. Pilih "Simpan sebagai dokumen baru" agar masuk antrean.', true); return; }   // v3.20
        const tok = ensureDriveToken();                   // langsung dari klik
        closeSheet(); timpaDok(tok);
        return;
      }
      closeSheet();
      const base = String(S.editDoc.nama || '').replace(/\.pdf$/i, '').trim(), fn = $('#file-name');
      if (!fn.value.trim() || fn.value.trim() === base) fn.value = base + ' (edit)';
      savePdf().then(() => { if (!S.pages.length) S.editDoc = null; });
    }
  });

  // v3.4e · cegah zoom cubit di iPhone (Safari mengabaikan user-scalable=no)
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));
  document.addEventListener('touchmove', e => { if (e.touches.length > 1 || (e.scale && e.scale !== 1)) e.preventDefault(); }, { passive: false });

  const IC_EYE = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  // ============================================================
  // v3.5 · PRATINJAU PDF — dokumen tersimpan & sebelum menyimpan (pdf.js)
  // ============================================================
  const PV = { pdf: null, blob: null, nama: '', mode: 'doc', zoom: 1, obs: null, seq: 0, raf: 0 };
  const PV_ZOOM = [1, 1.5, 2, 3, 4];
  function pvTutup() {
    document.body.classList.remove('pv-popup');   // v3.10e
    PV.seq++;
    if (PV.obs) { PV.obs.disconnect(); PV.obs = null; }
    if (PV.pdf) { try { PV.pdf.destroy(); } catch (e) { /* abaikan */ } PV.pdf = null; }
    $('#pv-pages').innerHTML = '';
    PV.blob = null;
  }
  async function pvRender(wrap) {
    const n = +wrap.dataset.n, want = PV.zoom, seq = PV.seq;
    if (!PV.pdf || +wrap.dataset.z === want) return;
    wrap.dataset.z = want;
    try {
      const page = await PV.pdf.getPage(n);
      if (seq !== PV.seq) return;
      const base = page.getViewport({ scale: 1 });
      // v3.9g: tajam saat diperbesar — ikut kepadatan layar, digambar 2× lebih rapat di layar biasa, batas per luas (bukan 2600 px)
      const dpr = Math.max(1, window.devicePixelRatio || 1), rapat = dpr < 2 ? 2 : 1, rasio = base.height / base.width;
      const px = Math.max(300, Math.min(wrap.clientWidth * dpr * rapat, 8192, Math.sqrt(16e6 / rasio)));
      const vp = page.getViewport({ scale: px / base.width });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      if (seq !== PV.seq || +wrap.dataset.z !== want) return;
      wrap.innerHTML = ''; wrap.appendChild(c); wrap.classList.add('ok');
    } catch (e) { wrap.dataset.z = ''; }
  }
  function pvTerlihat(wrap) { const r = wrap.getBoundingClientRect(), b = $('#pv-scroll').getBoundingClientRect(); return r.bottom > b.top - 600 && r.top < b.bottom + 600; }
  function pvSetZoom(z) {
    const box = $('#pv-scroll'), rel = box.scrollTop / Math.max(1, box.scrollHeight);
    PV.zoom = z;
    $('#pv-pages').style.width = (z * 100) + '%';
    $('#pv-zoom-in').disabled = z >= PV_ZOOM[PV_ZOOM.length - 1];
    $('#pv-zoom-out').disabled = z <= PV_ZOOM[0];
    $('#pv-zoom-label').textContent = Math.round(z * 100) + '%';
    box.scrollTop = rel * box.scrollHeight;
    $$('#pv-pages .pv-page').forEach(w => { if (pvTerlihat(w)) pvRender(w); });
  }
  function pvHalamanAktif() {
    const box = $('#pv-scroll'), mid = box.getBoundingClientRect().top + box.clientHeight / 3;
    let n = 1;
    $$('#pv-pages .pv-page').forEach(w => { if (w.getBoundingClientRect().top <= mid) n = +w.dataset.n; });
    $('#pv-count').textContent = n + ' / ' + (PV.pdf ? PV.pdf.numPages : 1);
  }
  async function bukaPratinjau(blob, nama, info, mode) {
    pvTutup();
    const seq = PV.seq;
    PV.blob = blob; PV.nama = nama; PV.mode = mode; PV.zoom = 1;
    $('#pv-title').textContent = nama; $('#pv-info').textContent = info;
    $('#pv-bar-doc').classList.toggle('hidden', mode !== 'doc');
    $('#pv-bar-save').classList.toggle('hidden', mode !== 'save');
    $('#pv-drive').classList.toggle('hidden', !(mode === 'doc' && S.menuDoc && S.menuDoc.lokasi === 'drive'));
    $('#pv-count').textContent = '';
    show('preview');
    if (PV.popup && isLaptop()) { document.body.classList.add('pv-popup'); $('#scr-home').classList.add('active'); }   // v3.10e: beranda tetap tampil di belakang
    PV.popup = false;
    $('#pv-scroll').scrollTop = 0; $('#pv-scroll').scrollLeft = 0;
    pvSetZoom(1);
    busy('Membuka pratinjau…');
    try {
      if (!window.pdfjsLib) await loadScript(PDFJS_URL);
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
      if (seq !== PV.seq) { pdf.destroy(); idle(); return; }
      PV.pdf = pdf;
      if (mode === 'save') $('#pv-info').textContent = [pdf.numPages + ' halaman'].concat(info.split(' · ').slice(1)).join(' · ');   // jumlah lembar PDF (KTP: 2 sisi = 1 lembar)
      const box = $('#pv-pages'), frag = document.createDocumentFragment();
      for (let i = 1; i <= pdf.numPages; i++) {
        const vp = (await pdf.getPage(i)).getViewport({ scale: 1 });
        if (seq !== PV.seq) { idle(); return; }
        const w = document.createElement('div');
        w.className = 'pv-page'; w.dataset.n = i; w.style.aspectRatio = vp.width + ' / ' + vp.height;
        w.innerHTML = '<span class="pv-spin"></span>';
        const lab = document.createElement('div'); lab.className = 'pv-label'; lab.textContent = 'Halaman ' + i;
        frag.appendChild(w); frag.appendChild(lab);
      }
      box.appendChild(frag);
      idle();
      PV.obs = new IntersectionObserver(es => es.forEach(e => {
        if (e.isIntersecting) { pvRender(e.target); return; }
        const c = e.target.querySelector('canvas');   // v3.9g: lepaskan gambar besar yang jauh dari layar (hemat memori)
        if (c && c.width * c.height > 4e6) { c.width = c.height = 0; e.target.innerHTML = '<span class="pv-spin"></span>'; e.target.classList.remove('ok'); e.target.dataset.z = ''; }
      }), { root: $('#pv-scroll'), rootMargin: '600px 0px' });
      $$('#pv-pages .pv-page').forEach(w => PV.obs.observe(w));
      pvHalamanAktif();
    } catch (e) {
      idle(); toast('Pratinjau tidak bisa dibuka: ' + (e.message || 'periksa internet'), true);
      if (seq === PV.seq) ACT['pv-back']();
    }
  }
  Object.assign(ACT, {
    'doc-preview': async () => {
      const d = S.menuDoc; if (!d) return;
      closeSheet();
      const f = await fetchDocBlob(d.id);                 // token Drive diminta langsung dari klik
      if (!f) return;
      bukaPratinjau(f.blob, d.nama, d.halaman + ' halaman · ' + fmtSize(d.ukuranKb) + ' · ' + (d.lokasi === 'drive' ? 'Google Drive Anda' : 'Arsip aplikasi'), 'doc');
    },
    'save-preview': async () => {
      if (!S.pages.length) return;
      busy('Menyusun PDF…'); await nextFrame();
      let blob;
      try { blob = await buildPdf(); } catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); return; }
      idle();
      bukaPratinjau(blob, currentFileName(), S.pages.length + ' halaman · ' + fmtSize(blob.size / 1024) + ' · ' + S.paper + ' · belum disimpan', 'save');
    },
    'pv-back': () => { const m = PV.mode; pvTutup(); if (m === 'save') show('save'); else goHome(); },
    'pv-zoom-in': () => { const i = PV_ZOOM.indexOf(PV.zoom); if (i < PV_ZOOM.length - 1) pvSetZoom(PV_ZOOM[i + 1]); },
    'pv-zoom-out': () => { const i = PV_ZOOM.indexOf(PV.zoom); if (i > 0) pvSetZoom(PV_ZOOM[i - 1]); },
    'pv-download': () => { if (PV.blob) { downloadBlob(PV.blob, PV.nama); toast('PDF diunduh ke HP.'); } },
    'pv-share': () => { if (PV.blob) shareBlob(PV.blob, PV.nama); },
    'pv-drive': () => { if (S.menuDoc && S.menuDoc.driveId) window.open(driveViewUrl(S.menuDoc.driveId), '_blank', 'noopener'); },
    'pv-edit': () => { pvTutup(); goHome(); ACT['doc-edit'](); },
    'pv-save': () => { pvTutup(); show('save'); ACT['save-pdf'](); }
  });
  document.addEventListener('scroll', e => {
    if (e.target && e.target.id === 'pv-scroll') { cancelAnimationFrame(PV.raf); PV.raf = requestAnimationFrame(pvHalamanAktif); }
  }, true);

  // ============================================================
  // v3.6 · LEBIH CEPAT — susun PDF di latar, cache PDF & gambar halaman, unggah 1 kali, folder dicek sekali
  // ============================================================
  const PDF_IMG = new WeakMap();                     // fullBlob → { kunci: { data, w, h } }
  const PDF_CACHE = new Map();                       // driveId → Blob PDF (maks 4, ≤ 25 MB)
  function simpanCache(id, blob) {
    if (!id || !blob || blob.size > 25 * 1024 * 1024) return;
    PDF_CACHE.delete(id); PDF_CACHE.set(id, blob);
    try { simpanPdfPerangkat(id, blob); } catch (e) { /* v3.20 */ }
    while (PDF_CACHE.size > 4) PDF_CACHE.delete(PDF_CACHE.keys().next().value);
  }
  const FOLDER_OK = {};
  function tandaiFolder(id) { FOLDER_OK[id] = Date.now(); }
  function folderBaruDicek(id) { return FOLDER_OK[id] && Date.now() - FOLDER_OK[id] < 10 * 60 * 1000; }
  function driveUploadSekali(up, meta, blob, onPct) {
    const b = 'sd' + Date.now();
    const body = new Blob(['--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + b + '\r\nContent-Type: application/pdf\r\n\r\n', blob, '\r\n--' + b + '--']);
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', up + '?uploadType=multipart&fields=id,name');
      x.setRequestHeader('Authorization', 'Bearer ' + DRV.token);
      x.setRequestHeader('Content-Type', 'multipart/related; boundary=' + b);
      x.upload.onprogress = e => { if (e.lengthComputable && onPct) onPct(e.loaded / e.total); };
      x.onload = () => {
        if (x.status === 401) { DRV.token = ''; DRV.exp = 0; reject(new Error('Izin Google Drive kedaluwarsa. Coba lagi.')); return; }
        if (x.status >= 200 && x.status < 300) { try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(new Error('Jawaban Google Drive tidak terbaca.')); } }
        else reject(new Error('Unggah ke Google Drive gagal (' + x.status + ').'));
      };
      x.onerror = () => reject(new Error('Koneksi terputus saat mengunggah.'));
      x.send(body);
    });
  }
  // Susun PDF diam-diam saat pengguna masih di layar Simpan (berhenti sejenak setiap ada sentuhan/ketikan)
  const PRE = { sentuh: 0, gagal: '' };
  ['pointerdown', 'keydown', 'input'].forEach(ev => document.addEventListener(ev, () => { PRE.sentuh = Date.now(); }, true));
  setInterval(() => {
    if (S.screen !== 'save' || !S.pages.length || S.ocr || S.pdfJalan || !window.jspdf) return;
    if (!$('#busy').classList.contains('hidden') || !$('#sheet').classList.contains('hidden')) return;
    if (Date.now() - PRE.sentuh < 1200) return;
    const k = pdfKey();
    if ((S.lastPdf && S.lastPdf.key === k) || PRE.gagal === k) return;
    S.pdfDiam = true;
    buildPdf().catch(() => { PRE.gagal = k; });
  }, 700);

  // ============================================================
  // v3.7 · TAMPILAN LAPTOP — tabel riwayat + panel pratinjau (hanya tampak di layar ≥ 1024 px)
  // ============================================================
  const DSK = { sel: '', seq: 0 };
  const DSK_IC = {
    eye: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    edit: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    down: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>',
    more: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>'
  };
  function renderDesktop(list) {
    const box = $('#dsk-table'); if (!box) return;
    if (DSK.sel && !S.docs.some(x => x.id === DSK.sel)) {   // v3.9e: dokumen terpilih sudah dihapus → kosongkan panel pratinjau
      DSK.sel = null; DSK.seq++;
      $('#dsk-pv-name').textContent = ''; $('#dsk-pv-info').textContent = ''; $('#dsk-pv-btns').classList.add('hidden');
      $('#dsk-pv-box').innerHTML = '<span class="dsk-pv-empty">Klik kartu dokumen untuk melihat pratinjau</span>';
    }
    $('#dsk-name').textContent = $('#me-nama').textContent;
    dskKartu(list);   // v3.12: kartu galeri
    const head = '<div class="dsk-row kepala"><div>NAMA DOKUMEN</div><div>FOLDER</div><div>HALAMAN</div><div>UKURAN</div><div>TANGGAL</div><div>LOKASI</div><div>AKSI</div></div>';
    if (!list.length) { box.innerHTML = head + '<div class="dsk-empty">' + (S.docs.length ? 'Tidak ada dokumen yang cocok.' : 'Belum ada dokumen. Mulai dari menu <b>Galeri</b> atau <b>Impor PDF</b> di samping.') + '</div>'; return; }
    const tb = (a, t) => '<button data-act="' + a + '" title="' + t + '" aria-label="' + t + '">' + DSK_IC[a === 'dsk-view' ? 'eye' : a === 'dsk-edit' ? 'edit' : a === 'dsk-down' ? 'down' : 'more'] + '</button>';
    box.innerHTML = head + list.map(d =>
      '<div class="dsk-row' + (d.id === DSK.sel ? ' on' : '') + '" data-act="dsk-pick" data-id="' + esc(d.id) + '">' +
        '<div class="nm" title="' + esc(d.nama) + '">' + esc(d.nama.replace(/\.pdf$/i, '')) + '</div>' +
        '<div><span class="ftag">' + esc(folderOf(d)) + '</span></div>' +
        '<div class="mut">' + d.halaman + ' hlm</div><div class="mut">' + fmtSize(d.ukuranKb) + '</div><div class="mut">' + esc(fmtDate(d.dibuat)) + '</div>' +
        '<div>' + (d.lokasi === 'drive' ? '<span class="doc-tag drive">' + icCloud(11) + 'Drive saya</span>' : '<span class="doc-tag arsip">Arsip aplikasi</span>') + '</div>' +
        '<div class="aksi">' + tb('dsk-view', 'Pratinjau') + tb('dsk-edit', 'Edit') + tb('dsk-down', 'Unduh') + tb('dsk-more', 'Lainnya') + '</div>' +
      '</div>').join('');
  }
  async function dskTampil(d) {
    const seq = ++DSK.seq;
    DSK.sel = d.id; S.menuDoc = d;
    $$('#dsk-table .dsk-row[data-id]').forEach(r => r.classList.toggle('on', r.dataset.id === d.id));
    $$('#dsk-cards .dsk-card[data-id]').forEach(r => r.classList.toggle('on', r.dataset.id === d.id));   // v3.12
    $('#dsk-pv-name').textContent = d.nama;
    $('#dsk-pv-info').textContent = d.halaman + ' halaman · ' + fmtSize(d.ukuranKb) + ' · ' + folderOf(d) + ' · ' + (d.lokasi === 'drive' ? 'Google Drive Anda' : 'Arsip aplikasi');
    $('#dsk-pv-btns').classList.remove('hidden');
    const box = $('#dsk-pv-box'); box.innerHTML = '<span class="pv-spin"></span>';
    const f = await fetchDocBlob(d.id);                  // dipanggil langsung dari klik (izin Drive bila perlu)
    if (seq !== DSK.seq) return;
    if (!f) { box.innerHTML = '<span class="dsk-pv-empty">Pratinjau tidak bisa dimuat.</span>'; return; }
    try {
      if (!window.pdfjsLib) await loadScript(PDFJS_URL);
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await f.blob.arrayBuffer()) }).promise;
      const page = await pdf.getPage(1), v1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(2, 520 / Math.max(v1.width, v1.height)) });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      pdf.destroy();
      dskThumbDari(d.id, c);   // v3.12: simpan gambar kecil untuk kartu
      if (seq !== DSK.seq) return;
      box.innerHTML = ''; box.appendChild(c);
    } catch (e) { if (seq === DSK.seq) box.innerHTML = '<span class="dsk-pv-empty">Pratinjau tidak bisa dimuat.</span>'; }
  }

  // ---------- v3.12 · BERANDA LAPTOP GAYA "KARTU GALERI" ----------
  const LS_THUMB = 'sd_thumbs', THUMB_MAKS = 80;
  let THUMBS = null;
  function thumbs() { if (!THUMBS) THUMBS = readJSON(LS_THUMB, {}); return THUMBS; }
  function thumbSimpan() {
    const t = thumbs(), k = Object.keys(t);
    if (k.length > THUMB_MAKS) k.sort((a, b) => (t[a].t || 0) - (t[b].t || 0)).slice(0, k.length - THUMB_MAKS).forEach(x => delete t[x]);
    try { localStorage.setItem(LS_THUMB, JSON.stringify(t)); } catch (e) { const ks = Object.keys(t); ks.slice(0, Math.ceil(ks.length / 2)).forEach(x => delete t[x]); try { localStorage.setItem(LS_THUMB, JSON.stringify(t)); } catch (e2) { /* abaikan */ } }
  }
  function dskThumbDari(id, src) {
    try {
      const w = 240, h = Math.round(src.height * w / src.width), c = newCanvas(w, h), x = c.getContext('2d');
      x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, w, h); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, w, h);
      thumbs()[id] = { u: c.toDataURL('image/jpeg', 0.72), t: Date.now() }; thumbSimpan();
      const im = document.querySelector('#dsk-cards .dsk-card[data-id="' + CSS.escape(id) + '"] .dc-pg');
      if (im) im.outerHTML = '<img class="dc-pg" src="' + thumbs()[id].u + '" alt="">';
    } catch (e) { /* abaikan */ }
  }
  const FOLDER_WARNA = { Surat: 'biru', KTP: 'emas', Nota: 'hijau' };
  function dskKartu(list) {
    const box = $('#dsk-cards'); if (!box) return;
    const now = new Date(), hal = S.docs.reduce((a, d) => a + (Number(d.halaman) || 0), 0);
    const bln = S.docs.filter(d => { const t = new Date(d.dibuat); return t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth(); }).length;
    $('#dsk-ring').textContent = S.docs.length + ' dokumen · ' + hal + ' halaman · ' + bln + ' bulan ini'; $('#hp-ring').textContent = $('#dsk-ring').textContent;
    const ds = $('#dsk-search'); if (ds && document.activeElement !== ds && ds.value !== S.docQuery) ds.value = S.docQuery;
    if (!list.length) { box.innerHTML = '<div class="dsk-empty dc-kosong">' + (S.docs.length ? 'Tidak ada dokumen yang cocok.' : 'Belum ada dokumen. Mulai dari <b>Impor PDF</b> atau <b>Galeri</b>.') + '</div>'; return; }
    const th = thumbs();
    box.innerHTML = list.map(d => {
      const f = folderOf(d), tb = th[d.id];
      return '<button class="dsk-card' + (d.id === DSK.sel ? ' on' : '') + '" data-act="dsk-pick" data-id="' + esc(d.id) + '" title="' + esc(d.nama) + '">' +
        '<span class="dc-img">' + (tb ? '<img class="dc-pg" src="' + tb.u + '" alt="">' : '<span class="dc-pg dc-kosong-pg"><i></i><i></i><i></i><i></i><b>PDF</b></span>') +
        '<span class="dc-tag ' + (FOLDER_WARNA[f] || 'abu') + '">' + esc(f) + '</span>' +
        (d.lokasi === 'drive' ? '<span class="dc-loc" title="Google Drive Anda">' + icCloud(13) + '</span>' : '<span class="dc-loc arsip" title="Arsip aplikasi">A</span>') + '</span>' +
        '<span class="dc-nm">' + esc(d.nama.replace(/\.pdf$/i, '')) + '</span>' +
        '<span class="dc-sub">' + d.halaman + ' hlm · ' + fmtSize(d.ukuranKb) + ' · ' + esc(fmtDate(d.dibuat)) + '</span></button>';
    }).join('');
    dskIsiThumb(list);
  }
  // Isi gambar kecil di latar: hanya dokumen Drive yang sudah ada di memori atau saat izin Drive masih aktif (tanpa jendela izin).
  let THUMB_JALAN = false;
  function dskIsiThumb(list) {
    if (THUMB_JALAN) return;
    const lap = isLaptop();   // v3.14: di HP hanya dari file yang sudah ada di memori (hemat kuota)
    const antre = list.filter(d => !thumbs()[d.id] && d.lokasi === 'drive' && (PDF_CACHE.has(d.driveId) || (lap && driveTokenValid()))).slice(0, 12);
    if (!antre.length) return;
    THUMB_JALAN = true;
    const nanti = fn => window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 2500 }) : setTimeout(fn, 800);
    nanti(async () => {
      try {
        for (const d of antre) {
          if (thumbs()[d.id] || S.screen !== 'home') continue;
          let blob = PDF_CACHE.get(d.driveId);
          if (!blob) {
            if (!lap || !driveTokenValid()) continue;
            const r = await gfetch(DRIVE_API + '/' + encodeURIComponent(d.driveId) + '?alt=media').catch(() => null);
            if (!r || !r.ok) continue;
            blob = new Blob([await r.blob()], { type: 'application/pdf' }); simpanCache(d.driveId, blob);
          }
          if (!window.pdfjsLib) await loadScript(PDFJS_URL);
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
          const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
          const pg = await pdf.getPage(1), v1 = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: 480 / v1.width });
          const c = newCanvas(vp.width, vp.height), x = c.getContext('2d'); x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, c.width, c.height);
          await pg.render({ canvasContext: x, viewport: vp }).promise; pdf.destroy();
          dskThumbDari(d.id, c); c.width = c.height = 0;
        }
      } catch (e) { /* lewati */ }
      finally { THUMB_JALAN = false; }
    });
  }

  // ---------- v3.14 · PANEL BAWAH & AKUN — BERANDA HP ----------
  let HP_TAB = 'home';
  function hpTab(t) {
    HP_TAB = t;
    $$('#scr-home .hp-tab').forEach(b => b.classList.toggle('on', b.dataset.t === t));
    const on = document.querySelector('#scr-home .hp-tab.on'), ind = document.querySelector('#scr-home .hp-ind');
    if (on && ind) ind.style.left = (on.offsetLeft + on.offsetWidth / 2 - 3) + 'px';
  }
  function hpSesaat(t) { const lama = HP_TAB; hpTab(t); setTimeout(() => { if (HP_TAB === t) hpTab(lama); }, 700); }
  Object.assign(ACT, {
    'hp-tab': el => {
      const t = el.dataset.t;
      if (t === 'home') { hpTab('home'); window.scrollTo({ top: 0, behavior: 'smooth' }); }
      else if (t === 'docs') { hpTab('docs'); const c = $('#folder-chips'); if (c) window.scrollTo({ top: c.getBoundingClientRect().top + window.scrollY - 16, behavior: 'smooth' }); }
      else if (t === 'galeri') { hpSesaat('galeri'); const inp = document.querySelector('#scr-home .menu-grid input[data-change="gallery"]'); if (inp) inp.click(); }
      else if (t === 'akun') { hpSesaat('akun'); ACT['hp-akun'](); }
    },
    'hp-akun': () => {
      if (!S.me) return;
      openSheet('Akun', '<div class="hp-akun"><b>' + esc(S.me.nama || '') + '</b><span class="muted small">' + esc(S.me.email || '') + (S.me.peran === 'admin' ? ' · Admin' : '') + '</span></div><div class="sheet-list">' +
        sheetItem('logout', 'Keluar', '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>', { danger: true }) + '</div>');
    }
  });
  window.addEventListener('resize', () => { if (S.screen === 'home' && !isLaptop()) hpTab(HP_TAB); });
  new MutationObserver(() => { if (S.screen === 'home' && !isLaptop()) requestAnimationFrame(() => hpTab(HP_TAB)); }).observe(document.getElementById('scr-home'), { attributes: true, attributeFilter: ['class'] });
  // v3.17 · aksi layar Kelola Pengguna laptop
  Object.assign(ACT, {
    'adm-filter': el => { S.userFilter = el.dataset.filter; renderUsers(); },
    'adm-pilih': el => { S.admSel = el.dataset.email; $$('#adm-list .adm-row').forEach(r => r.classList.toggle('on', r.dataset.email === S.admSel)); admDetail(); }
  });
  function dskDoc(el) { const r = el.closest('[data-id]'); return r ? S.docs.find(x => x.id === r.dataset.id) : null; }
  Object.assign(ACT, {
    'dsk-pick': el => { const d = dskDoc(el); if (!d) return; if (!isLaptop()) { ACT['doc-menu'](el.closest('[data-id]')); return; } dskTampil(d); },   // v3.14: di HP buka menu dokumen
    'dsk-view': el => { const d = dskDoc(el); if (d) { S.menuDoc = d; ACT['doc-preview'](); } },
    'dsk-edit': el => { const d = dskDoc(el); if (d) { S.menuDoc = d; ACT['doc-edit'](); } },
    'dsk-down': el => { const d = dskDoc(el); if (d) { S.menuDoc = d; ACT['doc-open'](); } },
    'dsk-more': el => { const r = el.closest('[data-id]'); if (r) ACT['doc-menu'](r); },
    'dsk-pv-edit': () => { if (S.menuDoc) ACT['doc-edit'](); },
    'dsk-pv-big': () => { if (S.menuDoc) ACT['doc-preview'](); },
    'dsk-pv-pop': () => { if (!S.menuDoc || DSK.sel !== S.menuDoc.id || !isLaptop()) return; PV.popup = true; ACT['doc-preview'](); },   // v3.10e: pratinjau sebagai pop up
    'dsk-pv-down': () => { if (S.menuDoc) ACT['doc-open'](); },
    'dsk-pv-share': () => { if (S.menuDoc) ACT['doc-share'](); },
    'dsk-pv-del': () => { if (S.menuDoc && DSK.sel === S.menuDoc.id) ACT['doc-delete'](); }   // v3.9e: hapus dari panel pratinjau
  });

  // ============================================================
  // v3.8 / v3.9 · EDIT TEKS gaya Nitro — klik baris tulisan PDF asli → ketik ulang di tempat (khusus laptop)
  // page.teks = [{ id, type:'text', x, y, fs, text, bold, color, [src, bl, font, sx] } | { id, type:'cover', x, y, w, h, bg, [src] }]
  // page.lapisTeks = [{ x, y, w, h, bl, fs, text, bold, serif, sx }] — baris teks asli PDF, dibaca saat impor (laptop saja)
  // x, y, w, h, bl = pecahan lebar/tinggi halaman; fs = ukuran huruf sebagai pecahan lebar halaman
  // ============================================================
  const IC_T = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7V5h16v2M9 19h6M12 5v14"/></svg>';
  const TX = { i: -1, items: [], undo: [], url: '', sample: null, pageW: 0, pageH: 0, edit: -1, st: null, bg: {}, ttd: [], sigAktif: -1, drag: null };
  const TX_PT = 595;                                   // lebar A4 dalam pt → angka ukuran huruf yang ramah
  const TX_BASE = 0.8465;                              // garis dasar dari atas kotak (line-height 1, Arial/Times)
  const isLaptop = () => window.matchMedia('(min-width: 1024px)').matches;
  function hexRgb(h) { h = String(h || '#000000').replace('#', ''); return [parseInt(h.substr(0, 2), 16) || 0, parseInt(h.substr(2, 2), 16) || 0, parseInt(h.substr(4, 2), 16) || 0]; }
  function txFont(serif, bold, px) { return (bold ? '700 ' : '400 ') + px + 'px ' + (serif ? '"Times New Roman", Times, serif' : 'Arial, Helvetica, sans-serif'); }
  let _txUkur = null;
  function txLebar(text, serif, bold) { if (!_txUkur) _txUkur = document.createElement('canvas').getContext('2d'); _txUkur.font = txFont(serif, bold, 100); return _txUkur.measureText(String(text)).width / 100; }
  /** Dipanggil saat menyusun PDF: tutupan dulu, lalu teks (sebelum tanda tangan). */
  function drawTeks(doc, p, X, Y, W, H) {
    const list = p.teks || []; if (!list.length) return;
    list.forEach(t => { if (t.type === 'cover') { const c = hexRgb(t.bg); doc.setFillColor(c[0], c[1], c[2]); doc.rect(X + t.x * W, Y + t.y * H, t.w * W, t.h * H, 'F'); } });
    list.forEach(t => {
      if (t.type !== 'text' || !String(t.text || '').trim()) return;
      const c = hexRgb(t.color);
      doc.setTextColor(c[0], c[1], c[2]); doc.setFont(t.font === 'times' ? 'times' : 'helvetica', t.bold ? 'bold' : 'normal'); doc.setFontSize(Math.max(2, t.fs * W / 0.3528));
      try {
        if (t.bl != null) doc.text(String(t.text), X + t.x * W, Y + t.bl * H, { baseline: 'alphabetic', horizontalScale: t.sx || 1 });
        else doc.text(String(t.text), X + t.x * W, Y + t.y * H, { baseline: 'top' });
      } catch (e) { /* karakter tidak didukung */ }
    });
    doc.setTextColor(0, 0, 0); doc.setFont('helvetica', 'normal'); doc.setFillColor(255, 255, 255);
  }
  /** v3.9: baca baris teks asli halaman PDF. null = tidak ada teks yang bisa diedit (hasil foto/scan). */
  async function bacaLapisTeks(pg, v1, dariAplikasi) {
    const L = window.pdfjsLib, O = L.OPS, ops = await pg.getOperatorList();
    const kali = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    const tampil = [O.showText, O.showSpacedText, O.nextLineShowText, O.nextLineSetSpacingShowText];
    const gambar = [O.paintImageXObject, O.paintJpegXObject, O.paintInlineImageXObject, O.paintImageMaskXObject];
    let mode = 0, ctm = [1, 0, 0, 1, 0, 0], tumpuk = [], terlihat = 0, gbrPenuh = false;
    for (let k = 0; k < ops.fnArray.length; k++) {
      const f = ops.fnArray[k], a = ops.argsArray[k];
      if (f === O.save) tumpuk.push([mode, ctm]);
      else if (f === O.restore) { const s = tumpuk.pop(); if (s) { mode = s[0]; ctm = s[1]; } }
      else if (f === O.transform) ctm = kali(ctm, a);
      else if (f === O.setTextRenderingMode) mode = a[0];
      else if (tampil.indexOf(f) !== -1) { if (mode % 4 !== 3) terlihat++; }   // mode 3/7 = teks tak terlihat (lapisan OCR)
      else if (gambar.indexOf(f) !== -1 && Math.hypot(ctm[0], ctm[1]) * Math.hypot(ctm[2], ctm[3]) >= 0.85 * v1.width * v1.height) gbrPenuh = true;
    }
    if (!terlihat || (dariAplikasi && gbrPenuh)) return null;        // scan/foto (termasuk PDF buatan aplikasi ini)
    const tc = await pg.getTextContent(), vw = v1.width, vh = v1.height, potong = [];
    tc.items.forEach(it => {
      if (!it.str) return;
      const m = L.Util.transform(v1.transform, it.transform), fh = Math.hypot(m[2], m[3]);
      if (fh < 2 || Math.abs(m[1]) > fh * 0.02 || Math.abs(m[2]) > fh * 0.02) return;   // miring/berputar: lewati
      const sty = tc.styles[it.fontName] || {};
      let nama = ''; try { const fo = pg.commonObjs.get(it.fontName); nama = String((fo && fo.name) || ''); } catch (e) { /* belum dimuat */ }
      const bold = /bold|black|heavy|semibold|demi/i.test(nama);
      const serif = /times|roman|georgia|cambria|garamond|bookman|serif/i.test(nama.replace(/sans/ig, '')) || (!nama && sty.fontFamily === 'serif');
      const asc = sty.ascent > 0.3 && sty.ascent < 1.2 ? sty.ascent : 0.85, desc = sty.descent < 0 && sty.descent > -0.6 ? sty.descent : -0.2;
      potong.push({ x: m[4], bl: m[5], w: Math.abs(it.width), fh: fh, asc: asc, desc: desc, text: it.str, bold: bold, serif: serif });
    });
    potong.sort((p, q) => p.bl - q.bl);
    const baris = [];
    potong.forEach(p => { const b = baris[baris.length - 1]; if (b && Math.abs(b.bl - p.bl) < Math.max(b.fh, p.fh) * 0.35) b.isi.push(p); else baris.push({ bl: p.bl, fh: p.fh, isi: [p] }); });
    const hasil = [];
    baris.forEach(b => {
      b.isi.sort((p, q) => p.x - q.x);
      let seg = null;
      const tutup = () => { if (seg && seg.text.trim()) hasil.push(seg); seg = null; };
      b.isi.forEach(p => {
        if (/^\s+$/.test(p.text) && p.w > p.fh * 0.8) { tutup(); return; }      // spasi lebar = pemisah kolom
        const jarak = seg ? p.x - (seg.x + seg.w) : 0;
        if (seg && seg.bold === p.bold && seg.serif === p.serif && Math.abs(seg.fh - p.fh) < seg.fh * 0.15 && jarak < seg.fh * 0.6 && jarak > -seg.fh * 0.5) {
          if (jarak > seg.fh * 0.12 && !/\s$/.test(seg.text) && !/^\s/.test(p.text)) seg.text += ' ';
          seg.text += p.text; seg.w = Math.max(seg.w, p.x + p.w - seg.x); seg.asc = Math.max(seg.asc, p.asc); seg.desc = Math.min(seg.desc, p.desc);
        } else { tutup(); seg = Object.assign({}, p); }
      });
      tutup();
    });
    return hasil.slice(0, 1500).map(s => {
      const lead = s.text.length - s.text.replace(/^\s+/, '').length, text = s.text.trim();
      const x = s.x + (lead ? txLebar(s.text.slice(0, lead), s.serif, s.bold) * s.fh : 0);
      const w = Math.max(1, s.w - (x - s.x)), ukur = txLebar(text, s.serif, s.bold) * s.fh;
      const top = s.bl - s.fh * s.asc;
      return { x: x / vw, y: top / vh, w: w / vw, h: s.fh * (s.asc - s.desc) / vh, bl: s.bl / vh, fs: s.fh / vw, text: text, bold: s.bold, serif: s.serif, sx: Math.max(0.5, Math.min(1.4, ukur > 0 ? w / ukur : 1)) };
    });
  }
  // v3.9d · baris teks ikut tersimpan di dalam PDF (kata kunci dokumen), jadi file hasil simpan tetap bisa diedit di laptop
  const LAPIS_TANDA = 'SDTEKS1:';
  /** Baris teks halaman versi terkini (sesudah diedit), dalam pecahan lembar PDF. */
  function lapisUntukPdf(p, X, Y, Wm, Hm, pw, ph) {
    const r5 = v => Math.round(v * 1e5) / 1e5, ed = p.teks || [];
    return p.lapisTeks.map((b, k) => {
      const tutup = ed.some(t => t.type === 'cover' && t.src === k), t = ed.find(q => q.type === 'text' && q.src === k);
      if (tutup && !t) return null;                                           // baris dihapus
      const n = t ? Object.assign({}, b, { text: t.text, fs: t.fs, bold: t.bold, tinta: t.color, w: Math.max(b.w, txLebar(t.text, b.serif, t.bold) * t.fs * (b.sx || 1)) }) : b;
      const o = { x: r5((X + n.x * Wm) / pw), y: r5((Y + n.y * Hm) / ph), w: r5(n.w * Wm / pw), h: r5(n.h * Hm / ph), bl: r5((Y + n.bl * Hm) / ph), fs: r5(n.fs * Wm / pw), text: n.text, bold: !!n.bold, serif: !!n.serif, sx: r5(n.sx || 1) };
      if (n.tinta) o.tinta = n.tinta;
      return o;
    }).filter(Boolean);
  }
  function simpanLapisKePdf(doc, lapis) {
    if (!doc || !lapis.some(a => a && a.length)) return;
    try {
      const s = btoa(unescape(encodeURIComponent(JSON.stringify({ v: 1, p: Array.from(lapis, a => a || null) }))));
      if (s.length < 800000) doc.setProperties({ keywords: LAPIS_TANDA + s });
    } catch (e) { /* tidak disimpan: PDF tetap normal */ }
  }
  function bacaLapisDariPdf(kw) {
    kw = String(kw || ''); if (kw.indexOf(LAPIS_TANDA) !== 0) return null;
    try { const o = JSON.parse(decodeURIComponent(escape(atob(kw.slice(LAPIS_TANDA.length))))); return o && o.v === 1 && Array.isArray(o.p) ? o.p : null; } catch (e) { return null; }
  }
  function txSnap() { TX.undo.push(JSON.stringify(TX.items)); if (TX.undo.length > 60) TX.undo.shift(); $('#tx-undo').disabled = false; }
  function txLapis() { const p = S.pages[TX.i]; return (p && p.lapisTeks) || []; }
  function txLayout() {
    const st = $('#tx-stage'), p = S.pages[TX.i];
    if (!st || !p || !st.clientWidth) return;
    const s = Math.min(st.clientWidth - 48, 900) / p.w;
    TX.pageW = Math.round(p.w * s); TX.pageH = Math.round(p.h * s);
    const pg = $('#tx-page'); pg.style.width = TX.pageW + 'px'; pg.style.height = TX.pageH + 'px';
    txRender();
    if (TX.edit >= 0) txPasangInput();
  }
  function txTeksHtml(t) {
    const W = TX.pageW, H = TX.pageH, f = t.fs * W, serif = t.font === 'times';
    const top = t.bl != null ? t.bl * H - TX_BASE * f : t.y * H;
    return '<div class="tx-text" style="left:' + t.x * W + 'px;top:' + top + 'px;font:' + txFont(serif, t.bold, f).replace(/"/g, '&quot;') + ';color:' + t.color + (t.sx && t.sx !== 1 ? ';transform:scaleX(' + t.sx + ')' : '') + '">' + esc(t.text) + '</div>';
  }
  function txRender() {
    const W = TX.pageW, H = TX.pageH, L = txLapis(), html = [];
    TX.items.forEach(t => { if (t.type === 'cover') html.push('<div class="tx-cover" style="left:' + t.x * W + 'px;top:' + t.y * H + 'px;width:' + t.w * W + 'px;height:' + t.h * H + 'px;background:' + t.bg + '"></div>'); });
    TX.items.forEach(t => { if (t.type === 'text' && String(t.text || '').trim() && !(TX.edit >= 0 && t.src === TX.edit)) html.push(txTeksHtml(t)); });
    L.forEach((b, k) => {
      if (k === TX.edit) return;
      const t = TX.items.find(q => q.type === 'text' && q.src === k), ubah = TX.items.some(q => q.src === k);
      const lebar = Math.max(b.w * W, t ? txLebar(t.text, b.serif, t.bold) * t.fs * W * (b.sx || 1) : 0);
      html.push('<div class="tx-line' + (ubah ? ' ubah' : '') + '" data-k="' + k + '" title="Klik untuk mengubah" style="left:' + (b.x * W - 2) + 'px;top:' + (b.y * H - 1) + 'px;width:' + (lebar + 4) + 'px;height:' + (b.h * H + 2) + 'px"></div>');
    });
    const p0 = S.pages[TX.i];
    TX.ttd.forEach((t, i) => {   // v3.9f: tanda tangan
      const hF = t.w * p0.w / t.ar / p0.h;
      html.push('<div class="tx-sig' + (i === TX.sigAktif ? ' on' : '') + '" data-si="' + i + '" style="left:' + t.x * 100 + '%;top:' + t.y * 100 + '%;width:' + t.w * 100 + '%;height:' + hF * 100 + '%"><img src="' + t.data + '" alt="Tanda tangan" draggable="false"><button class="tx-sig-x" data-act="tx-ttd-del" data-i="' + i + '" aria-label="Hapus tanda tangan ini">×</button><span class="tx-sig-res" aria-hidden="true"></span></div>');
    });
    $('#tx-layer').innerHTML = html.join('');
    $('#tx-hint-ttd').classList.toggle('hidden', !TX.ttd.length);
    const s = TX.edit >= 0 ? TX.st : null;
    $('#tx-props').classList.toggle('mati', !s);
    $('#tx-size').textContent = s ? Math.round(s.fs * TX_PT) : '–';
    $('#tx-bold').setAttribute('aria-pressed', String(!!(s && s.bold)));
    $$('#tx-props [data-color]').forEach(b => b.setAttribute('aria-pressed', String(!!(s && s.color.toLowerCase() === b.dataset.color.toLowerCase()))));
    const n = TX.items.filter(t => t.src != null && t.type === 'cover').length;
    $('#tx-sub').textContent = L.length + ' baris teks · ' + (n ? n + ' diubah' : 'klik baris untuk mengubah') + (TX.ttd.length ? ' · ' + TX.ttd.length + ' tanda tangan' : '');
  }
  /** Warna kertas di sekeliling kotak (median), supaya tutupan menyatu dengan latar. */
  function txWarna(x, y, w, h) {
    const c = TX.sample; if (!c) return '#FFFFFF';
    const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data, r = [], g = [], b = [];
    const x0 = Math.floor(x * W), y0 = Math.floor(y * H), x1 = Math.ceil((x + w) * W), y1 = Math.ceil((y + h) * H), m = Math.max(3, Math.round(W * 0.006));
    const ambil = (px, py) => { if (px < 0 || py < 0 || px >= W || py >= H) return; const k = (py * W + px) * 4; r.push(d[k]); g.push(d[k + 1]); b.push(d[k + 2]); };
    for (let px = x0 - m; px <= x1 + m; px += 2) { ambil(px, y0 - m); ambil(px, y1 + m); }
    for (let py = y0 - m; py <= y1 + m; py += 2) { ambil(x0 - m, py); ambil(x1 + m, py); }
    if (!r.length) return '#FFFFFF';
    const med = a => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
    return '#' + [med(r), med(g), med(b)].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  /** Warna tinta tulisan asli: rata-rata piksel tergelap di dalam kotak baris. */
  function txTinta(b) {
    const c = TX.sample; if (!c) return '#000000';
    const W = c.width, H = c.height, x0 = Math.max(0, Math.floor(b.x * W)), y0 = Math.max(0, Math.floor(b.y * H)), w = Math.max(1, Math.min(W - x0, Math.ceil(b.w * W))), h = Math.max(1, Math.min(H - y0, Math.ceil(b.h * H)));
    const d = c.getContext('2d').getImageData(x0, y0, w, h).data, px = [];
    for (let k = 0; k < d.length; k += 4) px.push([d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114, d[k], d[k + 1], d[k + 2]]);
    px.sort((p, q) => p[0] - q[0]);
    const n = Math.max(1, Math.round(px.length * 0.12)), s = [0, 0, 0, 0];
    for (let k = 0; k < n; k++) for (let j = 0; j < 4; j++) s[j] += px[k][j];
    const L = s[0] / n, rgb = [s[1] / n, s[2] / n, s[3] / n].map(Math.round);
    if (L > 150 || (L < 90 && Math.max.apply(null, rgb) - Math.min.apply(null, rgb) < 35)) return '#000000';
    return '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
  }
  function txKotakTutup(b) { const px = b.fs * 0.15, py = b.h * 0.1; return { x: Math.max(0, b.x - px * 0.4), y: Math.max(0, b.y - py), w: b.w + px * 0.8, h: b.h + py * 2 }; }
  function txMulai(k, cx) {
    const b = txLapis()[k]; if (!b) return;
    const t = TX.items.find(q => q.type === 'text' && q.src === k), ada = TX.items.some(q => q.src === k);
    if (b.tinta == null) b.tinta = txTinta(b);
    TX.edit = k;
    TX.st = { text: ada ? (t ? t.text : '') : b.text, fs: t ? t.fs : b.fs, bold: t ? t.bold : b.bold, color: t ? t.color : b.tinta };
    txRender(); txPasangInput(cx);
  }
  function txPasangInput(cx) {
    const k = TX.edit, b = txLapis()[k], s = TX.st, inp = $('#tx-edit'); if (!b || !s) return;
    const W = TX.pageW, H = TX.pageH, f = s.fs * W, sx = b.sx || 1, kt = txKotakTutup(b);
    if (TX.bg[k] == null) TX.bg[k] = txWarna(kt.x, kt.y, kt.w, kt.h);
    if (inp.value !== s.text) inp.value = s.text;
    inp.classList.remove('hidden');
    Object.assign(inp.style, {
      left: (b.x * W - 3) + 'px', top: (b.bl * H - TX_BASE * f - 2) + 'px', height: (f + 4) + 'px', font: txFont(b.serif, s.bold, f), lineHeight: (f + 4) + 'px',
      color: s.color, background: TX.bg[k], transform: sx !== 1 ? 'scaleX(' + sx + ')' : '',
      width: Math.max(b.w * W / sx + 16, txLebar(s.text, b.serif, s.bold) * f + 16, 40) + 'px'
    });
    if (document.activeElement !== inp) inp.focus({ preventScroll: true });
    if (cx != null) {                                  // taruh kursor dekat titik klik
      const rel = (cx - b.x * W) / (f * sx); let i = 0;
      while (i < s.text.length && txLebar(s.text.slice(0, i + 1), b.serif, s.bold) < rel - txLebar(s.text.charAt(i), b.serif, s.bold) / 2) i++;
      if (rel > txLebar(s.text, b.serif, s.bold)) i = s.text.length;
      try { inp.setSelectionRange(i, i); } catch (e) { /* abaikan */ }
    }
  }
  function txSelesaiKetik(simpan) {
    const k = TX.edit; if (k < 0) return;
    const b = txLapis()[k], s = TX.st;
    TX.edit = -1; TX.st = null;
    $('#tx-edit').classList.add('hidden');
    if (simpan && b && s) {
      const lama = JSON.stringify(TX.items.filter(t => t.src === k).map(t => { const c = Object.assign({}, t); delete c.id; return c; }));
      const asli = s.text === b.text && Math.abs(s.fs - b.fs) < 1e-9 && s.bold === b.bold && s.color === b.tinta;
      const baru = [];
      if (!asli) {
        const kt = txKotakTutup(b);
        baru.push({ type: 'cover', src: k, x: kt.x, y: kt.y, w: kt.w, h: kt.h, bg: TX.bg[k] || '#FFFFFF' });
        if (s.text.trim()) baru.push({ type: 'text', src: k, x: b.x, y: b.y, bl: b.bl, fs: s.fs, text: s.text, bold: s.bold, color: s.color, font: b.serif ? 'times' : 'helvetica', sx: b.sx || 1 });
      }
      if (JSON.stringify(baru) !== lama) {
        txSnap();
        TX.items = TX.items.filter(t => t.src !== k).concat(baru.map(t => Object.assign({ id: uid() }, t)));
      }
    }
    txRender();
  }
  async function bukaEditTeks(i, tanpaTeks) {   // v3.10: tanpaTeks = boleh dibuka hanya untuk tanda tangan
    const p = S.pages[i]; if (!p) return;
    if (!isLaptop() || (!tanpaTeks && !(p.lapisTeks && p.lapisTeks.length))) { toast('Edit teks hanya untuk PDF asli, di laptop.', true); return; }
    TX.i = i; TX.items = JSON.parse(JSON.stringify(p.teks || [])); TX.undo = []; TX.edit = -1; TX.st = null; TX.bg = {};
    TX.ttd = (p.ttd || []).map(t => Object.assign({}, t)); TX.sigAktif = -1; txPopTutup();
    if (TX.url) URL.revokeObjectURL(TX.url);
    TX.url = URL.createObjectURL(p.fullBlob);
    $('#tx-img').src = TX.url;
    $('#tx-title').textContent = 'Edit Teks · Halaman ' + (i + 1) + ' dari ' + S.pages.length;
    $('#tx-undo').disabled = true; $('#tx-edit').classList.add('hidden'); $('#tx-stage').scrollTop = 0;
    show('text');
    requestAnimationFrame(() => { txLayout(); txGambarTajam(i); });
    TX.sample = null;
    try { TX.sample = downscale(await blobToCanvas(p.fullBlob), 1600); } catch (e) { /* tutupan memakai putih */ }
  }
  /** v3.9i: tampilkan halaman langsung dari PDF asli (huruf vektor) seukuran layar — tidak buram. */
  async function txGambarTajam(i) {
    const p = S.pages[i]; if (!p || !p.pdfHal || TX.i !== i) return;
    try {
      rapikanPdfHidup();
      const page = await p.pdfHal.pdf.getPage(p.pdfHal.n), base = page.getViewport({ scale: 1 });
      const dpr = Math.max(1, window.devicePixelRatio || 1), px = Math.min(Math.max(TX.pageW, 600) * dpr * 2, 4200, Math.sqrt(20e6 * base.width / base.height));
      const vp = page.getViewport({ scale: px / base.width }), c = newCanvas(Math.round(vp.width), Math.round(vp.height));
      const x = c.getContext('2d'); x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: x, viewport: vp }).promise;
      const blob = await canvasToBlob(c, 'image/jpeg', 0.95); c.width = c.height = 0;
      if (!blob || TX.i !== i || S.screen !== 'text') return;
      if (TX.url) URL.revokeObjectURL(TX.url);
      TX.url = URL.createObjectURL(blob); $('#tx-img').src = TX.url;
    } catch (e) { /* tetap memakai gambar hasil impor */ }
  }
  function txTutup() { txPopTutup(); TX.ttd = []; TX.sigAktif = -1; TX.edit = -1; TX.st = null; $('#tx-edit').classList.add('hidden'); if (TX.url) { URL.revokeObjectURL(TX.url); TX.url = ''; } $('#tx-img').removeAttribute('src'); TX.sample = null; }
  // v3.9f · TANDA TANGAN di layar Edit Teks — memakai daftar tanda tangan yang sama dengan fitur Tanda tangan
  function txPopBuka() {
    const list = ttdList(), b = $('#tx-ttd-btn').getBoundingClientRect(), pop = $('#tx-ttd-pop');
    $('#tx-ttd-list').innerHTML = list.map(t => '<button class="tx-pop-item" data-act="tx-ttd-pick" data-id="' + esc(t.id) + '"><img src="' + t.data + '" alt="Tanda tangan tersimpan">' + (t.src === 'foto' ? '<span>Foto</span>' : '') + '</button>').join('') ||
      '<p class="muted small">Belum ada tanda tangan tersimpan. Buat baru atau ambil dari foto.</p>';
    pop.classList.remove('hidden');
    pop.style.top = (b.bottom + 8) + 'px';
    pop.style.left = Math.max(12, Math.min(window.innerWidth - pop.offsetWidth - 12, b.left)) + 'px';
    $('#tx-ttd-btn').setAttribute('aria-expanded', 'true');
  }
  function txPopTutup() { const p = $('#tx-ttd-pop'); if (p) p.classList.add('hidden'); const b = $('#tx-ttd-btn'); if (b) b.setAttribute('aria-expanded', 'false'); }
  function txTambahTtd(sig) {
    const p = S.pages[TX.i]; if (!p) return;
    const w = 0.3, hF = w * p.w / sig.ar / p.h, st = $('#tx-stage');
    let y = 0.7;   // taruh di bagian halaman yang sedang terlihat
    if (st && TX.pageH) y = (st.scrollTop + st.clientHeight * 0.55 - 12) / TX.pageH - hF / 2;
    let x = 0.56; y = Math.max(0, Math.min(1 - hF, y));
    for (let n = 0; n < 12 && TX.ttd.some(t => Math.abs(t.x - x) < 0.02 && Math.abs(t.y - y) < 0.02); n++) { x = Math.min(1 - w, x + 0.03); y = Math.min(1 - hF, y + 0.035); }   // jangan menumpuk persis
    TX.ttd.push({ sid: sig.id, data: sig.data, ar: sig.ar, w: w, x: x, y: y });
    TX.sigAktif = TX.ttd.length - 1;
    txRender();
  }
  function txDariTtd(sig) { SIG.dariTeks = false; show('text'); requestAnimationFrame(() => { txLayout(); if (sig) txTambahTtd(sig); }); }
  function txUbahGaya(fn) { if (TX.edit < 0 || !TX.st) return; fn(TX.st); txRender(); txPasangInput(); }
  Object.assign(ACT, {
    'page-text': () => { closeSheet(); bukaEditTeks(S.menuPage); },
    'tx-undo': () => { if (TX.edit >= 0) txSelesaiKetik(false); if (!TX.undo.length) return; TX.items = JSON.parse(TX.undo.pop()); $('#tx-undo').disabled = !TX.undo.length; txRender(); },
    'tx-size': el => txUbahGaya(s => { s.fs = Math.max(4, Math.min(120, Math.round(s.fs * TX_PT) + (+el.dataset.d))) / TX_PT; }),
    'tx-bold': () => txUbahGaya(s => { s.bold = !s.bold; }),
    'tx-color': el => txUbahGaya(s => { s.color = el.dataset.color; }),
    'tx-back': () => { txTutup(); if (edokKembali()) return; show('save'); renderPages(); },
    'tx-ttd-menu': () => { if ($('#tx-ttd-pop').classList.contains('hidden')) txPopBuka(); else txPopTutup(); },
    'tx-ttd-pick': el => { const sig = ttdList().find(t => t.id === el.dataset.id); txPopTutup(); if (sig) txTambahTtd(sig); },
    'tx-ttd-baru': () => { txPopTutup(); if (TX.edit >= 0) txSelesaiKetik(true); SIG.dariTeks = true; S.signPage = TX.i; SIG.active = -1; openSignPad('add'); },
    'tx-ttd-del': el => { TX.ttd.splice(+el.dataset.i, 1); TX.sigAktif = -1; txRender(); },
    'tx-done': () => {
      txSelesaiKetik(true);
      const p = S.pages[TX.i];
      if (p) {
        p.teks = TX.items.filter(t => t.type === 'cover' || String(t.text || '').trim());
        if (!p.teks.length) delete p.teks;
        if (TX.ttd.length) p.ttd = TX.ttd; else delete p.ttd;   // v3.9f
        S.lastPdf = null;
      }
      txTutup(); if (!edokKembali()) { show('save'); renderPages(); renderSignCard(); }
      if (p && p.teks) toast('Perubahan teks disimpan di halaman ' + (TX.i + 1) + '.');
    }
  });
  document.addEventListener('input', e => {
    if (e.target.id !== 'tx-edit' || TX.edit < 0 || !TX.st) return;
    TX.st.text = e.target.value;
    const b = txLapis()[TX.edit], f = TX.st.fs * TX.pageW;
    if (b) e.target.style.width = Math.max(b.w * TX.pageW / (b.sx || 1) + 16, txLebar(TX.st.text, b.serif, TX.st.bold) * f + 16, 40) + 'px';
  });
  document.addEventListener('keydown', e => {
    if (e.target.id !== 'tx-edit') return;
    if (e.key === 'Enter') { e.preventDefault(); txSelesaiKetik(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); txSelesaiKetik(false); }
  });
  document.addEventListener('focusout', e => { if (e.target.id === 'tx-edit' && TX.edit >= 0 && S.screen === 'text') txSelesaiKetik(true); });
  // tombol gaya tidak boleh mencuri fokus dari kotak ketik
  document.addEventListener('mousedown', e => {
    if (S.screen !== 'text') return;
    if (e.target.closest && (e.target.closest('#tx-props') || (e.target.closest('#tx-page') && e.target.id !== 'tx-edit'))) e.preventDefault();
  });
  document.addEventListener('pointerdown', e => {
    if (S.screen !== 'text' || !e.target.closest) return;
    const pg = e.target.closest('#tx-page'); if (!pg || e.target.id === 'tx-edit') return;
    e.preventDefault();
    const sg = e.target.closest('.tx-sig');   // v3.9f
    if (sg) {
      if (TX.edit >= 0) txSelesaiKetik(true);
      if (e.target.closest('.tx-sig-x')) return;
      const i = +sg.dataset.si, t = TX.ttd[i]; if (!t) return;
      TX.sigAktif = i; $$('#tx-layer .tx-sig').forEach(b => b.classList.toggle('on', b === sg));
      TX.drag = { i: i, box: sg, res: !!e.target.closest('.tx-sig-res'), sx: e.clientX, sy: e.clientY, x: t.x, y: t.y, w: t.w };
      return;
    }
    if (TX.sigAktif >= 0) { TX.sigAktif = -1; $$('#tx-layer .tx-sig').forEach(b => b.classList.remove('on')); }
    const ln = e.target.closest('[data-k]');
    if (TX.edit >= 0) txSelesaiKetik(true);
    if (ln) { const r = pg.getBoundingClientRect(); txMulai(+ln.dataset.k, e.clientX - r.left); }
  });
  window.addEventListener('resize', () => { if (S.screen === 'text') { txLayout(); txPopTutup(); } });
  document.addEventListener('pointermove', e => {
    const d = TX.drag; if (!d) return;
    const p = S.pages[TX.i], t = TX.ttd[d.i]; if (!p || !t) return;
    const dx = (e.clientX - d.sx) / TX.pageW, dy = (e.clientY - d.sy) / TX.pageH;
    if (d.res) t.w = Math.max(0.06, Math.min(1 - t.x, d.w + dx));
    else { const h0 = t.w * p.w / t.ar / p.h; t.x = Math.max(0, Math.min(1 - t.w, d.x + dx)); t.y = Math.max(0, Math.min(1 - h0, d.y + dy)); }
    const hF = t.w * p.w / t.ar / p.h; if (t.y + hF > 1) t.y = Math.max(0, 1 - hF);
    Object.assign(d.box.style, { left: t.x * 100 + '%', top: t.y * 100 + '%', width: t.w * 100 + '%', height: hF * 100 + '%' });
  });
  document.addEventListener('pointerup', () => { TX.drag = null; });
  document.addEventListener('click', e => {   // tutup pilihan tanda tangan bila klik di luar; tandai alur foto dari Edit Teks
    if (S.screen !== 'text') return;
    if (e.target.closest && e.target.closest('#tx-ttd-foto')) { if (TX.edit >= 0) txSelesaiKetik(true); SIG.dariTeks = true; SCAN.home = false; S.signPage = TX.i; SIG.active = -1; setTimeout(txPopTutup, 0); return; }
    if (e.target.closest && !e.target.closest('#tx-ttd-pop') && !e.target.closest('#tx-ttd-btn')) txPopTutup();
  }, true);
  // ============================================================
  // v3.10 · EDIT DOKUMEN (laptop) — ruang kerja gaya Nitro: pita menu, daftar halaman, tampilan halaman, zoom
  // Memakai fitur yang sudah ada (impor PDF, Edit Teks, tanda tangan, putar, edit tepi, layar Simpan).
  // ============================================================
  const ED = { zoom: 1, rot: 0, cur: 0, alat: 'pilih', tab: 'beranda', urls: new Map(), file: null, geser: null };
  const ED_ZOOM = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
  const ED_BASE = 820;   // lebar halaman (px) pada 100%
  function edokBuka() {
    if (!isLaptop()) return;
    S.edok = true; S.dariEdok = false;
    show('edoc');
    $('#ed-user').textContent = (S.me && S.me.email) || '';
    edokTab(ED.tab);
    edokTampil();
  }
  function edokTampil() {
    S.edok = true;
    if (S.screen !== 'edoc') show('edoc');
    if (ED.cur >= S.pages.length) ED.cur = Math.max(0, S.pages.length - 1);
    edokRender();
  }
  function edokUrl(p) {
    let u = ED.urls.get(p.id);
    if (!u || u.blob !== p.fullBlob) { if (u) URL.revokeObjectURL(u.url); u = { blob: p.fullBlob, url: URL.createObjectURL(p.fullBlob) }; ED.urls.set(p.id, u); }
    return u.url;
  }
  function edokBersihUrl() { const ids = new Set(S.pages.map(p => p.id)); ED.urls.forEach((u, id) => { if (!ids.has(id)) { URL.revokeObjectURL(u.url); ED.urls.delete(id); } }); }
  function edokOverlay(p, W, H) {
    const h = [];
    (p.teks || []).forEach(t => { if (t.type === 'cover') h.push('<div class="ed-cv" style="left:' + t.x * W + 'px;top:' + t.y * H + 'px;width:' + t.w * W + 'px;height:' + t.h * H + 'px;background:' + t.bg + '"></div>'); });
    (p.teks || []).forEach(t => {
      if (t.type !== 'text' || !String(t.text || '').trim()) return;
      const f = t.fs * W, top = t.bl != null ? t.bl * H - TX_BASE * f : t.y * H;
      h.push('<div class="ed-tx" style="left:' + t.x * W + 'px;top:' + top + 'px;font:' + txFont(t.font === 'times', t.bold, f).replace(/"/g, '&quot;') + ';color:' + t.color + (t.sx && t.sx !== 1 ? ';transform:scaleX(' + t.sx + ')' : '') + '">' + esc(t.text) + '</div>');
    });
    (p.ttd || []).forEach(t => { const w = t.w * W; h.push('<img class="ed-sg" alt="" src="' + t.data + '" style="left:' + t.x * W + 'px;top:' + t.y * H + 'px;width:' + w + 'px;height:' + w / t.ar + 'px">'); });
    return h.join('');
  }
  function edokRender() {
    if (ED.edit) edSelesai(true);
    const inp0 = $('#ed-input'); if (inp0 && inp0.parentNode !== $('#ed-view')) $('#ed-view').appendChild(inp0);
    const ada = S.pages.length > 0, nama = ($('#file-name').value || '').trim();
    $('#ed-title').textContent = (ada ? (nama || 'Dokumen') + '.pdf' : 'Edit Dokumen') + ' — Scan Dokumen';
    $('#ed-empty').classList.toggle('hidden', ada);
    $('#ed-pages').classList.toggle('hidden', !ada);
    $('#scr-edoc').classList.toggle('kosong', !ada);
    edokBersihUrl();
    $('#ed-thumbs').innerHTML = S.pages.map((p, i) => '<button class="ed-th' + (i === ED.cur ? ' on' : '') + '" data-act="edok-pilih" data-i="' + i + '" title="Halaman ' + (i + 1) + '"><img src="' + p.thumbUrl + '" alt=""><span>' + (i + 1) + '</span></button>').join('');
    const W = Math.round(ED_BASE * ED.zoom), miring = ED.rot % 180 !== 0;
    $('#ed-pages').innerHTML = S.pages.map((p, i) => {
      const H = Math.round(W * p.h / p.w), bw = miring ? H : W, bh = miring ? W : H;
      return '<div class="ed-pg' + (i === ED.cur ? ' on' : '') + '" data-i="' + i + '" style="width:' + bw + 'px;height:' + bh + 'px">' +
        '<div class="ed-pg-in" style="width:' + W + 'px;height:' + H + 'px;transform:translate(-50%,-50%) rotate(' + ED.rot + 'deg)"><img src="' + edokUrl(p) + '" alt="" draggable="false"><div class="ed-ov">' + edokOvHtml(i, W, H) + '</div></div></div>';
    }).join('');
    $('#ed-zoom').textContent = Math.round(ED.zoom * 100) + '%';
    $('#scr-edoc').classList.toggle('geser', ED.alat === 'geser');
    $('#scr-edoc').classList.toggle('mode-teks', ED.alat === 'teks');
    $('#ed-hint').classList.toggle('hidden', ED.alat !== 'teks' || !ada);
    $('#scr-edoc').classList.toggle('mode-tangkap', ED.alat === 'tangkap'); $('#ed-hint-tk').classList.toggle('hidden', ED.alat !== 'tangkap' || !ada);   // v3.11
    $$('#scr-edoc [data-alat]').forEach(b => b.classList.toggle('aktif', b.dataset.alat === ED.alat));
    edokStatus();
  }
  function edokStatus() {
    const ada = S.pages.length > 0, p = S.pages[ED.cur];
    $('#ed-hal').textContent = ada ? (ED.cur + 1) + ' dari ' + S.pages.length : '–';
    $$('#scr-edoc [data-need]').forEach(b => {
      let ok = ada;
      if (b.dataset.need === 'teks') ok = ada && !!(p && p.lapisTeks && p.lapisTeks.length);
      if (b.dataset.need === 'kiri') ok = ada && ED.cur > 0;
      if (b.dataset.need === 'kanan') ok = ada && ED.cur < S.pages.length - 1;
      if (b.dataset.need === 'pdf') ok = ada && !!(p && p.origin === 'pdf');
      if (b.dataset.need === 'teksdok') ok = ada && S.pages.some(q => q.lapisTeks && q.lapisTeks.length);
      if (b.dataset.need === 'undo') ok = ada && ED.undo && ED.undo.length > 0;
      b.classList.toggle('mati', !ok); if (b.tagName === 'BUTTON') b.disabled = !ok;
    });
    $$('#ed-thumbs .ed-th').forEach((b, i) => b.classList.toggle('on', i === ED.cur));
    $$('#ed-pages .ed-pg').forEach((b, i) => b.classList.toggle('on', i === ED.cur));
    $('#ed-ket').classList.toggle('hidden', !edokBerubah());
  }
  function edokKe(i, gulir) {
    if (!S.pages.length) return;
    ED.cur = Math.max(0, Math.min(S.pages.length - 1, i)); edokStatus();
    if (gulir) { const el = $('#ed-pages .ed-pg[data-i="' + ED.cur + '"]'); if (el) el.scrollIntoView({ block: 'start' }); const th = $('#ed-thumbs .ed-th[data-i="' + ED.cur + '"]'); if (th) th.scrollIntoView({ block: 'nearest' }); }
  }
  function edokZoom(z) {
    const v = $('#ed-view'), rel = v.scrollTop / Math.max(1, v.scrollHeight);
    ED.zoom = Math.max(0.25, Math.min(4, z)); edokRender(); v.scrollTop = rel * v.scrollHeight;
  }
  function edokTab(t) {
    ED.tab = t;
    $$('#scr-edoc .ed-tab[data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === t));
    $$('#ed-ribbon .ed-grp').forEach(g => g.classList.toggle('hidden', (' ' + g.dataset.tabs + ' ').indexOf(' ' + t + ' ') === -1));
  }
  function edokKembali() { if (S.edok && isLaptop()) { edokTampil(); return true; } return false; }
  async function edokImpor(files, tambah, pegangan) {
    files = Array.from(files || []);
    const pdfs = files.filter(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)), imgs = files.filter(f => /^image\//.test(f.type));
    if (!tambah && S.pages.length && (pdfs.length || imgs.length)) { ED.file = files; ED.filePeg = pegangan || null; edokKonfirmBuka(); return; }
    S.edok = true;
    const kosong = !S.pages.length;
    for (const f of pdfs) await importPdf(f);
    if (imgs.length) await handleGallery(imgs);
    if (kosong) { ED.ubah = false; ED.undo = []; ED.handle = pegangan || null; } else ED.ubah = true;   // dokumen baru dibuka = belum ada perubahan
    edokTampil();
  }
  function edokKonfirmBuka() {
    openSheet('Buka dokumen lain?', '<p class="muted">Dokumen yang sedang dibuka (' + S.pages.length + ' halaman) belum disimpan. Tutup dokumen ini dan buka yang baru, atau tambahkan halamannya ke dokumen ini?</p>' +
      '<div class="row gap10"><button class="btn btn-ghost grow" data-act="edok-file-tambah">Tambahkan</button><button class="btn btn-danger grow" data-act="edok-file-ganti">Tutup &amp; buka baru</button></div>');
  }
  function edokDaftarDok() {
    const list = (S.docs || []).slice(0, 80);
    openSheet('Buka dari Dokumen Saya', list.length ? '<div class="ed-doclist">' + list.map(d => '<button class="ed-doc" data-act="edok-doc" data-id="' + esc(d.id) + '"><b>' + esc(d.nama) + '</b><span>' + d.halaman + ' hlm · ' + esc(fmtDate(d.dibuat)) + ' · ' + esc(folderOf(d)) + '</span></button>').join('') + '</div>' : '<p class="muted">Belum ada dokumen tersimpan.</p>');
  }
  Object.assign(ACT, {
    'edok-open': () => edokBuka(),
    'edok-tutup': () => { S.edok = false; goHome(); },
    'edok-tab': el => edokTab(el.dataset.t),
    'edok-berkas': () => {
      const ada = S.pages.length > 0;
      openSheet('Berkas', '<div class="sheet-list">' +
        '<label class="sheet-item">' + '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>' + '<span>Buka PDF dari komputer</span><input type="file" accept="application/pdf,.pdf" class="hidden" data-change="edok-buka"></label>' +
        sheetItem('edok-dari-dok', 'Buka dari Dokumen Saya', icCloud(20)) +
        sheetItem('edok-simpan', 'Simpan ke Drive', icCloud(20), { disabled: !ada }) +
        sheetItem('edok-laptop', 'Simpan ke Laptop' + (ED.handle ? ' (timpa file lama)' : ''), IC.down, { disabled: !ada }) +
        sheetItem('edok-unduh', 'Unduh PDF', IC.down, { disabled: !ada }) +
        sheetItem('edok-tutup-btn', 'Tutup dokumen', IC.trash, { disabled: !ada, danger: true }) + '</div>');
    },
    'edok-dari-dok': () => { closeSheet(); edokDaftarDok(); },
    'edok-doc': el => { const d = (S.docs || []).find(x => x.id === el.dataset.id); closeSheet(); if (d) { S.edok = true; ED.ubah = false; ED.undo = []; ED.handle = null; S.menuDoc = d; ACT['doc-edit'](); } },
    'edok-file-tambah': () => { closeSheet(); const f = ED.file; ED.file = null; edokImpor(f, true); },
    'edok-file-ganti': () => { closeSheet(); const f = ED.file, pg = ED.filePeg; ED.file = null; ED.filePeg = null; bersihkanDraf(); ED.cur = 0; edokImpor(f, true, pg); },
    'edok-tutup-dok': () => {
      openSheet('Tutup dokumen?', '<p class="muted">Perubahan yang belum disimpan akan hilang.</p><div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="edok-tutup-ya">Tutup</button></div>');
    },
    'edok-tutup-ya': () => { closeSheet(); bersihkanDraf(); ED.cur = 0; edokTampil(); },
    'edok-pilih': el => edokKe(+el.dataset.i, true),
    'edok-prev': () => edokKe(ED.cur - 1, true),
    'edok-next': () => edokKe(ED.cur + 1, true),
    'edok-zoom': el => { const d = +el.dataset.d; let k = ED_ZOOM.findIndex(z => z >= ED.zoom - 1e-6); if (k < 0) k = ED_ZOOM.length - 1; if (d > 0) { if (ED_ZOOM[k] <= ED.zoom + 1e-6) k++; } else k--; edokZoom(ED_ZOOM[Math.max(0, Math.min(ED_ZOOM.length - 1, k))]); },
    'edok-paslebar': () => { const v = $('#ed-view'), p = S.pages[ED.cur]; if (!p) return; const w = ED.rot % 180 ? p.h / p.w : 1; edokZoom((v.clientWidth - 56) / (ED_BASE * w)); },
    'edok-pashal': () => { const v = $('#ed-view'), p = S.pages[ED.cur]; if (!p) return; const r = ED.rot % 180 ? p.w / p.h : p.h / p.w, rw = ED.rot % 180 ? p.h / p.w : 1; edokZoom(Math.min((v.clientHeight - 40) / (ED_BASE * r), (v.clientWidth - 56) / (ED_BASE * rw))); edokKe(ED.cur, true); },
    'edok-putarview': () => { ED.rot = (ED.rot + 90) % 360; edokRender(); edokKe(ED.cur, true); },
    'edok-alat': el => { if (ED.edit) edSelesai(true); ED.alat = el.dataset.alat; if (ED.alat === 'teks') ED.rot = 0; ED.sigAktif = null; edokRender(); },
    'edok-teks': () => { if (S.pages[ED.cur]) bukaEditTeks(ED.cur); },
    'edok-ttd': async () => { if (!S.pages[ED.cur]) return; await bukaEditTeks(ED.cur, true); if (S.screen === 'text') requestAnimationFrame(() => txPopBuka()); },
    'edok-tepi': () => { if (!S.pages[ED.cur]) return; ED.ubah = true; S.menuPage = ED.cur; ACT['page-edit'](); },
    'edok-hapus': () => {
      if (!S.pages[ED.cur]) return;
      openSheet('Hapus halaman ' + (ED.cur + 1) + '?', '<div class="row gap10"><button class="btn btn-ghost grow" data-act="sheet-close">Batal</button><button class="btn btn-danger grow" data-act="edok-hapus-ya">Hapus</button></div>');
    },
    'edok-hapus-ya': () => { closeSheet(); ED.ubah = true; S.pages.splice(ED.cur, 1); S.lastPdf = null; updateDraftBanner(); if (ED.cur >= S.pages.length) ED.cur = Math.max(0, S.pages.length - 1); edokRender(); },
    'edok-putar': async () => { if (!S.pages[ED.cur]) return; ED.ubah = true; await putarHalaman(ED.cur); edokRender(); },
    'edok-kiri': () => { const i = ED.cur; if (i < 1) return; ED.ubah = true; const t = S.pages[i]; S.pages[i] = S.pages[i - 1]; S.pages[i - 1] = t; S.lastPdf = null; ED.cur = i - 1; edokRender(); },
    'edok-kanan': () => { const i = ED.cur; if (i >= S.pages.length - 1) return; ED.ubah = true; const t = S.pages[i]; S.pages[i] = S.pages[i + 1]; S.pages[i + 1] = t; S.lastPdf = null; ED.cur = i + 1; edokRender(); },
    'edok-simpan': () => { closeSheet(); if (!S.pages.length) return; S.edok = false; S.dariEdok = true; openSave(); },
    'edok-unduh': async () => {
      closeSheet(); if (!S.pages.length) return;
      try { const blob = await buildPdf(); idle(); downloadBlob(blob, currentFileName()); }
      catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); }
    },
    'edok-bagikan': () => shareLocal()
  });
  document.addEventListener('change', e => {
    const k = e.target.dataset.change; if (k !== 'edok-buka' && k !== 'edok-gabung' && k !== 'edok-gambar') return;
    const files = Array.from(e.target.files || []); e.target.value = '';
    closeSheet();
    if (files.length) edokImpor(files, k !== 'edok-buka');
  });
  // halaman aktif mengikuti gulir; klik halaman = pilih; alat Geser = seret untuk menggulir
  document.addEventListener('scroll', e => {
    if (e.target.id !== 'ed-view' || !S.pages.length) return;
    const v = e.target, top = v.getBoundingClientRect().top + v.clientHeight * 0.3;
    let n = 0; $$('#ed-pages .ed-pg').forEach((el, i) => { if (el.getBoundingClientRect().top <= top) n = i; });
    if (n !== ED.cur) { ED.cur = n; edokStatus(); const th = $('#ed-thumbs .ed-th[data-i="' + n + '"]'); if (th) th.scrollIntoView({ block: 'nearest' }); }
  }, true);
  function edPutarVek(dx, dy) { const r = ((ED.rot % 360) + 360) % 360; return r === 90 ? [dy, -dx] : r === 180 ? [-dx, -dy] : r === 270 ? [-dy, dx] : [dx, dy]; }
  document.addEventListener('pointerdown', e => {
    if (S.screen !== 'edoc' || !e.target.closest) return;
    const v = e.target.closest('#ed-view'); if (!v || e.target.id === 'ed-input') return;
    const pg = e.target.closest('.ed-pg');
    if (ED.alat === 'geser') { e.preventDefault(); if (ED.edit) edSelesai(true); ED.geser = { x: e.clientX, y: e.clientY, sl: v.scrollLeft, st: v.scrollTop }; v.classList.add('menyeret'); return; }
    if (pg && ED.cur !== +pg.dataset.i) { ED.cur = +pg.dataset.i; edokStatus(); }
    if (e.target.closest('.ed-tkbar')) return;   // v3.11b: tombol bilah objek
    if (ED.alat === 'tangkap' && !e.target.closest('.ed-sgb')) { e.preventDefault(); if (ED.edit) edSelesai(true); if (ED.sigAktif) { ED.sigAktif = null; $$('#ed-pages .ed-sgb.on').forEach(b => b.classList.remove('on')); } if (pg) tkMulai(e, +pg.dataset.i); return; }   // v3.11
    const sg = e.target.closest('.ed-sgb');
    if (sg && pg) {   // tanda tangan: pilih, geser, ubah ukuran
      e.preventDefault(); if (ED.edit) edSelesai(true);
      if (e.target.closest('.ed-sg-x')) return;
      const i = +pg.dataset.i, si = +sg.dataset.si, p = S.pages[i], t = p && p.ttd && p.ttd[si]; if (!t) return;
      ED.sigAktif = { i: i, si: si }; $$('#ed-pages .ed-sgb').forEach(b => b.classList.toggle('on', b === sg));
      const pin = edPgIn(i);
      ED.seret = { i: i, si: si, box: sg, res: !!e.target.closest('.ed-sg-res'), sud: (e.target.closest('[data-sud]') || { dataset: {} }).dataset.sud || null, h: t.w * p.w / t.ar / p.h, sx: e.clientX, sy: e.clientY, x: t.x, y: t.y, w: t.w, W: pin.offsetWidth, H: pin.offsetHeight, snap: { id: p.id, teks: JSON.stringify(p.teks || null), ttd: JSON.stringify(p.ttd) }, gerak: false };
      return;
    }
    if (ED.sigAktif) { ED.sigAktif = null; $$('#ed-pages .ed-sgb.on').forEach(b => b.classList.remove('on')); }
    const ln = ED.alat === 'teks' ? e.target.closest('.ed-ln') : null, k = ln ? +ln.dataset.k : -1;
    if (ED.edit) { e.preventDefault(); edSelesai(true); }
    if (ln && pg) {
      e.preventDefault();
      const i = +pg.dataset.i, r = edPgIn(i).getBoundingClientRect();
      edMulai(i, k, ED.rot ? null : e.clientX - r.left);
    }
  });
  document.addEventListener('pointermove', e => {
    if (ED.tk) { tkGerak(e); return; }   // v3.11
    if (ED.alat === 'tangkap' && S.screen === 'edoc' && !ED.seret && !ED.geser) tkHover(e);   // v3.11b
    const g = ED.geser;
    if (g) { const v = $('#ed-view'); v.scrollLeft = g.sl - (e.clientX - g.x); v.scrollTop = g.st - (e.clientY - g.y); return; }
    const d = ED.seret; if (!d) return;
    const p = S.pages[d.i], t = p && p.ttd && p.ttd[d.si]; if (!t) return;
    const vk = edPutarVek(e.clientX - d.sx, e.clientY - d.sy), dx = vk[0] / d.W, dy = vk[1] / d.H;
    if (Math.abs(dx) + Math.abs(dy) > 0.002) d.gerak = true;
    if (d.sud) {   // v3.11b: sudut kiri-atas / kanan-atas / kiri-bawah (rasio tetap)
      const kiri = d.sud === 'tl' || d.sud === 'bl', atas = d.sud === 'tl' || d.sud === 'tr', r = p.w / t.ar / p.h;
      let w = d.w + (kiri ? -dx : dx); w = Math.max(0.03, w);
      if (kiri) w = Math.min(w, d.x + d.w); else w = Math.min(w, 1 - d.x);
      if (atas) w = Math.min(w, (d.y + d.h) / r); else w = Math.min(w, (1 - d.y) / r);
      t.w = w; t.x = kiri ? d.x + d.w - w : d.x; t.y = atas ? d.y + d.h - w * r : d.y;
    }
    else if (d.res) t.w = Math.max(0.05, Math.min(1 - t.x, d.w + dx));
    else { const h0 = t.w * p.w / t.ar / p.h; t.x = Math.max(0, Math.min(1 - t.w, d.x + dx)); t.y = Math.max(0, Math.min(1 - h0, d.y + dy)); }
    const hF = t.w * p.w / t.ar / p.h; if (t.y + hF > 1) t.y = Math.max(0, 1 - hF);
    Object.assign(d.box.style, { left: t.x * d.W + 'px', top: t.y * d.H + 'px', width: t.w * d.W + 'px', height: t.w * d.W / t.ar + 'px' });
  });
  document.addEventListener('pointerup', () => {
    if (ED.tk) tkLepas();   // v3.11
    if (ED.geser) { ED.geser = null; $('#ed-view').classList.remove('menyeret'); }
    const d = ED.seret; ED.seret = null;
    if (d && d.gerak) { ED.undo.push(d.snap); edTandai(); }
  });
  // seret file PDF/gambar ke ruang kerja
  ['dragover', 'drop'].forEach(t => document.addEventListener(t, e => {
    if (S.screen !== 'edoc' || !e.target.closest || !e.target.closest('#ed-view, #ed-empty')) return;
    e.preventDefault();
    if (t === 'drop' && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      const fs = e.dataTransfer.files, its = Array.from(e.dataTransfer.items || []);
      const ps = its.map(it => (it.kind === 'file' && it.getAsFileSystemHandle) ? it.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null));   // v3.10d
      Promise.all(ps).then(hs => edokImpor(fs, false, hs.find(x => x && x.kind === 'file' && /\.pdf$/i.test(x.name)) || null));
    }
  }));
  // ---------- v3.10b · EDIT LANGSUNG DI RUANG KERJA (teks & tanda tangan) + pengingat simpan ----------
  ED.edit = null; ED.undo = []; ED.sampel = new Map(); ED.ubah = false; ED.seret = null;
  function edTandai() { ED.ubah = true; S.lastPdf = null; edokStatus(); }
  function edSnap(i) { const p = S.pages[i]; if (!p) return; ED.undo.push({ id: p.id, teks: JSON.stringify(p.teks || null), ttd: JSON.stringify(p.ttd || null) }); if (ED.undo.length > 80) ED.undo.shift(); }
  async function edSampel(p) {
    let c = ED.sampel.get(p.id);
    if (!c || c.blob !== p.fullBlob) { c = { blob: p.fullBlob, cv: downscale(await blobToCanvas(p.fullBlob), 1600) }; ED.sampel.set(p.id, c); }
    return c.cv;
  }
  function edPgIn(i) { return $('#ed-pages .ed-pg[data-i="' + i + '"] .ed-pg-in'); }
  function edokOvHtml(i, W, H) {
    const p = S.pages[i], e = ED.edit && ED.edit.i === i ? ED.edit : null, h = [];
    (p.teks || []).forEach(t => { if (t.type === 'cover') h.push('<div class="ed-cv' + (t.tk ? ' tk' : '') + '" style="left:' + t.x * W + 'px;top:' + t.y * H + 'px;width:' + t.w * W + 'px;height:' + t.h * H + 'px;background:' + t.bg + '"></div>'); });
    (p.teks || []).forEach(t => {
      if (t.type !== 'text' || !String(t.text || '').trim() || (e && t.src === e.k)) return;
      const f = t.fs * W, top = t.bl != null ? t.bl * H - TX_BASE * f : t.y * H;
      h.push('<div class="ed-tx" style="left:' + t.x * W + 'px;top:' + top + 'px;font:' + txFont(t.font === 'times', t.bold, f).replace(/"/g, '&quot;') + ';color:' + t.color + (t.sx && t.sx !== 1 ? ';transform:scaleX(' + t.sx + ')' : '') + '">' + esc(t.text) + '</div>');
    });
    if (ED.alat === 'teks' && p.lapisTeks) p.lapisTeks.forEach((b, k) => {
      if (e && e.k === k) return;
      const t = (p.teks || []).find(q => q.type === 'text' && q.src === k), ubah = (p.teks || []).some(q => q.src === k);
      const lebar = Math.max(b.w * W, t ? txLebar(t.text, b.serif, t.bold) * t.fs * W * (b.sx || 1) : 0);
      h.push('<div class="ed-ln' + (ubah ? ' ubah' : '') + '" data-k="' + k + '" title="Klik untuk mengubah" style="left:' + (b.x * W - 2) + 'px;top:' + (b.y * H - 1) + 'px;width:' + (lebar + 4) + 'px;height:' + (b.h * H + 2) + 'px"></div>');
    });
    (p.ttd || []).forEach((t, si) => {
      const w = t.w * W, on = ED.sigAktif && ED.sigAktif.i === i && ED.sigAktif.si === si;
      h.push('<div class="ed-sgb' + (on ? ' on' : '') + (t.tk ? ' tk' : '') + '" data-si="' + si + '" style="left:' + t.x * W + 'px;top:' + t.y * H + 'px;width:' + w + 'px;height:' + w / t.ar + 'px"><img src="' + t.data + '" alt="Tanda tangan" draggable="false"><button class="ed-sg-x" data-act="edok-ttd-del" data-i="' + i + '" data-si="' + si + '" aria-label="Hapus tanda tangan">×</button><span class="ed-sg-res" aria-hidden="true"></span>' + (t.tk ? tkBarHtml(i, si) : '') + '</div>');   // v3.11b
    });
    return h.join('');
  }
  function edokOv(i) {
    const pin = edPgIn(i); if (!pin) return;
    const ov = pin.querySelector('.ed-ov'); ov.innerHTML = edokOvHtml(i, pin.offsetWidth, pin.offsetHeight);
  }
  // --- edit teks langsung ---
  async function edMulai(i, k, cx) {
    const p = S.pages[i], b = p && p.lapisTeks && p.lapisTeks[k]; if (!b) return;
    const t = (p.teks || []).find(q => q.type === 'text' && q.src === k), ada = (p.teks || []).some(q => q.src === k);
    let bg = '#FFFFFF';
    try { TX.sample = await edSampel(p); if (b.tinta == null) b.tinta = txTinta(b); const kt = txKotakTutup(b); bg = txWarna(kt.x, kt.y, kt.w, kt.h); } catch (er) { /* pakai putih */ } finally { if (S.screen !== 'text') TX.sample = null; }
    if (b.tinta == null) b.tinta = '#000000';
    ED.cur = i; ED.edit = { i: i, k: k, bg: bg, st: { text: ada ? (t ? t.text : '') : b.text, fs: t ? t.fs : b.fs, bold: t ? t.bold : b.bold, color: t ? t.color : b.tinta } };
    edokOv(i); edokStatus(); edPasang(cx);
  }
  function edPasang(cx) {
    const e = ED.edit; if (!e) return;
    const pin = edPgIn(e.i), p = S.pages[e.i], b = p.lapisTeks[e.k], s = e.st, inp = $('#ed-input'); if (!pin) return;
    const W = pin.offsetWidth, H = pin.offsetHeight, f = s.fs * W, sx = b.sx || 1;
    if (inp.parentNode !== pin) pin.appendChild(inp);
    if (inp.value !== s.text) inp.value = s.text;
    inp.classList.remove('hidden');
    Object.assign(inp.style, { left: (b.x * W - 3) + 'px', top: (b.bl * H - TX_BASE * f - 2) + 'px', height: (f + 4) + 'px', lineHeight: (f + 4) + 'px', font: txFont(b.serif, s.bold, f), color: s.color, background: e.bg, transform: sx !== 1 ? 'scaleX(' + sx + ')' : '', width: Math.max(b.w * W / sx + 16, txLebar(s.text, b.serif, s.bold) * f + 16, 40) + 'px' });
    if (document.activeElement !== inp) inp.focus({ preventScroll: true });
    if (cx != null) {
      const rel = (cx - b.x * W) / (f * sx); let n = 0;
      while (n < s.text.length && txLebar(s.text.slice(0, n + 1), b.serif, s.bold) < rel - txLebar(s.text.charAt(n), b.serif, s.bold) / 2) n++;
      if (rel > txLebar(s.text, b.serif, s.bold)) n = s.text.length;
      try { inp.setSelectionRange(n, n); } catch (er) { /* abaikan */ }
    }
    const fm = $('#ed-fmt'), r = inp.getBoundingClientRect();
    fm.classList.remove('hidden');
    fm.style.left = Math.max(8, Math.min(window.innerWidth - fm.offsetWidth - 8, r.left)) + 'px';
    fm.style.top = Math.max(8, r.top - fm.offsetHeight - 10) + 'px';
    $('#ed-fsz').textContent = Math.round(s.fs * TX_PT);
    $('#ed-fb').setAttribute('aria-pressed', String(!!s.bold));
    $$('#ed-fmt [data-color]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.color.toLowerCase() === s.color.toLowerCase())));
  }
  function edSelesai(simpan) {
    const e = ED.edit; if (!e) return;
    ED.edit = null;
    const inp = $('#ed-input'); inp.classList.add('hidden'); $('#ed-fmt').classList.add('hidden');
    const p = S.pages[e.i], b = p && p.lapisTeks && p.lapisTeks[e.k], s = e.st;
    if (simpan && b) {
      const teks = p.teks || [];
      const lama = JSON.stringify(teks.filter(t => t.src === e.k).map(t => { const c = Object.assign({}, t); delete c.id; return c; }));
      const asli = s.text === b.text && Math.abs(s.fs - b.fs) < 1e-9 && s.bold === b.bold && s.color === b.tinta, baru = [];
      if (!asli) {
        const kt = txKotakTutup(b);
        baru.push({ type: 'cover', src: e.k, x: kt.x, y: kt.y, w: kt.w, h: kt.h, bg: e.bg || '#FFFFFF' });
        if (s.text.trim()) baru.push({ type: 'text', src: e.k, x: b.x, y: b.y, bl: b.bl, fs: s.fs, text: s.text, bold: s.bold, color: s.color, font: b.serif ? 'times' : 'helvetica', sx: b.sx || 1 });
      }
      if (JSON.stringify(baru) !== lama) {
        edSnap(e.i);
        p.teks = teks.filter(t => t.src !== e.k).concat(baru.map(t => Object.assign({ id: uid() }, t)));
        if (!p.teks.length) delete p.teks;
        edTandai();
      }
    }
    edokOv(e.i);
  }
  function edGaya(fn) { const e = ED.edit; if (!e) return; fn(e.st); edPasang(); }
  // --- tanda tangan langsung ---
  function edTtdPop(btn) {
    const list = ttdList(), pop = $('#ed-ttd-pop'), r = btn.getBoundingClientRect();
    $('#ed-ttd-list').innerHTML = (list.map(t => '<button class="tx-pop-item" data-act="edok-ttd-pick" data-id="' + esc(t.id) + '"><img src="' + t.data + '" alt="Tanda tangan tersimpan">' + (t.src === 'foto' ? '<span>Foto</span>' : '') + '</button>').join('') +
      capList().map(t => '<div class="tx-pop-item ed-cap-it" data-act="edok-ttd-pick" data-id="' + esc(t.id) + '" role="button" tabindex="0" title="Gambar tangkapan"><img src="' + t.data + '" alt="Gambar tangkapan"><span>Tangkapan</span><button class="ed-cap-x" data-act="edok-cap-hapus" data-id="' + esc(t.id) + '" title="Hapus dari daftar" aria-label="Hapus dari daftar">×</button></div>').join('')) ||   // v3.11
      '<p class="muted small">Belum ada tanda tangan tersimpan. Buat baru atau ambil dari foto.</p>';
    pop.classList.remove('hidden');
    pop.style.top = (r.bottom + 8) + 'px'; pop.style.left = Math.max(12, Math.min(window.innerWidth - pop.offsetWidth - 12, r.left)) + 'px';
  }
  function edTtdTutup() { const p = $('#ed-ttd-pop'); if (p) p.classList.add('hidden'); }
  function edTambahTtd(sig) {
    const i = ED.cur, p = S.pages[i]; if (!p || !sig) return;
    const w = 0.3, hF = w * p.w / sig.ar / p.h, pin = edPgIn(i), v = $('#ed-view');
    let y = 0.7;
    if (pin && v) { const r = pin.getBoundingClientRect(), vr = v.getBoundingClientRect(); y = ((vr.top + vr.height * 0.55) - r.top) / r.height - hF / 2; }
    let x = 0.56; y = Math.max(0, Math.min(1 - hF, y));
    for (let n = 0; n < 12 && (p.ttd || []).some(t => Math.abs(t.x - x) < 0.02 && Math.abs(t.y - y) < 0.02); n++) { x = Math.min(1 - w, x + 0.03); y = Math.min(1 - hF, y + 0.035); }
    edSnap(i);
    p.ttd = p.ttd || []; p.ttd.push({ sid: sig.id, data: sig.data, ar: sig.ar, w: w, x: x, y: y });
    ED.sigAktif = { i: i, si: p.ttd.length - 1 };
    edTandai(); edokOv(i);
  }

  // ---------- v3.11 · TANGKAP GAMBAR (logo / cap / tanda tangan) — khusus laptop ----------
  const LS_CAP = 'sd_cap', CAP_MAKS = 10;
  function capList() { const a = readJSON(LS_CAP, {}); return (S.me && a[S.me.email]) || []; }
  function capSimpan(list) {
    if (!S.me) return false;
    const a = readJSON(LS_CAP, {}); a[S.me.email] = list.slice(0, CAP_MAKS);
    try { localStorage.setItem(LS_CAP, JSON.stringify(a)); return true; } catch (e) { toast('Memori browser penuh. Hapus gambar tangkapan lama dulu.', true); return false; }
  }
  function tkTitik(e, i) {   // posisi pointer → pecahan halaman (memperhitungkan Putar Tampilan)
    const pin = edPgIn(i), r = pin.getBoundingClientRect(), W = pin.offsetWidth, H = pin.offsetHeight;
    const v = edPutarVek(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
    return { x: Math.max(0, Math.min(1, (v[0] + W / 2) / W)), y: Math.max(0, Math.min(1, (v[1] + H / 2) / H)), W: W, H: H };
  }
  function tkMulai(e, i) {
    const pin = edPgIn(i); if (!pin) return;
    const t = tkTitik(e, i), box = document.createElement('div');
    box.className = 'ed-tk-box'; pin.querySelector('.ed-ov').appendChild(box);
    ED.tk = { i: i, x0: t.x, y0: t.y, x1: t.x, y1: t.y, W: t.W, H: t.H, box: box };
    tkGambarKotak();
  }
  function tkGambarKotak() {
    const k = ED.tk, x = Math.min(k.x0, k.x1), y = Math.min(k.y0, k.y1);
    Object.assign(k.box.style, { left: x * k.W + 'px', top: y * k.H + 'px', width: Math.abs(k.x1 - k.x0) * k.W + 'px', height: Math.abs(k.y1 - k.y0) * k.H + 'px' });
  }
  function tkGerak(e) { const k = ED.tk, t = tkTitik(e, k.i); k.x1 = t.x; k.y1 = t.y; tkGambarKotak(); }
  function tkLepas() {
    const k = ED.tk; ED.tk = null; if (!k) return;
    const x = Math.min(k.x0, k.x1), y = Math.min(k.y0, k.y1), w = Math.abs(k.x1 - k.x0), h = Math.abs(k.y1 - k.y0);
    if (w * k.W < 8 || h * k.H < 8) {   // klik: ambil gambar yang sedang disorot
      k.box.remove();
      const hv = ED.tkHov; if (hv && hv.i === k.i) { tkHovHapus(); tkAmbil(k.i, hv.r.x, hv.r.y, hv.r.w, hv.r.h, null); }
      return;
    }
    tkHovHapus(); tkAmbil(k.i, x, y, w, h, k.box);
  }
  // deteksi gambar (logo/cap/foto) di PDF asli lewat daftar perintah pdf.js
  ED.gbr = new Map(); ED.gbrSiap = new Map(); ED.tkHov = null;
  function tkDeteksi(p) {
    if (!p.pdfHal || !p.pdfHal.pdf) return Promise.resolve([]);
    if (ED.gbr.has(p.id)) return ED.gbr.get(p.id);
    const pr = (async () => {
      try {
        const page = await p.pdfHal.pdf.getPage(p.pdfHal.n), vp = page.getViewport({ scale: 1 }), ops = await page.getOperatorList(), O = window.pdfjsLib.OPS;
        const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
        const GBR = [O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintImageXObjectRepeat, O.paintJpegXObject].filter(v => v != null);
        let m = [1, 0, 0, 1, 0, 0]; const st = [], out = [];
        for (let k = 0; k < ops.fnArray.length; k++) {
          const f = ops.fnArray[k], a = ops.argsArray[k];
          if (f === O.save) st.push(m); else if (f === O.restore) m = st.pop() || [1, 0, 0, 1, 0, 0];
          else if (f === O.transform) m = mul(m, a);
          else if (f === O.paintFormXObjectBegin) { st.push(m); if (a && a[0]) m = mul(m, a[0]); }
          else if (f === O.paintFormXObjectEnd) m = st.pop() || m;
          else if (GBR.indexOf(f) >= 0) {
            const q = [[0, 0], [1, 0], [0, 1], [1, 1]].map(c => vp.convertToViewportPoint(m[0] * c[0] + m[2] * c[1] + m[4], m[1] * c[0] + m[3] * c[1] + m[5]));
            const xs = q.map(c => c[0] / vp.width), ys = q.map(c => c[1] / vp.height);
            const x0 = Math.max(0, Math.min.apply(null, xs)), x1 = Math.min(1, Math.max.apply(null, xs)), y0 = Math.max(0, Math.min.apply(null, ys)), y1 = Math.min(1, Math.max.apply(null, ys));
            const ar = (x1 - x0) * (y1 - y0);
            if (x1 > x0 && y1 > y0 && ar > 0.0003 && ar < 0.6) out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
          }
        }
        return out;
      } catch (e) { return []; }
    })();
    ED.gbr.set(p.id, pr); pr.then(l => ED.gbrSiap.set(p.id, l));
    return pr;
  }
  function tkTertutup(p, r) {   // area sudah dibersihkan (gambar sudah dipindah/dihapus)?
    return (p.teks || []).some(t => t.type === 'cover' && t.x <= r.x + 0.002 && t.y <= r.y + 0.002 && t.x + t.w >= r.x + r.w - 0.002 && t.y + t.h >= r.y + r.h - 0.002);
  }
  function tkHovHapus() { const h = $('#ed-pages .ed-tk-hov'); if (h) h.remove(); ED.tkHov = null; }
  function tkHover(e) {
    const pg = e.target.closest && e.target.closest('.ed-pg');
    if (!pg || e.target.closest('.ed-sgb')) { if (ED.tkHov) tkHovHapus(); return; }
    const i = +pg.dataset.i, p = S.pages[i]; if (!p) return;
    const list = ED.gbrSiap.get(p.id); if (!list) { tkDeteksi(p); return; }
    const t = tkTitik(e, i);
    let best = null; list.forEach(r => { if (t.x >= r.x && t.x <= r.x + r.w && t.y >= r.y && t.y <= r.y + r.h && !tkTertutup(p, r) && (!best || r.w * r.h < best.w * best.h)) best = r; });
    if (!best) { if (ED.tkHov) tkHovHapus(); return; }
    if (ED.tkHov && ED.tkHov.i === i && ED.tkHov.r === best && $('#ed-pages .ed-tk-hov')) return;
    tkHovHapus();
    const pin = edPgIn(i), el = document.createElement('div'); el.className = 'ed-tk-hov';
    Object.assign(el.style, { left: best.x * pin.offsetWidth + 'px', top: best.y * pin.offsetHeight + 'px', width: best.w * pin.offsetWidth + 'px', height: best.h * pin.offsetHeight + 'px' });
    el.innerHTML = '<span>Klik untuk memilih</span>'; pin.querySelector('.ed-ov').appendChild(el);
    ED.tkHov = { i: i, r: best };
  }
  async function tkAmbil(i, x, y, w, h, box) {
    const p = S.pages[i]; if (!p) return;
    busy('Menangkap gambar…');
    try {
      let full = null, vek = false;
      if (p.pdfHal && p.pdfHal.pdf) {   // PDF asli: ambil langsung dari vektor → tajam
        try {
          rapikanPdfHidup();
          const page = await p.pdfHal.pdf.getPage(p.pdfHal.n), base = page.getViewport({ scale: 1 });
          let s = Math.max(2, 1100 / Math.max(w * base.width, h * base.height));
          s = Math.min(s, Math.sqrt(30e6 / (base.width * base.height)));
          const vp = page.getViewport({ scale: s }); full = newCanvas(vp.width, vp.height);
          const fx = full.getContext('2d'); fx.fillStyle = '#FFFFFF'; fx.fillRect(0, 0, full.width, full.height);
          await page.render({ canvasContext: fx, viewport: vp }).promise; vek = true;
        } catch (e) { full = null; }
      }
      if (!full) full = await blobToCanvas(p.fullBlob);
      const fx = full.getContext('2d');   // tutupan yang sudah ada ikut digambar supaya tidak menangkap ulang yang sudah dihapus
      (p.teks || []).forEach(t => { if (t.type === 'cover') { fx.fillStyle = t.bg || '#FFFFFF'; fx.fillRect(t.x * full.width, t.y * full.height, t.w * full.width, t.h * full.height); } });
      let c = tkPotong(full, x, y, w, h); if (full.width) full.width = full.height = 0;
      const bg = vek ? '#FFFFFF' : tkWarnaTepi(c);
      if (Math.max(c.width, c.height) > 1100) c = downscale(c, 1100);
      tkTransparan(c);
      edSnap(i);
      const m = 0.0025, cx = Math.max(0, x - m), cy = Math.max(0, y - m);   // sedikit lebih lebar agar tepi gambar asal tidak membekas
      p.teks = p.teks || []; p.teks.push({ id: uid(), type: 'cover', tk: 1, x: cx, y: cy, w: Math.min(1, x + w + m) - cx, h: Math.min(1, y + h + m) - cy, bg: bg });
      p.ttd = p.ttd || []; p.ttd.push({ sid: 'tk_' + uid(), tk: 1, data: c.toDataURL('image/png'), ar: (w * p.w) / (h * p.h), w: w, x: x, y: y });
      ED.sigAktif = { i: i, si: p.ttd.length - 1 };
      edTandai(); edokOv(i);
      toast('Gambar terpilih: geser untuk memindahkan, tarik sudut untuk mengubah ukuran.');
    } catch (e) { toast('Gagal menangkap gambar.', true); }
    finally { idle(); if (box) box.remove(); }
  }
  function tkPotong(src, x, y, w, h) {
    const sx = Math.round(x * src.width), sy = Math.round(y * src.height), sw = Math.max(1, Math.round(w * src.width)), sh = Math.max(1, Math.round(h * src.height));
    const c = newCanvas(sw, sh); c.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh); return c;
  }
  function tkWarnaTepi(c) {   // warna kertas di sekitar gambar (untuk menutup tempat asal pada hasil scan)
    const x = c.getContext('2d'), d = x.getImageData(0, 0, c.width, c.height).data, W = c.width, Hh = c.height;
    let r = 0, g = 0, b = 0, n = 0;
    const amb = (px, py) => { const k = (py * W + px) * 4; if (Math.min(d[k], d[k + 1], d[k + 2]) >= 190) { r += d[k]; g += d[k + 1]; b += d[k + 2]; n++; } };
    for (let px = 0; px < W; px += 2) { amb(px, 0); amb(px, Hh - 1); }
    for (let py = 0; py < Hh; py += 2) { amb(0, py); amb(W - 1, py); }
    if (!n) return '#FFFFFF';
    const hx = v => ('0' + Math.round(v / n).toString(16)).slice(-2); return '#' + hx(r) + hx(g) + hx(b);
  }
  function tkTransparan(c) {   // latar putih/kertas → transparan, warna gambar tetap
    const x = c.getContext('2d'), d = x.getImageData(0, 0, c.width, c.height), a = d.data;
    for (let n = 0; n < a.length; n += 4) {
      const mn = Math.min(a[n], a[n + 1], a[n + 2]), al = mn >= 232 ? 0 : mn <= 180 ? 255 : Math.round((232 - mn) / 52 * 255);
      if (al > 0 && al < 255) { const f = 255 / al; for (let q = 0; q < 3; q++) a[n + q] = Math.max(0, Math.min(255, Math.round(255 - (255 - a[n + q]) * f))); }
      a[n + 3] = al;
    }
    x.putImageData(d, 0, 0);
  }
  function tkBarHtml(i, si) {
    const b = (act, ikon, t, kls) => '<button class="' + (kls || '') + '" data-act="' + act + '" data-i="' + i + '" data-si="' + si + '"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ikon + '</svg>' + t + '</button>';
    return '<span class="ed-sud" data-sud="tl"></span><span class="ed-sud" data-sud="tr"></span><span class="ed-sud" data-sud="bl"></span><div class="ed-tkbar">' +
      b('tk-hapus', '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>', 'Hapus', 'del') +
      b('tk-simpan', '<path d="M3 21c3-1 5-3 7-6l7-7a2 2 0 0 0-3-3l-7 7c-3 2-5 4-6 7z"/>', 'Simpan ke daftar') +
      b('tk-salin', '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>', 'Salin') +
      b('tk-unduh', '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>', 'Unduh') + '</div>';
  }
  function tkObj(el) { const p = S.pages[+el.dataset.i]; return p && p.ttd && p.ttd[+el.dataset.si]; }
  async function tkRapat(data) {   // buang tepi kosong (transparan) untuk disimpan/disalin
    const im = await new Promise((ok, no) => { const m = new Image(); m.onload = () => ok(m); m.onerror = no; m.src = data; });
    const c = newCanvas(im.naturalWidth, im.naturalHeight), x = c.getContext('2d'); x.drawImage(im, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data; let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
    for (let j = 0, n = 3; j < c.height; j++) for (let k = 0; k < c.width; k++, n += 4) if (d[n] > 8) { if (k < x0) x0 = k; if (k > x1) x1 = k; if (j < y0) y0 = j; if (j > y1) y1 = j; }
    if (x1 < x0) return c;
    const pd = 4; x0 = Math.max(0, x0 - pd); y0 = Math.max(0, y0 - pd); x1 = Math.min(c.width - 1, x1 + pd); y1 = Math.min(c.height - 1, y1 + pd);
    return tkPotong(c, x0 / c.width, y0 / c.height, (x1 - x0 + 1) / c.width, (y1 - y0 + 1) / c.height);
  }
  Object.assign(ACT, {
    'tk-hapus': el => ACT['edok-ttd-del'](el),
    'tk-simpan': async el => {
      const t = tkObj(el); if (!t) return;
      const list = capList();
      if (list.length >= CAP_MAKS) { toast('Daftar tangkapan penuh (maks ' + CAP_MAKS + '). Hapus yang lama di menu Tanda Tangan.', true); return; }
      const c = await tkRapat(t.data);
      list.unshift({ id: 'cap_' + Date.now().toString(36), data: c.toDataURL('image/png'), ar: c.width / c.height, src: 'tangkap' });
      if (capSimpan(list)) toast('Tersimpan. Pakai lagi lewat menu Tanda Tangan.');
    },
    'tk-salin': async el => {
      const t = tkObj(el); if (!t) return;
      try { const b = await canvasToBlob(await tkRapat(t.data), 'image/png'); await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]); toast('Gambar disalin. Tempel dengan Ctrl+V.'); }
      catch (e) { toast('Browser tidak mengizinkan menyalin gambar. Pakai Unduh.', true); }
    },
    'tk-unduh': async el => { const t = tkObj(el); if (!t) return; const b = await canvasToBlob(await tkRapat(t.data), 'image/png'); downloadBlob(b, 'Tangkapan_' + new Date().toISOString().slice(0, 10) + '.png'); },
    'edok-cap-hapus': el => {
      if (!confirm('Hapus gambar ini dari daftar?')) return;
      capSimpan(capList().filter(t => t.id !== el.dataset.id));
      const b = document.querySelector('#ed-ribbon .ed-grp:not(.hidden) [data-act="edok-ttd-menu"]') || document.querySelector('[data-act="edok-ttd-menu"]'); if (b) edTtdPop(b);
    }
  });
  document.addEventListener('keydown', e => {
    if (S.screen !== 'edoc' || e.key !== 'Escape' || e.target.id === 'ed-input') return;
    if (ED.alat === 'tangkap') { e.preventDefault(); tkHovHapus(); ED.alat = 'pilih'; edokRender(); }
  });
  // v3.10d · SIMPAN KE LAPTOP — menimpa file PDF yang dibuka dari laptop (File System Access API, Chrome/Edge)
  async function edokSimpanLaptop(laluTutup) {
    if (!S.pages.length) return false;
    if (ED.edit) edSelesai(true);
    let h = ED.handle, timpa = !!h;
    try {
      if (h) {
        let izin = h.queryPermission ? await h.queryPermission({ mode: 'readwrite' }) : 'granted';
        if (izin !== 'granted' && h.requestPermission) izin = await h.requestPermission({ mode: 'readwrite' });
        if (izin !== 'granted') { h = null; timpa = false; }
      }
      if (!h) {
        if (!window.showSaveFilePicker) {   // peramban tanpa dukungan: unduh biasa
          const b0 = await buildPdf(); idle(); downloadBlob(b0, currentFileName()); ED.ubah = false; edokStatus();
          toast('PDF diunduh ke folder Unduhan.'); if (laluTutup) edokTutupSesudahSimpan(); return true;
        }
        h = await window.showSaveFilePicker({ suggestedName: currentFileName(), types: [{ description: 'Dokumen PDF', accept: { 'application/pdf': ['.pdf'] } }] });
        ED.handle = h;
      }
      const blob = await buildPdf();
      busy('Menyimpan ke laptop…');
      const w = await h.createWritable(); await w.write(blob); await w.close();
      idle();
      ED.ubah = false; edokStatus();
      toast(timpa ? 'Tersimpan ke laptop — file lama ditimpa (' + h.name + ')' : 'Tersimpan ke laptop: ' + h.name);
      if (laluTutup) edokTutupSesudahSimpan();
      return true;
    } catch (e) {
      idle();
      if (e && e.name === 'AbortError') return false;
      toast('Gagal menyimpan ke laptop: ' + (e && e.message || e), true);
      return false;
    }
  }
  function edokTutupSesudahSimpan() { closeSheet(); bersihkanDraf(); ED.ubah = false; ED.undo = []; ED.handle = null; S.edok = false; goHome(); }
  document.addEventListener('click', e => {
    if (S.screen !== 'edoc' || !window.showOpenFilePicker || !e.target.closest) return;
    const lb = e.target.closest('label'); if (!lb || !lb.querySelector('input[data-change="edok-buka"]')) return;
    e.preventDefault(); e.stopPropagation();
    window.showOpenFilePicker({ types: [{ description: 'Dokumen PDF', accept: { 'application/pdf': ['.pdf'] } }], multiple: false })
      .then(async hs => { const hd = hs && hs[0]; if (!hd) return; const f = await hd.getFile(); closeSheet(); edokImpor([f], false, hd); })
      .catch(er => { if (!er || er.name !== 'AbortError') toast('Tidak bisa membuka file: ' + (er && er.message || er), true); });
  }, true);
  function edokBerubah() { return S.pages.length > 0 && ED.ubah; }
  function edokTutupDok() {
    if (ED.edit) edSelesai(true);
    if (!S.pages.length) { S.edok = false; goHome(); return; }
    if (!edokBerubah()) { bersihkanDraf(); ED.ubah = false; ED.undo = []; S.edok = false; goHome(); return; }
    openSheet('Simpan perubahan?', '<p class="muted">Dokumen <b>' + esc(currentFileName()) + '</b> sudah diedit tetapi belum disimpan. Simpan sebelum menutup?</p>' +
      '<div class="ed-tutup-btns"><button class="btn btn-primary" data-act="edok-simpan">Simpan ke Drive</button><button class="btn ed-btn-lap" data-act="edok-laptop-tutup">Simpan ke Laptop' + (ED.handle ? ' (timpa file lama)' : '') + '</button><button class="btn ed-btn-buang" data-act="edok-tutup-buang">Tutup tanpa menyimpan</button><button class="btn btn-ghost" data-act="sheet-close">Batal</button></div>' +
      (ED.handle ? '<p class="muted small ed-file-lama">File lama di laptop: <b>' + esc(ED.handle.name) + '</b></p>' : ''));
  }
  Object.assign(ACT, {
    'edok-ttd-menu': el => { if (ED.edit) edSelesai(true); if (!S.pages.length) return; if ($('#ed-ttd-pop').classList.contains('hidden')) edTtdPop(el); else edTtdTutup(); },
    'edok-ttd-pick': el => { const sig = ttdList().find(t => t.id === el.dataset.id) || capList().find(t => t.id === el.dataset.id); edTtdTutup(); if (sig) edTambahTtd(sig); },
    'edok-ttd-baru': () => { edTtdTutup(); SIG.dariEdok = true; S.signPage = ED.cur; SIG.active = -1; openSignPad('add'); },
    'edok-ttd-del': el => { const p = S.pages[+el.dataset.i]; if (!p || !p.ttd) return; edSnap(+el.dataset.i); p.ttd.splice(+el.dataset.si, 1); if (!p.ttd.length) delete p.ttd; ED.sigAktif = null; edTandai(); edokOv(+el.dataset.i); },
    'edok-undo': () => {
      if (ED.edit) edSelesai(false);
      const u = ED.undo.pop(); if (!u) return;
      const i = S.pages.findIndex(p => p.id === u.id); if (i < 0) { edokStatus(); return; }
      const p = S.pages[i], t = JSON.parse(u.teks), g = JSON.parse(u.ttd);
      if (t) p.teks = t; else delete p.teks; if (g) p.ttd = g; else delete p.ttd;
      ED.sigAktif = null; S.lastPdf = null; ED.ubah = true; edokOv(i); edokStatus();
    },
    'edok-fsize': el => edGaya(s => { s.fs = Math.max(4, Math.min(120, Math.round(s.fs * TX_PT) + (+el.dataset.d))) / TX_PT; }),
    'edok-fbold': () => edGaya(s => { s.bold = !s.bold; }),
    'edok-fcolor': el => edGaya(s => { s.color = el.dataset.color; }),
    'edok-tutup-btn': () => edokTutupDok(),
    'edok-laptop': () => { closeSheet(); edokSimpanLaptop(false); },
    'edok-laptop-tutup': () => edokSimpanLaptop(true),
    'edok-tutup-buang': () => { closeSheet(); bersihkanDraf(); ED.ubah = false; ED.undo = []; ED.handle = null; S.edok = false; goHome(); }
  });
  document.addEventListener('input', e => {
    if (e.target.id !== 'ed-input' || !ED.edit) return;
    const st = ED.edit.st, p = S.pages[ED.edit.i], b = p.lapisTeks[ED.edit.k], pin = edPgIn(ED.edit.i);
    st.text = e.target.value;
    if (pin) e.target.style.width = Math.max(b.w * pin.offsetWidth / (b.sx || 1) + 16, txLebar(st.text, b.serif, st.bold) * st.fs * pin.offsetWidth + 16, 40) + 'px';
  });
  document.addEventListener('keydown', e => {
    if (S.screen !== 'edoc') return;
    if (e.target.id === 'ed-input') {
      if (e.key === 'Enter') { e.preventDefault(); edSelesai(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); edSelesai(false); }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !/INPUT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); ACT['edok-undo'](); }
    if ((e.key === 'Delete' || e.key === 'Backspace') && ED.sigAktif && !/INPUT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); const a = ED.sigAktif; ACT['edok-ttd-del']({ dataset: { i: a.i, si: a.si } }); }
  });
  document.addEventListener('focusout', e => { if (e.target.id === 'ed-input' && ED.edit && S.screen === 'edoc') edSelesai(true); });
  document.addEventListener('mousedown', e => {
    if (S.screen !== 'edoc' || !e.target.closest) return;
    if (e.target.closest('#ed-fmt') || (ED.edit && e.target.closest('#ed-view') && e.target.id !== 'ed-input')) e.preventDefault();
  });
  document.addEventListener('click', e => {
    if (S.screen !== 'edoc' || !e.target.closest) return;
    if (e.target.closest('#ed-ttd-foto')) { SIG.dariEdok = true; SCAN.home = false; S.signPage = ED.cur; SIG.active = -1; setTimeout(edTtdTutup, 0); return; }
    if (!e.target.closest('#ed-ttd-pop') && !e.target.closest('[data-act="edok-ttd-menu"]')) edTtdTutup();
  }, true);
  function edokMenu() { const m = $('#mi-edok'); if (m) m.classList.toggle('hidden', !isLaptop()); }   // menu hanya di laptop
  edokMenu();
  window.addEventListener('resize', () => { edokMenu(); if (S.screen === 'edoc' && !isLaptop()) { S.edok = false; goHome(); } });

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (el && ACT[el.dataset.act] && !el.disabled) { e.preventDefault(); ACT[el.dataset.act](el, e); return; }
    const m = e.target.closest('.mode-tabs [data-mode]'); if (m) { if (m.dataset.mode !== S.mode) S.ktpSide = 'depan'; setMode(m.dataset.mode); return; }
    const p = e.target.closest('#seg-paper [data-paper]'); if (p) { S.paper = p.dataset.paper; setSeg('#seg-paper', 'paper', S.paper); S.lastPdf = null; savePref(); return; }
    const q = e.target.closest('#seg-quality [data-quality]'); if (q) { S.quality = q.dataset.quality; setSeg('#seg-quality', 'quality', S.quality); S.lastPdf = null; savePref(); return; }
    const f = e.target.closest('#user-chips [data-filter]'); if (f) { S.userFilter = f.dataset.filter; renderUsers(); }
  });
  document.addEventListener('change', e => {
    if (e.target.dataset.change === 'gallery') { const files = e.target.files; handleGallery(files).finally(() => { e.target.value = ''; }); }
    if (e.target.dataset.change === 'import-pdf') { const f = e.target.files && e.target.files[0]; importPdf(f).finally(() => { e.target.value = ''; }); }
  });
  document.addEventListener('input', e => {
    const k = e.target.dataset.input;
    if (k === 'doc-search') { S.docQuery = e.target.value; renderDocs(); }
    if (k === 'brightness' && S.cur) { S.cur.brightness = +e.target.value; renderFilterPreview(); }
    if (k === 'sign-width') SIG.width = +e.target.value;
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.id === 'rename-input') ACT['doc-rename-save']();
    if (e.key === 'Escape' && !$('#sheet').classList.contains('hidden')) closeSheet();
    else if (e.key === 'Escape' && S.screen === 'preview' && document.body.classList.contains('pv-popup')) ACT['pv-back']();   // v3.10e
  });
  window.addEventListener('resize', () => { if (S.screen === 'crop') layoutCrop(); });

  // ============================================================
  // PASANG APLIKASI (PWA)
  // ============================================================
  let installPrompt = null;
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function showInstall(on) { $$('.js-install').forEach(el => el.classList.toggle('hidden', !on || isStandalone())); }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
  }
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; showInstall(true); });
  window.addEventListener('appinstalled', () => { installPrompt = null; showInstall(false); toast('Aplikasi terpasang di layar utama.'); });
  if (isIOS() && !isStandalone()) showInstall(true);

  ACT['install-app'] = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      const r = await installPrompt.userChoice.catch(() => null);
      installPrompt = null;
      if (r && r.outcome === 'accepted') showInstall(false);
      return;
    }
    if (isIOS()) {
      openSheet('Pasang di iPhone / iPad',
        '<ol class="ios-steps"><li>Buka halaman ini di <b>Safari</b>.</li><li>Ketuk tombol <b>Bagikan</b> (kotak dengan panah ke atas).</li><li>Pilih <b>Tambah ke Layar Utama</b>, lalu <b>Tambah</b>.</li></ol>' +
        '<button class="btn btn-primary btn-block" data-act="sheet-close">Mengerti</button>');
      return;
    }
    openSheet('Pasang aplikasi',
      '<ol class="ios-steps"><li>Buka menu browser <b>⋮</b> (kanan atas).</li><li>Pilih <b>Instal aplikasi</b> atau <b>Tambahkan ke layar utama</b>.</li></ol>' +
      '<button class="btn btn-primary btn-block" data-act="sheet-close">Mengerti</button>');
  };


  // ============================================================
  // v3.20 · MODE OFFLINE — tanda Offline, antrean simpan ke Drive, salinan PDF di perangkat
  // ============================================================
  const IDB = { db: null };
  function idbBuka() {
    if (IDB.db) return Promise.resolve(IDB.db);
    return new Promise((res, rej) => {
      if (!window.indexedDB) { rej(new Error('Penyimpanan perangkat tidak tersedia.')); return; }
      const r = indexedDB.open('sd_offline', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('antre')) db.createObjectStore('antre', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('pdf')) db.createObjectStore('pdf', { keyPath: 'id' });
      };
      r.onsuccess = () => { IDB.db = r.result; res(IDB.db); };
      r.onerror = () => rej(r.error || new Error('Penyimpanan perangkat gagal dibuka.'));
    });
  }
  function idbJalan(store, mode, fn) {
    return idbBuka().then(db => new Promise((res, rej) => {
      const tx = db.transaction(store, mode), q = fn(tx.objectStore(store)); let out;
      if (q) q.onsuccess = () => { out = q.result; };
      tx.oncomplete = () => res(out);
      tx.onerror = tx.onabort = () => rej(tx.error || new Error('Penyimpanan perangkat penuh atau gagal.'));
    }));
  }
  const idbPut = (s, v) => idbJalan(s, 'readwrite', st => st.put(v));
  const idbGet = (s, k) => idbJalan(s, 'readonly', st => st.get(k));
  const idbDel = (s, k) => idbJalan(s, 'readwrite', st => st.delete(k));
  const idbAll = s => idbJalan(s, 'readonly', st => st.getAll());

  // --- salinan PDF di perangkat (dokumen yang pernah dibuka/disimpan bisa dibuka lagi saat offline) ---
  function simpanPdfPerangkat(id, blob) {
    if (!id || !blob || blob.size > 25 * 1024 * 1024) return;
    idbPut('pdf', { id: id, blob: blob, t: Date.now() }).then(() => idbAll('pdf')).then(all => {
      all.sort((a, b) => b.t - a.t);
      let total = 0;
      all.forEach((x, i) => { total += (x.blob && x.blob.size) || 0; if (i >= 30 || total > 150 * 1024 * 1024) idbDel('pdf', x.id).catch(() => {}); });
    }).catch(() => {});
  }
  async function pdfPerangkat(id) {
    try { const x = await idbGet('pdf', id); return x && x.blob ? x.blob : null; } catch (e) { return null; }
  }

  // --- antrean "Menunggu dikirim ke Drive" ---
  const ANTRE = { n: 0, kirim: false };
  function jaringanPutus(e) { return navigator.onLine === false || /terhubung|terputus|offline|Failed to fetch|NetworkError|Load failed/i.test(String((e && e.message) || e)); }
  async function masukAntre(blob, info) {
    const item = Object.assign({ id: 'q' + Date.now() + Math.random().toString(36).slice(2, 7), blob: blob, email: S.me ? S.me.email : '', t: Date.now(), ukuranKb: Math.round(blob.size / 1024) }, info);
    await idbPut('antre', item);
    await segarkanAntre();
    return item;
  }
  async function daftarAntre() {
    try {
      const em = S.me ? S.me.email : '';
      return ((await idbAll('antre')) || []).filter(x => !em || !x.email || x.email === em).sort((a, b) => a.t - b.t);
    } catch (e) { return []; }
  }
  async function segarkanAntre() { const l = await daftarAntre(); ANTRE.n = l.length; tampilAntre(); return l; }
  function tampilAntre() {
    const el = $('#antre-pill'); if (!el) return;
    el.classList.toggle('hidden', !(ANTRE.n > 0 && S.screen === 'home'));
    $('#antre-teks').textContent = ANTRE.n + ' PDF menunggu dikirim ke Drive';
    const b = $('#antre-kirim');
    b.disabled = navigator.onLine === false || ANTRE.kirim;
    b.textContent = ANTRE.kirim ? 'Mengirim…' : navigator.onLine === false ? 'Offline' : 'Kirim';
  }
  /** Simpan PDF di perangkat & masukkan antrean (dipakai saat offline atau koneksi putus saat unggah). */
  async function simpanOffline(blobSiap) {
    let blob = blobSiap;
    if (!blob) {
      try { blob = await buildPdf(); }
      catch (e) { idle(); toast('Gagal menyusun PDF: ' + e.message, true); return; }
    }
    if (blob.size > S.maksUploadMb * 1024 * 1024) { idle(); toast('PDF ' + fmtSize(blob.size / 1024) + ' melebihi batas ' + S.maksUploadMb + ' MB. Pilih kualitas Standar.', true); return; }
    const nama = currentFileName(), folderNama = S.saveFolder || 'Lainnya', halaman = S.pages.length;
    try { await masukAntre(blob, { nama: nama, folder: folderNama, halaman: halaman, ocr: !!(blobSiap && S.ocr), kertas: S.paper }); }
    catch (e) { idle(); S.lastPdf = blob; toast('Tidak bisa menyimpan di perangkat (' + e.message + '). Tekan tombol bagikan untuk mengunduh PDF.', true); return; }
    idle();
    try { localStorage.setItem(LS_LASTFOLDER, folderNama); } catch (e) { /* abaikan */ }
    S.pages = []; S.lastPdf = null; S.queue = []; S.saveFolder = null;
    $('#file-name').value = '';
    goHome(); renderDocs();
    toast(navigator.onLine === false ? 'Offline — PDF disimpan di perangkat, masuk antrean Drive ✓' : 'Koneksi terputus — PDF disimpan di perangkat, masuk antrean Drive ✓');
  }
  /** Kirim semua PDF di antrean ke Drive. dariKlik: boleh membuka jendela izin Google. */
  async function kirimAntre(dariKlik) {
    if (ANTRE.kirim) return;
    if (navigator.onLine === false) { toast('Masih offline. Antrean bisa dikirim setelah internet tersambung.', true); return; }
    const list = await daftarAntre();
    if (!list.length) { ANTRE.n = 0; tampilAntre(); return; }
    if (!driveTokenValid()) {
      if (!dariKlik) { tampilAntre(); return; }
      if (!driveInfo()) { S.afterDrive = () => kirimAntre(true); openDriveIntro(); return; }
      try { await driveRequestToken(); } catch (e) { toast(e.message, true); return; }
    }
    ANTRE.kirim = true; tampilAntre();
    let ok = 0;
    try {
      for (let i = 0; i < list.length; i++) {
        const q = list[i], lbl = 'Mengirim ' + (i + 1) + ' dari ' + list.length + ' ke Google Drive Anda…';
        busy(lbl, 0);
        const folder = await driveSubfolder(q.folder || 'Lainnya');
        const f = await driveUpload(q.blob, q.nama, folder, p => busy(lbl, Math.round(p * 100)));
        await idbDel('antre', q.id);
        ok++;
        simpanCache(f.id, q.blob);
        const r = await api('doc.register', { driveId: f.id, nama: f.name || q.nama, halaman: q.halaman, ocr: !!q.ocr, kertas: q.kertas || 'A4', ukuranKb: q.ukuranKb, folder: q.folder || 'Lainnya' });
        if (r && r.success) S.docs.unshift(r.data);
        else toast(q.nama + ' sudah di Google Drive Anda, tapi belum tercatat di riwayat.', true);
      }
      idle(); toast(ok + ' PDF terkirim ke Google Drive Anda ✓');
    } catch (e) {
      idle(); toast('Pengiriman berhenti: ' + e.message + (ok ? ' (' + ok + ' sudah terkirim)' : ''), true);
    }
    ANTRE.kirim = false;
    renderDocs(); segarkanAntre();
  }
  async function bukaAntre() {
    const l = await segarkanAntre();
    if (!l.length) { toast('Tidak ada PDF yang menunggu.'); return; }
    const on = navigator.onLine !== false;
    openSheet('Menunggu dikirim ke Drive',
      '<p class="muted small">PDF ini tersimpan aman di perangkat. ' + (on ? 'Ketuk <b>Kirim semua</b> untuk mengunggah ke Google Drive Anda.' : 'Bisa dikirim setelah internet tersambung.') + '</p>' +
      '<div class="antre-list">' + l.map(q =>
        '<div class="antre-row"><span class="antre-ic">' + icCloud(18) + '</span>' +
        '<span class="antre-info"><b>' + esc(q.nama) + '</b><span>' + esc(q.folder || 'Lainnya') + ' · ' + (q.halaman || 1) + ' hlm · ' + fmtSize(q.ukuranKb) + ' · ' + esc(fmtDate(new Date(q.t).toISOString())) + '</span></span>' +
        '<button class="icon-btn" data-act="antre-unduh" data-id="' + q.id + '" aria-label="Unduh PDF">' + IC.down + '</button>' +
        '<button class="icon-btn antre-hapus" data-act="antre-hapus" data-id="' + q.id + '" aria-label="Hapus dari antrean">' + IC.trash + '</button></div>').join('') + '</div>' +
      '<button class="btn btn-primary btn-block" data-act="antre-kirim-semua"' + (on ? '' : ' disabled') + '>' + icCloud(20) + (on ? ' Kirim semua sekarang' : ' Menunggu internet') + '</button>');
  }
  Object.assign(ACT, {
    'antre-buka': () => bukaAntre(),
    'antre-kirim': () => kirimAntre(true),
    'antre-kirim-semua': () => { closeSheet(); kirimAntre(true); },
    'antre-unduh': async el => { const q = await idbGet('antre', el.dataset.id).catch(() => null); if (q && q.blob) shareBlob(q.blob, q.nama); },
    'antre-hapus': async el => {
      if (el.dataset.yakin !== '1') { el.dataset.yakin = '1'; el.classList.add('yakin'); toast('Ketuk sekali lagi untuk menghapus PDF ini dari perangkat.'); return; }
      await idbDel('antre', el.dataset.id).catch(() => {});
      const l = await segarkanAntre();
      if (l.length) bukaAntre(); else closeSheet();
      toast('Dihapus dari antrean.');
    }
  });

  // --- tanda Offline + kembali online ---
  function tampilNet() { const p = $('#net-pill'); if (p) p.classList.toggle('hidden', !(navigator.onLine === false && S.screen === 'home')); }
  function siapkanOffline() {
    if (navigator.onLine === false || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(r => { if (r.active) r.active.postMessage({ t: 'siapkan', hemat: !!(navigator.connection && navigator.connection.saveData) }); }).catch(() => {});
  }
  window.addEventListener('offline', () => { tampilNet(); tampilAntre(); toast('Anda offline — scan & simpan tetap bisa, PDF masuk antrean Drive.'); });
  window.addEventListener('online', () => {
    tampilNet(); tampilAntre();
    if (S.screen === 'login') { loginError(''); initGoogle(); }
    if (S.token && S.me) refreshBoot();
    segarkanAntre().then(l => {
      if (!l.length) { toast('Kembali online ✓'); return; }
      if (driveTokenValid()) kirimAntre(false);
      else toast('Kembali online — ' + l.length + ' PDF menunggu, ketuk Kirim.');
    });
    siapkanOffline();
  });
  tampilNet();
  segarkanAntre();
  window.addEventListener('load', () => setTimeout(siapkanOffline, 4000));

  bindCropHandles();
  boot();

  // untuk pengujian
  window.__SD = { applyFilter: applyFilter, warpJS: warpJS, homography: homography, orderPts: orderPts, backgroundMap: backgroundMap };
})();
