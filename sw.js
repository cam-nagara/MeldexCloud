// Meldex Service Worker — online-first PWA shell.
// 通常リソースは常にネットワーク優先。?v=<hash> 付き静的アセットだけ
// fingerprint 済みとして immutable cache に保存する。
const MELDEX_FINGERPRINT_CACHE = 'meldex-fingerprinted-v1';
const MELDEX_FINGERPRINT_MAX_ENTRIES = 256;
const MELDEX_UNIFIED_APP_CACHE = 'meldex-unified-app-shell-v2';
const MELDEX_OFFLINE_META_CACHE = 'meldex-offline-shell-meta-v1';
const MELDEX_OFFLINE_CACHE_PREFIX = 'meldex-offline-shell-content-';
const MELDEX_OFFLINE_META_URL = new URL('./__meldex_offline_state__', self.registration.scope).href;
const MELDEX_OFFLINE_MANIFEST_URL = new URL('./offline-shell-manifest.json', self.registration.scope).href;
let activeOfflineCacheName = '';
let activeOfflineVersion = '';
const MELDEX_STANDALONE_ROUTES = Object.freeze([
  './apps/viewer/',
  './apps/quick-memo/',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(Promise.all([
    self.skipWaiting(),
    caches.open(MELDEX_UNIFIED_APP_CACHE)
      .then((cache) => cache.addAll(MELDEX_STANDALONE_ROUTES.map(
        (path) => new Request(new URL(path, self.registration.scope).href, { cache: 'reload' })
      )))
      .catch((error) => console.warn('Meldex SW: unified app shell cache failed', error)),
  ]));
});

async function deleteOldFingerprintCaches() {
  try {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('meldex-fingerprinted-') && key !== MELDEX_FINGERPRINT_CACHE)
      .map((key) => caches.delete(key)));
  } catch (e) {
    console.warn('Meldex SW: old cache cleanup failed', e);
  }
}

async function deleteOldUnifiedAppCaches() {
  try {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('meldex-unified-app-shell-') && key !== MELDEX_UNIFIED_APP_CACHE)
      .map((key) => caches.delete(key)));
  } catch (e) {
    console.warn('Meldex SW: old unified app cache cleanup failed', e);
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([
    deleteOldFingerprintCaches(),
    deleteOldUnifiedAppCaches(),
    loadOfflineState(),
    self.clients.claim(),
  ]));
});

self.addEventListener('message', (event) => {
  const type = event.data?.type;
  if (type === 'MELDEX_SW_SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (!['MELDEX_OFFLINE_ENABLE', 'MELDEX_OFFLINE_DISABLE', 'MELDEX_OFFLINE_STATUS'].includes(type)) return;
  const reply = (payload) => {
    try { event.ports?.[0]?.postMessage(payload); } catch (_) {}
  };
  const task = (async () => {
    try {
      if (type === 'MELDEX_OFFLINE_ENABLE') return await enableOfflineShell();
      if (type === 'MELDEX_OFFLINE_DISABLE') return await disableOfflineShell();
      await loadOfflineState();
      return { ok: true, enabled: !!activeOfflineCacheName, cacheName: activeOfflineCacheName, version: activeOfflineVersion };
    } catch (error) {
      return { ok: false, enabled: !!activeOfflineCacheName, message: error?.message || String(error) };
    }
  })();
  event.waitUntil(task.then(reply));
});

async function loadOfflineState() {
  try {
    const cache = await caches.open(MELDEX_OFFLINE_META_CACHE);
    const response = await cache.match(MELDEX_OFFLINE_META_URL);
    const state = response ? await response.json() : null;
    const cacheName = String(state?.activeCacheName || '');
    activeOfflineCacheName = cacheName && await caches.has(cacheName) ? cacheName : '';
    activeOfflineVersion = activeOfflineCacheName ? String(state?.version || '') : '';
  } catch (error) {
    activeOfflineCacheName = '';
    activeOfflineVersion = '';
    console.warn('Meldex SW: offline state load failed', error);
  }
  return activeOfflineCacheName;
}

async function saveOfflineState(cacheName, manifest) {
  const cache = await caches.open(MELDEX_OFFLINE_META_CACHE);
  const state = {
    activeCacheName: cacheName,
    version: String(manifest?.version || ''),
    updatedAt: new Date().toISOString(),
  };
  await cache.put(MELDEX_OFFLINE_META_URL, new Response(JSON.stringify(state), {
    headers: { 'Content-Type': 'application/json' },
  }));
  activeOfflineCacheName = cacheName;
  activeOfflineVersion = state.version;
}

async function readOfflineManifest() {
  const response = await fetch(new Request(MELDEX_OFFLINE_MANIFEST_URL, { cache: 'no-store' }));
  if (!response.ok) throw new Error(`オフライン用ファイル一覧を取得できませんでした（HTTP ${response.status}）`);
  const manifest = await response.json();
  if (manifest?.type !== 'meldex-offline-shell' || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('オフライン用ファイル一覧が不正です');
  }
  return manifest;
}

function offlineAssetRequest(path) {
  const url = new URL(String(path || '').replace(/^\/+/, ''), self.registration.scope);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(new URL('.', self.registration.scope).pathname)) {
    throw new Error(`オフライン保存の対象外パスです: ${path}`);
  }
  return new Request(url.href, { cache: 'reload', credentials: 'same-origin' });
}

