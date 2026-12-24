(function () {
  const CACHE = window.__MeldexPwaFileUrlCache = window.__MeldexPwaFileUrlCache || {};
  const PATH_MUTATION_HOOKS = window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
  // Inline custom properties may store an unquoted URL immediately before
  // the CSS declaration separator. Filenames carry punctuation URL-encoded.
  const RAW_URL_RE = /\/(?:api\/)?file-raw\?[^"'\s);]+/g;
  const MEDIA_URL_RE = /\/(?:api\/)?media\/file\?[^"'\s);]+/g;
  const THUMB_URL_RE = /\/(?:api\/)?thumbnail\?[^"'\s);]+/g;
  const ARCHIVE_FILE_URL_RE = /\/(?:api\/)?archive\/file\?[^"'\s);]+/g;
  const BLOB_CACHE_MAX_BYTES = 24 * 1024 * 1024;
  const ELEMENT_REQUESTS = new WeakMap();
  const THUMBNAIL_FLIGHTS = new Map();
  const IMAGE_REFRESH_QUEUE = [];
  let imageRefreshCount = 0;
  let warmScopePending = null;

  function _queueImageRefresh(work) {
    return new Promise(resolve => {
      IMAGE_REFRESH_QUEUE.push({ work, resolve });
      const drain = () => {
        while (imageRefreshCount < 3 && IMAGE_REFRESH_QUEUE.length) {
          const job = IMAGE_REFRESH_QUEUE.shift();
          imageRefreshCount++;
          Promise.resolve().then(job.work).catch(() => null).then(job.resolve).finally(() => {
            imageRefreshCount--; drain();
          });
        }
      };
      drain();
    });
  }

  async function _warmImage(pathLike) {
    if (!_runtime()?.isDropboxMode?.()) return null;
    const normalized = _extractRawPath(pathLike);
    const key = _thumbnailCacheKey(pathLike) || normalized;
    const cached = CACHE[key] || CACHE[normalized];
    if (!cached?.mediaScope || !cached.url?.startsWith('blob:') || !/^image\//.test(cached.mime || '')) return null;
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!warmScopePending) {
      const pending = (async () => {
        const auth = window.MeldexDropboxAuth;
        const account = await auth?.getCurrentAccount(false);
        return account?.account_id ? JSON.stringify([
          account.account_id, account.root_info || {}, provider?.getVaultPath?.(),
          auth.getVaultNamespaceKind?.() || 'home',
        ]) : '';
      })();
      warmScopePending = pending;
      pending.finally(() => { if (warmScopePending === pending) warmScopePending = null; }).catch(() => {});
    }
    try {
      const scope = await warmScopePending;
      return (CACHE[key] === cached || CACHE[normalized] === cached) && scope === cached.mediaScope
        && cached.mediaLocation === JSON.stringify(provider?._dropboxLocation?.(normalized)) ? cached : null;
    } catch (_) { return null; }
  }

  function _runtime() {
    return window.MeldexRuntimeAdapter;
  }

  function _normalizePath(path, options) {
    const opts = options || {};
    let normalized = String(path || '').replace(/\\/g, '/').trim();
    if (!normalized) return '';
    if (!opts.preserveAbsolute) {
      return normalized.replace(/^\/+/, '').replace(/\/+/g, '/');
    }
    if (/^[a-zA-Z]:\//.test(normalized)) {
      return normalized.replace(/\/+/g, '/');
    }
    if (normalized.startsWith('//')) {
      const body = normalized.slice(2).replace(/\/+/g, '/');
      return '//' + body;
    }
    return normalized.replace(/\/+/g, '/');
  }

  function _normalizeLocalPath(path) {
    return _normalizePath(path, { preserveAbsolute: !_runtime()?.isBrowserDataMode?.() });
  }

  function _isAppRelativeUrl(raw) {
    return /^\/(?:api|viewer(?:\.html)?|pdf-viewer(?:\.html)?|slideshow(?:\.html)?|Meldex(?:\.html)?|Meldex-dev(?:\.html)?|vendor|assets|data|icons)(?:\/|\?|#|$)/i.test(raw);
  }

  function _looksLikeFileRawUrl(value) {
    return !!value && (typeof window.MeldexResourceUrl?.isFileRawUrl === 'function'
      ? window.MeldexResourceUrl.isFileRawUrl(value)
      : /\/(?:api\/)?file-raw\?/.test(String(value || '')))
      || /\/(?:api\/)?media\/file\?/.test(String(value || ''))
      || /\/(?:api\/)?archive\/file\?/.test(String(value || ''));
  }

  // ZIP内のファイル（/archive/file?path=...&member=...）はarchivePathとmember
  // の2つを識別しないと読めないため、`zip:<archivePath>!/<member>` という
  // 合成キーへ変換し、以降は通常のfile-rawと同じキャッシュ・書き換え経路に乗せる。
  function _looksLikeArchiveFileUrl(value) {
    return !!value && /\/(?:api\/)?archive\/file\?/.test(String(value || ''));
  }

  function _archiveKeyFromUrl(value) {
    const raw = String(value || '').trim();
    if (!_looksLikeArchiveFileUrl(raw)) return '';
    try {
      const parsed = new URL(raw, document.baseURI || window.location.href);
      const archivePath = _normalizeLocalPath(parsed.searchParams.get('path') || '');
      const member = String(parsed.searchParams.get('member') || '');
      if (!archivePath) return '';
      return `zip:${archivePath}!/${member}`;
    } catch {
      return '';
    }
  }

  function _extractRawPath(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const archiveKey = _archiveKeyFromUrl(raw);
    if (archiveKey) return archiveKey;
    if (_looksLikeFileRawUrl(raw) || /\/(?:api\/)?thumbnail\?/.test(raw)) {
      try {
        const parsed = new URL(raw, document.baseURI || window.location.href);
        return _normalizeLocalPath(parsed.searchParams.get('path') || '');
      } catch {
        const match = /[?&]path=([^&#]+)/.exec(raw);
        if (match) {
          try { return _normalizeLocalPath(decodeURIComponent(match[1])); } catch {}
        }
      }
    }
    if (/^(https?:|data:|blob:)/i.test(raw)) return '';
    if (raw.startsWith('/') && _isAppRelativeUrl(raw)) return '';
    return _normalizeLocalPath(raw);
  }

  function _isDirectUrl(value) {
    const raw = String(value || '').trim();
    if (_looksLikeFileRawUrl(raw) && !_runtime()?.isBrowserDataMode?.()) {
      try {
        // Rebuilding a scoped Desktop URL from "path" alone loses its root
        // and may reuse another source's cached image with the same name.
        if (new URL(raw, document.baseURI || window.location.href).searchParams.has('context_path')) return true;
      } catch {}
    }
    if (_looksLikeFileRawUrl(raw) || /\/(?:api\/)?thumbnail\?/.test(raw)) return false;
    return /^(https?:|data:|blob:)/i.test(raw) || (raw.startsWith('/') && _isAppRelativeUrl(raw));
  }

  function _fallbackRawUrl(path) {
    const normalized = _normalizeLocalPath(path);
    if (!normalized) return '';
    return window.MeldexResourceUrl?.fileRaw
      ? window.MeldexResourceUrl.fileRaw(normalized)
      : ('/api/file-raw?path=' + encodeURIComponent(normalized));
  }

  function _mimeFromPath(path) {
    const ext = _normalizeLocalPath(path).split('.').pop().toLowerCase();
    return {
      png: 'image/png',
      apng: 'image/apng',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      jpe: 'image/jpeg',
      jfif: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      bmp: 'image/bmp',
      avif: 'image/avif',
      ico: 'image/x-icon',
      tif: 'image/tiff',
      tiff: 'image/tiff',
      heic: 'image/heic',
      heif: 'image/heif',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      avi: 'video/x-msvideo',
      mkv: 'video/x-matroska',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
      flac: 'audio/flac',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      pdf: 'application/pdf',
      html: 'text/html',
      htm: 'text/html',
      md: 'text/markdown',
      txt: 'text/plain',
      csv: 'text/csv',
      json: 'application/json',
      js: 'text/javascript',
      css: 'text/css',
    }[ext] || 'application/octet-stream';
  }

  function _bytesToUrl(bytes, mime) {
    return URL.createObjectURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
  }

  // Embedded viewers share the host's revision-checked image cache. Never
  // borrow across origins, accounts, namespace roots or vaults.
  async function _sharedImageOwner() {
    if (!_runtime()?.isDropboxMode?.() || !/\/viewer(?:\.html)?$/.test(location.pathname)) return null;
    try {
      const host = window.parent;
      if (!host || host === window || host.location.origin !== location.origin) return null;
      const owner = host.MeldexPwaFileUrl;
      const ownAuth = window.MeldexDropboxAuth;
      const hostAuth = host.MeldexDropboxAuth;
      if (!owner?.ensureDisplayUrl || !host.MeldexRuntimeAdapter?.isDropboxMode?.()) return null;
      const accounts = await Promise.all([ownAuth?.getCurrentAccount(false), hostAuth?.getCurrentAccount(false)]);
      const scope = (auth, account) => account?.account_id ? JSON.stringify([
        auth.getAppKey?.(), account.account_id, account.root_info || {},
        auth.getVaultPath?.(), auth.getVaultNamespaceKind?.() || 'home',
      ]) : '';
      const ownScope = scope(ownAuth, accounts[0]);
      return ownScope && ownScope === scope(hostAuth, accounts[1]) ? { owner, scope: ownScope } : null;
    } catch (_) { return null; }
  }

  async function _provider() {
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!provider) return null;
    await provider.restoreWorkspace?.();
    return provider;
  }

  // `_media/blobs/...` はホームフォルダからの相対で記録されているため、
  // ソースフォルダ直下として探すと必ず見つからない（シートの画像列が全滅する）。
  // gb-cloud-fetch.js が公開する探索先候補（ホームフォルダ基準→ソースフォルダ直下）を
  // 順に試す。未読込の環境では従来どおり1つだけ試す。
  async function _getFileWithMediaFallback(provider, normalized, readOptions) {
    const candidates = typeof window.MeldexCloudMediaPath?.candidates === 'function'
      ? window.MeldexCloudMediaPath.candidates(normalized)
      : [normalized];
    let lastError = null;
    for (const candidate of candidates) {
      try {
        // Dropbox media downloads validate their revision before cache access.
        // Avoid a separate getFileHandle metadata round-trip for every image.
        if (typeof provider.downloadAsFile === 'function') return await provider.downloadAsFile(candidate, readOptions);
        const handle = await provider.getFileHandle(candidate, { create: false });
        return await handle.getFile();
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        lastError = error;
      }
    }
    throw lastError || new Error('ファイルを取得できませんでした: ' + normalized);
  }

  // M-028: 待ち列の順位（表示中・先読み・裏の処理）と取り消しだけを読み取りへ渡す。
  function _readOptions(opts) {
    const out = {};
    if (Number.isFinite(Number(opts?.priority)) && opts?.priority !== null && opts?.priority !== undefined) out.priority = Number(opts.priority);
    if (opts?.signal) out.signal = opts.signal;
    return out;
  }

  // ZIP内メンバーの表示URL（archivePath!/member から復元した実体をblob:化する）。
  // gb-archive-zip-engine.js（端末内保存／Dropboxの両バックエンドで共通）を使う。
  function _archiveOriginalUrl(zipKey, fallbackDirect) {
    const match = /^zip:([\s\S]*)!\/([\s\S]*)$/.exec(zipKey);
    if (!match) return fallbackDirect;
    return `/api/archive/file?path=${encodeURIComponent(match[1])}&member=${encodeURIComponent(match[2])}`;
  }

  async function _ensureArchiveRawUrl(zipKey, originalUrl, opts) {
    const cached = CACHE[zipKey];
    if (cached) return cached;
    const fallbackUrl = _archiveOriginalUrl(zipKey, originalUrl);
    if (!_runtime()?.isBrowserDataMode?.()) {
      return { path: zipKey, url: fallbackUrl };
    }
    const engine = window.MeldexArchiveZipEngine;
    const match = /^zip:([\s\S]*)!\/([\s\S]*)$/.exec(zipKey);
    if (!engine || !match) return { path: zipKey, url: fallbackUrl };
    const provider = await _provider();
    if (!provider) return { path: zipKey, url: fallbackUrl };
    let result;
    try {
      result = await engine.readArchiveMemberViaProvider(provider, match[1], match[2]);
    } catch (error) {
      console.warn('[archive] ZIP内ファイルを読み込めませんでした', error);
      return { path: zipKey, url: fallbackUrl };
    }
    const fileSize = result.bytes.length;
    if (fileSize > BLOB_CACHE_MAX_BYTES && !opts.allowLargeBlob) {
      delete CACHE[zipKey];
      return { path: zipKey, url: fallbackUrl, mime: result.mime, size: fileSize, streamed: true };
    }
    const url = _bytesToUrl(result.bytes, result.mime);
    const next = { path: zipKey, url, mime: result.mime, size: fileSize, modified: String(Date.now()) };
    CACHE[zipKey] = next;
    return next;
  }

  async function ensureRawUrl(pathLike, options) {
    const opts = options || {};
    const direct = String(pathLike || '').trim();
    if (!direct) return { path: '', url: '' };
    if (_isDirectUrl(direct)) return { path: '', url: direct };
    const normalized = _extractRawPath(direct);
    if (!normalized) return { path: '', url: direct };
    if (normalized.startsWith('zip:')) return _ensureArchiveRawUrl(normalized, direct, opts);
    if (!_runtime()?.isBrowserDataMode?.()) return { path: normalized, url: _fallbackRawUrl(normalized) };
    const shared = await _sharedImageOwner();
    if (shared) {
      const result = await shared.owner.ensureDisplayUrl(direct, opts);
      const current = await _sharedImageOwner();
      if (!current || current.owner !== shared.owner || current.scope !== shared.scope) {
        throw new Error('画像の取得中にDropboxの保存先が変更されました');
      }
      return result;
    }
    const provider = await _provider();
    if (!provider) return { path: normalized, url: _fallbackRawUrl(normalized) };
    let readPath = normalized;
    let file;
    try {
      file = await _getFileWithMediaFallback(provider, normalized, _readOptions(opts));
    } catch (error) {
      if (!/path\/not_found|path_not_found|ファイルが見つかりません|not found/i.test(String(error?.message || error))) throw error;
      try {
        const aliased = await window.MeldexCloudPathAlias?.resolve?.(provider, normalized);
        if (aliased) { readPath = aliased; file = await _getFileWithMediaFallback(provider, readPath, _readOptions(opts)); }
      } catch (_) {
        // Alias resolution is a compatibility enhancement. A missing or
        // inaccessible alias store must never redirect a path speculatively.
      }
      if (!file) throw error;
    }
    const fileSize = Number(file.size || 0);
    const modified = String(file.lastModified || 0);
    const cached = CACHE[normalized];
    const identity = file.__meldexMediaKey || file;
    if (cached && cached.identity === identity && cached.modified === modified && cached.size === fileSize) return cached;
    // File/Blob URLs work for large files too; the desktop HTTP fallback is
    // absent on static Cloud. Avoid copying every image into an ArrayBuffer.
    const mime = file.type && file.type !== 'application/octet-stream' ? file.type : _mimeFromPath(normalized);
    const url = URL.createObjectURL(file.type === mime ? file : file.slice(0, file.size, mime));
    if (cached?.url && cached.url.startsWith('blob:')) {
      try { URL.revokeObjectURL(cached.url); } catch {}
    }
    const next = { path: normalized, url, mime, size: fileSize, modified, identity,
      mediaScope: provider._mediaScope || '', mediaLocation: JSON.stringify(provider._dropboxLocation?.(normalized)) };
    CACHE[normalized] = next;
    return next;
  }

  function getCachedRawUrl(pathLike) {
    const direct = String(pathLike || '').trim();
    if (!direct) return '';
    if (_isDirectUrl(direct)) return direct;
    const normalized = _extractRawPath(direct);
    return normalized && CACHE[normalized] ? String(CACHE[normalized].url || '') : '';
  }

  function displayUrl(pathLike) {
    const direct = String(pathLike || '').trim();
    if (!direct) return '';
    if (_isDirectUrl(direct)) return direct;
    const normalized = _extractRawPath(direct);
    if (!normalized) return direct;
    if (normalized.startsWith('zip:')) {
      return getCachedRawUrl(normalized) || _archiveOriginalUrl(normalized, direct);
    }
    return getCachedRawUrl(normalized) || _fallbackRawUrl(normalized);
  }

  function _thumbnailSize(pathLike) {
    if (!/\/(?:api\/)?thumbnail\?/.test(String(pathLike))) return 0;
    try { return Math.max(64, Math.min(1024, Number(new URL(pathLike, document.baseURI).searchParams.get('size')) || 256)); }
    catch (_) { return 256; }
  }

  function _thumbnailCacheKey(pathLike) {
    const size = _thumbnailSize(pathLike);
    return size ? _extractRawPath(pathLike) + '#thumbnail-' + size : '';
  }

  // ---- 縮小表示のまとめ取り（2026-11-26 利用者報告「画像列のサムネイルが何十分も出ない」） ----
  // 以前は1枚ごとに「親フォルダの一覧（存在確認）・ファイルの確認・縮小表示」の3回を、画像用の枠（同時2本）で
  // 頼んだ順に送っていた。疑似Dropbox（1回0.4秒）の3000件のシートで、最初の画面に15.8秒、10画面スクロールした先の
  // 画面に45秒かかり、見えなくなった行の分が先に処理されていた。Dropbox の回数制限に当たると更に何倍にもなる。
  // ・1回の通信で最大25枚まとめて取る（files/get_thumbnail_batch。版番号も同じ応答で返る）。
  // ・後から頼まれた分（今見えている画面）を先に送る。画面から外れた分は後回しにする。
  // ・ファイル名が中身の指紋（_media/blobs/xx/<64桁>）の画像は中身が変わらないので、端末内の控えを確認なしで使う。
  const THUMB_BATCH_MAX = 25;
  const THUMB_BATCH_EXTS = /\.(?:jpe?g|png|tiff?|gif|webp|ppm|bmp)$/i;
  const IMMUTABLE_MEDIA_RE = /(?:^|\/)_media\/(?:blobs|thumbs)\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]+$/i;
  const THUMB_BATCH_QUEUE = [];
  let thumbBatchTimer = null;
  let thumbBatchActive = 0;
  let thumbBatchSeq = 0;

  function _thumbDimensions(size) {
    const pixels = Math.max(64, Math.min(1024, Number(size) || 256));
    return pixels <= 64 ? 'w64h64' : pixels <= 128 ? 'w128h128' : pixels <= 256 ? 'w256h256'
      : pixels <= 480 ? 'w640h480' : pixels <= 768 ? 'w1024h768' : 'w2048h1536';
  }

  async function _thumbScope(provider) {
    const auth = window.MeldexDropboxAuth;
    const account = await auth?.getCurrentAccount?.(false);
    if (!account?.account_id) throw new Error('Dropboxへもう一度接続してください');
    if (lastThumbAccount && lastThumbAccount !== account.account_id) _dropRevCaches();
    lastThumbAccount = account.account_id;
    return JSON.stringify([account.account_id, account.root_info || {}, provider?.getVaultPath?.(), auth.getVaultNamespaceKind?.() || 'home']);
  }

  function _thumbLocation(provider, candidate) {
    const location = provider._dropboxLocation(candidate);
    return window.MeldexDropboxAuth?.resolveFileLocation?.(location.path, location.namespaceKind) || location;
  }

  async function _thumbPersistKey(scope, location, size) {
    const text = ['thumb-v2', scope, location.namespaceKind || '', location.path, size].join('\n');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
    return new URL('./__meldex_thumbnail_cache__/' + hash, document.baseURI).href;
  }

  function _thumbBlobFromBase64(text, mime) {
    const binary = atob(String(text || ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: mime || 'image/png' });
  }

  // ---- M-028 段階1: サムネイルの形式・版をキーにした端末保存・画面内の記憶の再利用 ----
  // ・写真はJPEGで取る（PNGは約7.6倍の大きさ。まとめ取りはbase64でさらに約1.33倍）。透明部分を持ち得る形式だけPNG。
  // ・通常のフォルダの画像も、直近の一覧で分かった版をキーに端末へ保存する（上限つき・古いものから捨てる）。
  //   キャッシュ名は中身の指紋の画像用（meldex-image-thumbnails-v2）と分ける。読めなければ取り直す（移行しない）。
  // ・端末保存を出すのは、直近30秒に権限確認つきの一覧で同じ版が分かっている時だけ（M-025の保存済み一覧の契約）。
  //   アカウントの切替・接続の解除で保存分を捨て、改名・削除の通知で該当パスの保存分を捨てる。
  const THUMB_REV_CACHE = 'meldex-image-thumbnails-rev-v1';
  const VIEWER_PREVIEW_CACHE = 'meldex-image-previews-v1';
  const THUMB_REV_MAX_ENTRIES = 3000;
  const VIEWER_PREVIEW_MAX_ENTRIES = 160;
  const LISTED_REVISION_FRESH_MS = 30 * 1000;
  // 画面内の記憶（このタブで権限確認つきで取った縮小版）は、最後に分かった版と同じ間は取り直さない。
  const LISTED_REVISION_MEMORY_MS = 10 * 60 * 1000;
  const VIEWER_PREVIEW_SIZE = 1024; // _thumbDimensions → w2048h1536
  let lastThumbAccount = '';

  function _thumbFormat(path) {
    if (typeof window.MeldexThumbnailFormatForPath === 'function') return window.MeldexThumbnailFormatForPath(path);
    return /\.(?:jpe?g|jpe|jfif|ppm)$/i.test(String(path || '')) ? 'jpeg' : 'png';
  }

  function _thumbMime(format) {
    return format === 'jpeg' ? 'image/jpeg' : 'image/png';
  }

  // 直近の一覧（または版の確認）で分かったファイルの版。古い・場所が違う・ファイルでない時は空。
  function _listedRevision(provider, candidate, maxAgeMs) {
    try {
      const path = String(candidate || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const meta = provider?._metaCache?.get?.(path);
      const checked = provider?._metaCheckedAt?.get?.(path);
      if (!meta || meta['.tag'] !== 'file' || !meta.rev || !checked) return '';
      if (checked.location !== JSON.stringify(provider._dropboxLocation(path))) return '';
      if (Date.now() - Number(checked.at || 0) >= maxAgeMs) return '';
      return String(meta.rev);
    } catch (_) { return ''; }
  }

  async function _revPersistKey(kind, scope, location, localPath, rev, dimensions, format) {
    const text = [kind, scope, location.namespaceKind || '', location.path, rev, dimensions, format].join('\n');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
    // 改名・削除の通知で該当パスだけ捨てられるよう、キーに元の場所（小文字）を残す（端末内だけ）。
    const url = new URL('./__meldex_' + kind + '__/' + hash, document.baseURI);
    url.searchParams.set('path', String(localPath || '').toLowerCase());
    return url.href;
  }

  async function _persistRevBlob(provider, cacheName, key, blob, maxBytes, maxEntries, headers) {
    if (!globalThis.caches || !blob || blob.size > maxBytes) return false;
    try {
      const cache = await caches.open(cacheName);
      if (typeof provider?._persistCachedFile === 'function') {
        return await provider._persistCachedFile({ cache, key, documentFile: true, maxBytes, maxEntries, headers }, blob);
      }
      await cache.put(key, new Response(blob, { headers: { ...(headers || {}), 'content-type': blob.type } }));
      return true;
    } catch (_) { return false; }
  }

  async function _readRevBlob(cacheName, key) {
    if (!globalThis.caches || !key) return null;
    try {
      const cache = await caches.open(cacheName);
      const response = await cache.match(key);
      if (!response) return null;
      return { blob: await response.blob(), headers: response.headers };
    } catch (_) { return null; }
  }

  function _purgeRevCaches(predicate) {
    if (!globalThis.caches) return;
    for (const name of [THUMB_REV_CACHE, VIEWER_PREVIEW_CACHE]) {
      void (async () => {
        try {
          const cache = await caches.open(name);
          for (const request of await cache.keys()) {
            let path = '';
            try { path = new URL(request.url).searchParams.get('path') || ''; } catch (_) {}
            if (predicate(path)) await cache.delete(request);
          }
        } catch (_) { /* 端末保存の掃除は表示を止めない。 */ }
      })();
    }
  }

  function _dropRevCaches() {
    if (!globalThis.caches) return;
    void caches.delete(THUMB_REV_CACHE).catch(() => {});
    void caches.delete(VIEWER_PREVIEW_CACHE).catch(() => {});
  }

  window.addEventListener?.('meldex:dropbox-auth-session-changed', event => {
    const detail = event?.detail || {};
    // 同じアカウントのトークン更新では捨てない。接続の解除・別のアカウントへの切替では保存分を出さない。
    if (detail.connected && (!lastThumbAccount || detail.accountId === lastThumbAccount)) return;
    _dropRevCaches();
    Object.keys(CACHE).forEach(key => {
      if (!CACHE[key]?.batch && !CACHE[key]?.viewerPreview) return;
      try { if (CACHE[key].url?.startsWith('blob:')) URL.revokeObjectURL(CACHE[key].url); } catch (_) {}
      delete CACHE[key];
    });
    lastThumbAccount = detail.connected ? String(detail.accountId || '') : '';
  });

  function _thumbBatchSupported(provider, normalized) {
    return !!(_runtime()?.isDropboxMode?.() && typeof window.MeldexDropboxAuth?.apiThumbnailBatch === 'function'
      && typeof provider?._dropboxLocation === 'function' && THUMB_BATCH_EXTS.test(normalized));
  }

  function _scheduleThumbBatch() {
    if (thumbBatchTimer || !THUMB_BATCH_QUEUE.length || thumbBatchActive >= 2) return;
    // 同じ描画で並ぶ画像をまとめるため、わずかに待ってから送る。
    thumbBatchTimer = setTimeout(() => { thumbBatchTimer = null; _flushThumbBatch(); }, 30);
  }

  function _takeThumbBatch() {
    // 画面に残っている要求を先に、その中では新しい順に。外れたものは後回し（消さない: 戻ってきた時に要る）。
    const visible = job => !job.element || job.element.isConnected;
    const order = [...THUMB_BATCH_QUEUE].sort((a, b) => Number(visible(b)) - Number(visible(a)) || b.seq - a.seq);
    const namespaceKind = order[0].location.namespaceKind || 'home';
    const picked = order.filter(job => (job.location.namespaceKind || 'home') === namespaceKind).slice(0, THUMB_BATCH_MAX);
    picked.forEach(job => THUMB_BATCH_QUEUE.splice(THUMB_BATCH_QUEUE.indexOf(job), 1));
    return { namespaceKind, picked };
  }

  function _flushThumbBatch() {
    while (THUMB_BATCH_QUEUE.length && thumbBatchActive < 2) {
      const { namespaceKind, picked } = _takeThumbBatch();
      thumbBatchActive += 1;
      (async () => {
        let results;
        try {
          results = await window.MeldexDropboxAuth.apiThumbnailBatch(picked.map(job => ({
            path: job.location.path, format: job.format, size: job.dimensions, mode: 'strict',
          })), { namespaceKind });
        } catch (error) {
          picked.forEach(job => job.reject(error));
          return;
        }
        picked.forEach((job, index) => {
          const entry = results[index];
          if (entry?.['.tag'] === 'success' && entry.thumbnail) {
            job.resolve({ blob: _thumbBlobFromBase64(entry.thumbnail, _thumbMime(job.format)), rev: entry.metadata?.rev || '', meta: entry.metadata || null });
            return;
          }
          const failure = entry?.failure || {};
          const notFound = /not_found/.test(JSON.stringify(failure));
          job.reject(Object.assign(new Error(notFound ? 'path/not_found/' : 'thumbnail/' + (failure['.tag'] || 'failed')), { notFound }));
        });
      })().finally(() => { thumbBatchActive -= 1; _scheduleThumbBatch(); });
    }
  }

  function _queueThumbBatch(location, size, element, format) {
    return new Promise((resolve, reject) => {
      THUMB_BATCH_QUEUE.push({ location, dimensions: _thumbDimensions(size), format: format || 'png', element, resolve, reject, seq: ++thumbBatchSeq });
      _scheduleThumbBatch();
    });
  }

  async function _ensureBatchedThumbnailUrl(provider, pathLike, normalized, size, options) {
    const scope = await _thumbScope(provider);
    const key = _thumbnailCacheKey(pathLike);
    const immutable = IMMUTABLE_MEDIA_RE.test(normalized);
    const memory = CACHE[key];
    if (immutable && memory?.batch && memory.mediaScope === scope) return memory;
    // M-028: 中身の変わる画像も、画面内の記憶が最後に分かった版と同じなら取り直さない（一覧の描き直しで通信を増やさない）。
    if (!immutable && memory?.batch && memory.rev && memory.mediaScope === scope
        && memory.mediaLocation === JSON.stringify(provider._dropboxLocation(normalized))
        && memory.rev === _listedRevision(provider, memory.readPath || normalized, LISTED_REVISION_MEMORY_MS)) return memory;
    const format = _thumbFormat(normalized);
    const candidates = window.MeldexCloudMediaPath?.candidates?.(normalized) || [normalized];
    let lastError = null;
    for (const candidate of candidates) {
      const location = _thumbLocation(provider, candidate);
      // 中身の変わる画像は、直近の一覧で版が分かっている時だけ、版をキーに端末へ保存・再利用する。
      const listedRev = immutable ? '' : _listedRevision(provider, candidate, LISTED_REVISION_FRESH_MS);
      const subtle = !!globalThis.crypto?.subtle;
      const persistentKey = immutable && subtle ? await _thumbPersistKey(scope, location, size) : '';
      const revKey = listedRev && subtle
        ? await _revPersistKey('thumbnail_rev_cache', scope, location, candidate, listedRev, _thumbDimensions(size), format) : '';
      const flightKey = persistentKey || revKey || JSON.stringify([scope, location.namespaceKind, location.path, size]);
      let work = THUMBNAIL_FLIGHTS.get(flightKey);
      const owner = !work;
      if (owner) {
        work = (async () => {
          let cache = null, blob = null, rev = '';
          if (persistentKey && globalThis.caches) {
            try {
              cache = await caches.open('meldex-image-thumbnails-v2');
              blob = await (await cache.match(persistentKey))?.blob() || null;
            } catch (_) {}
          } else if (revKey) {
            blob = (await _readRevBlob(THUMB_REV_CACHE, revKey))?.blob || null;
            if (blob) rev = listedRev;
          }
          const retained = !!blob;
          if (!blob) {
            let meta = null;
            ({ blob, rev, meta } = await _queueThumbBatch(location, size, options?.element, format));
            // 縮小版の応答には、そのファイルの今の版が付く。確認済みの版として覚える（get_metadata と同じ扱い）。
            // 一覧に出ていない場所の画像（ボードの画像カード等）も、描き直しのたびに縮小版を取り直さない。
            if (meta?.rev) provider._rememberMeta?.(candidate, meta);
          }
          if (await _thumbScope(provider) !== scope) throw new Error('画像の取得中にDropboxの接続先が変更されました');
          // 中身の変わる画像は、同じ版なら前の表示を使い回す（画面の作り直しで点滅させない）。
          const current = CACHE[key];
          if (!immutable && current?.batch && current.rev === rev && current.mediaScope === scope) return current;
          if (cache && !retained) {
            try { await cache.put(persistentKey, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } })); } catch (_) {}
          }
          // 応答の版が一覧と違う時は、古い版のキーへ保存しない（表示は取り直した今の版）。
          if (revKey && !retained && rev && rev === listedRev) {
            void _persistRevBlob(provider, THUMB_REV_CACHE, revKey, blob, 256 * 1024, THUMB_REV_MAX_ENTRIES);
          }
          const url = URL.createObjectURL(blob);
          const next = { path: normalized, cacheKey: key, url, mime: blob.type || 'image/png', size: blob.size, batch: true, rev,
            readPath: candidate, identity: 'batch:' + (persistentKey || rev), mediaScope: scope,
            mediaLocation: JSON.stringify(provider._dropboxLocation(normalized)) };
          CACHE[key] = next;
          if (current?.url?.startsWith('blob:') && current.url !== url) URL.revokeObjectURL(current.url);
          return next;
        })();
        THUMBNAIL_FLIGHTS.set(flightKey, work);
      }
      try {
        return await work;
      } catch (error) {
        lastError = error;
        if (!error?.notFound) throw error;
      } finally {
        if (owner && THUMBNAIL_FLIGHTS.get(flightKey) === work) THUMBNAIL_FLIGHTS.delete(flightKey);
      }
    }
    throw lastError || new Error('path/not_found/');
  }

  async function _ensureThumbnailUrl(pathLike, options) {
    const normalized = _extractRawPath(pathLike), size = _thumbnailSize(pathLike);
    const provider = await _provider();
    // M-028 段階2: 動画のサムネイルは先頭付近だけを読んで作る。動画全体を取得する経路（ensureRawUrl）へは落とさない。
    if (_runtime()?.isDropboxMode?.() && provider?._mediaCacheRecord && VIDEO_THUMB_EXTS.test(normalized)) {
      return _ensureVideoThumbnailUrl(provider, pathLike, normalized, size);
    }
    if (!_runtime()?.isDropboxMode?.() || !provider?._mediaCacheRecord
        || !/\.(?:png|jpe?g|webp|bmp|avif|gif|tiff?|ppm|svg|heic|heif)$/i.test(normalized)) {
      return ensureRawUrl(pathLike, options);
    }
    if (_thumbBatchSupported(provider, normalized)) {
      try {
        return await _ensureBatchedThumbnailUrl(provider, pathLike, normalized, size, options);
      } catch (error) {
        // 変換できない画像だけは従来の取り方（原寸から端末内で縮小）へ戻す。通信の失敗はそのまま返す
        // （1枚ずつの取り直しは回数制限を悪化させる）。
        if (!/^thumbnail\/(?:unsupported_extension|unsupported_image|conversion_error)/.test(String(error?.message || ''))) throw error;
      }
    }
    const candidates = window.MeldexCloudMediaPath?.candidates?.(normalized) || [normalized];
    let media, mediaPath, lastError;
    for (const candidate of candidates) {
      try {
        media = await provider._mediaCacheRecord(candidate);
        mediaPath = candidate;
        break;
      } catch (error) {
        if (!/path\/not_found|path_not_found|ファイルが見つかりません/.test(String(error?.message || ''))) throw error;
        lastError = error;
      }
    }
    if (!mediaPath) throw lastError;
    if (!media?.key) return ensureRawUrl(pathLike, options);
    const key = _thumbnailCacheKey(pathLike), persistentKey = media.key + '/thumbnail-v1-' + size;
    const memory = CACHE[key];
    if (memory?.identity === persistentKey) return memory;
    if (THUMBNAIL_FLIGHTS.has(persistentKey)) return THUMBNAIL_FLIGHTS.get(persistentKey);
    const work = (async () => {
      let cache, blob;
      try { cache = await caches.open('meldex-image-thumbnails-v1'); blob = await (await cache.match(persistentKey))?.blob(); } catch (_) {}
      const retained = !!blob;
      if (!blob) {
        blob = await provider._downloadThumbnail?.(mediaPath, size, media);
        const remote = !!blob;
        if (typeof createImageBitmap !== 'function') {
          if (!remote) return ensureRawUrl(pathLike, options);
        } else {
          const file = blob || await _getFileWithMediaFallback(provider, mediaPath);
          let bitmap;
          try {
            bitmap = await createImageBitmap(file);
            const scale = Math.min(1, size / bitmap.width, size / bitmap.height);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png')) || blob;
          } catch (_) { if (!remote) return ensureRawUrl(pathLike, options); }
          finally { bitmap?.close(); }
        }
        if (!blob) return ensureRawUrl(pathLike, options);
      }
      const current = await provider._mediaCacheRecord(mediaPath);
      if (current?.key !== media.key || current?.scope !== media.scope
          || provider._mediaScope !== media.scope) throw new Error('画像の取得中に接続先またはファイルの版が変更されました');
      // Reuse the existing bounded background trim, in a separate local store.
      if (cache && !retained) await provider._persistCachedFile({ cache, key: persistentKey, documentFile: true, maxBytes: 128 * 1024, maxEntries: 1024 }, blob);
      const published = await provider._mediaCacheRecord(mediaPath);
      if (published?.key !== media.key || published?.scope !== media.scope || provider._mediaScope !== media.scope) {
        throw new Error('画像の取得中に接続先またはファイルの版が変更されました');
      }
      const url = URL.createObjectURL(blob);
      const next = { path: normalized, cacheKey: key, url, mime: blob.type, size: blob.size,
        identity: persistentKey, mediaScope: media.scope, mediaLocation: JSON.stringify(provider._dropboxLocation(normalized)) };
      CACHE[key] = next;
      if (memory?.url?.startsWith('blob:')) URL.revokeObjectURL(memory.url);
      return next;
    })();
    THUMBNAIL_FLIGHTS.set(persistentKey, work);
    try { return await work; }
    finally { if (THUMBNAIL_FLIGHTS.get(persistentKey) === work) THUMBNAIL_FLIGHTS.delete(persistentKey); }
  }

  // ---- M-028 段階1: ビューワーの画像の段階表示 ----
  // 1) 一覧で取得済みの縮小版を即座に出す（peekThumbnailUrl。通信なし）。
  // 2) Dropboxの w2048h1536 の縮小版（写真はJPEG）へ差し替える（ensureViewerPreview）。
  // 3) 原寸は、拡大・アノテート等で要る時と裏の空き時間に取る（従来の ensureDisplayUrl）。
  // 原寸の寸法は get_metadata の include_media_info（写真の dimensions）で縮小版と並行して1往復で得て、
  // 縮小版と同じ版をキーに端末へ保存する（再訪時は通信なし）。寸法は縮小版の縦横比と照合し、合わなければ使わない。
  const PREVIEW_CONTROLS = new Map();
  // 待ち列の制御（gb-dropbox-auth.js）。先読みの取り消しは、取り消し不要の呼び出し元が加わった時点で無効にする。
  function _newQueueControl(options) {
    const priority = Number(options?.priority);
    return {
      priority: Number.isFinite(priority) ? priority : 1, keep: !options?.signal,
      signals: options?.signal ? [options.signal] : [], dropped: false,
      cancelled() {
        if (this.keep || !this.signals.length || !this.signals.every(signal => signal.aborted)) return false;
        this.dropped = true;
        return true;
      },
    };
  }
  function _joinQueueControl(control, options) {
    if (!control) return;
    if (!options?.signal) control.keep = true;
    else control.signals.push(options.signal);
    window.MeldexDropboxAuth?.promoteQueued?.(control, options?.priority);
  }

  async function _currentThumbScope(provider) {
    try { return await _thumbScope(provider); } catch (_) { return ''; }
  }

  async function peekThumbnailUrl(pathLike) {
    if (!_runtime()?.isDropboxMode?.() || !_runtime()?.isBrowserDataMode?.()) return '';
    const shared = await _sharedImageOwner();
    if (shared) {
      if (typeof shared.owner.peekThumbnailUrl !== 'function') return '';
      const url = await shared.owner.peekThumbnailUrl(pathLike);
      const current = await _sharedImageOwner();
      return current && current.owner === shared.owner && current.scope === shared.scope ? url : '';
    }
    const normalized = _extractRawPath(pathLike);
    if (!normalized || normalized.startsWith('zip:')) return '';
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!provider?._dropboxLocation) return '';
    const scope = await _currentThumbScope(provider);
    if (!scope) return '';
    const location = JSON.stringify(provider._dropboxLocation(normalized));
    const preview = CACHE[normalized + '#viewer-preview'];
    if (preview?.url && preview.mediaScope === scope && preview.mediaLocation === location) return preview.url;
    let best = null;
    for (const key of Object.keys(CACHE)) {
      if (!key.startsWith(normalized + '#thumbnail-')) continue;
      const entry = CACHE[key];
      if (!entry?.url?.startsWith('blob:') || entry.mediaScope !== scope || entry.mediaLocation !== location) continue;
      const size = Number(key.slice(key.lastIndexOf('-') + 1)) || 0;
      if (!best || size > best.size) best = { size, entry };
    }
    if (!best) return '';
    // 一覧で別の版が分かっている時は、古い版の縮小版を出さない。
    const known = _listedRevision(provider, best.entry.readPath || normalized, LISTED_REVISION_MEMORY_MS);
    if (best.entry.rev && known && known !== best.entry.rev) return '';
    return best.entry.url;
  }

  function _dimensionsFromMediaInfo(meta) {
    const info = meta?.media_info;
    if (!info || info['.tag'] !== 'metadata') return null;
    const dimensions = info.metadata?.dimensions;
    const width = Number(dimensions?.width), height = Number(dimensions?.height);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // 原寸の寸法を縮小版の縦横比と照合する。向き（EXIF）で縦横が入れ替わる場合も受け付ける。
  function _originalSizeFor(preview, dimensions) {
    if (!preview?.width || !preview?.height) return null;
    if (dimensions) {
      const ratio = preview.width / preview.height;
      const same = dimensions.width / dimensions.height;
      const swapped = dimensions.height / dimensions.width;
      const close = value => Math.abs(value - ratio) / ratio < 0.02;
      if (close(same) && dimensions.width >= preview.width - 1) return { width: dimensions.width, height: dimensions.height };
      if (close(swapped) && dimensions.height >= preview.width - 1) return { width: dimensions.height, height: dimensions.width };
    }
    // Dropboxの縮小（mode: strict）は縮めるだけで拡大しない。枠（2048×1536）に届いていない縮小版は原寸と同じ寸法。
    if (preview.width < 2040 && preview.height < 1528) return { width: preview.width, height: preview.height };
    return null;
  }

  async function _blobPixelSize(blob) {
    if (typeof createImageBitmap !== 'function') return null;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
      return { width: bitmap.width, height: bitmap.height };
    } catch (_) { return null; }
    finally { try { bitmap?.close?.(); } catch (_) {} }
  }

  async function ensureViewerPreview(pathLike, options = {}) {
    if (!_runtime()?.isDropboxMode?.() || !_runtime()?.isBrowserDataMode?.()) return null;
    const shared = await _sharedImageOwner();
    if (shared) {
      if (typeof shared.owner.ensureViewerPreview !== 'function') return null;
      const result = await shared.owner.ensureViewerPreview(pathLike, options);
      const current = await _sharedImageOwner();
      if (!current || current.owner !== shared.owner || current.scope !== shared.scope) {
        throw new Error('画像の取得中にDropboxの保存先が変更されました');
      }
      return result;
    }
    const normalized = _extractRawPath(pathLike);
    if (!normalized || normalized.startsWith('zip:') || !THUMB_BATCH_EXTS.test(normalized)) return null;
    const provider = await _provider();
    if (!provider?._mediaCacheRecord || !provider._downloadThumbnail || !provider._dropboxLocation) return null;
    const queue = { priority: options.priority, signal: options.signal };
    const memoryKey = normalized + '#viewer-preview';
    const candidates = window.MeldexCloudMediaPath?.candidates?.(normalized) || [normalized];
    let lastError = null;
    for (const candidate of candidates) {
      let media;
      try {
        media = await provider._mediaCacheRecord(candidate, false, null, queue);
      } catch (error) {
        if (!/path\/not_found|path_not_found|ファイルが見つかりません/.test(String(error?.message || ''))) throw error;
        lastError = error;
        continue;
      }
      // 版の分からない保存先・20MBを超える写真（Dropboxが縮小版を作らない）は原寸で表示する。
      if (!media?.meta?.rev || !media.scope || Number(media.meta.size) > 20 * 1024 * 1024) return null;
      const scope = await _thumbScope(provider);
      const format = _thumbFormat(candidate);
      const location = _thumbLocation(provider, candidate);
      const dimensions = _thumbDimensions(VIEWER_PREVIEW_SIZE);
      const persistentKey = globalThis.crypto?.subtle
        ? await _revPersistKey('viewer_preview_cache', scope, location, candidate, media.meta.rev, dimensions, format) : '';
      const memory = CACHE[memoryKey];
      if (memory?.viewerPreview && memory.identity === (persistentKey || media.meta.rev) && memory.mediaScope === scope) return memory;
      const flightKey = 'preview:' + (persistentKey || JSON.stringify([scope, location.namespaceKind, location.path, media.meta.rev]));
      let work = THUMBNAIL_FLIGHTS.get(flightKey);
      let control = PREVIEW_CONTROLS.get(flightKey);
      if (work && control?.dropped) work = null;
      const owner = !work;
      if (!owner) _joinQueueControl(control, options);
      if (owner) {
        control = _newQueueControl(options);
        PREVIEW_CONTROLS.set(flightKey, control);
        const flightQueue = { queueControl: control };
        work = (async () => {
          let blob = null, original = null, preview = null;
          const saved = await _readRevBlob(VIEWER_PREVIEW_CACHE, persistentKey);
          if (saved?.blob) {
            blob = saved.blob;
            const width = Number(saved.headers.get('x-meldex-original-width')) || 0;
            const height = Number(saved.headers.get('x-meldex-original-height')) || 0;
            original = width > 0 && height > 0 ? { width, height } : null;
            preview = {
              width: Number(saved.headers.get('x-meldex-preview-width')) || 0,
              height: Number(saved.headers.get('x-meldex-preview-height')) || 0,
            };
          } else {
            // 縮小版と原寸の寸法を並行して1往復ずつで取る（どちらも表示中の画像の順位で送る）。
            const metaRequest = provider._rpc('files/get_metadata', {
              path: location.path, include_media_info: true, include_deleted: false, include_has_explicit_shared_members: false,
            }, { ...provider._dropboxLocation(candidate), skipMissingGuard: true, ...flightQueue }).catch(error => ({ __error: error }));
            blob = await provider._downloadThumbnail(candidate, VIEWER_PREVIEW_SIZE, media, flightQueue);
            const meta = await metaRequest;
            if (meta?.__error) {
              if (/no_permission|not_found|insufficient_scope|invalid_access_token|expired_access_token|もう一度接続|再度接続/.test(String(meta.__error?.message || ''))) throw meta.__error;
            } else if (meta && meta.rev && meta.rev !== media.meta.rev) {
              // 一覧より新しい版がある。古い版の縮小版は出さず、原寸の取得（版を確かめる）に任せる。
              provider._rememberMeta?.(candidate, meta);
              throw new Error('画像の取得中にファイルの版が変更されました');
            }
            if (!blob) return null;
            preview = await _blobPixelSize(blob);
            original = _originalSizeFor(preview, meta && !meta.__error ? _dimensionsFromMediaInfo(meta) : null);
            if (persistentKey) {
              const headers = { 'x-meldex-preview-width': String(preview?.width || 0), 'x-meldex-preview-height': String(preview?.height || 0) };
              if (original) Object.assign(headers, { 'x-meldex-original-width': String(original.width), 'x-meldex-original-height': String(original.height) });
              void _persistRevBlob(provider, VIEWER_PREVIEW_CACHE, persistentKey, blob, 4 * 1024 * 1024, VIEWER_PREVIEW_MAX_ENTRIES, headers);
            }
          }
          if (await _thumbScope(provider) !== scope || provider._mediaScope !== media.scope) {
            throw new Error('画像の取得中にDropboxの接続先が変更されました');
          }
          if (_listedRevision(provider, candidate, LISTED_REVISION_MEMORY_MS) && _listedRevision(provider, candidate, LISTED_REVISION_MEMORY_MS) !== media.meta.rev) {
            throw new Error('画像の取得中にファイルの版が変更されました');
          }
          const current = CACHE[memoryKey];
          const url = URL.createObjectURL(blob);
          const next = { path: normalized, cacheKey: memoryKey, url, mime: blob.type, size: blob.size, viewerPreview: true,
            rev: media.meta.rev, readPath: candidate, identity: persistentKey || media.meta.rev, mediaScope: scope,
            mediaLocation: JSON.stringify(provider._dropboxLocation(normalized)),
            originalWidth: original?.width || 0, originalHeight: original?.height || 0,
            previewWidth: preview?.width || 0, previewHeight: preview?.height || 0 };
          CACHE[memoryKey] = next;
          if (current?.url?.startsWith('blob:') && current.url !== url) URL.revokeObjectURL(current.url);
          return next;
        })();
        THUMBNAIL_FLIGHTS.set(flightKey, work);
      }
      try {
        return await work;
      } catch (error) {
        if (/^(?:unsupported_extension|unsupported_image|conversion_error)(?:\/|$)/.test(String(error?.message || ''))) return null;
        throw error;
      } finally {
        if (owner && THUMBNAIL_FLIGHTS.get(flightKey) === work) {
          THUMBNAIL_FLIGHTS.delete(flightKey);
          PREVIEW_CONTROLS.delete(flightKey);
        }
      }
    }
    if (lastError) throw lastError;
    return null;
  }

  // ---- M-028 段階2: 動画・音声・PDFを読み込みながら表示する（方針3）・動画のサムネイル（方針4） ----
  // ・Dropboxの一時リンク（files/get_temporary_link）は「ブラウザで直接表示するのに使うべきでない」と仕様にあるため使わない。
  //   代わりに、同じオリジンの中継（sw.js の __meldex_stream__）へ <video>・<audio>・PDF.js を向け、中継が通常の
  //   files/download に範囲指定（Range）を付けて読む。公開されるリンクを作らず、接続の鍵は同じオリジンの中継にだけ渡す。
  // ・中継の住所は推測できない番号で、画面内の記憶にだけ置く（記録・共有・書き出し・ログへ出さない）。アカウント・保存先・
  //   パス・版ごとに使い回し、アカウント切替・接続の解除・改名・移動・削除で捨てる。中継は応答の版が登録した版と違えば返さない。
  // ・中継が無い（初回の読み込み直後・PWA無効）時や、Dropboxが範囲指定に応えない・ブラウザから読めないと分かった時は、
  //   従来どおり全体を取得する（呼び出し側の戻り道）。
  // ・小さいファイル（4MB以下）は従来どおり全体を取得して端末へ保存する（再訪を通信なしにするため）。
  const STREAM_MIN_BYTES = 4 * 1024 * 1024;
  const STREAM_ROUTE = '__meldex_stream__/';
  const STREAM_LINKS = new Map();      // [scope, 名前空間, パス, 版] → 登録
  const STREAM_REGISTRY = new Map();   // 中継の番号 → 登録
  const STREAM_UNAVAILABLE_MS = 10 * 60 * 1000;
  let streamUnavailableUntil = 0;
  // 動画（gb-cloud-fetch.js の動画サムネイルの対象と同じ）。再生できない形式は作れずアイコンのまま（全体は取らない）。
  const VIDEO_THUMB_EXTS = /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv|wmv|mpg|mpeg)$/i;
  const STREAM_EXTS = /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv|wmv|mpg|mpeg|mp3|m4a|aac|wav|ogg|oga|opus|flac|pdf)$/i;
  let videoThumbActive = 0;
  const VIDEO_THUMB_QUEUE = [];
  // 動画サムネイルを作れなかった版（再生できない形式・読み込めないなど）は、
  // 画面の描き直しのたびに読み直さない（10分・画面内の記憶だけ。版が変われば作り直す）。
  const VIDEO_THUMB_FAILURE_MS = 10 * 60 * 1000;
  const VIDEO_THUMB_FAILURES = new Map();

  function _dropStreamLinks(predicate) {
    for (const [key, entry] of STREAM_LINKS) {
      if (!predicate || predicate(entry)) {
        STREAM_LINKS.delete(key);
        STREAM_REGISTRY.delete(entry.id);
      }
    }
  }

  window.addEventListener?.('meldex:dropbox-auth-session-changed', event => {
    const detail = event?.detail || {};
    if (detail.connected && (!lastThumbAccount || detail.accountId === lastThumbAccount)) return;
    _dropStreamLinks();
    VIDEO_THUMB_FAILURES.clear();
    streamUnavailableUntil = 0;
  });

  function _streamRandomId() {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  }

  // 中継（sw.js）からの問い合わせ: 番号に対応する files/download の要求の中身を返す。知らない番号には答えない
  // （ビューワーの iframe や別のタブも問い合わせを受けるため、持ち主だけが答える）。
  async function _describeStream(id, refresh) {
    const entry = STREAM_REGISTRY.get(String(id || ''));
    if (!entry) return { ok: false, unknown: true };
    const provider = await _provider();
    const auth = window.MeldexDropboxAuth;
    if (!provider || typeof auth?.contentDownloadRequest !== 'function') return { ok: false };
    if (entry.download) {
      if (provider !== entry.provider || provider.getVaultPath?.() !== entry.vaultPath || entry.expires <= Date.now()) {
        _dropStreamLinks(item => item.id === entry.id);
        return { ok: false, gone: true };
      }
      const request = await auth.contentDownloadRequest({ path: entry.dropboxPath },
        { namespaceKind: entry.namespaceKind, refresh: !!refresh });
      return { ok: true, url: request.url, headers: request.headers, mime: entry.mime, download: entry.download };
    }
    if (await _thumbScope(provider) !== entry.scope) {
      _dropStreamLinks(item => item.id === entry.id);
      return { ok: false, gone: true };
    }
    // 開いた時の版を `rev:` で指して読む。再生中に上書きされても、開いた版の続きを読み続けられる
    // （保存先の名前で読むと、新しい版の長さに合わない範囲の要求が416になり再生が止まる。2026-12-02 実Dropboxで確認）。
    const request = await auth.contentDownloadRequest({ path: entry.rev ? 'rev:' + entry.rev : entry.dropboxPath },
      { namespaceKind: entry.namespaceKind, refresh: !!refresh });
    return { ok: true, url: request.url, headers: request.headers, size: entry.size, rev: entry.rev, mime: entry.mime };
  }

  function makeDownloadUrl(pathLike) {
    const cached = getCachedRawUrl(pathLike);
    if (cached) return cached;
    const path = _extractRawPath(pathLike);
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (!path || path.startsWith('zip:') || !provider?._dropboxLocation || !_streamRelayReady()) return '';
    const location = provider._dropboxLocation(path);
    const id = _streamRandomId();
    const name = path.split('/').pop() || 'file';
    const key = 'download:' + id;
    const entry = { id, key, provider, path, vaultPath: provider.getVaultPath?.(), dropboxPath: location.path,
      namespaceKind: location.namespaceKind || '', mime: _mimeFromPath(path), download: name, expires: Date.now() + 120000 };
    _dropStreamLinks(item => item.download && item.expires <= Date.now());
    STREAM_REGISTRY.set(id, entry);
    STREAM_LINKS.set(key, entry);
    while (STREAM_LINKS.size > 256) {
      const [oldKey, oldEntry] = STREAM_LINKS.entries().next().value;
      STREAM_LINKS.delete(oldKey);
      STREAM_REGISTRY.delete(oldEntry.id);
    }
    return new URL('./' + STREAM_ROUTE + id + '/' + encodeURIComponent(name), document.baseURI).href;
  }

  try {
    navigator.serviceWorker?.addEventListener?.('message', event => {
      const data = event?.data || {};
      if (data.type === 'MELDEX_STREAM_UNAVAILABLE') {
        // Dropboxが範囲指定に応えない・ブラウザから読めない環境。暫く中継を使わず、従来の全体取得にする。
        streamUnavailableUntil = Date.now() + STREAM_UNAVAILABLE_MS;
        // 理由（ブラウザから読めない／範囲指定に応えない）は切り分け用に残す（鍵や保存先は含まない）。
        try { window.__meldexStreamUnavailableReason = String(data.reason || 'unknown').slice(0, 40); } catch (_) {}
        return;
      }
      if (data.type !== 'MELDEX_STREAM_DESCRIBE') return;
      const port = event.ports?.[0];
      if (!port) return;
      _describeStream(data.id, data.refresh)
        .then(reply => port.postMessage(reply), () => port.postMessage({ ok: false }));
    });
  } catch (_) { /* 中継の無い環境 */ }

  function _streamRelayReady() {
    try {
      return !!navigator.serviceWorker?.controller && Date.now() >= streamUnavailableUntil && !!globalThis.crypto?.getRandomValues;
    } catch (_) { return false; }
  }

  function invalidateStreamUrl(pathLike) {
    const normalized = _extractRawPath(pathLike);
    if (!normalized) return;
    _dropStreamLinks(entry => entry.path === normalized || entry.readPath === normalized);
    // ビューワーの iframe は本体が登録した中継を使う（ensureStreamUrl の委譲）。本体側に残った分も捨てる。
    try {
      const host = window.parent;
      if (host && host !== window && host.location.origin === location.origin) host.MeldexPwaFileUrl?.invalidateStreamUrl?.(pathLike);
    } catch (_) { /* 別オリジンの親には触れない */ }
  }

  async function ensureStreamUrl(pathLike, options = {}) {
    if (!_runtime()?.isDropboxMode?.() || !_runtime()?.isBrowserDataMode?.()) return null;
    const shared = await _sharedImageOwner();
    if (shared) {
      if (typeof shared.owner.ensureStreamUrl !== 'function') return null;
      const result = await shared.owner.ensureStreamUrl(pathLike, options);
      const current = await _sharedImageOwner();
      if (!current || current.owner !== shared.owner || current.scope !== shared.scope) {
        throw new Error('ファイルの取得中にDropboxの保存先が変更されました');
      }
      return result;
    }
    if (!_streamRelayReady()) return null;
    const normalized = _extractRawPath(pathLike);
    if (!normalized || normalized.startsWith('zip:') || !STREAM_EXTS.test(normalized)) return null;
    const provider = await _provider();
    if (!provider?._mediaCacheRecord || !provider._dropboxLocation) return null;
    const queue = { priority: options.priority, signal: options.signal };
    const minBytes = Number.isFinite(Number(options.minBytes)) ? Number(options.minBytes) : STREAM_MIN_BYTES;
    const candidates = window.MeldexCloudMediaPath?.candidates?.(normalized) || [normalized];
    let lastError = null;
    for (const candidate of candidates) {
      let media;
      try {
        media = await provider._mediaCacheRecord(candidate, false, null, queue);
      } catch (error) {
        if (!/path\/not_found|path_not_found|ファイルが見つかりません/.test(String(error?.message || ''))) throw error;
        lastError = error;
        continue;
      }
      const meta = media?.meta || provider._metaCache?.get?.(candidate);
      if (!meta?.rev || Number(meta.size || 0) <= minBytes) return null;
      const scope = await _thumbScope(provider);
      const location = provider._dropboxLocation(candidate);
      const key = JSON.stringify([scope, location.namespaceKind || '', location.path, meta.rev]);
      const known = STREAM_LINKS.get(key);
      if (known && STREAM_REGISTRY.get(known.id) === known) return known.result;
      const id = _streamRandomId();
      const name = String(candidate).split('/').pop() || 'file';
      const url = new URL('./' + STREAM_ROUTE + id + '/' + encodeURIComponent(name), document.baseURI).href;
      const result = { path: normalized, url, streamed: true, rev: String(meta.rev), size: Number(meta.size || 0),
        mime: _mimeFromPath(candidate) };
      const entry = { id, key, path: normalized, readPath: candidate, scope, dropboxPath: location.path,
        namespaceKind: location.namespaceKind || '', rev: result.rev, size: result.size, mime: result.mime, result };
      STREAM_LINKS.set(key, entry);
      STREAM_REGISTRY.set(id, entry);
      while (STREAM_LINKS.size > 256) {
        const [oldKey, oldEntry] = STREAM_LINKS.entries().next().value;
        STREAM_LINKS.delete(oldKey);
        STREAM_REGISTRY.delete(oldEntry.id);
      }
      return result;
    }
    if (lastError) throw lastError;
    return null;
  }

  function _waitMediaEvent(element, eventName, timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = 0;
      const finish = (callback, value) => {
        clearTimeout(timer);
        element.removeEventListener(eventName, onReady);
        element.removeEventListener('error', onError);
        callback(value);
      };
      const onReady = () => finish(resolve);
      const onError = () => finish(reject, new Error('動画のフレームを読み込めません'));
      element.addEventListener(eventName, onReady);
      element.addEventListener('error', onError);
      timer = setTimeout(() => finish(reject, new Error('動画サムネイルの生成がタイムアウトしました')), timeoutMs);
    });
  }

  // 動画の先頭付近だけを読み、1コマを縮小画像にする。リンクの配信元がCORSを許さない時は描画が汚染されるため作らない
  // （全体のダウンロードへは戻さない。カードは種類のアイコンのまま）。
  async function _videoFrameFromLink(link, size) {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    try {
      // preload=metadata では、回線が遅いと最初のコマを読む前に読み込みを休む（loadeddata が来ない）。
      // 寸法と長さが分かった時点でシークし、そのコマに要る範囲だけを読ませる。
      const metadata = _waitMediaEvent(video, 'loadedmetadata', 20000);
      video.src = link;
      video.load();
      await metadata;
      const duration = Number(video.duration);
      if (Number.isFinite(duration) && duration > 0.5) {
        const seeked = _waitMediaEvent(video, 'seeked', 20000);
        video.currentTime = Math.min(1, duration * 0.1);
        await seeked;
      }
      if (video.readyState < 2) {
        const loaded = _waitMediaEvent(video, 'loadeddata', 20000);
        video.preload = 'auto';
        await loaded;
      }
      const sourceWidth = Math.max(1, video.videoWidth || 1);
      const sourceHeight = Math.max(1, video.videoHeight || 1);
      const scale = Math.min(1, size / Math.max(sourceWidth, sourceHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sourceWidth * scale));
      canvas.height = Math.max(1, Math.round(sourceHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('動画サムネイルの描画先を作成できません');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      return await new Promise((resolve, reject) => {
        try {
          canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('動画サムネイルを画像化できません')), 'image/jpeg', 0.84);
        } catch (error) { reject(error); }
      });
    } finally {
      video.removeAttribute('src');
      try { video.load(); } catch (_) {}
    }
  }

  function _runVideoThumbJob(work) {
    return new Promise((resolve, reject) => {
      VIDEO_THUMB_QUEUE.push({ work, resolve, reject });
      const drain = () => {
        while (videoThumbActive < 2 && VIDEO_THUMB_QUEUE.length) {
          const job = VIDEO_THUMB_QUEUE.shift();
          videoThumbActive += 1;
          Promise.resolve().then(job.work).then(job.resolve, job.reject).finally(() => { videoThumbActive -= 1; drain(); });
        }
      };
      drain();
    });
  }

  async function _ensureVideoThumbnailUrl(provider, pathLike, normalized, size) {
    const scope = await _thumbScope(provider);
    const key = _thumbnailCacheKey(pathLike);
    const candidates = window.MeldexCloudMediaPath?.candidates?.(normalized) || [normalized];
    let lastError = null;
    for (const candidate of candidates) {
      let media;
      try {
        media = await provider._mediaCacheRecord(candidate, false, null, { priority: 1 });
      } catch (error) {
        if (!/path\/not_found|path_not_found|ファイルが見つかりません/.test(String(error?.message || ''))) throw error;
        lastError = error;
        continue;
      }
      const meta = media?.meta || provider._metaCache?.get?.(candidate);
      if (!meta?.rev) throw new Error('動画の版を確認できません');
      const location = _thumbLocation(provider, candidate);
      const memory = CACHE[key];
      if (memory?.videoThumbnail && memory.rev === meta.rev && memory.mediaScope === scope) return memory;
      const revKey = globalThis.crypto?.subtle
        ? await _revPersistKey('video_thumbnail_rev_cache', scope, location, candidate, meta.rev, String(size), 'jpeg') : '';
      const flightKey = 'video-thumb:' + (revKey || JSON.stringify([scope, location.path, meta.rev, size]));
      // 作れない理由（配信元の拒否・再生できない形式）は大きさに依らないので、版ごとに覚える。
      const failureKey = JSON.stringify([scope, location.namespaceKind || '', location.path, meta.rev]);
      const failedAt = VIDEO_THUMB_FAILURES.get(failureKey);
      if (failedAt && Date.now() - failedAt < VIDEO_THUMB_FAILURE_MS) throw new Error('この動画のサムネイルは作成できません');
      let work = THUMBNAIL_FLIGHTS.get(flightKey);
      const owner = !work;
      if (owner) {
        work = (async () => {
          let blob = (await _readRevBlob(THUMB_REV_CACHE, revKey))?.blob || null;
          const retained = !!blob;
          if (!blob) {
            blob = await _runVideoThumbJob(async () => {
              // 順番待ちの間に別の大きさで作れなかったと分かった版は、リンクを取りに行かない。
              const failed = VIDEO_THUMB_FAILURES.get(failureKey);
              if (failed && Date.now() - failed < VIDEO_THUMB_FAILURE_MS) throw new Error('この動画のサムネイルは作成できません');
              const stream = await ensureStreamUrl(candidate, { priority: 1, minBytes: 0 });
              if (!stream?.url) throw new Error('動画の読み込み先を用意できません');
              try {
                return await _videoFrameFromLink(stream.url, size);
              } catch (error) {
                // 期限切れなどで読めなかったリンクは捨て、この版は暫く作り直さない（描き直しで取り直さない）。
                invalidateStreamUrl(candidate);
                VIDEO_THUMB_FAILURES.set(failureKey, Date.now());
                while (VIDEO_THUMB_FAILURES.size > 256) VIDEO_THUMB_FAILURES.delete(VIDEO_THUMB_FAILURES.keys().next().value);
                throw error;
              }
            });
          }
          if (await _thumbScope(provider) !== scope) throw new Error('動画の取得中にDropboxの接続先が変更されました');
          if (revKey && !retained) void _persistRevBlob(provider, THUMB_REV_CACHE, revKey, blob, 256 * 1024, THUMB_REV_MAX_ENTRIES);
          const current = CACHE[key];
          const url = URL.createObjectURL(blob);
          const next = { path: normalized, cacheKey: key, url, mime: blob.type || 'image/jpeg', size: blob.size, videoThumbnail: true,
            batch: true, rev: meta.rev, readPath: candidate, identity: 'video:' + (revKey || meta.rev), mediaScope: scope,
            mediaLocation: JSON.stringify(provider._dropboxLocation(normalized)) };
          CACHE[key] = next;
          if (current?.url?.startsWith('blob:') && current.url !== url) URL.revokeObjectURL(current.url);
          return next;
        })();
        THUMBNAIL_FLIGHTS.set(flightKey, work);
      }
      try {
        return await work;
      } finally {
        if (owner && THUMBNAIL_FLIGHTS.get(flightKey) === work) THUMBNAIL_FLIGHTS.delete(flightKey);
      }
    }
    throw lastError || new Error('path/not_found/');
  }

  // 見つからないと確定した表示用ファイルの短時間の記憶（2026-12-15）。
  // 実体の無い画像25枚のボードで、全体の描き直しのたびに1枚につき2回（計50回）のDropboxへの確認が
  // 繰り返されていた。「見つからない」と確定した場所だけを短時間覚え、同じ場所を問い合わせ直さない。
  // 通信の失敗・回数制限・権限の失効は覚えない。保存先（場所と領域）ごとに分け、改名・移動・削除・コピー・
  // 書き込み・接続や保存フォルダの変更・「画像を再指定」・利用者の再読み込み操作（fresh）で破棄する。
  const MISSING_MEMORY_MS = 60000;
  const MISSING_MEMORY_LIMIT = 2000;
  const MISSING = new Map();

  function _missingKey(direct) {
    if (!_runtime()?.isDropboxMode?.()) return '';
    const normalized = _extractRawPath(direct);
    if (!normalized || normalized.startsWith('zip:')) return '';
    const auth = window.MeldexDropboxAuth;
    return JSON.stringify([auth?.getVaultPath?.() || '', auth?.getVaultNamespaceKind?.() || '', normalized.toLowerCase()]);
  }

  function _isConfirmedMissing(error) {
    return /path\/not_found|path_not_found|ファイルが見つかりません/.test(String(error?.message || error));
  }

  function forgetMissing() {
    MISSING.clear();
  }

  async function ensureDisplayUrl(pathLike, options) {
    const direct = String(pathLike || '').trim();
    if (!direct) return { path: '', url: '' };
    if (_isDirectUrl(direct)) return { path: '', url: direct };
    const missingKey = _missingKey(direct);
    if (missingKey) {
      if (options?.fresh) MISSING.delete(missingKey);
      else if (MISSING.get(missingKey) > Date.now()) throw new Error('path/not_found/ ファイルが見つかりません: ' + _extractRawPath(direct));
      else MISSING.delete(missingKey);
    }
    try {
      if (_thumbnailSize(direct) && _runtime()?.isBrowserDataMode?.()) return await _ensureThumbnailUrl(direct, options);
      return await ensureRawUrl(direct, options);
    } catch (error) {
      if (missingKey && _isConfirmedMissing(error)) {
        if (MISSING.size >= MISSING_MEMORY_LIMIT) MISSING.delete(MISSING.keys().next().value);
        MISSING.set(missingKey, Date.now() + MISSING_MEMORY_MS);
      }
      throw error;
    }
  }

  function _sameResourceUrl(left, right) {
    const a = String(left || '').trim();
    const b = String(right || '').trim();
    if (a === b) return true;
    if (!a || !b) return false;
    try {
      return new URL(a, document.baseURI || window.location.href).href === new URL(b, document.baseURI || window.location.href).href;
    } catch {
      return false;
    }
  }

  function _setElementUrlIfChanged(element, propName, nextValue) {
    const next = String(nextValue || '');
    if (!element || !next) return false;
    const currentProp = String(element[propName] || '');
    const currentAttr = String(element.getAttribute?.(propName) || '');
    if (_sameResourceUrl(currentProp, next) || _sameResourceUrl(currentAttr, next)) return false;
    element[propName] = next;
    return true;
  }

  function applyToElement(element, pathLike, propName) {
    const target = element;
    const prop = propName || 'src';
    if (!target) return Promise.resolve({ path: '', url: '' });
    const requests = ELEMENT_REQUESTS.get(target) || {};
    const request = {};
    requests[prop] = request;
    ELEMENT_REQUESTS.set(target, requests);
    const current = displayUrl(pathLike);
    // A browser has no native /api/file-raw endpoint. Wait for the provider
    // URL instead of starting a doomed HTTP request before the blob is ready.
    if (current && !_runtime()?.isBrowserDataMode?.()) {
      _setElementUrlIfChanged(target, prop, current);
    }
    return _warmImage(pathLike).then(cached => {
      const ownsTarget = () => target.isConnected && requests[prop] === request;
      if (cached && ownsTarget()) _setElementUrlIfChanged(target, prop, cached.url);
      const refresh = () => {
        if (cached && !ownsTarget()) return cached;
        return ensureDisplayUrl(pathLike, { element: target }).then(info => {
          if (ownsTarget() && info?.url) _setElementUrlIfChanged(target, prop, info.url);
          return info;
        }).catch(error => {
          // Keep the last image through temporary network failures, but never
          // keep a confirmed deleted/inaccessible file visible.
          if (cached && /path\/(?:not_found|no_permission)|path_not_found|invalid_access_token|expired_access_token|再度接続|もう一度接続|保存先が変更|接続先が変更/.test(String(error?.message || error?.code || ''))) {
            if (CACHE[cached.cacheKey || cached.path] === cached) _clearCachePath(cached.path, false);
            if (ownsTarget()) {
              target.removeAttribute(prop);
              target.dispatchEvent(new Event('error'));
            }
            return { path: '', url: '' };
          }
          return cached || { path: '', url: '' };
        });
      };
      const refreshing = cached ? _queueImageRefresh(refresh) : refresh();
      return cached || refreshing;
    });
  }

  function _clearCachePath(path, isFolder) {
    const normalized = _normalizeLocalPath(path);
    Object.keys(CACHE).forEach((key) => {
      if (key === normalized || CACHE[key]?.path === normalized || (isFolder && key.startsWith(normalized + '/'))) {
        const url = CACHE[key]?.url;
        if (url && url.startsWith('blob:')) {
          try { URL.revokeObjectURL(url); } catch {}
        }
        delete CACHE[key];
      }
    });
  }

  function _rewriteInternalPath(value) {
    return window.MeldexResourceUrl?.rewriteInternalUrl?.(value) || value;
  }

  function _setAttrIfChanged(element, attrName, nextValue) {
    const next = String(nextValue || '');
    if (!next) return false;
    if (String(element.getAttribute(attrName) || '') === next) return false;
    element.setAttribute(attrName, next);
    return true;
  }

  function _rewriteAttr(element, attrName) {
    const raw = element.getAttribute(attrName);
    if (!raw) return;
    const isThumbnail = /\/(?:api\/)?thumbnail\?/.test(raw);
    if (!_runtime()?.isBrowserDataMode?.() && _looksLikeFileRawUrl(raw)) {
      try {
        // This query selects the script-free HTML response policy. Rebuilding
        // its URL from just "path" would restore the opaque, image-blocking view.
        if (new URL(raw, document.baseURI || window.location.href).searchParams.get('static_preview') === '1') return;
      } catch {}
    }
    if (_looksLikeFileRawUrl(raw) || isThumbnail) {
      if (isThumbnail && !_runtime()?.isBrowserDataMode?.()) return;
      applyToElement(element, raw, attrName === 'href' ? 'href' : attrName);
      return;
    }
    if (/\/viewer(\.html)?\?/.test(raw) || /\/(?:pdf-viewer|slideshow)(\.html)?\?/.test(raw)) {
      _setAttrIfChanged(element, attrName, _rewriteInternalPath(raw));
      return;
    }
    if (/\/api\/team\/avatar\//.test(raw)) {
      try {
        const parsed = new URL(raw, document.baseURI || window.location.href);
        const name = decodeURIComponent(parsed.pathname.split('/').pop() || '');
        const folder = parsed.searchParams.get('folder') || '';
        const next = window.MeldexDataAccess?.team?.avatarUrl?.(name, { folder }) || raw;
        if (next) _setAttrIfChanged(element, attrName, next);
      } catch {}
      return;
    }
    if (/\/api\/auth\/avatar\//.test(raw)) {
      try {
        const parsed = new URL(raw, document.baseURI || window.location.href);
        const name = decodeURIComponent(parsed.pathname.split('/').pop() || '');
        const next = window.MeldexDataAccess?.team?.authAvatarUrl?.(name, {}) || raw;
        if (next) _setAttrIfChanged(element, attrName, next);
      } catch {}
    }
  }

  function _rewriteStyle(element) {
    const styleValue = element.getAttribute('style');
    if (!styleValue || (!RAW_URL_RE.test(styleValue) && !MEDIA_URL_RE.test(styleValue) && !THUMB_URL_RE.test(styleValue) && !ARCHIVE_FILE_URL_RE.test(styleValue))) {
      RAW_URL_RE.lastIndex = 0;
      MEDIA_URL_RE.lastIndex = 0;
      THUMB_URL_RE.lastIndex = 0;
      ARCHIVE_FILE_URL_RE.lastIndex = 0;
      return;
    }
    RAW_URL_RE.lastIndex = 0;
    MEDIA_URL_RE.lastIndex = 0;
    THUMB_URL_RE.lastIndex = 0;
    ARCHIVE_FILE_URL_RE.lastIndex = 0;
    // Custom properties are also persisted as theme settings. Their source
    // references must survive reload; only rendered CSS uses transient blobs.
    for (const property of Array.from(element.style)) {
      const value = element.style.getPropertyValue(property);
      if (property.startsWith('--') && !/url\s*\(/i.test(value)) continue;
      const matches = value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s'"\)]+))\s*\)/gi);
      for (const match of matches) {
        const urlText = match[1] ?? match[2] ?? match[3];
        const supported = [RAW_URL_RE, MEDIA_URL_RE, THUMB_URL_RE, ARCHIVE_FILE_URL_RE].some(pattern => {
          pattern.lastIndex = 0;
          const found = pattern.test(urlText);
          pattern.lastIndex = 0;
          return found;
        });
        if (!supported) continue;
        ensureDisplayUrl(urlText).then((info) => {
          const current = element.style.getPropertyValue(property);
          if (!current.includes(urlText) || !info?.url) return;
          const next = current.replaceAll(urlText, info.url);
          if (next !== current) element.style.setProperty(property, next, element.style.getPropertyPriority(property));
        }).catch(() => {});
      }
    }
  }

  function _processElement(element) {
    if (!(element instanceof HTMLElement)) return;
    ['src', 'href'].forEach((attrName) => {
      if (element.hasAttribute(attrName)) _rewriteAttr(element, attrName);
    });
    if (element.hasAttribute('style')) _rewriteStyle(element);
  }

  function _processNode(node) {
    if (!(node instanceof HTMLElement)) return;
    _processElement(node);
    // インライン書式のうち変換対象になるのは url(...) を含むものだけ。
    // 行高・列幅だけを持つ大量のセルを JS に列挙しない。
    node.querySelectorAll?.('[src],[href],[style*="url" i]').forEach((element) => _processElement(element));
  }

  function _startObserver() {
    const onMutations = records => {
      // 段組みの組み直しのように同じ要素を何度も付け替える更新では、1回の通知に同じ要素が
      // 繰り返し現れる。走査は「いま画面につながっている最も外側の追加要素」ごとに1回で足りる
      // （内側は外側の走査に含まれ、外された要素は表示されない）。
      const added = new Set();
      records.forEach((record) => {
        if (record.type === 'attributes' && record.target instanceof HTMLElement) _processElement(record.target);
        record.addedNodes.forEach((node) => {
          if (node instanceof HTMLElement && node.isConnected) added.add(node);
        });
      });
      added.forEach((node) => {
        if (added.size > 1) {
          for (let parent = node.parentElement; parent; parent = parent.parentElement) {
            if (added.has(parent)) return;
          }
        }
        _processNode(node);
      });
    };
    const observer = new MutationObserver(window.GBMutationBus?.deferWhileDragging(onMutations, { skipSettledRootMoves: true }) || onMutations);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['src', 'href', 'style'],
    });
    _processNode(document.body || document.documentElement);
  }

  // 見つからない記憶の破棄: ファイルの書き込み・改名（ほかの画面や取り込みが実体を置いた時にすぐ読めるように）、
  // 保存フォルダの台帳やDropboxの接続の変更（PC上の場所の読み替え先が変わる）。
  if (typeof window.addEventListener === 'function') {
    ['meldex:paths-written', 'meldex:file-path-renamed', 'meldex:batch-paths-renamed',
      'meldex:workspaces-changed', 'meldex:dropbox-auth-session-changed'].forEach(type => window.addEventListener(type, forgetMissing));
  }

  PATH_MUTATION_HOOKS.push(async (event) => {
    forgetMissing();
    const oldPath = _normalizeLocalPath(event?.oldPath || event?.path || '');
    const newPath = _normalizeLocalPath(event?.newPath || '');
    if (!oldPath) return;
    // M-028: 版をキーにした縮小版・ビューワーの縮小版の端末保存も、改名・削除したパスの分を捨てる。
    const oldKey = oldPath.toLowerCase();
    if (event?.action !== 'copy') _purgeRevCaches(path => path === oldKey || (!!event?.isFolder && path.startsWith(oldKey + '/')));
    // M-028 段階2: 中継の登録も捨てる（改名・移動・削除の後に古い場所を読まない）。
    if (event?.action !== 'copy') _dropStreamLinks(entry => [entry.path, entry.readPath].some(path => path === oldPath || (!!event?.isFolder && path.startsWith(oldPath + '/'))));
    if (event?.action === 'delete' || !newPath) {
      _clearCachePath(oldPath, !!event?.isFolder);
      return;
    }
    Object.keys(CACHE).forEach((key) => {
      if (CACHE[key]?.cacheKey && (CACHE[key].path === oldPath || event?.isFolder && CACHE[key].path.startsWith(oldPath + '/'))) {
        try { URL.revokeObjectURL(CACHE[key].url); } catch (_) {}
        delete CACHE[key];
        return;
      }
      if (key === oldPath || (event?.isFolder && key.startsWith(oldPath + '/'))) {
        const rewritten = key === oldPath ? newPath : (newPath + key.slice(oldPath.length));
        CACHE[rewritten] = { ...CACHE[key], path: rewritten };
        delete CACHE[key];
      }
    });
  });

  window.MeldexPwaFileUrl = window.MeldexPwaFileUrl || {
    extractPath: _extractRawPath,
    ensureRawUrl,
    ensureDisplayUrl,
    forgetMissing,
    getCachedRawUrl,
    makeDownloadUrl,
    displayUrl,
    applyToElement,
    peekThumbnailUrl,
    ensureViewerPreview,
    ensureStreamUrl,
    invalidateStreamUrl,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _startObserver, { once: true });
  else _startObserver();
})();