async function cacheOfflineAssets(cache, files) {
  const entries = new Map();
  files.forEach((item) => {
    const path = String(item?.path || item || '').trim();
    if (path) entries.set(path, typeof item === 'object' ? String(item.sha256 || '').toLowerCase() : '');
  });
  const assets = [...entries.entries()];
  for (let offset = 0; offset < assets.length; offset += 8) {
    const batch = assets.slice(offset, offset + 8);
    await Promise.all(batch.map(async ([path, expectedSha256]) => {
      const request = offlineAssetRequest(path);
      const response = await fetch(request);
      if (!response.ok) throw new Error(`オフライン用ファイルを取得できませんでした: ${path}（HTTP ${response.status}）`);
      if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
        throw new Error(`オフライン用ファイルの検証情報が不正です: ${path}`);
      }
      const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
      const actualSha256 = Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
      if (actualSha256 !== expectedSha256) {
        throw new Error(`オフライン用ファイルの整合性を確認できませんでした: ${path}`);
      }
      await cache.put(request, response);
    }));
  }
}

async function deleteInactiveOfflineCaches(activeName) {
  const keys = await caches.keys();
  await Promise.all(keys
    .filter((key) => key.startsWith(MELDEX_OFFLINE_CACHE_PREFIX) && key !== activeName)
    .map((key) => caches.delete(key)));
}

async function enableOfflineShell() {
  const manifest = await readOfflineManifest();
  await loadOfflineState();
  if (activeOfflineCacheName && activeOfflineVersion === String(manifest.version || '')) {
    return { ok: true, enabled: true, cacheName: activeOfflineCacheName, version: activeOfflineVersion, unchanged: true };
  }
  const version = String(manifest.version || Date.now()).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80);
  const stagingName = `${MELDEX_OFFLINE_CACHE_PREFIX}${version}-${Date.now()}`;
  await caches.delete(stagingName);
  const staging = await caches.open(stagingName);
  try {
    await cacheOfflineAssets(staging, manifest.files);
    await saveOfflineState(stagingName, manifest);
    await deleteInactiveOfflineCaches(stagingName).catch((error) => console.warn('Meldex SW: old offline cache cleanup failed', error));
    return { ok: true, enabled: true, cacheName: stagingName, fileCount: manifest.files.length };
  } catch (error) {
    if (activeOfflineCacheName !== stagingName) await caches.delete(stagingName);
    throw error;
  }
}

async function disableOfflineShell() {
  activeOfflineCacheName = '';
  activeOfflineVersion = '';
  const meta = await caches.open(MELDEX_OFFLINE_META_CACHE);
  await meta.delete(MELDEX_OFFLINE_META_URL);
  await deleteInactiveOfflineCaches('');
  return { ok: true, enabled: false };
}

function isFingerprintRequest(request) {
  if (!request || request.method !== 'GET') return false;
  let url;
  try { url = new URL(request.url); } catch (_) { return false; }
  if (url.origin !== self.location.origin) return false;
  if (!url.searchParams.get('v')) return false;
  return /\.(?:js|css|json|svg|png|jpg|jpeg|gif|ico|woff2?|ttf|otf)$/i.test(url.pathname);
}

async function respondFingerprint(request) {
  let cache = null;
  try {
    cache = await caches.open(MELDEX_FINGERPRINT_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
  } catch (e) {
    console.warn('Meldex SW: cache read failed', e);
  }
  const response = await fetch(request);
  if (response && response.ok && cache) {
    try {
      await cache.put(request, response.clone());
      pruneFingerprintCache(cache, request).catch((e) => console.warn('Meldex SW: cache prune failed', e));
    } catch (e) {
      console.warn('Meldex SW: cache write failed', e);
    }
  }
  return response;
}

function fingerprintCacheAssetKey(request) {
  try {
    const url = new URL(request.url);
    return url.origin + url.pathname;
  } catch (_) {
    return '';
  }
}

function isRuntimeBustFingerprint(request) {
  try {
    const url = new URL(request.url);
    return /^\d{10,}$/.test(url.searchParams.get('v') || '');
  } catch (_) {
    return false;
  }
}

async function pruneFingerprintCache(cache, preferredRequest) {
  const requests = await cache.keys();
  const preferredKey = fingerprintCacheAssetKey(preferredRequest);
  const deleteTargets = [];

  if (preferredKey && isRuntimeBustFingerprint(preferredRequest)) {
    requests.forEach((req) => {
      if (req.url !== preferredRequest.url && fingerprintCacheAssetKey(req) === preferredKey && isRuntimeBustFingerprint(req)) {
        deleteTargets.push(req);
      }
    });
  }

  const remaining = requests.filter((req) => !deleteTargets.includes(req));
  const overflow = remaining.length - MELDEX_FINGERPRINT_MAX_ENTRIES;
  if (overflow > 0) {
    remaining
      .filter((req) => req.url !== preferredRequest.url)
      .slice(0, overflow)
      .forEach((req) => deleteTargets.push(req));
  }

  await Promise.all(deleteTargets.map((req) => cache.delete(req)));
}

// ---- M-028: Cloudの動画・音声・PDFを、範囲指定で読みながら渡す中継 ----
// 画面（gb-cloud-file-url.js）が番号を登録した __meldex_stream__/<番号>/<名前> への要求を受け、画面に
// files/download の要求の中身（接続の鍵・保存先）を問い合わせ、要求の Range を付けて Dropbox から読む。
// 公開される一時リンクは使わない。応答は保存しない（端末のキャッシュに入れない）。
const MELDEX_STREAM_PREFIX = new URL('./__meldex_stream__/', self.registration.scope).pathname;
const MELDEX_STREAM_DESCRIBE_TIMEOUT_MS = 8000;

function isStreamRequest(request) {
  if (!request || (request.method !== 'GET' && request.method !== 'HEAD')) return false;
  let url;
  try { url = new URL(request.url); } catch (_) { return false; }
  return url.origin === self.location.origin && url.pathname.startsWith(MELDEX_STREAM_PREFIX);
}

// 番号を知っている画面（登録した本体）だけが答える。ビューワーの iframe や別のタブは「知らない」と答える。
async function describeStream(id, refresh) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (!windows.length) return null;
  return new Promise((resolve) => {
    let pending = windows.length;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), MELDEX_STREAM_DESCRIBE_TIMEOUT_MS);
    windows.forEach((client) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        if (event.data?.ok) finish(event.data);
        else if (--pending <= 0) finish(null);
      };
      try {
        client.postMessage({ type: 'MELDEX_STREAM_DESCRIBE', id, refresh: !!refresh }, [channel.port2]);
      } catch (_) {
        if (--pending <= 0) finish(null);
      }
    });
  });
}

async function notifyStreamUnavailable(reason) {
  try {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    windows.forEach((client) => { try { client.postMessage({ type: 'MELDEX_STREAM_UNAVAILABLE', reason: String(reason || '') }); } catch (_) {} });
  } catch (_) {}
}

// 読み込みが失敗した時、1バイトだけ読み直して、ブラウザからそもそも読めないのか（CORSの拒否・範囲指定に
// 応えない）、その1回だけの失敗（回線の切断・同時に多数の要求）かを切り分ける。一時的な失敗で中継を
// 止めると、以後の大きな動画を全体取得することになるため（2026-12-02 実Dropboxで交互のPDFを開いた時に発生）。
async function probeStream(described) {
  try {
    const probe = await fetch(described.url, {
      method: 'GET', headers: { ...(described.headers || {}), Range: 'bytes=0-0' }, cache: 'no-store', credentials: 'omit',
    });
    try { await probe.body?.cancel(); } catch (_) {}
    if (probe.status === 206) return 'ok';
    return probe.status === 200 ? 'range-ignored' : 'status-' + probe.status;
  } catch (_) {
    return 'unreachable';
  }
}

function parseSingleRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (!match[1] && !match[2]) || !(size > 0)) return null;
  if (!match[1]) {
    const length = Math.min(size, Number(match[2]));
    return length > 0 ? { start: size - length, end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

async function respondStream(request) {
  const url = new URL(request.url);
  const id = url.pathname.slice(MELDEX_STREAM_PREFIX.length).split('/')[0];
  const rangeHeader = request.headers.get('range') || '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const described = await describeStream(id, attempt > 0);
    if (!described?.url) return new Response('', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    const size = Number(described.size) || 0;
    const base = {
      'Content-Type': described.mime || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (described.download) {
      const upstream = await fetch(described.url, { method: 'GET', headers: described.headers,
        cache: 'no-store', credentials: 'omit', signal: request.signal });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if (upstream.status === 401 && attempt === 0) continue;
        return new Response(null, { status: upstream.status === 409 ? 404 : upstream.status, headers: base });
      }
      const length = upstream.headers.get('content-length');
      const filename = encodeURIComponent(described.download).replace(/['()*]/g, char =>
        '%' + char.charCodeAt(0).toString(16).toUpperCase());
      if (request.method === 'HEAD') await upstream.body?.cancel();
      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        headers: { 'Content-Type': base['Content-Type'], 'Cache-Control': 'no-store',
          'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
          ...(length ? { 'Content-Length': length } : {}) },
      });
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { ...base, 'Content-Length': String(size) } });
    }
    const range = parseSingleRange(rangeHeader, size);
    if (rangeHeader && !range) {
      return new Response('', { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
    }
    const headers = { ...(described.headers || {}) };
    // 範囲の指定がない読み込み（PDFの最初の問い合わせ等）も先頭からの範囲指定で読む。Dropboxが範囲指定に
    // 応えるかを毎回同じ形で確かめられ、読み手が途中でやめれば残りは送られない。
    headers.Range = range ? `bytes=${range.start}-${range.end}` : 'bytes=0-';
    let upstream;
    try {
      upstream = await fetch(described.url, { method: 'GET', headers, cache: 'no-store', credentials: 'omit', signal: request.signal });
    } catch (error) {
      if (request.signal?.aborted || error?.name === 'AbortError') throw error;
      // ブラウザから範囲指定で読めない（Dropboxが要求の見出しを許さない等）時だけ、暫く中継を使わないよう
      // 画面へ知らせる。1バイトの読み直しが通る時は一時的な失敗として、この1回だけ失敗を返す。
      const probe = await probeStream(described);
      if (probe === 'unreachable' || probe === 'range-ignored') await notifyStreamUnavailable(probe);
      return Response.error();
    }
    if (upstream.status === 401 && attempt === 0) {
      try { await upstream.body?.cancel(); } catch (_) {}
      continue;
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      try { await upstream.body?.cancel(); } catch (_) {}
      return new Response('', { status: upstream.status === 409 ? 404 : upstream.status, headers: { 'Cache-Control': 'no-store' } });
    }
    // 登録した版と違う中身は返さない（再生中の上書きで前後の版が混ざらないように）。
    let result = {};
    try { result = JSON.parse(upstream.headers.get('dropbox-api-result') || '{}'); } catch (_) {}
    if (described.rev && result.rev && result.rev !== described.rev) {
      try { await upstream.body?.cancel(); } catch (_) {}
      return new Response('', { status: 412, headers: { 'Cache-Control': 'no-store' } });
    }
    if (upstream.status === 206 && range) {
      // 応答の長さ（Content-Length は他サイトの応答でも読める）から、実際に返った範囲を決める。
      const length = Number(upstream.headers.get('content-length')) || (range.end - range.start + 1);
      const end = Math.min(size - 1, range.start + length - 1);
      return new Response(upstream.body, {
        status: 206,
        headers: { ...base, 'Content-Range': `bytes ${range.start}-${end}/${size}`, 'Content-Length': String(end - range.start + 1) },
      });
    }
    // 範囲指定に応えず全体が返った時は、そのまま全体を渡し、以後は中継を使わない（従来の全体取得へ）。
    // 求めた範囲がファイル全体なら200でも正しい応答なので止めない。
    const askedWhole = !range || (range.start === 0 && range.end >= size - 1);
    if (upstream.status === 200 && !askedWhole) await notifyStreamUnavailable('range-ignored');
    return new Response(upstream.body, { status: 200, headers: { ...base, 'Content-Length': String(size) } });
  }
  return new Response('', { status: 401, headers: { 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', (event) => {
  if (isStreamRequest(event.request)) {
    event.respondWith(respondStream(event.request));
    return;
  }
  if (isOfflineShellRequest(event.request)) {
    event.respondWith(respondOfflineShell(event.request));
    return;
  }
  if (isFingerprintRequest(event.request)) {
    event.respondWith(respondFingerprint(event.request));
    return;
  }
  if (!isUnifiedStandaloneRequest(event.request)) return;
  event.respondWith(respondUnifiedStandalone(event.request));
});

function isOfflineShellRequest(request) {
  if (!request || request.method !== 'GET') return false;
  let url;
  try { url = new URL(request.url); } catch (_) { return false; }
  if (url.origin !== self.location.origin) return false;
  const apiPrefix = new URL('./api/', self.registration.scope).pathname;
  return !url.pathname.startsWith(apiPrefix);
}

async function respondOfflineShell(request) {
  // Receive Quick Memo fixes online even after downloading an offline shell.
  // Keep the verified snapshot intact for a complete offline fallback.
  const phoneBase = new URL('./quick-memo.html', self.registration.scope);
  const phoneApp = new URL('./apps/quick-memo/', self.registration.scope);
  const isMemoUrl = value => {
    try { const url = new URL(value); return url.origin === phoneBase.origin
      && (url.pathname === phoneBase.pathname || url.pathname.startsWith(phoneApp.pathname)); } catch { return false; }
  };
  if (isMemoUrl(request.url) || isMemoUrl(request.referrer)
      || new URL(request.url).pathname === new URL('./version.json', self.registration.scope).pathname) {
    try {
      const response = await fetch(new Request(request, { cache: 'no-cache' }));
      if (response.ok) return response;
    } catch { /* Use the saved shell when the network is unavailable. */ }
  }
  const cacheName = activeOfflineCacheName || await loadOfflineState();
  if (!cacheName) return fetch(request);
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const url = new URL(request.url);
  if (url.pathname.endsWith('/')) {
    const indexRequest = new Request(new URL('index.html', url).href, { method: 'GET' });
    const cachedIndex = await cache.match(indexRequest, { ignoreSearch: true });
    if (cachedIndex) return cachedIndex;
  }
  return fetch(request);
}

function isUnifiedStandaloneRequest(request) {
  if (!request || request.method !== 'GET') return false;
  let url;
  let referrer;
  try {
    url = new URL(request.url);
    referrer = request.referrer ? new URL(request.referrer) : null;
  } catch (_) {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  const appPrefix = new URL('./apps/', self.registration.scope).pathname;
  const apiPrefix = new URL('./api/', self.registration.scope).pathname;
  if (url.pathname.startsWith(apiPrefix)) return false;
  return url.pathname.startsWith(appPrefix)
    || referrer?.pathname?.startsWith(appPrefix) === true;
}

async function respondUnifiedStandalone(request) {
  const cache = await caches.open(MELDEX_UNIFIED_APP_CACHE);
  try {
    const response = await fetch(request);
    if (response?.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    throw error;
  }
}
