(function () {
  let mediaTrimTimer = null;
  let mediaTrimRunning = false;
  let mediaTrimDirty = false;
  const documentTrims = new Map();
  const folderSnapshotLimit = 256;
  const folderSnapshotEntryLimit = 5000;
  const noteRevisitCacheName = 'meldex-note-revisit-metadata-v1';
  const noteRevisitMetadataLimit = 512;
  let folderSnapshotDatabase;

  function openFolderSnapshots() {
    if (!globalThis.indexedDB) return Promise.resolve(null);
    if (!folderSnapshotDatabase) {
      folderSnapshotDatabase = new Promise(resolve => {
        const request = indexedDB.open('meldex-dropbox-folder-snapshots', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('folders').createIndex('touched', 'touched');
        };
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => { database.close(); folderSnapshotDatabase = null; };
          resolve(database);
        };
        request.onerror = request.onblocked = () => resolve(null);
      }).catch(() => null);
    }
    return folderSnapshotDatabase;
  }

  async function folderSnapshotTransaction(mode, operation) {
    try {
      const database = await openFolderSnapshots();
      if (!database) return null;
      return await new Promise((resolve, reject) => {
        const transaction = database.transaction('folders', mode);
        const getResult = operation(transaction.objectStore('folders'));
        transaction.oncomplete = () => resolve(getResult?.() ?? null);
        transaction.onabort = () => reject(transaction.error);
      });
    } catch (_) {
      return null;
    }
  }

  // 全階層の一覧を覚えておく上限。超えると毎回最初から読み直す（2万件だと21,000件のソースフォルダで
  // 取り込み中に42ページを読み直していた、2026-12-03。開発用ソースフォルダ等の80ページ・約16万件も保持できるよう25万件にする）。
  const REFERENCE_SNAPSHOT_MAX_ENTRIES = 250000;

  function readFolderSnapshot(key) {
    return folderSnapshotTransaction('readonly', store => {
      const request = store.get(key);
      return () => request.result;
    });
  }

  function writeFolderSnapshot(key, before, next, isCurrent) {
    return folderSnapshotTransaction('readwrite', store => {
      let accepted = false;
      const current = store.get(key);
      current.onsuccess = () => {
        // Another tab may have advanced this cursor while the network was pending.
        if (!isCurrent() || (current.result?.cursor || '') !== (before?.cursor || '')) return;
        accepted = true;
        if (!next) { store.delete(key); return; }
        store.put(next, key);
        const count = store.count();
        count.onsuccess = () => {
          let remaining = count.result - folderSnapshotLimit;
          if (remaining <= 0) return;
          const oldest = store.index('touched').openKeyCursor();
          oldest.onsuccess = () => {
            const row = oldest.result;
            if (!row || remaining <= 0) return;
            store.delete(row.primaryKey);
            remaining -= 1;
            row.continue();
          };
        };
      };
      return () => accepted;
    });
  }

  function _scheduleDocumentTrim(cache, maxEntries) {
    if (documentTrims.has(maxEntries)) { documentTrims.get(maxEntries).dirty = true; return; }
    const job = { dirty: false };
    documentTrims.set(maxEntries, job);
    setTimeout(async () => {
      try {
        const keys = await cache.keys();
        for (const key of keys.slice(0, Math.max(0, keys.length - maxEntries))) await cache.delete(key);
      } catch (_) {}
      finally {
        documentTrims.delete(maxEntries);
        if (job.dirty) _scheduleDocumentTrim(cache, maxEntries);
      }
    }, 200);
  }
  function _scheduleMediaTrim(cache) {
    mediaTrimDirty = true;
    if (mediaTrimTimer !== null || mediaTrimRunning) return;
    mediaTrimTimer = setTimeout(async () => {
      mediaTrimTimer = null;
      mediaTrimRunning = true;
      mediaTrimDirty = false;
      try {
        const keys = await cache.keys();
        let total = 0;
        for (let index = keys.length - 1; index >= 0; index--) {
          if (keys.length - index > 2048) { await cache.delete(keys[index]); continue; }
          const entry = await cache.match(keys[index]);
          total += Number(entry?.headers.get('content-length') || 0);
          if (total > 256 * 1024 * 1024) await cache.delete(keys[index]);
        }
      } catch (_) { /* Cache eviction must never block image display. */ }
      finally {
        mediaTrimRunning = false;
        if (mediaTrimDirty) _scheduleMediaTrim(cache);
      }
    }, 200);
  }

  function _runtime() {
    return window.MeldexRuntimeAdapter;
  }

  // M-028: Dropboxの縮小版の形式。写真（JPEG等の透明部分を持たない形式）はJPEG、透明部分を持ち得る形式はPNG。
  function _thumbnailFormatForPath(path) {
    return /\.(?:jpe?g|jpe|jfif|ppm)$/i.test(String(path || '')) ? 'jpeg' : 'png';
  }
  window.MeldexThumbnailFormatForPath = _thumbnailFormatForPath;

  // M-028: 通信の待ち列の優先度と取り消し（gb-dropbox-auth.js の API_PRIORITY）を、読み取りの呼び出し元から渡す。
  function _queueOptions(options) {
    const out = {};
    if (options?.queueControl) out.queueControl = options.queueControl;
    if (Number.isFinite(Number(options?.priority)) && options?.priority !== null && options?.priority !== undefined) out.priority = Number(options.priority);
    if (options?.signal) out.signal = options.signal;
    return out;
  }

  function _auth() {
    return window.MeldexDropboxAuth;
  }

  function _resource() {
    return window.MeldexResourceUrl;
  }

  function _sourceRegistry() {
    return window.MeldexSourceFolderRegistry;
  }

  function _normalizeRelativePath(path) {
    return String(path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
  }

  function _joinPath() {
    return Array.from(arguments)
      .map((part) => _normalizeRelativePath(part))
      .filter(Boolean)
      .join('/');
  }

  function _basename(path) {
    const normalized = _normalizeRelativePath(path);
    if (!normalized) return '';
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? normalized.slice(index + 1) : normalized;
  }

  function _dirname(path) {
    const normalized = _normalizeRelativePath(path);
    if (!normalized.includes('/')) return '';
    return normalized.slice(0, normalized.lastIndexOf('/'));
  }

  function _mimeFromPath(path) {
    const ext = _basename(path).split('.').pop().toLowerCase();
    return {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      bmp: 'image/bmp',
      avif: 'image/avif',
      ico: 'image/x-icon',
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

  function _jsonDate(value) {
    const time = Date.parse(String(value || ''));
    return Number.isFinite(time) ? time : Date.now();
  }

  function _safeJsonParse(text, fallbackValue) {
    try {
      return JSON.parse(String(text || ''));
    } catch {
      return fallbackValue;
    }
  }

  function _accountId(account) {
    return String(account?.account_id || account?.accountId || '').trim();
  }

  function _accountName(account) {
    return String(account?.name?.display_name || account?.email || account?.account_id || '').trim();
  }

  function _allocatedBytes(spaceUsage) {
    const allocation = spaceUsage?.allocation || {};
    const candidates = [
      allocation.allocated,
      allocation.user_within_team_space_allocated,
      allocation.team_space_allocated,
    ];
    for (const value of candidates) {
      const numeric = Number(value || 0);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return 0;
  }

  function _spaceUsageSnapshot(spaceUsage, account, vaultMeta) {
    const used = Number(spaceUsage?.used || 0);
    const allocated = _allocatedBytes(spaceUsage);
    const ratio = allocated > 0 ? used / allocated : 0;
    return {
      ok: true,
      kind: 'meldex-space-usage',
      ownerId: String(vaultMeta?.ownerId || _accountId(account) || ''),
      ownerName: String(vaultMeta?.ownerName || _accountName(account) || ''),
      accountId: _accountId(account),
      accountName: _accountName(account),
      used,
      allocated,
      ratio,
      allocationTag: String(spaceUsage?.allocation?.['.tag'] || ''),
      rawAllocation: spaceUsage?.allocation || null,
      updatedAt: new Date().toISOString(),
      source: 'owner-live',
    };
  }

  function _isStaleIso(value, maxAgeMs) {
    const time = Date.parse(String(value || ''));
    return !Number.isFinite(time) || (Date.now() - time) > maxAgeMs;
  }

  function _isDropboxConflictError(err) {
    return /conflict|too_many_write_operations|path\/conflict/i.test(err?.message || '');
  }

  function _isDropboxNotFoundError(err) {
    return /not_found|not found|path_lookup/i.test(err?.message || '');
  }

  // Dropboxが「その場所に何も無い」と答えた時だけ（権限・形式違い・一時障害は含めない）
  function _isDropboxMissingFolderError(err) {
    return err?.httpStatus === 409 && /^path\/not_found(?:\/|$)/i.test(String(err?.message || ''));
  }

  // 計画書 app/docs/note-editor-regression-performance-conflict-plan-2026-08-01.md
  // §5 工程2-D項目7・工程2-B項目1〜2「正規化内容hash（サーバー側と同じ規則）」。
  // サーバー側 meldex_file_safety.canonical_text_for_conflict_compare の
  // 対応する部分集合をクライアント側で再現する（Dropbox直接書込経路には
  // Pythonサーバーが介在しないため、同じ規則をクライアント側にも持つ必要がある）。
  // - `.md`: 改行コード（CRLF/CR）の表記ゆれのみ吸収する最小限の正規化
  // - それ以外（バイナリ等）: 正規化しない。バイト列同士の完全一致で比較する
  // 文書ID対象4形式（.mel-board等）の正規化はサーバー専用処理に依存するため、
  // クライアント側では対象外のまま安全側（=別内容扱い）に倒す。
  function _canonicalizeBytesForCompare(relativePath, bytes) {
    const lower = String(relativePath || '').toLowerCase();
    if (!lower.endsWith('.md')) return bytes;
    try {
      const text = new TextDecoder('utf-8').decode(bytes);
      const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      return new TextEncoder().encode(normalized);
    } catch (_) {
      return bytes;
    }
  }

  async function _canonicalContentHash(relativePath, bytes) {
    if (!globalThis.crypto?.subtle) return '';
    try {
      const canonical = _canonicalizeBytesForCompare(relativePath, bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', canonical);
      return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (_) {
      return '';
    }
  }

  function _conflictBackupDocumentId() {
    const random = globalThis.crypto?.randomUUID?.().replace(/-/g, '')
      || `${Math.random().toString(16).slice(2)}${Date.now().toString(36)}`;
    return `dropbox-write-conflict-${random}`.slice(0, 128).replace(/[^A-Za-z0-9_-]/g, '');
  }

  function _normalizeHandleOptions(options) {
    if (typeof options === 'boolean') return { create: options };
    return options || {};
  }

  function _cacheableDocumentPath(path) {
    const relative = path.replace(/^__dropbox_root__\/[^/]+\/?/, '');
    return /\.(md|json|csv|txt|html?)$/i.test(relative)
      && !relative.split('/').some(part => part.startsWith('.')
        || part.startsWith('_') && !/^_meldex_sheet\.cloud(?:\.manifest|\.shard-\d+)?\.json$/i.test(part));
  }

  // 大規模シートの分割ファイル（シャード）。版ごとに端末内へ保存し、再読み込み後の取り直しを省く。
  const sheetShardCacheName = 'meldex-sheet-shard-files-v1';
  const SHEET_SHARD_CACHE_MAX_ENTRIES = 768;
  function _isSheetShardPath(path) {
    return /(?:^|\/)_meldex_sheet\.cloud\.shard-\d+\.json$/i.test(String(path || ''));
  }

  const DROPBOX_FILE_CACHE_TTL_MS = 20 * 1000;
  const DROPBOX_FILE_CACHE_MAX_ENTRIES = 2048;
  const DROPBOX_FILE_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
  const DROPBOX_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
  // Dropbox の単発アップロード上限は150MB。境界ぎりぎりを避けて分割へ切り替える。
  const DROPBOX_SINGLE_UPLOAD_MAX_BYTES = 140 * 1024 * 1024;
  // 分割送信の1回あたりのサイズ（Dropbox の推奨は4MBの倍数）。
  const DROPBOX_UPLOAD_CHUNK_BYTES = 32 * 1024 * 1024;
  const DROPBOX_LIST_CACHE_TTL_MS = 30000;
  const DROPBOX_LIST_CACHE_MAX_ENTRIES = 256;

  function _apiUrl(path, query) {
    if (_resource()?.apiUrl) return _resource().apiUrl(path, query);
    const relative = '/api' + (String(path || '').startsWith('/') ? String(path || '') : ('/' + String(path || '')));
    const url = new URL(relative, document.baseURI || window.location.href);
    if (query && typeof query === 'object') {
      Object.entries(query).forEach(([key, value]) => {
        if (value == null || value === '') return;
        url.searchParams.set(key, String(value));
      });
    }
    return url.toString();
  }

  async function _responseError(response) {
    const fallback = `HTTP ${response.status}: ${response.statusText}`;
    try {
      const text = await response.text();
      if (!text) return fallback;
      const parsed = _safeJsonParse(text, null);
      if (parsed && typeof parsed === 'object') {
        return parsed.detail || parsed.error || parsed.message || fallback;
      }
      return String(text || fallback);
    } catch {
      return fallback;
    }
  }

  async function _fetchJson(path, options) {
    const safeOptions = options || {};
    const requestInit = {
      method: safeOptions.method || 'GET',
      headers: { ...(safeOptions.headers || {}) },
    };
    if (safeOptions.body !== undefined) {
      requestInit.headers['Content-Type'] = 'application/json';
      requestInit.body = JSON.stringify(safeOptions.body);
    }
    const response = await fetch(_apiUrl(path, safeOptions.query), requestInit);
    const allowStatus = Array.isArray(safeOptions.allowStatus) ? safeOptions.allowStatus : [];
    if (allowStatus.includes(response.status)) return null;
    if (!response.ok) throw new Error(await _responseError(response));
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    return _safeJsonParse(text, text);
  }

  function _bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const chunk = bytes.subarray(offset, offset + chunkSize);
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  }

  function _legacyRenameExt(name) {
    const safeName = String(name || '');
    const lower = safeName.toLowerCase();
    if (lower.endsWith('.mel-scenario')) return '.mel-scenario';
    if (lower.endsWith('.mel-timer')) return '.mel-timer';
    if (lower.endsWith('.scriptnote.json')) return '.scriptnote.json';
    if (lower.endsWith('.timer.json')) return '.timer.json';
    const firstDot = safeName.indexOf('.');
    if (firstDot <= 0) return '';
    return safeName.includes('.', firstDot + 1) ? safeName.slice(firstDot) : safeName.slice(safeName.lastIndexOf('.'));
  }

  function _createFile(bytes, name, options) {
    const safeOptions = options || {};
    if (typeof File === 'function') {
      return new File([bytes], name, safeOptions);
    }
    const blob = new Blob([bytes], { type: safeOptions.type || 'application/octet-stream' });
    blob.name = name;
    blob.lastModified = safeOptions.lastModified || Date.now();
    return blob;
  }

  async function _toUint8Array(data) {
    if (data == null) return new Uint8Array();
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === 'string') return new TextEncoder().encode(data);
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    if (typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
    return new TextEncoder().encode(String(data));
  }

  const DROPBOX_HASH_BLOCK_BYTES = 4 * 1024 * 1024;
  async function _dropboxContentHash(data) {
    if (!globalThis.crypto?.subtle) return '';
    const raw = await _toUint8Array(data);
    const blockCount = Math.ceil(raw.byteLength / DROPBOX_HASH_BLOCK_BYTES);
    const concat = new Uint8Array(blockCount * 32);
    for (let index = 0; index < blockCount; index += 1) {
      const start = index * DROPBOX_HASH_BLOCK_BYTES;
      const slice = raw.subarray(start, Math.min(start + DROPBOX_HASH_BLOCK_BYTES, raw.byteLength));
      const blockDigest = await globalThis.crypto.subtle.digest('SHA-256', slice);
      concat.set(new Uint8Array(blockDigest), index * 32);
    }
    const overall = await globalThis.crypto.subtle.digest('SHA-256', concat);
    return Array.from(new Uint8Array(overall), b => b.toString(16).padStart(2, '0')).join('');
  }
  window.MeldexDropboxContentHash = _dropboxContentHash;

  // M-034: list_folder / get_metadata の応答に含まれる sharing_info.read_only と
  // file_lock_info を追加RPCゼロで記憶し、同期参照と書き込み前の 403/423 検査に使う。
  const _dropboxAccessMetaByRelPath = new Map();
  let dropboxAccessRefreshScheduled = false;
  function _queueDropboxAccessRefresh() {
    if (dropboxAccessRefreshScheduled) return;
    dropboxAccessRefreshScheduled = true;
    setTimeout(() => {
      dropboxAccessRefreshScheduled = false;
      window.refreshVisibleOutlinerLockState?.();
      window.refreshVisibleFolderLockState?.();
      window.MeldexFileLockBadge?.refreshAll?.();
    }, 0);
  }
  const _dropboxAccessMetaByRawPath = new Map();

  function _extractDropboxAccessMeta(meta) {
    const readOnly = Boolean(meta?.sharing_info?.read_only);
    const lockInfo = meta?.file_lock_info && typeof meta.file_lock_info === 'object'
      ? { ...meta.file_lock_info }
      : null;
    const dropboxLocked = Boolean(lockInfo?.is_locked && lockInfo?.is_lockholder === false);
    const dropboxLockholder = String(lockInfo?.lockholder_name || '');
    return {
      read_only: readOnly,
      file_lock_info: lockInfo,
      dropbox_locked: dropboxLocked,
      dropbox_lockholder: dropboxLockholder,
    };
  }

  function _normalizeDropboxRawLookupPath(rawPath) {
    const cleaned = String(rawPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
    if (!cleaned) return '';
    return (cleaned.startsWith('/') ? cleaned : '/' + cleaned).toLowerCase();
  }

  function _rememberDropboxAccessEntry(relativePath, meta) {
    const relKey = _normalizeRelativePath(relativePath).toLowerCase();
    const previous = _dropboxAccessMetaByRelPath.get(relKey);
    if (!meta || meta['.tag'] === 'deleted') {
      if (relKey) _dropboxAccessMetaByRelPath.delete(relKey);
      if (previous?.read_only || previous?.dropbox_locked) _queueDropboxAccessRefresh();
      return null;
    }
    const extracted = _extractDropboxAccessMeta(meta);
    const record = {
      ...extracted,
      hasSharingInfo: Boolean(meta.sharing_info && typeof meta.sharing_info === 'object'),
      isFolder: meta['.tag'] === 'folder',
    };
    if (!!previous?.read_only !== !!record.read_only || !!previous?.dropbox_locked !== !!record.dropbox_locked
        || (record.dropbox_locked && previous?.dropbox_lockholder !== record.dropbox_lockholder)) _queueDropboxAccessRefresh();
    if (_dropboxAccessMetaByRelPath.size >= 32768) _dropboxAccessMetaByRelPath.clear();
    if (_dropboxAccessMetaByRawPath.size >= 32768) _dropboxAccessMetaByRawPath.clear();
    if (relKey || relativePath === '') _dropboxAccessMetaByRelPath.set(relKey, record);
    const rawKey = _normalizeDropboxRawLookupPath(meta.path_lower || meta.path_display || '');
    if (rawKey) _dropboxAccessMetaByRawPath.set(rawKey, record);
    return extracted;
  }

  function _forgetDropboxAccessEntry(relativePath) {
    const relKey = _normalizeRelativePath(relativePath).toLowerCase();
    if (!relKey) {
      _dropboxAccessMetaByRelPath.clear();
      _dropboxAccessMetaByRawPath.clear();
      return;
    }
    _dropboxAccessMetaByRelPath.delete(relKey);
    const prefix = relKey + '/';
    for (const key of [..._dropboxAccessMetaByRelPath.keys()]) {
      if (key.startsWith(prefix)) _dropboxAccessMetaByRelPath.delete(key);
    }
  }

  function _lookupDropboxAccessExact(path, providerOverride = null) {
    const raw = String(path ?? '').trim();
    const relKey = _normalizeRelativePath(raw).toLowerCase();
    if (_dropboxAccessMetaByRelPath.has(relKey)) return _dropboxAccessMetaByRelPath.get(relKey);
    if (raw.startsWith('/')) {
      const rawKey = _normalizeDropboxRawLookupPath(raw);
      if (_dropboxAccessMetaByRawPath.has(rawKey)) return _dropboxAccessMetaByRawPath.get(rawKey);
    }
    const provider = providerOverride || window.MeldexStorageAdapter?.getProvider?.();
    if (provider && typeof provider._dropboxLocation === 'function') {
      try {
        const loc = provider._dropboxLocation(raw);
        const mappedRaw = _normalizeDropboxRawLookupPath(loc?.path || '');
        if (mappedRaw && _dropboxAccessMetaByRawPath.has(mappedRaw)) return _dropboxAccessMetaByRawPath.get(mappedRaw);
      } catch (_) {}
    }
    return null;
  }

  function isItemDropboxReadOnly(path, providerOverride = null) {
    if (!providerOverride && _runtime() && typeof _runtime().isDropboxMode === 'function' && !_runtime().isDropboxMode()) {
      return false;
    }
    const raw = String(path ?? '').trim();
    const exact = _lookupDropboxAccessExact(raw, providerOverride);
    if (exact) {
      if (exact.read_only) return true;
      if (exact.hasSharingInfo) return false;
    }
    // 親フォルダが sharing_info.read_only の場合は、まだ個別に get_metadata していない子や新規作成予定パスも閲覧専用と判定する。
    const rel = _normalizeRelativePath(raw);
    if (rel) {
      const parts = rel.split('/');
      for (let idx = parts.length - 1; idx >= 1; idx -= 1) {
        const ancestorRel = parts.slice(0, idx).join('/');
        const anc = _lookupDropboxAccessExact(ancestorRel, providerOverride);
        if (anc) {
          if (anc.read_only) return true;
          if (anc.hasSharingInfo) return false;
        }
      }
    }
    const ancRoot = _lookupDropboxAccessExact('', providerOverride);
    if (ancRoot?.read_only) return true;
    if (raw.startsWith('/')) {
      const rawNorm = _normalizeDropboxRawLookupPath(raw);
      const rawParts = rawNorm.split('/').filter(Boolean);
      for (let idx = rawParts.length - 1; idx >= 1; idx -= 1) {
        const ancRaw = '/' + rawParts.slice(0, idx).join('/');
        const anc = _dropboxAccessMetaByRawPath.get(ancRaw);
        if (anc) {
          if (anc.read_only) return true;
          if (anc.hasSharingInfo) return false;
        }
      }
    }
    return false;
  }

  function getItemDropboxLockInfo(path, providerOverride = null) {
    if (!providerOverride && _runtime() && typeof _runtime().isDropboxMode === 'function' && !_runtime().isDropboxMode()) {
      return null;
    }
    const exact = _lookupDropboxAccessExact(path, providerOverride);
    if (!exact?.file_lock_info) return null;
    return {
      ...exact.file_lock_info,
      is_locked: Boolean(exact.file_lock_info.is_locked),
      is_lockholder: exact.file_lock_info.is_lockholder,
      lockholder_name: exact.dropbox_lockholder,
      dropbox_locked: exact.dropbox_locked,
      dropbox_lockholder: exact.dropbox_lockholder,
    };
  }

  window.isItemDropboxReadOnly = isItemDropboxReadOnly;
  window.getItemDropboxLockInfo = getItemDropboxLockInfo;

  function _assertDropboxPathMutable(provider, relativePath, { checkLock = true } = {}) {
    if (isItemDropboxReadOnly(relativePath, provider)) {
      throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${relativePath || '/'}`), {
        status: 403,
        httpStatus: 403,
        code: 'dropbox_read_only',
        meldexCode: 'dropbox_read_only',
      });
    }
    if (checkLock) {
      const lock = getItemDropboxLockInfo(relativePath, provider);
      if (lock?.dropbox_locked) {
        const holder = lock.dropbox_lockholder ? `（ロック中: ${lock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${relativePath}`), {
          status: 423,
          httpStatus: 423,
          code: 'dropbox_file_locked',
          meldexCode: 'dropbox_file_locked',
          lockholder: lock.dropbox_lockholder,
          file_lock_info: lock,
        });
      }
    }
  }

  window.__MeldexStorageAdapterInternals = {
    _runtime,
    _resource,
    _normalizeRelativePath,
    _joinPath,
    _basename,
    _dirname,
    _mimeFromPath,
    _jsonDate,
    _normalizeHandleOptions,
    _apiUrl,
    _responseError,
    _fetchJson,
    _bytesToBase64,
    _legacyRenameExt,
    _createFile,
    _toUint8Array,
    _dropboxContentHash,
    _extractDropboxAccessMeta,
    isItemDropboxReadOnly,
    getItemDropboxLockInfo,
  };

  class DropboxWritable {
    constructor(provider, relativePath) {
      this.provider = provider;
      this.relativePath = relativePath;
      this.chunks = [];
    }

    async write(data) {
      this.chunks.push(await _toUint8Array(data));
    }

    async close() {
      const totalLength = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const bytes = new Uint8Array(totalLength);
      let offset = 0;
      this.chunks.forEach((chunk) => {
        bytes.set(chunk, offset);
        offset += chunk.length;
      });
      return this.provider.uploadBytes(this.relativePath, bytes);
    }
  }

  class DropboxFileHandle {
    constructor(provider, relativePath, listedStats, providerId, accessMeta) {
      this.provider = provider;
      this.path = _normalizeRelativePath(relativePath);
      this.name = _basename(this.path);
      this.kind = 'file';
      this.listedStats = listedStats;
      this.providerId = providerId;
      this.revision = String(accessMeta?.revision || accessMeta?.rev || provider?._metaCache?.get?.(this.path)?.rev || '');
      const resolvedAccess = accessMeta || _extractDropboxAccessMeta(provider?._metaCache?.get?.(this.path));
      this.read_only = resolvedAccess.read_only;
      this.file_lock_info = resolvedAccess.file_lock_info;
      this.dropbox_locked = resolvedAccess.dropbox_locked;
      this.dropbox_lockholder = resolvedAccess.dropbox_lockholder;
    }

    async getFile() {
      return this.provider.downloadAsFile(this.path);
    }

    async createWritable() {
      return new DropboxWritable(this.provider, this.path);
    }
  }

  class DropboxDirectoryHandle {
    constructor(provider, relativePath, providerId, accessMeta) {
      this.provider = provider;
      this.path = _normalizeRelativePath(relativePath);
      this.name = this.path ? _basename(this.path) : (provider.getVaultName() || 'vault');
      this.kind = 'directory';
      this.providerId = providerId;
      const resolvedAccess = accessMeta || _extractDropboxAccessMeta(provider?._metaCache?.get?.(this.path));
      this.read_only = resolvedAccess.read_only;
      this.file_lock_info = resolvedAccess.file_lock_info;
      this.dropbox_locked = resolvedAccess.dropbox_locked;
      this.dropbox_lockholder = resolvedAccess.dropbox_lockholder;
    }

    async getDirectoryHandle(name, options) {
      const targetPath = _joinPath(this.path, name);
      if (options?.create) await this.provider.ensureDirectory(targetPath);
      else await this.provider.assertDirectory(targetPath);
      return new DropboxDirectoryHandle(this.provider, targetPath);
    }

    async getFileHandle(name, options) {
      const targetPath = _joinPath(this.path, name);
      if (!options?.create) await this.provider.assertFile(targetPath);
      return this.provider._fileHandleFromCachedMeta(targetPath);
    }

    async *entries(options = {}) {
      const toHandle = entry => entry.kind === 'directory'
        ? new DropboxDirectoryHandle(this.provider, entry.path, entry.providerId, entry)
        : new DropboxFileHandle(this.provider, entry.path, {
          size: entry.size,
          modified: entry.modified,
          modifiedMs: _jsonDate(entry.modified),
        }, entry.providerId, entry);
      const entries = await this.provider.listEntries(this.path, {
        skipMissingGuard: options.skipMissingGuard,
        ...(typeof options.onFirstPage === 'function' ? {
          onFirstPage: (rows, isCurrent) => options.onFirstPage(rows.map(entry => [entry.name, toHandle(entry)]), isCurrent),
        } : {}),
      });
      for (const entry of entries) yield [entry.name, toHandle(entry)];
    }

    async removeEntry(name) {
      await this.provider.deletePath(_joinPath(this.path, name));
    }
  }

  // 覚えた一覧（パス → 情報）に、実際のDropbox上の場所からの索引を添えたもの。
  // 索引に入れるのは、場所で引かれた時に、前回より後に増えたパスの分だけ。
  // 以前は、覚えていないパスを1件引くたびに覚えた全件の場所を計算し直しており、ファイルの多い保存先では
  // 起動のたびに画面が1〜2分固まっていた（2026-12-16 利用者の報告）。
  class LocatedMetaMap extends Map {
    constructor() {
      super();
      this._byLocation = new Map();
      this._unplaced = new Set();
      this._samples = new Map();
      this._scope = null;
    }

    set(path, meta) {
      if (!this.has(path)) this._unplaced.add(path);
      return super.set(path, meta);
    }

    delete(path) {
      this._unplaced.delete(path);
      return super.delete(path);
    }

    clear() {
      super.clear();
      this._resetPlaces(null);
      this._samples.clear();
    }

    _resetPlaces(scope) {
      this._byLocation.clear();
      this._unplaced = new Set(this.keys());
      this._scope = scope;
    }

    // 場所の決まり方が変わったか（保存先・ソースフォルダ・アカウントの切替）を、領域ごとの代表1件で見分ける。
    placesFor(location, locate, sampleOf, accountScope) {
      const scopeNow = () => JSON.stringify([accountScope, ...[...this._samples.values()].map(locate)]);
      const scope = scopeNow();
      if (this._scope !== scope) this._resetPlaces(scope);
      const sampled = this._samples.size;
      for (const path of this._unplaced) {
        const sample = sampleOf(path);
        if (!this._samples.has(sample)) this._samples.set(sample, sample);
        const place = locate(path);
        if (!place) continue;
        const paths = this._byLocation.get(place);
        if (!paths) this._byLocation.set(place, new Set([path]));
        else { paths.delete(path); paths.add(path); }
      }
      this._unplaced.clear();
      if (this._samples.size !== sampled) this._scope = scopeNow();
      const found = this._byLocation.get(location);
      if (!found) return undefined;
      for (const path of found) {
        if (this.has(path)) return path;
        found.delete(path);
      }
      return undefined;
    }
  }

  class DropboxStorageProvider {
    constructor() {
      this.rootHandle = null;
      this._metaCache = new LocatedMetaMap();
      // M-026: Dropboxの番号 → 一覧・照会で覚えたパス。引くときは _metaCache の同じパスの番号と照合する
      // （消えた・移動した記録は照合で外れる）ので、ここを個別に消す必要はない。
      this._idPathIndex = new Map();
      this._metaCheckedAt = new Map();
      this._fileCache = new Map();
      this._fileDownloadInFlight = new Map();
      this._mediaChecks = new Map();
      this._mediaScope = '';
      this._listCache = new Map();
      this._listInFlight = new Map();
      this._listCacheGeneration = 0;
      this._folderSnapshotGeneration = 0;
      this._folderListingScope = '';
      this._folderViewSnapshots = new Map();
      this._referenceMetadataSnapshots = new Map();
      window.addEventListener?.('meldex:dropbox-auth-session-changed', event => {
        const previousAccount = _safeJsonParse(this._folderListingScope, [])?.[0];
        // 同じアカウントのトークン更新（他のタブからの知らせを含む）は保存先を変えない。
        // ここで世代を進めると、実行中の一覧・参照の確認が「保存先が変更されました」で
        // 失敗し、削除前の参照確認が「Meldex内部でエラー」で止まっていた（2026-12-01）。
        if (event.detail?.connected && previousAccount && event.detail.accountId === previousAccount) return;
        this._folderSnapshotGeneration += 1;
        this._folderListingScope = '';
        this._folderViewSnapshots.clear();
        this._referenceMetadataSnapshots.clear();
        this._mediaScope = '';
        this._forgetListCache('');
        this._metaCache.clear();
        this._metaCheckedAt.clear();
        _forgetDropboxAccessEntry('');
        this._forgetFileCache('');
        if (!event.detail?.connected || (previousAccount && event.detail.accountId !== previousAccount)) {
          void folderSnapshotTransaction('readwrite', store => { store.clear(); });
          void globalThis.caches?.delete(noteRevisitCacheName).catch(() => {});
        }
      });
      this._recentConflictCopies = new Map();
    }

    static isSupported() {
      return true;
    }

    getVaultPath() {
      return _auth()?.getVaultPath?.() || '';
    }

    getVaultName() {
      const vaultPath = this.getVaultPath();
      return vaultPath ? vaultPath.split('/').filter(Boolean).pop() : '';
    }

    _dropboxLocation(relativePath) {
      const registry = _sourceRegistry();
      if (registry?.resolveDropboxLocation) {
        const location = registry.resolveDropboxLocation(relativePath, this.getVaultPath());
        return _auth()?.resolveFileLocation?.(location.path, location.namespaceKind) || location;
      }
      if (registry?.resolveDropboxPath) {
        return {
          path: registry.resolveDropboxPath(relativePath, this.getVaultPath()),
          namespaceKind: 'home',
        };
      }
      const vaultPath = this.getVaultPath();
      if (!vaultPath) throw new Error('Dropboxの保存先フォルダが未設定です');
      const relative = _normalizeRelativePath(relativePath);
      return {
        path: relative ? (vaultPath + '/' + relative) : vaultPath,
        namespaceKind: _auth()?.getVaultNamespaceKind?.() === 'team_root' ? 'team_root' : 'home',
      };
    }

    _dropboxPath(relativePath) {
      return this._dropboxLocation(relativePath).path;
    }

    _relativeFromDropboxPath(pathDisplay, sourceId) {
      const registry = _sourceRegistry();
      if (!sourceId && this.getVaultPath()) {
        const base = this._dropboxLocation('').path.replace(/\/+$/, '');
        const raw = String(pathDisplay || '').replace(/\\/g, '/');
        if (raw.toLowerCase() === base.toLowerCase()) return '';
        if (raw.toLowerCase().startsWith(base.toLowerCase() + '/')) return raw.slice(base.length + 1);
      }
      if (registry?.virtualPathFromDropboxPath) return registry.virtualPathFromDropboxPath(pathDisplay, sourceId);
      const vaultPath = this.getVaultPath().toLowerCase();
      const raw = String(pathDisplay || '').replace(/\\/g, '/');
      const lower = raw.toLowerCase();
      if (lower === vaultPath) return '';
      if (lower.startsWith(vaultPath + '/')) return raw.slice(vaultPath.length + 1);
      return raw.replace(/^\/+/, '');
    }

    async _rpc(route, body, location) {
      const freshMissingCheck = !!location?.freshMissingCheck;
      const directFolderRead = !!location?.directFolderRead;
      // Skip only the parent-list cache hint for strict reads. Server access
      // and the caller's identity/revision checks still run on the real reply.
      let skipMissingGuard = !!location?.skipMissingGuard;
      // ホームを同じ保管庫で確認済みなら、直後の保管庫一覧・メタデータの
      // ためにアカウント直下を再度一覧しない。対象の RPC は必ず行う。
      if (!skipMissingGuard && !freshMissingCheck && (route === 'files/list_folder' || route === 'files/get_metadata')
          && body?.path && body.path === this.getVaultPath()) {
        const home = this._metaCheckedAt.get('MeldexHome');
        skipMissingGuard = !!home && Date.now() - home.at < 30000
          && this._metaCache.get('MeldexHome')?.['.tag'] === 'folder'
          && home.location === JSON.stringify(this._dropboxLocation('MeldexHome'))
          && location?.namespaceKind === this._dropboxLocation('').namespaceKind;
      }
      const queue = _queueOptions(location);
      if (location && _auth()?.resolveFileLocation) {
        await _auth().getCurrentAccount(false);
        const resolved = _auth().resolveFileLocation(location.path, location.namespaceKind);
        const mapOne = rawValue => {
          if (typeof rawValue !== 'string' || !rawValue || rawValue.startsWith('id:') || rawValue.startsWith('rev:')) return rawValue;
          const mapped = _auth().resolveFileLocation(rawValue, location.namespaceKind);
          if (mapped.namespaceKind !== resolved.namespaceKind) throw new Error('異なるDropbox領域間のファイル操作には対応していません');
          return mapped.path;
        };
        const paths = {};
        for (const key of ['path', 'from_path', 'to_path']) {
          if (typeof body?.[key] !== 'string') continue;
          paths[key] = mapOne(body[key]);
        }
        if (Array.isArray(body?.entries)) {
          paths.entries = body.entries.map(entry => {
            if (!entry || typeof entry !== 'object') return entry;
            const nextEntry = { ...entry };
            for (const key of ['path', 'from_path', 'to_path']) {
              if (typeof nextEntry[key] === 'string') nextEntry[key] = mapOne(nextEntry[key]);
            }
            return nextEntry;
          });
        }
        body = body ? { ...body, ...paths } : body;
        location = resolved;
      }
      return _auth().apiRpc(route, body, {
        namespaceKind: location?.namespaceKind || 'home',
        checkMissing: !skipMissingGuard && (route === 'files/list_folder' || route === 'files/get_metadata'),
        freshMissingCheck,
        directFolderRead,
        ...queue,
      });
    }

    async _content(route, arg, init, location) {
      const skipMissingGuard = !!location?.skipMissingGuard;
      const queue = _queueOptions(location);
      if (location && _auth()?.resolveFileLocation) {
        await _auth().getCurrentAccount(false);
        const resolved = _auth().resolveFileLocation(location.path, location.namespaceKind);
        if (arg?.path === location.path && typeof arg?.path === 'string'
            && !arg.path.startsWith('id:') && !arg.path.startsWith('rev:')) {
          arg = { ...arg, path: resolved.path };
        }
        location = resolved;
      }
      return _auth().apiContent(route, arg, init, {
        namespaceKind: location?.namespaceKind || 'home',
        checkMissing: route === 'files/download' && !skipMissingGuard,
        ...queue,
      });
    }

    _rememberMeta(relativePath, meta) {
      const path = _normalizeRelativePath(relativePath);
      // Upload/download return FileMetadata directly: its subtype discriminator
      // is optional. Only files have a revision; retain explicit folder/deleted
      // tags and malformed records so they still fail the normal file checks.
      const cached = meta && !Object.prototype.hasOwnProperty.call(meta, '.tag')
        && typeof meta.rev === 'string' && meta.rev
        ? { ...meta, '.tag': 'file' } : meta;
      this._metaCache.set(path, cached || null);
      if (cached && typeof cached.id === 'string' && /^id:[A-Za-z0-9_-]+$/.test(cached.id)) this._idPathIndex.set(cached.id, path);
      this._metaCheckedAt.set(path, { at: Date.now(), location: JSON.stringify(this._dropboxLocation(path)) });
      _rememberDropboxAccessEntry(path, cached);
    }

    _locationCacheKey(relativePath) {
      try {
        const loc = this._dropboxLocation(relativePath);
        if (!loc || typeof loc.path !== 'string') return '';
        return `${loc.namespaceKind || 'home'}:${loc.path.replace(/\/+$/, '').toLowerCase()}`;
      } catch {
        return '';
      }
    }

    _findCachedMeta(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      if (this._metaCache.has(normalized)) return { hit: true, meta: this._metaCache.get(normalized), key: normalized };
      const targetLoc = this._locationCacheKey(normalized);
      if (!targetLoc) return { hit: false, meta: undefined };
      const registry = _sourceRegistry();
      const known = this._metaCache.placesFor(targetLoc, path => this._locationCacheKey(path), path => {
        if (registry?.isDesktopDrivePath?.(path)) return path;
        const source = registry?.parseSourcePath?.(path);
        return source ? path.split('/').slice(0, 2).join('/') : '';
      }, _auth()?.fileLocationScope?.() || '');
      return known === undefined ? { hit: false, meta: undefined } : { hit: true, meta: this._metaCache.get(known), key: known };
    }

    // M-026: 通信せずに分かる範囲の番号とパス（一覧・照会・保存の応答で覚えたもの）。分からなければ空。
    knownIdForPath(relativePath) {
      const { hit, meta } = this._findCachedMeta(relativePath);
      const id = hit && meta && typeof meta.id === 'string' ? meta.id : '';
      return /^id:[A-Za-z0-9_-]+$/.test(id) ? id : '';
    }

    knownPathForId(id) {
      if (!/^id:[A-Za-z0-9_-]+$/.test(String(id || ''))) return null;
      const path = this._idPathIndex.get(id);
      if (path == null) return null;
      const meta = this._metaCache.get(path);
      return meta && meta.id === id ? path : null;
    }

    _fileCacheMetaKey(meta) {
      return String(meta?.rev || meta?.content_hash || meta?.server_modified || meta?.client_modified || '');
    }

    _rememberDownloadedFile(relativePath, file, meta, options = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const size = Number(file?.size || meta?.size || 0);
      if (!normalized || !file || size > DROPBOX_FILE_CACHE_MAX_BYTES) {
        this._fileCache.delete(normalized);
        return;
      }
      this._fileCache.set(normalized, {
        file,
        metaKey: this._fileCacheMetaKey(meta),
        providerId: String(meta?.id || ''),
        revision: String(meta?.rev || ''),
        verifiedSnapshot: options.verifiedSnapshot === true,
        accountId: options.accountId || '',
        metadata: options.accountId ? { ...meta } : null,
        sourceOnly: options.sourceOnly === true,
        size,
        location: JSON.stringify(this._dropboxLocation(normalized)),
        at: Date.now(),
      });
      let total = [...this._fileCache.values()].reduce((sum, entry) => sum + entry.size, 0);
      while (this._fileCache.size > DROPBOX_FILE_CACHE_MAX_ENTRIES || total > DROPBOX_FILE_CACHE_TOTAL_BYTES) {
        const firstKey = this._fileCache.keys().next().value;
        if (!firstKey) break;
        total -= this._fileCache.get(firstKey).size;
        this._fileCache.delete(firstKey);
      }
    }

    _cachedDownloadedFile(relativePath, revisionValidated = false) {
      const normalized = _normalizeRelativePath(relativePath);
      const cached = this._fileCache.get(normalized);
      if (!cached) return null;
      if (cached.sourceOnly) return null;
      if (!revisionValidated && Date.now() - Number(cached.at || 0) > DROPBOX_FILE_CACHE_TTL_MS) {
        this._fileCache.delete(normalized);
        return null;
      }
      if (this._metaCache.has(normalized)) {
        const meta = this._metaCache.get(normalized);
        if (!meta || meta['.tag'] !== 'file') {
          this._fileCache.delete(normalized);
          return null;
        }
        const currentMetaKey = this._fileCacheMetaKey(meta);
        if (cached.metaKey && currentMetaKey && cached.metaKey !== currentMetaKey) {
          this._fileCache.delete(normalized);
          return null;
        }
      }
      this._fileCache.delete(normalized);
      this._fileCache.set(normalized, { ...cached, at: Date.now() });
      return cached.file;
    }

    _forgetFileCache(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      for (const [key, value] of this._mediaChecks) {
        if (!normalized || value.path === normalized || value.path.startsWith(normalized + '/')) this._mediaChecks.delete(key);
      }
      if (!normalized) {
        this._fileCache.clear();
        this._fileDownloadInFlight.clear();
        return;
      }
      this._fileCache.delete(normalized);
      this._fileDownloadInFlight.delete(normalized);
      const prefix = normalized + '/';
      [...this._fileCache.keys()].forEach((key) => {
        if (key.startsWith(prefix)) this._fileCache.delete(key);
      });
      [...this._fileDownloadInFlight.keys()].forEach((key) => {
        if (key.startsWith(prefix)) this._fileDownloadInFlight.delete(key);
      });
    }

    _cloneListEntries(entries) {
      return (Array.isArray(entries) ? entries : []).map(entry => ({ ...entry }));
    }

    _rememberListEntries(relativePath, entries) {
      const normalized = _normalizeRelativePath(relativePath);
      this._listCache.delete(normalized);
      this._listCache.set(normalized, {
        at: Date.now(),
        entries: this._cloneListEntries(entries),
      });
      while (this._listCache.size > DROPBOX_LIST_CACHE_MAX_ENTRIES) {
        const firstKey = this._listCache.keys().next().value;
        if (firstKey == null) break;
        this._listCache.delete(firstKey);
      }
    }

    _cachedListEntries(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      const cached = this._listCache.get(normalized);
      if (cached) {
        if (Date.now() - Number(cached.at || 0) > DROPBOX_LIST_CACHE_TTL_MS) {
          this._listCache.delete(normalized);
        } else {
          // 使った順は更新するが、取得した時刻は延ばさない。読むたびに有効期限を延ばすと、読み続ける間は
          // 古い一覧がいつまでも返る（2026-11-22 M-014 フォルダ網羅テスト: Cloud版で作成・改名の後も一覧が古いまま）。
          this._listCache.delete(normalized);
          this._listCache.set(normalized, cached);
          return this._cloneListEntries(cached.entries);
        }
      }
      const targetLoc = this._locationCacheKey(normalized);
      if (!targetLoc) return null;
      const now = Date.now();
      for (const [key, bucket] of [...this._listCache.entries()]) {
        if (this._locationCacheKey(key) !== targetLoc) continue;
        if (now - Number(bucket?.at || 0) > DROPBOX_LIST_CACHE_TTL_MS || !Array.isArray(bucket?.entries)) {
          this._listCache.delete(key);
          continue;
        }
        const targetSourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
        return bucket.entries.map(entry => ({
          ...entry,
          path: _joinPath(normalized, entry.name),
          sourceId: targetSourceId || undefined,
        }));
      }
      return null;
    }

    _hasListedChild(folderRelPath, childName) {
      const normalized = _normalizeRelativePath(folderRelPath);
      const needle = String(childName || '').toLowerCase();
      const direct = this._cachedListEntries(normalized);
      if (direct) {
        return !!needle && direct.some(entry => String(entry?.name || '').toLowerCase() === needle);
      }
      const where = key => {
        try {
          const loc = this._dropboxLocation(key);
          if (!loc?.path) return '';
          return `${loc.namespaceKind || 'home'}:${String(loc.path).replace(/\/+$/, '').toLowerCase()}`;
        } catch {
          return '';
        }
      };
      const targetLoc = where(normalized);
      if (!targetLoc) return undefined;
      const now = Date.now();
      for (const [key, bucket] of [...this._listCache.entries()]) {
        if (where(key) !== targetLoc) continue;
        if (now - Number(bucket?.at || 0) > DROPBOX_LIST_CACHE_TTL_MS || !Array.isArray(bucket?.entries)) {
          this._listCache.delete(key);
          continue;
        }
        return !!needle && bucket.entries.some(entry => String(entry?.name || '').toLowerCase() === needle);
      }
      return undefined;
    }

    _canPatchListCacheWithMeta(metadata) {
      if (!metadata || typeof metadata !== 'object') return false;
      const tag = metadata['.tag'] || (typeof metadata.rev === 'string' && metadata.rev ? 'file' : '');
      if (tag !== 'file' && tag !== 'folder') return false;
      const name = String(metadata.name || '');
      const id = String(metadata.id || '');
      if (!name || !id) return false;
      if (tag === 'file') {
        if (typeof metadata.rev !== 'string' || !metadata.rev) return false;
        if (metadata.size === undefined || metadata.size === null || !Number.isFinite(Number(metadata.size))) return false;
      }
      return true;
    }

    _patchListCacheOnMove(sourceRel, targetRel, metadata) {
      const source = _normalizeRelativePath(sourceRel);
      const target = _normalizeRelativePath(targetRel);
      const sourceParent = _dirname(source);
      const targetParent = _dirname(target);
      if (!this._canPatchListCacheWithMeta(metadata)) {
        this._forgetListCache(sourceParent, { directoryOnly: true });
        this._forgetListCache(targetParent, { directoryOnly: true });
        return false;
      }
      this._listCacheGeneration += 1;
      const where = key => {
        try {
          const loc = this._dropboxLocation(key);
          if (!loc?.path) return '';
          return `${loc.namespaceKind || 'home'}:${String(loc.path).replace(/\/+$/, '').toLowerCase()}`;
        } catch {
          return '';
        }
      };
      const sourceParentLoc = where(sourceParent);
      const targetParentLoc = where(targetParent);
      const matchesLoc = (key, exactKey, expectedLoc) => key === exactKey || (!!expectedLoc && where(key) === expectedLoc);
      for (const key of [...this._listInFlight.keys()]) {
        if (matchesLoc(key, sourceParent, sourceParentLoc) || matchesLoc(key, targetParent, targetParentLoc)) {
          this._listInFlight.delete(key);
        }
      }
      const now = Date.now();
      const sourceNameLower = _basename(source).toLowerCase();
      const movedId = String(metadata.id || '');
      const tag = metadata['.tag'] === 'folder' ? 'folder' : 'file';
      const normalizedMeta = !metadata['.tag'] && tag === 'file' ? { ...metadata, '.tag': 'file' } : metadata;
      const entryName = String(metadata.name || _basename(target));
      const entryNameLower = entryName.toLowerCase();

      for (const [key, bucket] of [...this._listCache.entries()]) {
        const isSource = matchesLoc(key, sourceParent, sourceParentLoc);
        const isTarget = matchesLoc(key, targetParent, targetParentLoc);
        if (!isSource && !isTarget) continue;
        if (now - Number(bucket?.at || 0) > DROPBOX_LIST_CACHE_TTL_MS || !Array.isArray(bucket?.entries)) {
          this._listCache.delete(key);
          continue;
        }
        let nextEntries = bucket.entries;
        if (isSource) {
          nextEntries = nextEntries.filter(entry =>
            String(entry?.name || '').toLowerCase() !== sourceNameLower
            && (!movedId || entry?.providerId !== movedId)
          );
        }
        if (isTarget) {
          const keySourceId = _sourceRegistry()?.parseSourcePath?.(key)?.sourceId || '';
          const entryPath = _joinPath(key, entryName);
          if (entryPath !== target) this._rememberMeta(entryPath, normalizedMeta);
          const accessMeta = _rememberDropboxAccessEntry(entryPath, normalizedMeta) || _extractDropboxAccessMeta(normalizedMeta);
          const newEntry = {
            name: entryName,
            path: entryPath,
            sourceId: keySourceId || undefined,
            kind: tag === 'folder' ? 'directory' : 'file',
            size: Number(metadata.size || 0),
            modified: metadata.server_modified || metadata.client_modified || '',
            providerId: metadata.id || undefined,
            revision: metadata.rev || undefined,
            content_hash: metadata.content_hash || undefined,
            ...accessMeta,
          };
          nextEntries = nextEntries.filter(entry =>
            String(entry?.name || '').toLowerCase() !== entryNameLower
            && (!movedId || entry?.providerId !== movedId)
          );
          nextEntries.push(newEntry);
          nextEntries.sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }));
        }
        bucket.entries = nextEntries;
      }
      return true;
    }

    _patchListCacheOnWrite(targetRel, metadata) {
      const target = _normalizeRelativePath(targetRel);
      const targetParent = _dirname(target);
      if (!this._canPatchListCacheWithMeta(metadata)) {
        this._forgetListCache(targetParent, { directoryOnly: true });
        return false;
      }
      this._listCacheGeneration += 1;
      const targetParentLoc = this._locationCacheKey(targetParent);
      const matchesLoc = key => key === targetParent || (!!targetParentLoc && this._locationCacheKey(key) === targetParentLoc);
      for (const key of [...this._listInFlight.keys()]) {
        if (matchesLoc(key)) this._listInFlight.delete(key);
      }
      const now = Date.now();
      const tag = metadata['.tag'] === 'folder' ? 'folder' : 'file';
      const normalizedMeta = !metadata['.tag'] && tag === 'file' ? { ...metadata, '.tag': 'file' } : metadata;
      const entryName = String(metadata.name || _basename(target));
      const entryNameLower = entryName.toLowerCase();
      const writtenId = String(metadata.id || '');
      for (const [key, bucket] of [...this._listCache.entries()]) {
        if (!matchesLoc(key)) continue;
        if (now - Number(bucket?.at || 0) > DROPBOX_LIST_CACHE_TTL_MS || !Array.isArray(bucket?.entries)) {
          this._listCache.delete(key);
          continue;
        }
        const keySourceId = _sourceRegistry()?.parseSourcePath?.(key)?.sourceId || '';
        const entryPath = _joinPath(key, entryName);
        if (entryPath !== target) this._rememberMeta(entryPath, normalizedMeta);
        const accessMeta = _rememberDropboxAccessEntry(entryPath, normalizedMeta) || _extractDropboxAccessMeta(normalizedMeta);
        const newEntry = {
          name: entryName,
          path: entryPath,
          sourceId: keySourceId || undefined,
          kind: tag === 'folder' ? 'directory' : 'file',
          size: Number(metadata.size || 0),
          modified: metadata.server_modified || metadata.client_modified || '',
          providerId: metadata.id || undefined,
          revision: metadata.rev || undefined,
          content_hash: metadata.content_hash || undefined,
          ...accessMeta,
        };
        const nextEntries = bucket.entries.filter(entry =>
          String(entry?.name || '').toLowerCase() !== entryNameLower
          && (!writtenId || entry?.providerId !== writtenId)
        );
        nextEntries.push(newEntry);
        nextEntries.sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }));
        bucket.entries = nextEntries;
      }
      return true;
    }

    _patchListCacheOnDelete(targetRel) {
      const target = _normalizeRelativePath(targetRel);
      const targetParent = _dirname(target);
      const targetNameLower = _basename(target).toLowerCase();
      if (!targetNameLower) {
        this._forgetListCache(targetParent, { directoryOnly: true });
        return false;
      }
      this._listCacheGeneration += 1;
      const targetParentLoc = this._locationCacheKey(targetParent);
      const matchesLoc = key => key === targetParent || (!!targetParentLoc && this._locationCacheKey(key) === targetParentLoc);
      for (const key of [...this._listInFlight.keys()]) {
        if (matchesLoc(key)) this._listInFlight.delete(key);
      }
      const now = Date.now();
      for (const [key, bucket] of [...this._listCache.entries()]) {
        if (!matchesLoc(key)) continue;
        if (now - Number(bucket?.at || 0) > DROPBOX_LIST_CACHE_TTL_MS || !Array.isArray(bucket?.entries)) {
          this._listCache.delete(key);
          continue;
        }
        bucket.entries = bucket.entries.filter(entry => String(entry?.name || '').toLowerCase() !== targetNameLower);
      }
      return true;
    }

    _forgetListCache(relativePath, options = null) {
      this._listCacheGeneration += 1;
      const normalized = _normalizeRelativePath(relativePath);
      if (options?.directoryOnly) {
        this._listCache.delete(normalized);
        this._listInFlight.delete(normalized);
        const where = key => {
          try { return String(this._dropboxLocation(key)?.path || '').replace(/\/+$/, '').toLowerCase(); } catch { return ''; }
        };
        const target = where(normalized);
        if (!target) return;
        [...this._listCache.keys()].forEach((key) => { if (where(key) === target) this._listCache.delete(key); });
        [...this._listInFlight.keys()].forEach((key) => { if (where(key) === target) this._listInFlight.delete(key); });
        return;
      }
      if (!normalized) {
        this._listCache.clear();
        this._listInFlight.clear();
        return;
      }
      const parent = _dirname(normalized);
      this._listCache.delete(normalized);
      this._listInFlight.delete(normalized);
      if (!options?.noParent) {
        this._listCache.delete(parent);
        this._listInFlight.delete(parent);
      }
      const prefix = normalized + '/';
      [...this._listCache.keys()].forEach((key) => {
        if (key.startsWith(prefix)) this._listCache.delete(key);
      });
      [...this._listInFlight.keys()].forEach((key) => {
        if (key.startsWith(prefix)) this._listInFlight.delete(key);
      });
      this._forgetListCacheAliases(normalized, Boolean(options?.noParent));
    }

    // 同じフォルダを2つの書き方で指すことがある（保存先の相対パス「作品/話」と、ソースフォルダの印つきの
    // 「__dropbox_root__/…/作品/話」）。画面の操作の保存は印つき、一覧の読み込みは印なしで覚えるため、
    // 片方の書き方で捨てても、もう片方の覚え書きが残って古い一覧を返していた（2026-11-22 M-014）。
    // Dropbox 上の実際の場所で比べて、同じフォルダ・その親・配下の覚え書きをまとめて捨てる。
    _forgetListCacheAliases(normalized, noParent = false) {
      let target = '';
      const where = key => {
        try { return String(this._dropboxLocation(key)?.path || '').replace(/\/+$/, '').toLowerCase(); } catch { return ''; }
      };
      target = where(normalized);
      if (!target) return;
      const parent = !noParent && target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
      const matches = key => {
        const location = where(key);
        return !!location && (location === target || (!!parent && location === parent) || location.startsWith(target + '/'));
      };
      [...this._listCache.keys()].forEach((key) => { if (matches(key)) this._listCache.delete(key); });
      [...this._listInFlight.keys()].forEach((key) => { if (matches(key)) this._listInFlight.delete(key); });
    }

    invalidateReadCache(relativePath) {
      this._forgetMeta(relativePath);
    }

    _forgetMeta(relativePath, options = null) {
      const normalized = _normalizeRelativePath(relativePath);
      this._metaCache.delete(normalized);
      this._metaCheckedAt.delete(normalized);
      _forgetDropboxAccessEntry(normalized);
      this._forgetFileCache(normalized);
      this._forgetListCache(normalized, options?.noParent ? { noParent: true } : null);
      const prefix = normalized ? (normalized + '/') : '';
      [...this._metaCache.keys()].forEach((key) => {
        if (prefix && key.startsWith(prefix)) {
          this._metaCache.delete(key);
          this._metaCheckedAt.delete(key);
        }
      });
    }

    // フォルダの存在確認・作成のように「そのフォルダ自身の情報だけが変わりうる」
    // 操作用の軽い無効化。_forgetMeta() は配下の版情報(rev)まで巻き添えで消すため、
    // ensureDirectory() から呼ぶと、直前に読み込んだ「これから書くファイル」の rev
    // まで失われ、uploadBytes() が既存ファイルを新規作成(add)として送ってしまい
    // Dropbox 側で必ず競合になっていた（起動しただけで競合コピーが生成される真因）。
    // フォルダを作る操作は配下ファイルの rev を変えないので、配下は保持してよい。
    _forgetMetaSelf(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      this._metaCache.delete(normalized);
      this._metaCheckedAt.delete(normalized);
      this._forgetFileCache(normalized);
      this._forgetListCache(normalized);
    }

    async restoreWorkspace() {
      if (!_runtime()?.isDropboxMode?.()) return null;
      const appKey = _auth()?.getAppKey?.();
      const vaultPath = this.getVaultPath();
      const session = await _auth()?.getValidSession?.();
      if (!appKey || !vaultPath || !session?.accessToken) return null;
      this.rootHandle = new DropboxDirectoryHandle(this, '');
      window.MeldexFileLockStore?.warmDropboxWorkspace?.(this);
      return this.rootHandle;
    }

    async getDirectoryHandle(relativePath, options) {
      const handleOptions = _normalizeHandleOptions(options);
      const normalized = _normalizeRelativePath(relativePath);
      if (!normalized) return this.restoreWorkspace();
      if (handleOptions.create) await this.ensureDirectory(normalized);
      else await this.assertDirectory(normalized);
      return new DropboxDirectoryHandle(this, normalized);
    }

    _fileHandleFromCachedMeta(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      const meta = this._metaCache.get(normalized);
      if (meta && meta['.tag'] === 'file' && Number.isFinite(Number(meta.size))) {
        const modified = String(meta.server_modified || meta.client_modified || '');
        return new DropboxFileHandle(this, normalized, {
          size: Number(meta.size || 0),
          modified,
          modifiedMs: _jsonDate(modified),
        }, meta.id, meta);
      }
      return new DropboxFileHandle(this, normalized);
    }

    async getFileHandle(relativePath, options) {
      const handleOptions = _normalizeHandleOptions(options);
      const normalized = _normalizeRelativePath(relativePath);
      if (!normalized) throw new Error('ファイルパスが不正です');
      if (!handleOptions.create) {
        await this.assertFile(normalized);
      } else {
        const parent = _dirname(normalized);
        if (parent) await this.ensureDirectory(parent);
      }
      return this._fileHandleFromCachedMeta(normalized);
    }

    async clearWorkspace() {
      this._missingVaultMetadata = null;
      this._vaultMetadataCache = null;
      this._vaultMetadataInFlight = null;
      this._spaceUsageCache = null;
      this._spaceUsageInFlight = null;
      this.rootHandle = null;
      this._metaCache.clear();
      this._metaCheckedAt.clear();
      _forgetDropboxAccessEntry('');
      this._fileCache.clear();
      this._fileDownloadInFlight.clear();
      this._mediaChecks.clear();
      this._mediaScope = '';
      this._forgetListCache('');
      this._recentConflictCopies.clear();
    }

    async ensureWorkspacePermission(mode) {
      const workspace = await this.restoreWorkspace();
      if (!workspace) return false;
      const state = _runtime()?.getWorkspaceState?.() || {};
      const requestedMode = mode || 'readwrite';
      if (requestedMode === 'readwrite' && document.body?.dataset?.cloudQuotaBlocked === '1') return false;
      if (requestedMode === 'readwrite' && state.access === 'viewer') return false;
      if (requestedMode === 'readwrite') {
        const resolver = window.MeldexDropboxManagementRootResolver;
        if (!resolver?.resolveConnectionInfo) return false;
        try {
          const info = await resolver.resolveConnectionInfo(this);
          if (info?.kind === 'unknown') return false;
        } catch {
          return false;
        }
      }
      return true;
    }

    async getWorkspaceInfo() {
      const workspace = await this.restoreWorkspace();
      const state = _runtime()?.getWorkspaceState?.() || {};
      return {
        supported: true,
        connected: !!workspace,
        name: this.getVaultName(),
        path: this.getVaultPath(),
        namespaceKind: _auth()?.getVaultNamespaceKind?.() === 'team_root' ? 'team_root' : 'home',
        permission: state.access === 'viewer' ? 'readonly' : 'readwrite',
      };
    }

    async _workspaceMetadataRecord(documentId) {
      const resolver = window.MeldexDropboxManagementRootResolver;
      const kind = window.MeldexSystemStorage?.SystemStorageKind?.WORKSPACE_METADATA;
      if (!resolver?.resolveTypedAdapterForProvider || !kind) {
        throw new Error('ワークスペース管理データの保存先を安全に判定できません');
      }
      const adapter = await resolver.resolveTypedAdapterForProvider(this, kind);
      const record = await adapter.load(kind, documentId);
      return { adapter, kind, record };
    }

    async readVaultMetadata() {
      const key = JSON.stringify([this.getVaultPath(), _auth()?.getVaultNamespaceKind?.()]);
      if (this._vaultMetadataCache?.key === key && this._vaultMetadataCache.until > Date.now()) {
        return JSON.parse(JSON.stringify(this._vaultMetadataCache.value));
      }
      if (this._missingVaultMetadata?.key === key && this._missingVaultMetadata.until > Date.now()) return null;
      if (this._vaultMetadataInFlight?.key === key) return this._vaultMetadataInFlight.promise;
      const pending = { key, promise: null };
      pending.promise = (async () => {
        const managed = await this._workspaceMetadataRecord('vault-metadata');
        const meta = managed.record?.payload;
        if (meta && typeof meta === 'object') {
          this._vaultMetadataCache = { key, value: JSON.parse(JSON.stringify(meta)), until: Date.now() + 120000 };
          return JSON.parse(JSON.stringify(meta));
        }
        this._missingVaultMetadata = { key, until: Date.now() + 30000 };
        return null;
      })();
      this._vaultMetadataInFlight = pending;
      try { return await pending.promise; }
      finally { if (this._vaultMetadataInFlight === pending) this._vaultMetadataInFlight = null; }
    }

    async writeVaultMetadata(metadata) {
      this._missingVaultMetadata = null;
      this._vaultMetadataCache = null;
      const key = JSON.stringify([this.getVaultPath(), _auth()?.getVaultNamespaceKind?.()]);
      const managed = await this._workspaceMetadataRecord('vault-metadata');
      const saved = await managed.adapter.save(managed.kind, 'vault-metadata', metadata || {}, {
        expectedRevision: managed.record?.revision ?? null,
      });
      this._missingVaultMetadata = null;
      this._vaultMetadataInFlight = null;
      if (metadata && typeof metadata === 'object') {
        this._vaultMetadataCache = { key, value: JSON.parse(JSON.stringify(metadata)), until: Date.now() + 120000 };
      }
      return saved;
    }

    async assertOwnerWrite(relativePath) {
      const state = _runtime()?.getWorkspaceState?.() || {};
      if (state.access === 'viewer' || document.body?.dataset?.cloudReadonly === '1') {
        throw new Error('閲覧専用モードのため書き込めません');
      }
      const account = await _auth().getCurrentAccount(false).catch(() => null);
      const metadata = await this.readVaultMetadata();
      const ownerId = String(metadata?.ownerId || metadata?.owner_id || '').trim();
      const currentId = _accountId(account);
      if (!ownerId || !currentId || ownerId !== currentId) {
        throw new Error('管理者のみ書き込める共有データです');
      }
      return {
        ok: true,
        ownerId,
        currentAccountId: currentId,
        path: _normalizeRelativePath(relativePath),
      };
    }

    async ensureVaultMetadataOwner(metadata, account) {
      const current = metadata && typeof metadata === 'object' ? { ...metadata } : {};
      const accountId = _accountId(account);
      let changed = false;
      if (!current.kind) {
        current.kind = 'meldex-vault';
        changed = true;
      }
      if (!current.vaultPath) {
        current.vaultPath = this.getVaultPath();
        changed = true;
      }
      if (!current.initializedAt) {
        current.initializedAt = new Date().toISOString();
        changed = true;
      }
      if (!current.ownerId && accountId) {
        current.ownerId = accountId;
        current.ownerName = _accountName(account);
        current.ownerEmail = String(account?.email || '');
        current.ownerInitializedAt = new Date().toISOString();
        changed = true;
      }
      if (!changed) return current;
      current.updatedAt = new Date().toISOString();
      await this.writeVaultMetadata(current);
      return current;
    }

    isCurrentAccountVaultOwner(metadata, account) {
      const ownerId = String(metadata?.ownerId || '').trim();
      const currentId = _accountId(account);
      return !!ownerId && !!currentId && ownerId === currentId;
    }

    async refreshSharedSpaceUsage() {
      const account = await _auth().getCurrentAccount(false).catch(() => null);
      const state = _runtime()?.getWorkspaceState?.() || {};
      const cacheKey = JSON.stringify([this.getVaultPath(), _auth()?.getVaultNamespaceKind?.(), _accountId(account), state.access || '']);
      if (this._spaceUsageCache?.key === cacheKey && this._spaceUsageCache.until > Date.now()) {
        return JSON.parse(JSON.stringify(this._spaceUsageCache.value));
      }
      if (this._spaceUsageInFlight?.key === cacheKey) {
        const shared = await this._spaceUsageInFlight.promise;
        return shared ? JSON.parse(JSON.stringify(shared)) : shared;
      }
      const pending = { key: cacheKey, promise: null };
      pending.promise = (async () => {
        const vaultMeta = await this.readVaultMetadata();
        const usageRecord = await this._workspaceMetadataRecord('space-usage');
        const cached = usageRecord.record?.payload || null;
        const isOwner = this.isCurrentAccountVaultOwner(vaultMeta, account);
        if (!isOwner || state.access === 'viewer') {
          if (cached && typeof cached === 'object') {
            const out = {
              ...cached,
              source: 'shared-cache',
              stale: _isStaleIso(cached.updatedAt, 24 * 60 * 60 * 1000),
              currentAccountId: _accountId(account),
              isOwner,
            };
            if (out.ok !== false) this._spaceUsageCache = { key: cacheKey, value: JSON.parse(JSON.stringify(out)), until: Date.now() + 120000 };
            return out;
          }
          return { ok: false, source: 'missing', message: '管理者端末の Dropbox 容量情報がまだ共有されていません', isOwner };
        }

        try {
          const rawUsage = await _auth().getSpaceUsage();
          const out = {
            ..._spaceUsageSnapshot(rawUsage, account, vaultMeta),
            isOwner: true,
            persisted: false,
          };
          this._spaceUsageCache = { key: cacheKey, value: JSON.parse(JSON.stringify(out)), until: Date.now() + 120000 };
          return out;
        } catch (err) {
          if (cached && typeof cached === 'object') {
            return {
              ...cached,
              source: 'shared-cache',
              stale: true,
              updateError: err?.message || String(err),
              isOwner: true,
            };
          }
          return { ok: false, source: 'error', error: err?.message || String(err), isOwner: true };
        }
      })();
      this._spaceUsageInFlight = pending;
      try {
        const resolved = await pending.promise;
        return resolved ? JSON.parse(JSON.stringify(resolved)) : resolved;
      } finally {
        if (this._spaceUsageInFlight === pending) this._spaceUsageInFlight = null;
      }
    }

    async publishSharedSpaceUsage() {
      const account = await _auth().getCurrentAccount(false).catch(() => null);
      const vaultMeta = await this.readVaultMetadata();
      if (!this.isCurrentAccountVaultOwner(vaultMeta, account)) {
        throw new Error('管理者のみ共有容量情報を更新できます');
      }
      const rawUsage = await _auth().getSpaceUsage();
      const snapshot = {
        ..._spaceUsageSnapshot(rawUsage, account, vaultMeta),
        isOwner: true,
        persisted: true,
      };
      await this.assertOwnerWrite('space-usage');
      const managed = await this._workspaceMetadataRecord('space-usage');
      await managed.adapter.save(managed.kind, 'space-usage', snapshot, {
        expectedRevision: managed.record?.revision ?? null,
      });
      this._spaceUsageCache = null;
      this._spaceUsageInFlight = null;
      return snapshot;
    }

    async findMountedFolderByPath() {
      const expected = this.getVaultPath().toLowerCase();
      let cursor = null;
      do {
        const payload = cursor
          ? await this._rpc('sharing/list_folders/continue', { cursor })
          : await this._rpc('sharing/list_folders', { limit: 200 });
        const match = (payload.entries || []).find((entry) => String(entry.path_lower || '').toLowerCase() === expected);
        if (match) return match;
        cursor = payload.has_more ? payload.cursor : null;
      } while (cursor);
      return null;
    }

    async getMetadata(relativePath, options = {}) {
      const rawRef = String(relativePath || '').trim();
      const isDirectIdOrRev = /^(?:id:|rev:)/i.test(rawRef);
      const normalized = isDirectIdOrRev ? rawRef : _normalizeRelativePath(relativePath);
      if (!isDirectIdOrRev && !options?.bypassMetaCache) {
        const cached = this._findCachedMeta(normalized);
        if (cached.hit) return cached.meta;
      }
      try {
        const location = isDirectIdOrRev
          ? { path: rawRef, namespaceKind: _auth()?.getVaultNamespaceKind?.() === 'team_root' ? 'team_root' : 'home' }
          : this._dropboxLocation(normalized);
        const payload = await this._rpc('files/get_metadata', {
          path: location.path,
          include_deleted: false,
          include_has_explicit_shared_members: false,
        }, {
          ...location,
          // 既定ホームは保管庫直下。存在確認は保管庫の一覧と対象自身の
          // メタデータで行い、アカウント直下からの再帰的な一覧取得を省く。
          directFolderRead: normalized === 'MeldexHome',
          skipMissingGuard: Boolean(options?.skipMissingGuard || isDirectIdOrRev),
          ..._queueOptions(options),
        });
        if (!isDirectIdOrRev) this._rememberMeta(normalized, payload);
        return payload;
      } catch (err) {
        if (/not_found/i.test(err?.message || '')) {
          if (!isDirectIdOrRev) {
            // 取り直しで「無い」と分かった時は、同じ場所を別の表記で覚えた古い控えも捨てる。
            if (options?.bypassMetaCache) {
              for (let guard = 0; guard < 8; guard += 1) {
                const stale = this._findCachedMeta(normalized);
                if (!stale.hit || !stale.meta || typeof stale.key !== 'string') break;
                this._forgetMeta(stale.key);
              }
            }
            this._rememberMeta(normalized, null);
          }
          return null;
        }
        throw err;
      }
    }

    async refreshMetadata(relativePath, options = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      this._forgetMeta(normalized);
      // 同じ場所を別の表記（保管庫からの表記とホームからの表記など）で覚えた控えが残っていても、
      // 取り直しは控えで答えず、必ず保存先へ問い合わせる。
      return this.getMetadata(normalized, { ...options, bypassMetaCache: true });
    }

    async resolveFileIdentity(id, pathHint, { kind = '' } = {}) {
      if (!/^id:[A-Za-z0-9_-]+$/.test(String(id || ''))) throw new Error('Dropboxの識別番号が不正です');
      const hint = _normalizeRelativePath(pathHint);
      const location = this._dropboxLocation(hint);
      const sourceId = _sourceRegistry()?.parseSourcePath?.(hint)?.sourceId || '';
      const generation = this._folderSnapshotGeneration;
      const meta = await this._rpc('files/get_metadata', { path: id, include_deleted: false },
        { ...location, skipMissingGuard: true });
      const remotePath = meta?.path_display || '';
      const path = this._relativeFromDropboxPath(remotePath, sourceId);
      const mapped = remotePath && this._dropboxLocation(path);
      const actualKind = meta?.['.tag'] === 'folder' ? 'directory' : meta?.['.tag'];
      if (meta?.id !== id || (kind && actualKind !== kind) || !mapped || generation !== this._folderSnapshotGeneration
          || JSON.stringify(location) !== JSON.stringify(this._dropboxLocation(hint))
          || (_sourceRegistry()?.parseSourcePath?.(path)?.sourceId || '') !== sourceId
          || mapped.namespaceKind !== location.namespaceKind
          || mapped.path.toLowerCase() !== remotePath.toLowerCase()) {
        throw new Error('保存先の同一性を確認できません');
      }
      // The authoritative ID response already contains the current path.
      // Cache it only after its projection round-trips into the same root.
      this._rememberMeta(path, meta);
      return path;
    }

    async statPath(relativePath) {
      const meta = await this.getMetadata(relativePath);
      if (!meta) return null;
      const modified = meta.server_modified || meta.client_modified || '';
      const accessMeta = _extractDropboxAccessMeta(meta);
      return {
        kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
        name: meta.name || _basename(relativePath),
        path: _normalizeRelativePath(relativePath),
        size: Number(meta.size || 0),
        modified,
        modifiedMs: _jsonDate(modified),
        ...accessMeta,
        meta,
      };
    }

    async assertDirectory(relativePath) {
      let stat = await this.statPath(relativePath);
      if (!stat && await this._reloadSourceRootLocation(relativePath)) {
        stat = await this.statPath(relativePath);
      }
      // 保存先が「その場所に何も無い」と答えた時だけ、本体版と同じ「見つからない」(404)として伝える。
      // 状態コードが無いと Cloud では 501（処理できない）になり、まだ作っていないフォルダ（初回のチャット履歴など）を
      // 開くたびにエラーが出ていた。通信・権限の失敗は statPath が元の失敗のまま投げるので、ここへは来ない。
      if (!stat) throw Object.assign(new Error(`フォルダが見つかりません: ${relativePath}`), { status: 404 });
      if (stat.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${relativePath}`);
      return stat;
    }

    async _reloadSourceRootLocation(relativePath) {
      const registry = _sourceRegistry();
      const parsed = registry?.parseSourcePath?.(relativePath);
      if (!parsed || parsed.relativePath || !registry?.refreshRegistry) return false;
      const before = this._dropboxLocation(relativePath);
      // Desktop can update the shared registration while this tab still holds
      // an old namespace/path and a cached not_found. Reload without creating
      // or rewriting a registration, then retry this source root once.
      await registry.refreshRegistry();
      const after = this._dropboxLocation(relativePath);
      if (before.path !== after.path || before.namespaceKind !== after.namespaceKind) {
        this._forgetMeta(relativePath);
      } else {
        this._forgetMetaSelf(relativePath);
      }
      return true;
    }

    async assertFile(relativePath) {
      const stat = await this.statPath(relativePath);
      if (!stat || stat.kind !== 'file') throw new Error(`ファイルが見つかりません: ${relativePath}`);
      return stat;
    }

    async ensureDirectory(relativePath, { beforeCreate, priority } = {}) {
      const scopeGeneration = this._folderSnapshotGeneration;
      const normalized = _normalizeRelativePath(relativePath);
      if (!normalized) return new DropboxDirectoryHandle(this, '');
      const registry = _sourceRegistry();
      const parsedSource = registry?.parseSourcePath?.(normalized);
      const folderPath = parsedSource ? parsedSource.relativePath : normalized;
      if (parsedSource && !folderPath) return new DropboxDirectoryHandle(this, normalized);
      const segments = folderPath.split('/').filter(Boolean);
      let current = '';
      let currentSourceRelative = '';
      for (const segment of segments) {
        if (parsedSource) {
          currentSourceRelative = _joinPath(currentSourceRelative, segment);
          current = registry.sourcePath(parsedSource.sourceId, currentSourceRelative);
        } else {
          current = _joinPath(current, segment);
        }
        // Confirm the directory itself without discarding every downloaded
        // child or its read revision on each autosave/view-config write.
        const known = this._metaCache.get(current);
        const checked = this._metaCheckedAt.get(current);
        let meta = known;
        if (known?.['.tag'] !== 'folder' || !checked
            || Date.now() - checked.at >= 30000
            || checked.location !== JSON.stringify(this._dropboxLocation(current))) {
          this._metaCache.delete(current);
          this._metaCheckedAt.delete(current);
          // The preceding segment (or workspace root) is already known here.
          // Ask the service about this directory itself, without another
          // ancestor-list cache hint. Its access/type checks still run.
          meta = await this.getMetadata(current, { skipMissingGuard: true, priority });
        }
        if (meta?.['.tag'] === 'folder') continue;
        if (meta) throw new Error(`フォルダと同じパスにファイルがあります: ${current}`);
        if (beforeCreate) {
          // A cold folder lookup can overlap authorization. Creating a folder
          // still waits for authorization in the same Dropbox scope.
          const location = JSON.stringify(this._dropboxLocation(current));
          await beforeCreate;
          if (scopeGeneration !== this._folderSnapshotGeneration
              || location !== JSON.stringify(this._dropboxLocation(current))) {
            throw new Error('フォルダ作成の確認中にDropboxの保存先が変更されました');
          }
        }
        if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, current, { checkLock: false });
        let createdMeta = null;
        try {
          const location = this._dropboxLocation(current);
          const locationKey = JSON.stringify(location);
          const created = await this._rpc('files/create_folder_v2', {
            path: location.path,
            autorename: false,
          }, { ...location, priority });
          if (created?.metadata?.['.tag'] === 'folder'
              && locationKey === JSON.stringify(this._dropboxLocation(current))) createdMeta = created.metadata;
        } catch (err) {
          this._forgetMetaSelf(current);
          const existing = await this.statPath(current);
          if (!existing || existing.kind !== 'directory') throw err;
        }
        this._forgetMetaSelf(current);
        if (createdMeta) this._rememberMeta(current, createdMeta);
      }
      return new DropboxDirectoryHandle(this, normalized);
    }

    async ensureVaultRootDirectory() {
      const vaultPath = this.getVaultPath();
      if (!vaultPath) throw new Error('Dropboxの保存先フォルダが未設定です');
      try {
        await this._rpc('files/create_folder_v2', {
          path: vaultPath,
          autorename: false,
        }, {
          namespaceKind: _auth()?.getVaultNamespaceKind?.() === 'team_root' ? 'team_root' : 'home',
        });
      } catch (err) {
        this._forgetMeta('');
        const existing = await this.statPath('');
        if (!existing || existing.kind !== 'directory') throw err;
      }
      this._forgetMeta('');
      return this.getMetadata('');
    }

    async _folderSnapshotScope() {
      const auth = _auth();
      if (!auth?.getSession || !auth.hasConnection) return '';
      const session = await auth.getSession();
      if (!auth.hasConnection(session)) throw new Error('Dropboxへもう一度接続してください');
      const account = session.account || await auth.getCurrentAccount(false);
      const accountId = account?.account_id || session.accountId;
      if (!accountId) return '';
      const root = account?.root_info;
      return JSON.stringify([accountId, root?.root_namespace_id || '', root?.home_namespace_id || '',
        this.getVaultPath(), auth.getVaultNamespaceKind?.() || 'home']);
    }

    async _readFolderEntries(location, before, onFirstPage, recursive = false, maxEntries = Infinity, trackDelta = false, queueOptions = null) {
      const queue = _queueOptions(queueOptions);
      const rpcLocation = { ...location, ...queue };
      const baseline = () => new Map((before?.entries || []).map(entry => [entry.path_lower, entry]));
      let entries = before && trackDelta ? null : baseline();
      let delta = before && trackDelta ? new Map() : null;
      const start = () => this._rpc('files/list_folder', {
        path: location.path,
        recursive,
        limit: 2000,
        include_deleted: false,
        include_has_explicit_shared_members: false,
        include_mounted_folders: true,
      }, recursive ? { ...rpcLocation, skipMissingGuard: true } : rpcLocation);
      const next = cursor => this._rpc('files/list_folder/continue', { cursor }, rpcLocation);
      let payload;
      try {
        payload = before ? await next(before.cursor) : await start();
      } catch (error) {
        if (!before || error.httpStatus !== 409 || !/^reset(?:\/|$)/i.test(error.message)) throw error;
        entries = new Map();
        before = null;
        delta = null;
        payload = await start();
      }
      const cursors = new Set();
      // 配下をまとめた一覧の続き（前回からの変更分）は、Dropboxの決まりどおりに当てる。フォルダの削除・移動は
      // 「そのフォルダの削除」1件だけで届き、配下は届かないので、配下もここで消す（移動先の配下は別に届く）。
      // 以前はフォルダが絡む変更が1件でもあると全件（実利用で約3万6千件・70ページ超）を取り直しており、
      // 移動のたびに数十秒の通信待ちが積み上がっていた（2026-12-05 利用者の報告）。
      const removedTrees = recursive && before ? new Set() : null;
      const removeTree = key => {
        const prefix = key + '/';
        let removed = false;
        for (const child of entries.keys()) {
          if (!child.startsWith(prefix)) continue;
          entries.delete(child);
          removed = true;
          if (delta) delta.set(child, { '.tag': 'deleted', path_lower: child });
        }
        if (removed) removedTrees.add(key);
      };
      while (true) {
        if (!Array.isArray(payload?.entries)) throw new Error('Dropboxの一覧応答が不完全です');
        if (!entries && payload.entries.length) entries = baseline();
        for (const entry of payload.entries) {
          const key = entry.path_lower || String(entry.path_display || '').toLowerCase();
          if (!key) continue;
          if (removedTrees) {
            const old = entries.get(key);
            // 判断できない形（大文字小文字だけのフォルダ名の変更、配下ごと消したフォルダの同じ場所への作り直し）だけは、
            // 古い配下の扱いが決まらないので全件を取り直す。どちらもまれ。
            if (entry['.tag'] === 'folder' && (removedTrees.has(key) || (old?.['.tag'] === 'folder'
                && entry.path_display && old.path_display && old.path_display !== entry.path_display))) {
              return this._readFolderEntries(location, null, undefined, true, maxEntries, false, queueOptions);
            }
            // フォルダが消えた、またはファイルに置き換わった時は、その配下も消す
            if (old?.['.tag'] === 'folder' && (entry['.tag'] === 'deleted' || entry['.tag'] === 'file')) removeTree(key);
          }
          if (entry['.tag'] === 'deleted') entries.delete(key);
          if (entry['.tag'] === 'file' || entry['.tag'] === 'folder') entries.set(key, { ...entry, path_lower: key });
          if (delta) {
            if (entry['.tag'] === 'file' || entry['.tag'] === 'folder') delta.set(key, entries.get(key));
            else if (entry['.tag'] === 'deleted') delta.set(key, { '.tag': 'deleted', path_lower: key });
          }
        }
        if ((entries?.size ?? before.entries.length) > maxEntries) {
          throw Object.assign(new Error('参照影響の走査件数上限を超えました'), { status: 503 });
        }
        if (!payload.has_more) break;
        if (!payload.cursor || cursors.has(payload.cursor)) throw new Error('Dropboxの一覧カーソルが進みません');
        if (!before && !cursors.size && entries.size) onFirstPage?.([...entries.values()]);
        cursors.add(payload.cursor);
        payload = await next(payload.cursor);
      }
      const result = { cursor: payload.cursor, entries: entries ? [...entries.values()] : before.entries, touched: Date.now() };
      if (delta) result.delta = [...delta.values()];
      return result;
    }

    async referenceCatalogKey(relativeRoot, location = this._dropboxLocation(relativeRoot)) {
      const scope = await this._folderSnapshotScope();
      return scope ? JSON.stringify(['references-v1', scope, location.namespaceKind, location.path.toLowerCase()]) : '';
    }

    // 同じ範囲の一覧は1本ずつ通す。同時に来た2本目は、1本目が取った一覧の続き（変更分）だけを読む。
    // 以前はリンク辞書・端末内ナレッジ・参照の照合が同時に全件を別々に取り、通信が倍以上に膨らんでいた
    // （2026-12-05 利用者の報告: 1件の移動の間に同じ全件一覧を2本並行で取得）。
    async listReferenceFiles(relativePath, options = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const key = await this.referenceCatalogKey(normalized, this._dropboxLocation(normalized));
      if (!key) return this._listReferenceFilesNow(relativePath, options);
      const tails = this._referenceListingTails || (this._referenceListingTails = new Map());
      const run = (tails.get(key) || Promise.resolve()).then(() => this._listReferenceFilesNow(relativePath, options));
      const tail = run.then(() => {}, () => {});
      tails.set(key, tail);
      try { return await run; } finally { if (tails.get(key) === tail) tails.delete(key); }
    }

    async _listReferenceFilesNow(relativePath, { maxEntries, maxPathBytes, fromCursor, priority = 3, signal } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const generation = this._folderSnapshotGeneration;
      const key = await this.referenceCatalogKey(normalized, location);
      const isCurrent = () => generation === this._folderSnapshotGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      if (!isCurrent()) throw new Error('参照の照合中にDropboxの保存先が変更されました');
      const cache = this._referenceMetadataSnapshots;
      const inMemory = key ? cache.get(key) : null;
      const stored = inMemory ? inMemory.snapshot : key ? await readFolderSnapshot(key) : null;
      const persisted = inMemory ? inMemory.persisted : stored;
      const before = typeof stored?.cursor === 'string' && stored.cursor && Array.isArray(stored.entries)
        && (inMemory || stored.entries.every(entry => typeof entry?.path_lower === 'string')) ? stored : null;
      let snapshot;
      try {
        snapshot = await this._readFolderEntries(location, before, undefined, true, maxEntries,
          !!fromCursor && before?.cursor === fromCursor, { priority, signal });
      } catch (error) {
        // 見つからないフォルダの配下にファイルは無い。登録したまま移動・削除されたソースフォルダや、
        // 外れた共有フォルダが1つあるだけで、参照一覧・検索・削除前の確認が丸ごと失敗していた
        // （2026-12-07 利用者の報告: 地図を開くたびに「操作に失敗しました HTTP 409: path/not_found/」）。
        if (!_isDropboxMissingFolderError(error) || !isCurrent()) throw error;
        if (key) cache.delete(key);
        const deletedPaths = (before?.entries || []).filter(entry => entry?.['.tag'] === 'file')
          .map(entry => this._relativeFromDropboxPath(entry.path_display || entry.path_lower,
            _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || ''));
        if (fromCursor === undefined) return [];
        return { rows: [], deletedPaths, scope: key, cursor: '', isCurrent, continued: false, missing: true };
      }
      if (!isCurrent()) throw new Error('参照の照合中にDropboxの保存先が変更されました');
      if (key && snapshot.cursor) {
        const saved = { cursor: snapshot.cursor, entries: snapshot.entries, touched: snapshot.touched };
        const canCache = saved.entries.length <= REFERENCE_SNAPSHOT_MAX_ENTRIES
          && (!cache.has(key) || cache.get(key) === inMemory);
        const next = canCache ? { snapshot: saved, persisted } : null;
        if (next) {
          cache.delete(key);
          cache.set(key, next);
          if (cache.size > 8) cache.delete(cache.keys().next().value);
        }
        // An empty continuation still authenticates the existing rows. Keep
        // its newer cursor without reserializing the full catalog to disk.
        if (!inMemory || snapshot.delta?.length !== 0) {
          void writeFolderSnapshot(key, persisted, saved.entries.length <= REFERENCE_SNAPSHOT_MAX_ENTRIES ? saved : null, isCurrent).then(written => {
            if (written && next && cache.get(key) === next) next.persisted = saved;
          });
        }
      }
      const sourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
      const parent = String(location.path).toLowerCase().replace(/\/+$/, '');
      const encoder = Number.isFinite(maxPathBytes) ? new TextEncoder() : null;
      let pathBytes = 0;
      const entries = snapshot.delta && fromCursor !== undefined && !encoder ? snapshot.delta : snapshot.entries;
      const deletedPaths = [];
      const rows = entries.flatMap(entry => {
        if (entry['.tag'] !== 'file' && entry['.tag'] !== 'deleted') return [];
        const path = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
        if (!entry.path_lower.startsWith(parent + '/')
            || (encoder && (pathBytes += encoder.encode(path).byteLength) > maxPathBytes)) {
          throw Object.assign(new Error('参照影響の対象範囲を確認できません'), { status: 503 });
        }
        if (entry['.tag'] === 'deleted') {
          deletedPaths.push(path);
          return [];
        }
        return [{ path, size: entry.size, providerId: entry.id, revision: entry.rev,
          modified: entry.server_modified || entry.client_modified || '', cacheScope: key, isCurrent,
          downloadBlocked: entry.is_downloadable === false,
          restricted: !!(entry.sharing_info || entry.file_lock_info),
          contentHash: entry.content_hash }];
      });
      if (fromCursor === undefined) return rows;
      return { rows, deletedPaths, scope: key, cursor: snapshot.cursor, isCurrent, continued: entries === snapshot.delta };
    }

    referenceFileChanges(relativePath, fromCursor, options = {}) {
      return this.listReferenceFiles(relativePath, { ...options, fromCursor });
    }

    // Exactly one recursive Dropbox page under a folder. `complete` is true
    // only when Dropbox reports no further page, so callers can treat the
    // entries as proof of the folder's whole contents; otherwise they must
    // assume unknown contents. Nothing is cached or persisted.
    async listFolderTreeOnce(relativePath, { limit = 2000 } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      if (!normalized) return { complete: false, entries: [] };
      const location = this._dropboxLocation(normalized);
      const generation = this._folderSnapshotGeneration;
      const payload = await this._rpc('files/list_folder', {
        path: location.path,
        recursive: true,
        include_deleted: false,
        include_has_explicit_shared_members: false,
        include_mounted_folders: true,
        limit: Math.max(1, Math.min(2000, Number(limit) || 2000)),
      }, { ...location, skipMissingGuard: true });
      if (!Array.isArray(payload?.entries) || generation !== this._folderSnapshotGeneration
          || JSON.stringify(location) !== JSON.stringify(this._dropboxLocation(normalized))) {
        return { complete: false, entries: [] };
      }
      const sourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
      const parent = String(location.path).toLowerCase().replace(/\/+$/, '');
      const entries = [];
      for (const entry of payload.entries) {
        const key = String(entry?.path_lower || '').toLowerCase();
        if (key === parent) continue;
        if (!key.startsWith(parent + '/')) return { complete: false, entries: [] };
        if (entry['.tag'] !== 'file' && entry['.tag'] !== 'folder') continue;
        entries.push({
          kind: entry['.tag'] === 'folder' ? 'directory' : 'file',
          path: this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId),
          providerId: String(entry.id || ''),
        });
      }
      return { complete: payload.has_more !== true, entries };
    }

    // Files with the given extensions under a folder, from Dropbox's search
    // index: one request per 1,000 matches instead of one list_folder per
    // folder (M-030). The index can lag behind very recent writes, so callers
    // must merge in the writes this page made itself. `complete` is false when
    // the page limit stopped the search early.
    async searchFilesByExtension(relativePath, extensions, { maxPages = 5 } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const exts = [...new Set((Array.isArray(extensions) ? extensions : [extensions])
        .map(ext => String(ext || '').replace(/^\.+/, '').toLowerCase()).filter(Boolean))];
      if (!exts.length) return { complete: true, files: [] };
      const location = this._dropboxLocation(normalized);
      const sourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
      const base = String(location.path || '').replace(/\/+$/, '');
      const baseLower = base.toLowerCase();
      const files = [];
      let payload = await this._rpc('files/search_v2', {
        query: exts[0],
        options: { path: base, max_results: 1000, file_status: 'active', filename_only: true, file_extensions: exts },
      }, { ...location, skipMissingGuard: true });
      for (let page = 1; payload; page += 1) {
        for (const match of Array.isArray(payload.matches) ? payload.matches : []) {
          const meta = match?.metadata?.metadata || match?.metadata;
          if (meta?.['.tag'] !== 'file') continue;
          const lower = String(meta.path_lower || meta.path_display || '').toLowerCase();
          if (baseLower && !lower.startsWith(baseLower + '/')) continue;
          const ext = lower.slice(lower.lastIndexOf('.') + 1);
          if (!exts.includes(ext)) continue;
          files.push({
            path: this._relativeFromDropboxPath(meta.path_display || meta.path_lower, sourceId),
            providerId: String(meta.id || ''), revision: String(meta.rev || ''),
          });
        }
        if (!payload.has_more || !payload.cursor) return { complete: true, files };
        if (page >= maxPages) return { complete: false, files };
        payload = await this._rpc('files/search/continue_v2', { cursor: payload.cursor }, { ...location, skipMissingGuard: true });
      }
      return { complete: true, files };
    }

    _rememberFolderViewSnapshot(key, snapshot) {
      if (!key) return;
      this._folderViewSnapshots.delete(key);
      if (!snapshot?.cursor || snapshot.entries.length > folderSnapshotEntryLimit) return;
      this._folderViewSnapshots.set(key, { cursor: snapshot.cursor, entries: snapshot.entries });
      while (this._folderViewSnapshots.size > folderSnapshotLimit) {
        this._folderViewSnapshots.delete(this._folderViewSnapshots.keys().next().value);
      }
    }

    async _verifySavedBrowsePreview(location, entries, isPending) {
      // The parent and each displayed item need independent current proof.
      // A lingering cursor or a cached session cannot prove child access.
      const getMetadata = path => this._rpc('files/get_metadata', {
        path, include_deleted: false, include_has_explicit_shared_members: false,
      }, { ...location, skipMissingGuard: true });
      const parentKey = String(location.path).toLowerCase().replace(/\/+$/, '');
      const files = entries.filter(entry => entry['.tag'] === 'file' && entry.id && entry.rev
        && entry.name && !entry.name.startsWith('.') && !entry.name.startsWith('_')
        && entry.path_lower === (parentKey + '/' + entry.name.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' })).slice(0, 6);
      if (!parentKey || !files.length) return [];
      const parent = await getMetadata(location.path);
      if (!isPending() || parent?.['.tag'] !== 'folder' || parent.path_lower !== parentKey) return [];
      // 個人ルート内でも第三者共有フォルダへ到達する可能性がある。
      // Dropboxの生メタデータに共有境界が現れた場合は、保存スナップショットを
      // 認可証拠として扱わず、完全一覧が返るまで先行表示しない。
      const sharing = parent?.sharing_info || {};
      if (sharing.shared_folder_id || sharing.parent_shared_folder_id || sharing.read_only === true) return [];
      const verified = await Promise.all(files.map(async entry => {
        try {
          const observed = await getMetadata(entry.path_display || entry.path_lower);
          const childSharing = observed?.sharing_info || {};
          if (childSharing.shared_folder_id || childSharing.parent_shared_folder_id || childSharing.read_only === true) return null;
          return observed?.['.tag'] === 'file' && observed.id === entry.id && observed.rev === entry.rev
            && observed.path_lower === entry.path_lower ? observed : null;
        } catch {
          return null;
        }
      }));
      return verified.filter(Boolean);
    }

    async listEntries(relativePath, { onFirstPage, skipMissingGuard, priority } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const scopeGeneration = this._folderSnapshotGeneration;
      const scope = await this._folderSnapshotScope();
      const isCurrent = () => scopeGeneration === this._folderSnapshotGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      if (!isCurrent()) throw new Error('一覧の取得中にDropboxの保存先が変更されました');
      if (scope !== this._folderListingScope) {
        if (this._folderListingScope) {
          this._folderSnapshotGeneration += 1;
          this._folderViewSnapshots.clear();
          this._metaCache.clear();
          this._metaCheckedAt.clear();
          this._forgetFileCache('');
        }
        this._folderListingScope = scope;
        this._forgetListCache('');
        if (!isCurrent()) return this.listEntries(normalized, { onFirstPage, skipMissingGuard, priority });
      }
      const cached = this._cachedListEntries(normalized);
      if (cached) return cached;
      const inFlight = this._listInFlight.get(normalized);
      if (inFlight) {
        inFlight.subscribe(onFirstPage);
        return this._cloneListEntries(await inFlight.promise);
      }
      const sourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
      const cacheGeneration = this._listCacheGeneration;
      const previewIsCurrent = () => isCurrent() && cacheGeneration === this._listCacheGeneration;
      const projectEntries = rows => rows.map(entry => {
        const path = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
        const accessMeta = _rememberDropboxAccessEntry(path, entry) || _extractDropboxAccessMeta(entry);
        return {
          name: entry.name,
          path,
          sourceId: sourceId || undefined,
          kind: entry['.tag'] === 'folder' ? 'directory' : 'file',
          size: Number(entry.size || 0),
          modified: entry.server_modified || entry.client_modified || '',
          providerId: entry.id || undefined,
          revision: entry.rev || undefined,
          content_hash: entry.content_hash || undefined,
          ...accessMeta,
        };
      }).sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }));
      const snapshotKey = scope && JSON.stringify([scope, location.namespaceKind, String(location.path).toLowerCase()]);
      const listening = new Set();
      let preview = null;
      let initialRows = null;
      let scheduleSavedPreview = null;
      const notify = (callback, items, current) => {
        if (!current()) return;
        try { callback(this._cloneListEntries(items), current); } catch { /* A subscriber cannot interrupt the shared listing. */ }
      };
      const publish = (items, current) => {
        if (!current()) return;
        preview = { items, current };
        for (const callback of listening) notify(callback, items, current);
      };
      const flight = {
        subscribe(callback) {
          if (typeof callback !== 'function' || listening.has(callback)) return;
          listening.add(callback);
          if (preview) notify(callback, preview.items, preview.current);
          else if (initialRows) publish(projectEntries(initialRows), previewIsCurrent);
          else scheduleSavedPreview?.();
        },
      };
      flight.subscribe(onFirstPage);
      const promise = (async () => {
        const stored = snapshotKey ? await readFolderSnapshot(snapshotKey) : null;
        const before = typeof stored?.cursor === 'string' && stored.cursor
          && Array.isArray(stored.entries) && stored.entries.length <= folderSnapshotEntryLimit
          && stored.entries.every(entry => typeof entry?.path_lower === 'string') ? stored : null;
        if (!isCurrent()) throw new Error('一覧の取得中にDropboxの保存先が変更されました');
        let listingComplete = false;
        let previewTimer;
        if (before) {
          const isPending = () => !listingComplete && previewIsCurrent();
          scheduleSavedPreview = () => {
            if (!listening.size || previewTimer || !isPending()) return;
            previewTimer = setTimeout(() => {
              if (!isPending()) return;
              void this._verifySavedBrowsePreview(location, before.entries, isPending).then(rows => {
                if (!isPending() || !rows.length || preview) return;
                for (const entry of rows) {
                  this._rememberMeta(this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId), entry);
                }
                publish(projectEntries(rows), previewIsCurrent);
              }).catch(() => { /* The complete listing retains the normal authorization result. */ });
            }, 80);
          };
          scheduleSavedPreview();
        }
        let snapshot;
        try {
          snapshot = await this._readFolderEntries({ ...location, skipMissingGuard }, before, rows => {
            initialRows = rows;
            if (listening.size) publish(projectEntries(rows), previewIsCurrent);
          }, false, Infinity, false, { priority });
        } catch (error) {
          if (snapshotKey && stored && [401, 403, 409].includes(error.httpStatus)) {
            await writeFolderSnapshot(snapshotKey, stored, null, isCurrent);
          }
          throw error;
        } finally {
          listingComplete = true;
          clearTimeout(previewTimer);
        }
        if (!isCurrent()) throw new Error('一覧の取得中にDropboxの保存先が変更されました');
        if (cacheGeneration !== this._listCacheGeneration && this._listInFlight.get(normalized) !== flight) {
          // A local rename/write invalidated this exact route while it was loading.
          return this.listEntries(normalized, { onFirstPage: publish, skipMissingGuard, priority });
        }
        const entries = projectEntries(snapshot.entries);
        if (cacheGeneration === this._listCacheGeneration) {
          const remaining = new Map(snapshot.entries.map(entry => [entry.path_lower, entry.path_display]));
          for (const entry of before?.entries || []) {
            if (remaining.has(entry.path_lower) && remaining.get(entry.path_lower) === entry.path_display) continue;
            const removed = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
            this._metaCache.delete(removed);
            this._metaCheckedAt.delete(removed);
            _forgetDropboxAccessEntry(removed);
            this._forgetFileCache(removed);
          }
          for (const entry of snapshot.entries) {
            const path = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
            this._rememberMeta(path, entry);
          }
          this._rememberListEntries(normalized, entries);
          void _auth()?.seedReadFolderEntries?.(location.path, snapshot.entries, location);
          if (snapshotKey && snapshot.cursor) {
            // Keep the cursor this tab actually saw. IndexedDB can advance
            // independently when another tab lists this folder.
            if (listening.size || !this._folderViewSnapshots.has(snapshotKey)) {
              this._rememberFolderViewSnapshot(snapshotKey, snapshot);
            }
            void writeFolderSnapshot(snapshotKey, stored,
              snapshot.entries.length <= folderSnapshotEntryLimit ? snapshot : null,
              () => isCurrent() && cacheGeneration === this._listCacheGeneration);
          }
        } else {
          // 取得中に別の書き込みが重なり、この一覧は控えへ入れない。画面へは返すので、そのフォルダの
          // 古い「ある・ない」の控えは捨てる（残すと、いま見えている項目を開いた時に「無い」と誤判定する）。
          void _auth()?.forgetReadFolderEntries?.(location.path, location);
        }
        return entries;
      })();
      flight.promise = promise;
      this._listInFlight.set(normalized, flight);
      try {
        return this._cloneListEntries(await promise);
      } finally {
        if (this._listInFlight.get(normalized) === flight) this._listInFlight.delete(normalized);
      }
    }

    // Dropboxの保存カーソルを1回だけ進め、現在の一覧との差分を返す。
    // 画面側の外部変更通知はこの経路を使い、openFolderによる全画面再構築を避ける。
    async refreshEntriesWithDelta(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const scopeGeneration = this._folderSnapshotGeneration;
      const cacheGeneration = this._listCacheGeneration;
      const scope = await this._folderSnapshotScope();
      const isCurrent = () => scopeGeneration === this._folderSnapshotGeneration
        && cacheGeneration === this._listCacheGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      if (!isCurrent()) throw new Error('Dropboxの一覧更新対象が変更されました');
      const snapshotKey = scope && JSON.stringify([scope, location.namespaceKind, String(location.path).toLowerCase()]);
      const stored = snapshotKey ? await readFolderSnapshot(snapshotKey) : null;
      const before = typeof stored?.cursor === 'string' && stored.cursor
        && Array.isArray(stored.entries) && stored.entries.length <= folderSnapshotEntryLimit
        && stored.entries.every(entry => typeof entry?.path_lower === 'string') ? stored : null;
      const previousView = this._folderViewSnapshots.get(snapshotKey);
      const displayed = previousView || before;
      const isViewCurrent = () => isCurrent() && this._folderViewSnapshots.get(snapshotKey) === previousView;
      const sourceId = _sourceRegistry()?.parseSourcePath?.(normalized)?.sourceId || '';
      const projectEntries = rows => rows.map(entry => {
        const path = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
        const accessMeta = _rememberDropboxAccessEntry(path, entry) || _extractDropboxAccessMeta(entry);
        return {
          name: entry.name,
          path,
          sourceId: sourceId || undefined,
          kind: entry['.tag'] === 'folder' ? 'directory' : 'file',
          size: Number(entry.size || 0),
          modified: entry.server_modified || entry.client_modified || '',
          providerId: entry.id || undefined,
          revision: entry.rev || undefined,
          content_hash: entry.content_hash || undefined,
          ...accessMeta,
        };
      }).sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }));
      let snapshot = await this._readFolderEntries(location, before || displayed, undefined, false, Infinity, true, { priority: 3 });
      if (!isViewCurrent()) throw new Error('Dropboxの一覧更新対象が変更されました');
      if (snapshotKey && snapshot.cursor) {
        const savedSnapshot = { cursor: snapshot.cursor, entries: snapshot.entries, touched: snapshot.touched };
        const saved = await writeFolderSnapshot(snapshotKey, stored,
          snapshot.entries.length <= folderSnapshotEntryLimit ? savedSnapshot : null, isViewCurrent);
        if (saved === false) {
          // An overlapping tab saved a newer cursor. Keep the newer committed
          // contents rather than publishing the older network response.
          snapshot = await readFolderSnapshot(snapshotKey);
          if (!snapshot) return { path: normalized, baselineAvailable: false, changed: false };
        }
      }
      if (!isViewCurrent()) throw new Error('Dropboxの一覧更新対象が変更されました');
      const addedPaths = [];
      const changedPaths = [];
      const removedPaths = [];
      const result = () => ({
        path: normalized,
        baselineAvailable: !!displayed,
        addedPaths,
        changedPaths,
        removedPaths,
        changed: addedPaths.length + changedPaths.length + removedPaths.length > 0,
        cursor: String(snapshot.cursor || ''),
      });
      if (displayed && (!before || displayed.cursor === before.cursor) && snapshot.delta?.length === 0) {
        this._rememberFolderViewSnapshot(snapshotKey, snapshot);
        return result();
      }
      const previousEntries = displayed?.entries || [];
      const previous = new Map(previousEntries.map(entry => [entry.path_lower, entry]));
      const current = new Map(snapshot.entries.map(entry => [entry.path_lower, entry]));
      for (const [key, entry] of current) {
        const old = previous.get(key);
        if (!old) addedPaths.push(this._relativeFromDropboxPath(entry.path_display || key, sourceId));
        else if (old.id !== entry.id || old['.tag'] !== entry['.tag'] || old.rev !== entry.rev
            || old.name !== entry.name || old.path_display !== entry.path_display) {
          changedPaths.push(this._relativeFromDropboxPath(entry.path_display || key, sourceId));
        }
      }
      for (const [key, entry] of previous) {
        if (!current.has(key)) removedPaths.push(this._relativeFromDropboxPath(entry.path_display || key, sourceId));
      }
      const delta = result();
      if (delta.changed || !displayed) {
        for (const path of removedPaths) this._forgetMeta(path);
        this._rememberListEntries(normalized, projectEntries(snapshot.entries));
        void _auth()?.seedReadFolderEntries?.(location.path, snapshot.entries, location);
        const changedSet = new Set([...addedPaths, ...changedPaths]);
        for (const entry of snapshot.entries) {
          const path = this._relativeFromDropboxPath(entry.path_display || entry.path_lower, sourceId);
          if (!displayed || changedSet.has(path)) this._rememberMeta(path, entry);
        }
      }
      this._rememberFolderViewSnapshot(snapshotKey, snapshot);
      return delta;
    }

    // 変更がない間はDropbox側で待機し、固定間隔の一覧取得を行わない。
    // 呼出し側は changes=true の時だけ refreshEntriesWithDelta を続けて呼ぶ。
    async waitForEntriesChange(relativePath, { signal } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const scopeGeneration = this._folderSnapshotGeneration;
      const scope = await this._folderSnapshotScope();
      const isCurrent = () => scopeGeneration === this._folderSnapshotGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      if (!isCurrent()) throw new Error('Dropboxの変更待機対象が変更されました');
      const snapshotKey = scope && JSON.stringify([scope, location.namespaceKind, String(location.path).toLowerCase()]);
      const stored = snapshotKey ? await readFolderSnapshot(snapshotKey) : null;
      if (!isCurrent()) throw new Error('Dropboxの変更待機対象が変更されました');
      const displayed = this._folderViewSnapshots.get(snapshotKey);
      const storedCursor = typeof stored?.cursor === 'string' ? stored.cursor : '';
      if (displayed && storedCursor && displayed.cursor !== storedCursor) {
        // The next refresh still authenticates a continuation before reading
        // the new entries. A newer disk cursor alone cannot authorize rows.
        return { changes: true, baselineAvailable: true };
      }
      const cursor = displayed?.cursor || storedCursor;
      if (!cursor || !_auth()?.waitForFilesChange) return { changes: false, baselineAvailable: false };
      try {
        const result = await _auth().waitForFilesChange(cursor, signal);
        if (!isCurrent()) throw new Error('Dropboxの変更待機対象が変更されました');
        return { changes: result?.changes === true, baselineAvailable: true, backoff: Number(result?.backoff) || 0 };
      } catch (error) {
        if (error?.httpStatus === 409 && /^reset(?:\/|$)/i.test(String(error?.message || ''))) {
          return { changes: true, baselineAvailable: true, reset: true };
        }
        throw error;
      }
    }

    // Read-only optimization for flat Markdown sheets. No remote index or format
    // migration. Accept a ZIP only after per-file Dropbox content_hash validation
    // and a fresh second listing; otherwise use the ordinary revision-aware reads.
    async prefetchSheetTexts(relativePath, signal) {
      const base = _normalizeRelativePath(relativePath);
      const engine = window.MeldexArchiveZipEngine;
      const skip = reason => {
        this._sheetPrefetchResult = reason;
        if (['zip-member', 'file-size', 'content-hash', 'listing-changed'].includes(reason)) this._forgetMeta(base);
        return reason;
      };
      if (!engine || !globalThis.crypto?.subtle) return;
      const entries = await this.listEntries(base);
      if (entries.length < 128 || entries.length > 2000
          || entries.some(e => e.kind !== 'file' || !e.name.endsWith('.md') || e.name.startsWith('_') || e.size > 65536)
          || entries.reduce((sum, e) => sum + e.size, 0) > 8 * 1024 * 1024) return;
      // The folder note carries view settings and may be written by the UI
      // during open. It is read through the normal metadata route, never ZIP.
      const records = entries.filter(e => e.name !== _basename(base) + '.md')
        .map(e => ({ path: e.path, meta: this._metaCache.get(e.path) }));
      if (records.some(e => !e.meta?.rev || !e.meta?.content_hash)) return;
      // Warm sheets and single external edits must not download the whole folder.
      const sample = await this._mediaCacheRecord(records[0].path, true);
      if (!sample) return;
      const scope = sample.scope;
      const uncached = records.filter(record => !this._cachedDownloadedFile(record.path, true));
      if (uncached.length < 128) return;
      const location = this._dropboxLocation(base);
      const assertCurrent = () => {
        if (signal?.aborted || this._mediaScope !== scope
            || JSON.stringify(this._dropboxLocation(base)) !== JSON.stringify(location)) {
          throw new DOMException('シートの接続先または読込対象が変更されました', 'AbortError');
        }
      };
      let missing = 0;
      for (const record of uncached) {
        assertCurrent();
        const media = await this._mediaCacheRecord(record.path, true);
        if (!this._cachedDownloadedFile(record.path, true)) {
          let retained = false;
          try { retained = !!(await media?.cache?.match(media.key)); } catch (_) {}
          if (!retained) missing++;
        }
      }
      if (missing < 128) return;
      let response;
      try {
        response = await this._content('files/download_zip', { path: location.path }, undefined, location);
      } catch (error) {
        assertCurrent();
        if (error?.name === 'AbortError') throw error;
        if (/no_permission|not_found|insufficient_scope|invalid_access_token|expired_access_token|もう一度接続|再度接続/.test(String(error?.message || ''))) throw error;
        // Unsupported ZIP/size/transport failures fall back to protected reads.
        // Permission loss still fails there and can never be treated as an empty sheet.
        return skip('download-fallback');
      }
      assertCurrent();
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 12 * 1024 * 1024) return;
      let archive;
      try { archive = await engine.parseZip(bytes); } catch (_) { return skip('zip-format'); }
      const texts = new Map();
      for (const record of records) {
        assertCurrent();
        const name = _basename(record.path);
        const member = archive.members.get(_basename(base) + '/' + name) || archive.members.get(name);
        if (!member || member.isDir || member.uncompressedSize > 65536) return skip('zip-member');
        let data;
        try { data = await engine.extractMember(bytes, member); } catch (_) { return skip('zip-integrity'); }
        if (data.length !== Number(record.meta.size)) return skip('file-size');
        // All candidates are <=64KiB: a single 4MiB Dropbox hash block.
        const block = data.length ? await crypto.subtle.digest('SHA-256', data) : new Uint8Array(0);
        const digest = await crypto.subtle.digest('SHA-256', block);
        const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        if (hash !== record.meta.content_hash) return skip('content-hash');
        texts.set(record.path, data);
      }
      this._listCache.delete(base);
      await this._listInFlight.get(base);
      this._listCache.delete(base);
      const after = await this.listEntries(base);
      assertCurrent();
      const afterPaths = new Set(after.map(e => e.path));
      if (after.length !== entries.length || records.some(e => !afterPaths.has(e.path) || this._metaCache.get(e.path)?.rev !== e.meta.rev)) return skip('listing-changed');
      for (const record of records) {
        assertCurrent();
        const file = _createFile(texts.get(record.path), _basename(record.path), { type: _mimeFromPath(record.path) });
        const media = await this._mediaCacheRecord(record.path, true);
        assertCurrent();
        if (media?.meta.rev !== record.meta.rev) return;
        file.__meldexMediaKey = media.key;
        this._rememberDownloadedFile(record.path, file, record.meta);
        await this._persistCachedFile(media, file);
      }
      assertCurrent();
      this._sheetPrefetchResult = 'accepted';
      return 'accepted';
    }

    // Only preview callers use this path. Original-file reads remain lossless.
    async _downloadThumbnail(relativePath, size, media, options = {}) {
      if (!media?.meta?.rev || Number(media.meta.size) > 20 * 1024 * 1024
          || !/\.(?:jpe?g|png|tiff?|gif|webp|ppm|bmp)$/i.test(relativePath)) return null;
      const pixels = Math.max(64, Math.min(1024, Number(size) || 256));
      const dimensions = pixels <= 64 ? 'w64h64' : pixels <= 128 ? 'w128h128'
        : pixels <= 256 ? 'w256h256' : pixels <= 480 ? 'w640h480'
          : pixels <= 768 ? 'w1024h768' : 'w2048h1536';
      // M-028: 写真はJPEGで取る（PNGは約7.6倍の大きさになる）。透明部分を持ち得る形式だけPNG。
      const format = _thumbnailFormatForPath(relativePath);
      let response;
      try {
        response = await this._content('files/get_thumbnail_v2', {
          // Pin the response to the revision used for the cache key.
          resource: { '.tag': 'path', path: 'rev:' + media.meta.rev },
          format, size: dimensions, mode: 'strict',
        }, undefined, { ...this._dropboxLocation(relativePath), ..._queueOptions(options) });
      } catch (error) {
        // Conversion failures can use the original. Auth, permission and
        // network failures must keep their normal error/retry behavior.
        if (/^(?:unsupported_extension|unsupported_image|conversion_error)(?:\/|$)/.test(String(error?.message || ''))) return null;
        throw error;
      }
      const result = _safeJsonParse(response.headers.get('dropbox-api-result'), null);
      if (result?.file_metadata?.rev !== media.meta.rev) {
        throw new Error('画像の取得中にファイルの版が変更されました');
      }
      const blob = await response.blob();
      if (!blob.size) throw new Error('Dropboxのサムネイルが空です');
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
      return blob.type === mime ? blob : blob.slice(0, blob.size, mime);
    }

    async downloadAsFile(relativePath, options = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      // M-028: 表示中・先読み・裏の処理の順位と取り消し（待ち列に渡す）。
      const queue = _queueOptions(options);
      // Documents use revision-keyed local copies too. Management/security
      // records and explicit fresh reads keep their existing download path.
      const documentFile = _cacheableDocumentPath(normalized);
      let media = /\.(png|jpe?g|jpe|jfif|gif|webp|svg|bmp|avif|ico|apng|tiff?|heic|heif|pdf|mp[34]|webm|mov|avi|mkv|ogg|wav|m4a|aac|flac)$/i.test(normalized)
        ? await this._mediaCacheRecord(normalized, false, null, queue)
        : documentFile ? await this._mediaCacheRecord(normalized, true) : null;
      const cached = this._cachedDownloadedFile(normalized, !!media);
      const remembered = this._fileCache.get(normalized);
      if (cached && (!media || cached.__meldexMediaKey === media.key
          || documentFile && remembered?.metaKey === this._fileCacheMetaKey(media.meta)
            && remembered.location === JSON.stringify(this._dropboxLocation(normalized)))) return cached;
      const checked = this._metaCheckedAt.get(normalized);
      if (this._metaCache.has(normalized) && this._metaCache.get(normalized) === null
          && checked?.location === JSON.stringify(this._dropboxLocation(normalized))
          && Date.now() - checked.at < 30000) {
        throw new Error(`ファイルが見つかりません: ${normalized}`);
      }
      const flightKey = media?.key || normalized;
      const inFlight = this._fileDownloadInFlight.get(flightKey);
      if (inFlight && !inFlight.control.dropped) {
        // 先読み中の同じ画像を開いた時は、待ち列の順位を上げ、先読みの取り消しに巻き込まない。
        if (!queue.signal) inFlight.control.keep = true;
        else inFlight.control.signals.push(queue.signal);
        _auth()?.promoteQueued?.(inFlight.queueControl, queue.queueControl?.priority ?? queue.priority);
        return inFlight.promise;
      }
      const priorityValue = Number.isFinite(queue.priority) ? queue.priority : undefined;
      const control = {
        priority: priorityValue ?? 1, keep: !queue.signal, signals: queue.signal ? [queue.signal] : [], dropped: false,
        cancelled() {
          if (this.keep || !this.signals.length || !this.signals.every(signal => signal.aborted)) return false;
          this.dropped = true;
          return true;
        },
      };
      const queueControl = queue.queueControl || control;
      const promise = (async () => {
        if (media && this._mediaScope !== media.scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        let savedFile = null;
        if (media?.cache) {
          try {
            const saved = await media.cache.match(media.key);
            if (saved) {
              const file = _createFile(new Uint8Array(await saved.arrayBuffer()), media.meta.name || _basename(normalized), {
                type: saved.headers.get('content-type') || _mimeFromPath(normalized),
                lastModified: _jsonDate(media.meta.server_modified || media.meta.client_modified || ''),
              });
              file.__meldexMediaKey = media.key;
              savedFile = file;
            }
          } catch (_) { /* Cache unavailable: download normally. */ }
        }
        if (media && this._mediaScope !== media.scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        if (savedFile) {
          const latest = this._metaCache.get(normalized);
          if (latest?.rev !== media.meta.rev) {
            // 書類（シート定義・ノート等）は、端末の写しを取り出す間に保存で版が進んでも
            // 読込を失敗させない。古い写しは使わず、下の通常取得で最新版を読む。
            if (!media.documentFile) throw new Error('画像の取得中にファイルの版が変更されました');
            savedFile = null;
            // 取り直す版の記録も最新へ合わせる。古い版のままだと取得結果を覚えず、
            // 次の保存が古い版で書き込んで「ほかの変更とぶつかりました」になる。
            const fresh = latest?.rev ? await this._mediaCacheRecord(normalized, true, latest) : null;
            media = fresh || { ...media, meta: latest || media.meta, cache: null };
          } else {
            this._rememberDownloadedFile(normalized, savedFile, media.meta);
            return savedFile;
          }
        }
        const location = this._dropboxLocation(normalized);
        // M-028: 版を確認済みの画像・動画（一覧または get_metadata で存在と版が分かっている）は、
        // ダウンロード前の親フォルダの再一覧を省く。消えていた時は本来の要求が「見つからない」を返す。
        const mediaRead = !!(media && !media.documentFile);
        const hasKnownFileMeta = Boolean(this._findCachedMeta(normalized).meta)
          || /^(?:id:|rev:)/i.test(String(relativePath || '').trim());
        const response = await this._content('files/download', { path: location.path }, undefined,
          { ...location, ...(mediaRead || options.skipMissingGuard || hasKnownFileMeta ? { skipMissingGuard: true } : {}), queueControl });
        const resultHeader = response.headers.get('dropbox-api-result');
        const meta = _safeJsonParse(resultHeader, null) || {};
        if (media && this._mediaScope !== media.scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        const currentMeta = this._metaCache.get(normalized);
        const remember = !media || currentMeta?.rev === media.meta.rev;
        if (remember) this._rememberMeta(normalized, meta);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (media && this._mediaScope !== media.scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        const modified = meta.server_modified || meta.client_modified || '';
        const file = _createFile(bytes, meta.name || _basename(normalized), {
          type: response.headers.get('content-type') || _mimeFromPath(normalized),
          lastModified: _jsonDate(modified),
        });
        if (media) {
          // A change between metadata and download must never populate the
          // previous revision's key.
          file.__meldexMediaKey = meta.rev === media.meta.rev ? media.key : '';
          if (meta.rev === media.meta.rev) await this._persistCachedFile(media, file);
        }
        if (remember) this._rememberDownloadedFile(normalized, file, meta, { verifiedSnapshot: true });
        return file;
      })();
      const flight = { promise, control, queueControl };
      this._fileDownloadInFlight.set(flightKey, flight);
      try {
        return await promise;
      } finally {
        if (this._fileDownloadInFlight.get(flightKey) === flight) this._fileDownloadInFlight.delete(flightKey);
      }
    }

    async _persistCachedFile(media, file) {
      if (!media?.cache || file.size > (media.documentFile ? media.maxBytes : 24 * 1024 * 1024)) return false;
      try {
        await media.cache.put(media.key, new Response(file, { headers: {
          ...(media.headers || {}),
          'content-type': file.type, 'content-length': String(file.size),
        } }));
        if (media.documentFile) {
          _scheduleDocumentTrim(media.cache, media.maxEntries);
        } else {
          // Coalesce bursts and keep cache inventory scans off the display path.
          _scheduleMediaTrim(media.cache);
        }
        return true;
      } catch (_) { return false; /* Quota/private browsing must not break display. */ }
    }

    async _mediaCacheRecord(normalized, documentFile = false, observedMeta = null, queueOptions = null) {
      const auth = _auth();
      if (!auth?.getCurrentAccount) return null;
      const account = await auth.getCurrentAccount(false);
      if (!account?.account_id) throw new Error('Dropboxへもう一度接続してください');
      const location = this._dropboxLocation(normalized);
      const resolved = auth.resolveFileLocation?.(location.path, location.namespaceKind) || location;
      const scope = JSON.stringify([account.account_id, account.root_info || {}, this.getVaultPath(), auth.getVaultNamespaceKind?.() || 'home']);
      if (this._mediaScope !== scope) {
        const previousScope = this._mediaScope;
        this._mediaScope = scope;
        this._mediaChecks.clear();
        if (previousScope) {
          this._metaCache.clear();
          this._metaCheckedAt.clear();
          this._fileCache.clear();
        }
      }
      const identity = JSON.stringify([scope, resolved.namespaceKind, resolved.path]);
      const checked = this._mediaChecks.get(identity);
      // Coalesce validation as well as downloads; failures are not retained.
      const known = this._metaCache.get(normalized);
      if (!observedMeta && checked && Date.now() - checked.at < 30 * 1000
        && (!this._metaCache.has(normalized) || known?.rev && ((!documentFile && !checked.rev) || known.rev === checked.rev))) return checked.promise;
      const promise = (async () => {
        // A recent directory listing already validated every row's revision.
        // Reuse that evidence instead of adding a metadata request per row.
        // M-028: 画像・動画も同じく、直近30秒の一覧で版が分かっていれば get_metadata と親フォルダの再一覧を省く
        // （以前は1枚ごとに親フォルダの一覧 → get_metadata の2往復を待ってから、端末保存分を出すか取りに行っていた）。
        const listedMeta = this._metaCache.get(normalized);
        const listed = (documentFile || (listedMeta?.['.tag'] === 'file' && listedMeta.rev)) && listedMeta;
        const meta = observedMeta || (listed && this._metaCheckedAt.get(normalized)?.location === JSON.stringify(location)
          && Date.now() - (this._metaCheckedAt.get(normalized)?.at || 0) < 30000
          ? listed : await this._rpc('files/get_metadata', {
            path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
          // 画像・動画の get_metadata は応答そのものが存在・権限・版を示すので、先に親フォルダを一覧し直さない。
          }, { ...location, skipMissingGuard: true, ..._queueOptions(queueOptions) }));
        if (this._mediaScope !== scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        if (!observedMeta && meta !== listed) this._rememberMeta(normalized, meta);
        if (!meta || (!observedMeta && meta['.tag'] !== 'file')) throw new Error(`ファイルが見つかりません: ${normalized}`);
        if (!meta.rev || !globalThis.crypto?.subtle || !globalThis.caches) return null;
        const cacheIdentity = documentFile ? JSON.stringify([identity, meta.id || '', meta.rev]) : identity + '\n' + meta.rev;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cacheIdentity));
        const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
        const key = new URL('./__meldex_media_cache__/' + hash, document.baseURI).href;
        const small = Number(meta.size || 0) <= 64 * 1024;
        // シャードは1シートで数百本になるため、32件上限の大きい文書用とは別に保存する。
        const sheetShard = documentFile && _isSheetShardPath(normalized);
        const maxBytes = small && !sheetShard ? 64 * 1024 : 8 * 1024 * 1024;
        const maxEntries = sheetShard ? SHEET_SHARD_CACHE_MAX_ENTRIES : small ? 2048 : 32;
        let cache = null;
        try { cache = await caches.open(sheetShard ? sheetShardCacheName : documentFile
          ? (small ? 'meldex-document-files-v1' : 'meldex-large-document-files-v1')
          : 'meldex-media-files-v1'); } catch (_) {}
        if (this._mediaScope !== scope) throw new Error('画像の取得中にDropboxの保存先が変更されました');
        return { key, cache, meta, scope, documentFile, maxBytes, maxEntries };
      })();
      if (observedMeta) return promise;
      // Pin pending document validation to its observed revision as well.
      const record = { path: normalized, at: Date.now(), promise, rev: documentFile && known?.rev || '' };
      this._mediaChecks.set(identity, record);
      while (this._mediaChecks.size > 4096) this._mediaChecks.delete(this._mediaChecks.keys().next().value);
      try {
        const result = await promise;
        record.rev = result?.meta?.rev || '';
        return result;
      } catch (error) {
        if (this._mediaChecks.get(identity) === record) this._mediaChecks.delete(identity);
        throw error;
      }
    }

    async _noteRevisitMetadataStore(location) {
      if (!globalThis.caches || !globalThis.crypto?.subtle) return null;
      const scope = await this._folderSnapshotScope();
      if (!scope) return null;
      const identity = JSON.stringify([scope, location.namespaceKind, location.path.toLowerCase()]);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
      const key = new URL('./__meldex_note_revisit__/' + [...new Uint8Array(digest)]
        .map(value => value.toString(16).padStart(2, '0')).join(''), document.baseURI).href;
      return { cache: await caches.open(noteRevisitCacheName), key };
    }

    listedBrowseFile(path, handle) {
      const normalized = _normalizeRelativePath(path);
      const meta = this._metaCache.get(normalized);
      const checked = this._metaCheckedAt.get(normalized);
      const scope = this._folderListingScope;
      const generation = this._folderSnapshotGeneration;
      const location = this._dropboxLocation(normalized);
      const locationKey = JSON.stringify(location);
      if (!scope || !handle?.providerId || !handle?.revision
          || meta?.id !== handle.providerId || meta.rev !== handle.revision
          || checked?.location !== locationKey || Date.now() - checked.at >= 30000) return null;
      const isCurrent = () => generation === this._folderSnapshotGeneration && scope === this._folderListingScope
        && JSON.stringify(this._dropboxLocation(normalized)) === locationKey
        && this._metaCache.get(normalized)?.id === meta.id && this._metaCache.get(normalized)?.rev === meta.rev;
      return { path: normalized, providerId: meta.id, revision: meta.rev,
        cacheScope: JSON.stringify([scope, location.namespaceKind, location.path]), isCurrent };
    }

    // フォルダ一覧で確認した版と同じシャードが端末内に保存されていれば、通信せずに返す。
    // 保存分は「アカウント・保存先・パス・実体ID・版」で引くので、別のアカウントや別の版の
    // 中身が返ることはない。一覧の版と食い違う・保存が無い・大きさが合わない時は null を返し、
    // 呼び出し元がダウンロードする。
    async readListedSheetShardSnapshot(relativePath, listedRevision) {
      const normalized = _normalizeRelativePath(relativePath);
      const meta = this._metaCache.get(normalized);
      if (!listedRevision || !globalThis.caches || !_isSheetShardPath(normalized)
          || meta?.['.tag'] !== 'file' || !meta.id || meta.rev !== listedRevision) return null;
      const generation = this._folderSnapshotGeneration;
      const location = JSON.stringify(this._dropboxLocation(normalized));
      try {
        const record = await this._mediaCacheRecord(normalized, true, meta);
        const response = record?.cache && await record.cache.match(record.key);
        if (!response) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (generation !== this._folderSnapshotGeneration || this._mediaScope !== record.scope
            || location !== JSON.stringify(this._dropboxLocation(normalized))
            || this._metaCache.get(normalized)?.rev !== listedRevision
            || (Number.isFinite(Number(meta.size)) && bytes.length !== Number(meta.size))) return null;
        return { bytes, revision: listedRevision };
      } catch (_) { return null; /* 端末内の保存は任意。読めなければダウンロードする。 */ }
    }

    async readBytesSnapshot(relativePath, { revisit = false, includeIdentity = false, skipMissingGuard = false, listedRow = null, priority, signal } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const queue = _queueOptions({ priority, signal });
      const generation = this._folderSnapshotGeneration;
      const isCurrent = () => generation === this._folderSnapshotGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      // 参照処理が列挙した同じ実体・版だけを再利用する。編集時はこの版でCASする。
      const listed = listedRow?.isCurrent?.() === true && this._fileCache.get(normalized);
      if (listed?.verifiedSnapshot && listed.accountId && listed.location === JSON.stringify(location)
          && listed.providerId && listed.providerId === listedRow.providerId
          && listed.revision && listed.revision === listedRow.revision) {
        const scope = await this._folderSnapshotScope();
        const accountId = _safeJsonParse(scope, [])?.[0];
        if (accountId === listed.accountId) {
          const bytes = new Uint8Array(await listed.file.arrayBuffer());
          if (!isCurrent() || !listedRow.isCurrent()) throw new Error('ファイルの取得中にDropboxの保存先が変更されました');
          return {
            bytes, revision: listed.revision, reusedListedRevision: true,
            ...(includeIdentity ? {
              providerId: listed.providerId, contentHash: listed.metadata?.content_hash || '', metadata: { ...listed.metadata },
            } : {}),
          };
        }
      }
      // Re-use the exact bytes for an authorized revision. The note keeps the
      // corresponding CAS token, including when it is opened from disk cache.
      const cacheable = revisit && /\.md$/i.test(normalized) && _cacheableDocumentPath(normalized);
      const noteStore = cacheable ? this._noteRevisitMetadataStore(location).catch(() => null) : null;
      let known = cacheable && this._metaCache.get(normalized);
      if (noteStore && !known?.id) {
        try {
          const store = await noteStore;
          const response = await store?.cache.match(store.key);
          const saved = await response?.json();
          if (typeof saved?.id === 'string' && typeof saved?.rev === 'string'
              && Number.isFinite(saved.size) && saved.size >= 0) known = saved;
        } catch (_) { /* A damaged or evicted marker leaves the cold download available. */ }
      }
      if (known?.id && known.rev) {
        let localBytes;
        try {
          const cachedFile = this._fileCache.get(normalized);
          const remembered = cachedFile?.verifiedSnapshot && cachedFile.location === JSON.stringify(location)
            && cachedFile.providerId === known.id && cachedFile.revision === known.rev ? cachedFile.file : null;
          const candidate = !remembered && globalThis.caches ? await this._mediaCacheRecord(normalized, true, known) : null;
          const saved = remembered || await candidate?.cache?.match(candidate.key);
          if (saved) localBytes = new Uint8Array(await saved.arrayBuffer());
        } catch (_) { /* The cache is optional. */ }
        if (!isCurrent()) throw new Error('ノートの取得中にDropboxの保存先が変更されました');
        if (localBytes) {
          const current = await this._rpc('files/get_metadata', {
            path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
          }, { ...location, ...queue, skipMissingGuard: true });
          if (!isCurrent()) throw new Error('ノートの取得中にDropboxの保存先が変更されました');
          if (current?.id === known.id && current.rev === known.rev) {
            this._rememberMeta(normalized, current);
            return {
              bytes: localBytes,
              revision: current.rev,
              ...(includeIdentity ? { providerId: current.id, contentHash: current.content_hash || '', metadata: current } : {}),
            };
          }
        }
      }
      if (!isCurrent()) throw new Error('ノートの取得中にDropboxの保存先が変更されました');
      const hasKnownFileMeta = Boolean(this._findCachedMeta(normalized).meta)
        || /^(?:id:|rev:)/i.test(String(relativePath || '').trim());
      const response = await this._content('files/download', { path: location.path }, undefined,
        (skipMissingGuard || hasKnownFileMeta) ? { ...location, ...queue, skipMissingGuard: true } : { ...location, ...queue });
      const meta = _safeJsonParse(response.headers.get('dropbox-api-result'), null) || {};
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!isCurrent()) throw new Error('ファイルの取得中にDropboxの保存先が変更されました');
      if (!meta.rev) throw Object.assign(new Error('Dropboxの読込revisionを確認できません'), {
        status: 503, code: 'strict_cas_unavailable',
      });
      this._rememberMeta(normalized, meta);
      if (meta.id && meta.rev) {
        const saved = _createFile(bytes, meta.name || _basename(normalized), {
          type: response.headers.get('content-type') || _mimeFromPath(normalized),
          lastModified: _jsonDate(meta.server_modified || meta.client_modified || ''),
        });
        this._rememberDownloadedFile(normalized, saved, meta, {
          verifiedSnapshot: true, sourceOnly: true, accountId: _auth()?.getResponseAccountId?.(response),
        });
        if (cacheable && globalThis.caches) {
          void this._mediaCacheRecord(normalized, true, meta).then(async record => {
            if (!record || !isCurrent() || !await this._persistCachedFile(record, saved)) return;
            const store = await noteStore;
            if (!store || !isCurrent()) return;
            await store.cache.put(store.key, new Response(JSON.stringify({
              id: meta.id, rev: meta.rev, size: Number(meta.size ?? saved.size),
            }), { headers: { 'content-type': 'application/json' } }));
            _scheduleDocumentTrim(store.cache, noteRevisitMetadataLimit);
          }).catch(() => {});
        } else if (globalThis.caches && _isSheetShardPath(normalized)) {
          // 表示を待たせずに保存する。保存できなくても次回は取り直すだけ。
          void this._mediaCacheRecord(normalized, true, meta).then(async record => {
            if (record && isCurrent()) await this._persistCachedFile(record, saved);
          }).catch(() => {});
        }
      }
      return {
        bytes,
        revision: meta.rev,
        ...(includeIdentity ? { providerId: meta.id, contentHash: meta.content_hash || '', metadata: meta } : {}),
      };
    }

    async readBytesFresh(relativePath, options = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const metadata = () => this._rpc('files/get_metadata', {
        path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
      // These mandatory exact reads are authoritative; an optional parent-list
      // hint cannot add proof and would duplicate the strict readback below.
      }, { ...location, freshMissingCheck: true, skipMissingGuard: true });
      const before = await metadata();
      if (before?.['.tag'] === 'folder') {
        throw Object.assign(new Error('Dropboxの対象はフォルダです'), { status: 409, code: 'target_is_directory' });
      }
      const response = await this._content('files/download', { path: location.path }, undefined,
        { ...location, skipMissingGuard: true });
      const downloaded = _safeJsonParse(response.headers.get('dropbox-api-result'), null) || {};
      const bytes = new Uint8Array(await response.arrayBuffer());
      const after = await metadata();
      const ids = [before?.id, downloaded.id, after?.id].filter(Boolean);
      if (!before?.rev || before.rev !== downloaded.rev || before.rev !== after?.rev
          || new Set(ids).size > 1) {
        throw Object.assign(new Error('Dropboxファイルの読込中に内容が変わりました'), { status: 409, meldexCode: 'etag_conflict' });
      }
      this._rememberMeta(normalized, after);
      return { bytes, revision: after.rev,
        ...(ids.length === 3 ? { metadata: after } : {}) };
    }

    async readBytesIdentityFresh(relativePath, options = {}) {
      const normalized = _normalizeRelativePath(relativePath), location = this._dropboxLocation(normalized);
      const scope = JSON.stringify(location);
      const generation = this._folderSnapshotGeneration;
      const assertCurrent = () => {
        if (generation !== this._folderSnapshotGeneration || scope !== JSON.stringify(this._dropboxLocation(normalized))) {
          throw Object.assign(new Error('原文の確認中にDropboxの保存先が変更されました'), { status: 409, code: 'source_scope_changed' });
        }
      };
      const cached = options.reuseVerifiedDownload === true ? this._fileCache.get(normalized) : null;
      // Only immutable bytes obtained by the network snapshot reader qualify;
      // display caches and the default strict copy read do not use this path.
      if (cached?.verifiedSnapshot && cached.providerId && cached.revision && cached.location === scope) {
        const bytes = new Uint8Array(await cached.file.arrayBuffer());
        const current = await this._rpc('files/get_metadata', {
          path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
        }, { ...location, freshMissingCheck: true, skipMissingGuard: true });
        assertCurrent();
        if (current?.['.tag'] === 'file' && current.id === cached.providerId && current.rev === cached.revision) {
          this._rememberMeta(normalized, current);
          this._rememberDownloadedFile(normalized, cached.file, current,
            { verifiedSnapshot: true, sourceOnly: cached.sourceOnly });
          return { bytes, revision: current.rev, provider_id: current.id, metadata: current };
        }
        this._forgetFileCache(normalized);
      }
      const response = await this._content('files/download', { path: location.path }, undefined, { ...location, skipMissingGuard: true });
      const downloaded = _safeJsonParse(response.headers.get('dropbox-api-result'), null) || {};
      const bytes = new Uint8Array(await response.arrayBuffer());
      assertCurrent();
      if (!downloaded.id || !downloaded.rev) throw Object.assign(new Error('Dropboxの読込識別番号とrevisionを確認できません'), {
        status: 503, code: 'strict_cas_unavailable',
      });
      const current = await this._rpc('files/get_metadata', {
        path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
      }, { ...location, freshMissingCheck: true, skipMissingGuard: true });
      assertCurrent();
      if (downloaded.id !== current?.id || downloaded.rev !== current?.rev) {
        throw Object.assign(new Error('Dropboxファイルの読込中に内容または識別番号が変わりました'), { status: 409, meldexCode: 'etag_conflict' });
      }
      this._rememberMeta(normalized, current);
      return { bytes, revision: current.rev, provider_id: current.id,
        ...(options.reuseVerifiedDownload === true ? { metadata: current } : {}) };
    }

    async getTemporaryLink(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      const location = this._dropboxLocation(normalized);
      const payload = await this._rpc('files/get_temporary_link', { path: location.path }, location);
      return payload.link || '';
    }

    async readText(relativePath, options) {
      return (await this.downloadAsFile(relativePath, options)).text();
    }

    async readJson(relativePath, fallbackValue) {
      try {
        return JSON.parse(await this.readText(relativePath));
      } catch {
        return fallbackValue;
      }
    }

    async _uploadBytesWithMode(relativePath, bytes, mode, priority) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      // Dropbox の単発アップロードは150MBまで。動画などはセッションへ切り替える
      // （切り替えないと大きいファイルの保存が必ず失敗する）。
      if (bytes && bytes.length > DROPBOX_SINGLE_UPLOAD_MAX_BYTES) {
        return this._uploadLargeBytesWithMode(normalized, bytes, mode);
      }
      // 小さい文書は応答待ちの間に呼び出し元が配列を書き換えても、送信内容と控えがずれないようにする。
      const retained = _cacheableDocumentPath(normalized) && bytes instanceof Uint8Array
        && bytes.byteLength <= DROPBOX_FILE_CACHE_MAX_BYTES ? new Uint8Array(bytes) : null;
      const uploadBytes = retained || bytes;
      const location = this._dropboxLocation(normalized);
      const generation = this._folderSnapshotGeneration;
      const response = await this._content('files/upload', {
        path: location.path,
        mode,
        autorename: false,
        mute: false,
        strict_conflict: true,
      }, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: uploadBytes,
      }, { ...location, priority });
      const meta = await response.json();
      this._rememberMeta(normalized, meta);
      const file = _createFile(uploadBytes, meta.name || _basename(normalized), {
        type: _mimeFromPath(normalized),
        lastModified: _jsonDate(meta.server_modified || meta.client_modified || ''),
      });
      const accountId = _auth()?.getResponseAccountId?.(response);
      const verifiedSnapshot = !!retained && !!accountId && generation === this._folderSnapshotGeneration
        && JSON.stringify(location) === JSON.stringify(this._dropboxLocation(normalized));
      this._rememberDownloadedFile(normalized, file, meta, { accountId, verifiedSnapshot });
      if (_cacheableDocumentPath(normalized)) {
        // Cache the exact bytes/revision returned by the successful CAS upload,
        // so a browser reload need not download its own saved document again.
        try {
          const record = await this._mediaCacheRecord(normalized, true, meta);
          if (record?.meta.rev === meta.rev) {
            file.__meldexMediaKey = record.key;
            await this._persistCachedFile(record, file);
          }
        } catch (_) { /* Local caching cannot turn a successful save into a failure. */ }
      }
      this._patchListCacheOnWrite(normalized, meta);
      return meta;
    }

    /** 150MBを超えるファイルを分割して送る（動画の添付などで使う）。 */
    async _uploadLargeBytesWithMode(relativePath, bytes, mode) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const location = this._dropboxLocation(normalized);
      const octet = { 'Content-Type': 'application/octet-stream' };
      const total = bytes.length;
      const first = bytes.subarray(0, Math.min(DROPBOX_UPLOAD_CHUNK_BYTES, total));
      const started = await this._content('files/upload_session/start', { close: false }, {
        method: 'POST', headers: octet, body: first,
      }, location);
      const session = await started.json();
      let offset = first.length;
      while (offset < total) {
        const end = Math.min(offset + DROPBOX_UPLOAD_CHUNK_BYTES, total);
        await this._content('files/upload_session/append_v2', {
          cursor: { session_id: session.session_id, offset },
          close: false,
        }, {
          method: 'POST', headers: octet, body: bytes.subarray(offset, end),
        }, location);
        offset = end;
      }
      const finished = await this._content('files/upload_session/finish', {
        cursor: { session_id: session.session_id, offset: total },
        commit: {
          path: location.path,
          mode,
          autorename: false,
          mute: false,
          strict_conflict: true,
        },
      }, {
        method: 'POST', headers: octet, body: new Uint8Array(0),
      }, location);
      const meta = await finished.json();
      this._rememberMeta(normalized, meta);
      // 大きいファイルは内容をメモリへ抱えない（_rememberDownloadedFile の上限判定にも掛かる）
      this._patchListCacheOnWrite(normalized, meta);
      return meta;
    }

    async _writeConflictCopy(originalPath, bytes, conflictInfo) {
      const resolver = window.MeldexDropboxManagementRootResolver;
      const contract = window.MeldexSystemStorage;
      const kind = contract?.SystemStorageKind?.CONFLICT_BACKUPS;
      if (!resolver?.resolveTypedAdapterForProvider || !kind) {
        throw Object.assign(new Error('競合した編集内容の安全な保存先を判定できません'), {
          status: 503, code: 'conflict_backup_unavailable', meldexCode: 'conflict_backup_unavailable',
        });
      }
      const adapter = await resolver.resolveTypedAdapterForProvider(this, kind);
      const now = new Date().toISOString();
      const info = conflictInfo || {};
      const payload = {
        kind: 'dropbox-write-conflict',
        original_relative_path: _normalizeRelativePath(originalPath),
        attempted_bytes_base64: _bytesToBase64(bytes),
        attempted_size: Number(bytes?.byteLength ?? bytes?.length ?? 0),
        attempted_at: now,
        expected_transport_revision: String(info.expectedRevision || ''),
        current_transport_revision: String(info.currentRevision || ''),
      };
      const recent = this._recentConflictCopies.get(originalPath);
      if (recent && Date.now() - recent.at < 30 * 60 * 1000) {
        const latestRecord = recent.record?.revision
          ? recent.record
          : await adapter.load(kind, recent.documentId).catch(() => null);
        if (latestRecord?.revision) {
          try {
            const record = await adapter.save(kind, recent.documentId, payload, {
              expectedRevision: latestRecord.revision,
            });
            const path = `${kind}/${recent.documentId}`;
            this._recentConflictCopies.set(originalPath, {
              documentId: recent.documentId, path, record, at: Date.now(),
            });
            return { path, record, documentId: recent.documentId, reused: true };
          } catch {
            // 直近バックアップの更新は最適化に過ぎない。削除・revision競合・
            // 一時障害のいずれでも、新規管理レコードへ退避して保存内容を失わない。
          }
        }
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const documentId = _conflictBackupDocumentId();
        try {
          const record = await adapter.save(kind, documentId, payload, { expectedRevision: null });
          const path = `${kind}/${documentId}`;
          this._recentConflictCopies.set(originalPath, { documentId, path, record, at: Date.now() });
          return { path, record, documentId };
        } catch (error) {
          const collision = error instanceof contract.SystemStorageConflictError
            || /revision|conflict/i.test(error?.message || '');
          if (!collision || attempt >= 4) throw error;
        }
      }
      throw Object.assign(new Error('Dropbox 競合バックアップを管理領域へ保存できませんでした'), {
        status: 503, code: 'conflict_backup_unavailable', meldexCode: 'conflict_backup_unavailable',
      });
    }

    // 計画書§5工程2-D項目7「競合コピー作成前に正規化内容hashを比較し、同一なら
    // 現在revisionを採用して競合コピーを作らない」。事前チェック通過後〜
    // アップロードまでの間に別端末が書き込んだ結果を取得し、これから書こうと
    // している内容と正規化後ハッシュが一致するかだけを見る（本文比較であり
    // rev/etagは一切比較しない＝transport_revisionを跨いだ比較をしない）。
    // 何らかの理由で比較できない場合（ダウンロード失敗等）は安全側（=別内容
    // 扱い）に倒し、通常の競合コピー経路へフォールバックする。
    async _tryConvergeOnIdenticalContent(normalized, bytes) {
      const latestMeta = this._metaCache.has(normalized) ? this._metaCache.get(normalized) : null;
      if (!latestMeta?.rev) return null;
      let remoteFile;
      try {
        remoteFile = await this.downloadAsFile(normalized);
      } catch (_) {
        return null;
      }
      const remoteBytes = new Uint8Array(await remoteFile.arrayBuffer());
      const [localHash, remoteHash] = await Promise.all([
        _canonicalContentHash(normalized, bytes),
        _canonicalContentHash(normalized, remoteBytes),
      ]);
      if (!localHash || !remoteHash || localHash !== remoteHash) return null;
      return latestMeta;
    }

    // 書き込み直前の版情報(rev)を確定する。キャッシュに「このパスの項目そのものが
    // 無い」場合は、存在するかどうかを確かめずに 'add'（新規作成）へ落ちると、
    // 既存ファイルに対して strict_conflict の衝突を必ず起こす。値が null で
    // 記録されている場合は「存在しないと確認済み」なので追加問い合わせをしない。
    async _resolveUploadMeta(normalizedPath) {
      if (this._metaCache.has(normalizedPath)) return this._metaCache.get(normalizedPath);
      try {
        return await this.getMetadata(normalizedPath);
      } catch (_) {
        // 版情報を取得できない場合は従来どおりの挙動（新規作成として送る）に倒す。
        // 競合時は既存の退避・再取得経路が受け止める。
        return null;
      }
    }

    async uploadBytes(relativePath, bytes) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const parent = _dirname(normalized);
      if (parent) await this.ensureDirectory(parent);
      const cachedMeta = await this._resolveUploadMeta(normalized);
      const mode = cachedMeta?.rev ? { '.tag': 'update', update: cachedMeta.rev } : 'add';
      try {
        const result = await this._uploadBytesWithMode(normalized, bytes, mode);
        this._recentConflictCopies.delete(normalized);
        return result;
      } catch (err) {
        if (!_isDropboxConflictError(err)) throw err;
        await this.refreshMetadata(normalized).catch(() => null);
        const converged = await this._tryConvergeOnIdenticalContent(normalized, bytes).catch(() => null);
        if (converged) {
          this._recentConflictCopies.delete(normalized);
          return converged;
        }
        const currentMeta = this._metaCache.has(normalized) ? this._metaCache.get(normalized) : null;
        let conflict;
        try {
          conflict = await this._writeConflictCopy(normalized, bytes, {
            expectedRevision: cachedMeta?.rev || '',
            currentRevision: currentMeta?.rev || '',
          });
        } catch (backupError) {
          if (backupError?.status) throw backupError;
          throw Object.assign(
            backupError instanceof Error ? backupError : new Error(String(backupError)),
            { status: 503, code: 'conflict_backup_unavailable', meldexCode: 'conflict_backup_unavailable' },
          );
        }
        // 計画書§5工程2-D項目3「CAS失敗時に.status/.codeを付与し、ノート側の
        // 409判定と接続する」。gb-save-safety.enrichError と同じフィールド名
        // （status/meldexCode）を使い、HTTP応答を経由しない直接Dropbox書込
        // エラーでも既存の`error?.status===409`判定を通す。
        const conflictError = new Error(`Dropbox 上で更新競合が発生したため、元ファイルは上書きせずMeldexの管理領域へ編集内容を保存しました: ${conflict.path}`);
        conflictError.status = 409;
        conflictError.code = 'etag_conflict';
        conflictError.meldexCode = 'etag_conflict';
        conflictError.conflictPath = conflict.path;
        conflictError.conflictBackupDocumentId = conflict.documentId;
        throw conflictError;
      }
    }

    async uploadBytesConditional(relativePath, bytes, expectedRevision, { deferParentCreation = false, priority } = {}) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const parent = _dirname(normalized);
      const createParent = !!parent && expectedRevision == null;
      if (createParent && !deferParentCreation) await this.ensureDirectory(parent);
      try {
        const mode = expectedRevision == null ? 'add' : { '.tag': 'update', update: String(expectedRevision) };
        const write = this._uploadBytesWithMode(normalized, bytes, mode, priority);
        if (!createParent || !deferParentCreation) return await write;
        return await write.catch(async error => {
          const missing = Number(error?.httpStatus ?? error?.status) === 409
            && /^(?:path(?:_lookup)?\/)?not_found(?:\/|$)/i.test(String(error?.message || ''));
          if (!missing) throw error;
          await this.ensureDirectory(parent);
          return this._uploadBytesWithMode(normalized, bytes, mode, priority);
        });
      } catch (error) {
        if (!_isDropboxConflictError(error)) throw error;
        this._forgetMeta(normalized);
        throw Object.assign(new Error('Dropbox 上で更新競合が発生したため保存を中止しました。元ファイルは上書きしていません', { cause: error }), {
          status: 409,
          code: 'etag_conflict',
          meldexCode: 'etag_conflict',
          detail: { code: 'etag_conflict', expected_transport_revision: String(expectedRevision ?? '') },
        });
      }
    }

    async deletePathConditional(relativePath, expectedRevision) {
      void relativePath; void expectedRevision;
      throw Object.assign(new Error('Dropbox APIはrev条件付き削除を提供しないため、厳密なフォルダー復元では削除できません'), {
        status: 503, meldexCode: 'strict_cas_unavailable',
      });
    }

    async deleteEmptyDirectoryConditional(relativePath) {
      void relativePath;
      throw Object.assign(new Error('Dropbox APIは空フォルダーのatomic条件付き削除を提供しません'), {
        status: 503, meldexCode: 'strict_cas_unavailable',
      });
    }

    supportsStrictConditionalDelete() { return false; }
    folderRestoreCapabilities() {
      // deleteFileCas/deleteEmptyDirectoryCas は false のまま(Dropbox APIにrev条件付き削除が無い事実は変わらない)。
      // deleteFileToTrash/deleteDirectoryToTrash は、ゴミ箱退避方式(実Dropbox完全復元の実行可能化計画
      // 2026-08-20)による2モード受け入れの2つめのモードで使う。
      return Object.freeze({
        createFileCas: true, updateFileCas: true, freshRead: true,
        deleteFileCas: false, deleteEmptyDirectoryCas: false,
        deleteFileToTrash: true, deleteDirectoryToTrash: true,
      });
    }

    // evacuatePathToTrash() は gb-storage-adapter-trash-evacuation.js が
    // プロトタイプへ追加する(part01.js を1500行未満に保つための分離。
    // 実Dropbox完全復元の削除全廃(ゴミ箱退避方式)計画 2026-08-20)。

    async overwriteBytes(relativePath, bytes) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const parent = _dirname(normalized);
      if (parent) await this.ensureDirectory(parent);
      const result = await this._uploadBytesWithMode(normalized, bytes, 'overwrite');
      this._recentConflictCopies.delete(normalized);
      return result;
    }

    async writeText(relativePath, content) {
      return this.uploadBytes(relativePath, new TextEncoder().encode(String(content ?? '')));
    }

    async writeJson(relativePath, data) {
      return this.writeText(relativePath, JSON.stringify(data, null, 2));
    }

    async writeJsonMerged(relativePath, updater, options) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const parent = _dirname(normalized);
      if (parent) await this.ensureDirectory(parent);
      const fallbackValue = Object.prototype.hasOwnProperty.call(options || {}, 'fallbackValue')
        ? options.fallbackValue
        : {};
      const retries = Math.max(1, Number(options?.retries || 4));
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      let lastError = null;
      for (let attempt = 0; attempt < retries; attempt += 1) {
        let current = fallbackValue;
        let rev = '';
        try {
          const location = this._dropboxLocation(normalized);
          const response = await this._content('files/download', { path: location.path }, undefined, location);
          const resultHeader = response.headers.get('dropbox-api-result');
          const meta = _safeJsonParse(resultHeader, null) || {};
          this._rememberMeta(normalized, meta);
          rev = String(meta.rev || '');
          current = _safeJsonParse(await response.text(), fallbackValue);
        } catch (err) {
          if (!_isDropboxNotFoundError(err)) throw err;
          this._rememberMeta(normalized, null);
        }
        const base = current && typeof current === 'object' && !Array.isArray(current) ? current : fallbackValue;
        const next = await updater(base, { attempt, rev });
        if (next === false) return { ok: true, skipped: true };
        const data = next === undefined ? base : next;
        const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2));
        const mode = rev ? { '.tag': 'update', update: rev } : 'add';
        try {
          const meta = await this._uploadBytesWithMode(normalized, bytes, mode);
          this._recentConflictCopies.delete(normalized);
          return { ok: true, meta };
        } catch (err) {
          lastError = err;
          if (!_isDropboxConflictError(err) || attempt >= retries - 1) throw err;
          this._forgetMeta(normalized);
          await delay(Math.min(1200, 140 * (attempt + 1)));
        }
      }
      throw lastError || new Error('Dropbox 共有メタ情報を保存できませんでした');
    }

    async deletePath(relativePath) {
      const normalized = _normalizeRelativePath(relativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, normalized);
      const location = this._dropboxLocation(normalized);
      await this._rpc('files/delete_v2', { path: location.path }, location);
      this._forgetMeta(normalized, { noParent: true });
      this._patchListCacheOnDelete(normalized);
      return true;
    }

    async movePath(oldRelativePath, newRelativePath, { createParent = true, preparedSource = null } = {}) {
      const source = _normalizeRelativePath(oldRelativePath);
      const target = _normalizeRelativePath(newRelativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, source);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, target);
      const parent = _dirname(target);
      if (parent && createParent) await this.ensureDirectory(parent);
      const sourceLocation = this._dropboxLocation(source);
      const targetLocation = this._dropboxLocation(target);
      let sourcePath = sourceLocation.path;
      if (sourceLocation.namespaceKind !== targetLocation.namespaceKind) {
        const sourceMeta = await this._rpc('files/get_metadata', {
          path: sourceLocation.path,
          include_deleted: false,
        }, sourceLocation);
        sourcePath = String(sourceMeta?.id || '');
        if (!sourcePath) throw new Error('Dropbox領域をまたぐ移動元を確認できませんでした');
      } else if (preparedSource?.id && _normalizeRelativePath(preparedSource.path) === source
          && (_sourceRegistry()?.parseSourcePath?.(source)?.sourceId || '')
            === (_sourceRegistry()?.parseSourcePath?.(target)?.sourceId || '')) {
        // A fresh path stat immediately before the move proved this ID owns
        // the source path. Dropbox accepts an object ID as from_path; using
        // it here prevents a same-name replacement at the old path from
        // moving the wrong object during the metadata/move race window.
        sourcePath = String(preparedSource.id);
      }
      const payload = await this._rpc('files/move_v2', {
        from_path: sourcePath,
        to_path: targetLocation.path,
        allow_shared_folder: true,
        autorename: false,
        allow_ownership_transfer: false,
      }, targetLocation);
      this._forgetMeta(source, { noParent: true });
      if (payload?.metadata?.['.tag'] === 'folder') this._forgetListCache(source, { noParent: true });
      this._rememberMeta(target, payload?.metadata || null);
      this._patchListCacheOnMove(source, target, payload?.metadata || null);
      return payload;
    }

    async movePathNoReplace(oldRelativePath, newRelativePath) {
      // Dropbox files/move_v2 with autorename:false is an atomic no-replace publish.
      return this.movePath(oldRelativePath, newRelativePath);
    }

    async copyPath(oldRelativePath, newRelativePath) {
      const source = _normalizeRelativePath(oldRelativePath);
      const target = _normalizeRelativePath(newRelativePath);
      if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, target);
      const parent = _dirname(target);
      if (parent) await this.ensureDirectory(parent);
      const sourceLocation = this._dropboxLocation(source);
      const targetLocation = this._dropboxLocation(target);
      let sourcePath = sourceLocation.path;
      if (sourceLocation.namespaceKind !== targetLocation.namespaceKind) {
        const sourceMeta = await this._rpc('files/get_metadata', {
          path: sourceLocation.path,
          include_deleted: false,
        }, sourceLocation);
        sourcePath = String(sourceMeta?.id || '');
        if (!sourcePath) throw new Error('Dropbox領域をまたぐコピー元を確認できませんでした');
      }
      const payload = await this._rpc('files/copy_v2', {
        from_path: sourcePath,
        to_path: targetLocation.path,
        allow_shared_folder: true,
        autorename: false,
      }, targetLocation);
      this._rememberMeta(target, payload.metadata || null);
      this._forgetListCache(_dirname(target), { directoryOnly: true });
      return payload;
    }

    async _relocatePathsBatch(operation, entries, options = {}) {
      if (!Array.isArray(entries) || !entries.length) return [];
      const isMove = operation === 'move';
      const batchRoute = isMove ? 'files/move_batch_v2' : 'files/copy_batch_v2';
      const checkRoute = isMove ? 'files/move_batch/check_v2' : 'files/copy_batch/check_v2';
      const autorename = Boolean(options.autorename);
      const createParent = options.createParent !== false;
      const perEntryAccessErrors = options.perEntryAccessErrors === true;
      const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs ?? 80));
      const maxPolls = Math.max(1, Number(options.maxPolls ?? 600));
      const results = new Array(entries.length);
      const activeItems = [];
      for (let index = 0; index < entries.length; index += 1) {
        const raw = entries[index] || {};
        const source = _normalizeRelativePath(raw.from_path ?? raw.source ?? raw.oldPath ?? '');
        const target = _normalizeRelativePath(raw.to_path ?? raw.target ?? raw.newPath ?? '');
        if (!source || !target) {
          const invalidErr = Object.assign(new Error('一括操作の移動元または移動先パスが不正です'), { status: 400 });
          if (!perEntryAccessErrors) throw invalidErr;
          results[index] = { ok: false, metadata: null, path: target, from_path: source, to_path: target, error: invalidErr };
          continue;
        }
        try {
          if (isMove) if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, source);
          if (typeof _assertDropboxPathMutable === 'function') _assertDropboxPathMutable(this, target);
        } catch (accessErr) {
          if (!perEntryAccessErrors) throw accessErr;
          results[index] = { ok: false, metadata: null, path: target, from_path: source, to_path: target, error: accessErr };
          continue;
        }
        activeItems.push({ index, source, target, preparedSource: raw.preparedSource || null });
      }
      if (!activeItems.length) return results;
      if (createParent) {
        const uniqueParents = [...new Set(activeItems.map(item => _dirname(item.target)).filter(Boolean))];
        for (const parent of uniqueParents) {
          await this.ensureDirectory(parent);
        }
      }
      const groups = new Map();
      for (const item of activeItems) {
        const sourceLocation = this._dropboxLocation(item.source);
        const targetLocation = this._dropboxLocation(item.target);
        let fromPath = sourceLocation.path;
        if (sourceLocation.namespaceKind !== targetLocation.namespaceKind) {
          const knownId = String(item.preparedSource?.id || '');
          if (knownId) {
            fromPath = knownId;
          } else {
            const sourceMeta = await this._rpc('files/get_metadata', {
              path: sourceLocation.path, include_deleted: false,
            }, sourceLocation);
            fromPath = String(sourceMeta?.id || '');
            if (!fromPath) throw new Error('Dropbox領域をまたぐ操作元を確認できませんでした');
          }
        } else if (isMove && item.preparedSource?.id
            && _normalizeRelativePath(item.preparedSource.path) === item.source
            && (_sourceRegistry()?.parseSourcePath?.(item.source)?.sourceId || '')
              === (_sourceRegistry()?.parseSourcePath?.(item.target)?.sourceId || '')) {
          fromPath = String(item.preparedSource.id);
        }
        const groupKey = String(targetLocation.namespaceKind || 'home');
        if (!groups.has(groupKey)) groups.set(groupKey, { targetLocation, items: [] });
        groups.get(groupKey).items.push({ ...item, fromPath, targetLocation });
      }
      const formatFailure = (failureObj, source, target) => {
        const tag = String(failureObj?.['.tag'] || '');
        const subTag = String(
          failureObj?.[tag]?.['.tag']
          || failureObj?.relocation_error?.['.tag']
          || failureObj?.error_summary
          || tag
          || 'batch_entry_failed'
        );
        const summary = `${tag}${subTag && subTag !== tag ? '/' + subTag : ''}`;
        const status = /not_found/i.test(summary) ? 404
          : /conflict|duplicated|into_itself|too_many/i.test(summary) ? 409
          : /read_only|shared_folder|access|permission|quota/i.test(summary) ? 403
          : 400;
        return Object.assign(new Error(`Dropbox一括操作に失敗しました (${summary}): ${source} -> ${target}`), {
          status,
          httpStatus: status,
          code: summary,
          meldexCode: status === 409 ? 'etag_conflict' : summary,
          dropboxFailure: failureObj,
        });
      };
      for (const group of groups.values()) {
        for (let offset = 0; offset < group.items.length; offset += 1000) {
          const chunk = group.items.slice(offset, offset + 1000);
          const reqBody = {
            entries: chunk.map(item => ({ from_path: item.fromPath, to_path: item.targetLocation.path })),
            autorename,
            ...(isMove ? { allow_ownership_transfer: Boolean(options.allowOwnershipTransfer) } : {}),
          };
          let payload;
          try {
            payload = await this._rpc(batchRoute, reqBody, group.targetLocation);
            let polls = 0;
            while (payload?.['.tag'] === 'async_job_id' || (payload?.async_job_id && !Array.isArray(payload?.entries))) {
              const jobId = String(payload.async_job_id || '');
              if (!jobId) throw new Error(`${batchRoute} の非同期ジョブIDを取得できませんでした`);
              if (polls >= maxPolls) throw new Error(`${batchRoute} の完了待機がタイムアウトしました`);
              polls += 1;
              await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
              payload = await this._rpc(checkRoute, { async_job_id: jobId }, group.targetLocation);
              if (payload?.['.tag'] === 'in_progress') {
                payload = { '.tag': 'async_job_id', async_job_id: jobId };
              }
            }
          } catch (batchErr) {
            if (isMove) this._forgetListCache('');
            throw batchErr;
          }
          const returnedEntries = Array.isArray(payload?.entries) ? payload.entries : [];
          for (let idx = 0; idx < chunk.length; idx += 1) {
            const item = chunk[idx];
            const row = returnedEntries[idx];
            const rowTag = String(row?.['.tag'] || '');
            const meta = rowTag === 'success' ? (row.success || row.metadata || null)
              : (!rowTag && (row?.success || row?.metadata) ? (row.success || row.metadata) : null);
            if (meta) {
              const targetSourceId = _sourceRegistry()?.parseSourcePath?.(item.target)?.sourceId || '';
              const remotePath = meta.path_display || meta.path_lower || '';
              const actualTarget = remotePath
                ? (_normalizeRelativePath(this._relativeFromDropboxPath(remotePath, targetSourceId)) || item.target)
                : item.target;
              if (isMove) {
                this._forgetMeta(item.source, { noParent: true });
                if (meta?.['.tag'] === 'folder') this._forgetListCache(item.source, { noParent: true });
                this._rememberMeta(actualTarget, meta);
                this._patchListCacheOnMove(item.source, actualTarget, meta);
              } else {
                this._rememberMeta(actualTarget, meta);
                this._forgetListCache(_dirname(actualTarget), { directoryOnly: true });
              }
              results[item.index] = {
                ok: true,
                metadata: meta,
                path: actualTarget,
                from_path: item.source,
                to_path: actualTarget,
                error: null,
              };
            } else {
              if (isMove) {
                this._forgetListCache(_dirname(item.source), { directoryOnly: true });
                this._forgetListCache(_dirname(item.target), { directoryOnly: true });
              }
              const err = formatFailure(row?.failure || row?.error || row || {}, item.source, item.target);
              results[item.index] = {
                ok: false,
                metadata: null,
                path: item.target,
                from_path: item.source,
                to_path: item.target,
                error: err,
              };
            }
          }
        }
      }
      return results;
    }

    async movePathsBatch(entries, options = {}) {
      return this._relocatePathsBatch('move', entries, options);
    }

    async copyPathsBatch(entries, options = {}) {
      return this._relocatePathsBatch('copy', entries, options);
    }

    async preflight(options = {}) {
      // 画面を出した後の裏の確認（keepCaches）では、表示中の一覧が使っている手元の写しを捨てない。
      if (!options.keepCaches) {
        this._metaCache.clear();
        this._metaCheckedAt.clear();
        this._fileCache.clear();
        this._fileDownloadInFlight.clear();
        this._forgetListCache('');
      }
      const vaultPath = this.getVaultPath();
      if (!vaultPath) throw new Error('Dropboxの保存先フォルダが未設定です');
      const mountInfo = await this.findMountedFolderByPath();
      let rootMeta = await this.getMetadata('');
      if (!rootMeta) {
        try {
          rootMeta = await this.ensureVaultRootDirectory();
        } catch (err) {
          return {
            ok: false,
            mounted: false,
            access: 'none',
            message: `DropboxにMeldex用フォルダ（${vaultPath}）を作成できませんでした。Dropbox側の容量・権限・同名ファイルを確認してください。詳細: ${err?.message || String(err)}`,
          };
        }
      }
      if (!rootMeta || rootMeta['.tag'] !== 'folder') {
        return {
          ok: false,
          mounted: false,
          access: 'none',
          message: `Dropboxの${vaultPath}はフォルダではありません。同じ名前のファイルがある場合は名前を変更してください。`,
        };
      }
      const account = await _auth().getCurrentAccount(true);

      let metaFolder = await this.readVaultMetadata();
      if (!metaFolder) {
        try {
          await this.writeVaultMetadata({
            kind: 'meldex-vault',
            vaultPath,
            initializedAt: new Date().toISOString(),
            ownerId: _accountId(account),
            ownerName: _accountName(account),
            ownerEmail: String(account?.email || ''),
            ownerInitializedAt: new Date().toISOString(),
          });
          metaFolder = await this.readVaultMetadata();
        } catch (err) {
          return {
            ok: false,
            mounted: true,
            access: 'viewer',
            message: `共有ワークスペースのMeldex管理データを初期化できません。編集権限のあるメンバーで初期セットアップしてください。詳細: ${err?.message || String(err)}`,
            mountInfo,
            rootMeta,
          };
        }
      }
      let access = 'editor';
      try {
        const resolver = window.MeldexDropboxManagementRootResolver;
        const kind = window.MeldexSystemStorage?.SystemStorageKind?.DIAGNOSTICS;
        if (!resolver?.resolveTypedAdapterForProvider || !kind) {
          throw new Error('Meldex管理データの保存先を安全に判定できません');
        }
        const adapter = await resolver.resolveTypedAdapterForProvider(this, kind);
        const documentId = `preflight-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        await adapter.save(kind, documentId, { ok: true, at: new Date().toISOString() }, {
          expectedRevision: null,
        });
        await adapter.delete(kind, documentId);
      } catch (err) {
        // 画面を出した後の裏の確認では、一時的な通信の失敗を「編集権限なし」と取り違えない（作業中に閲覧専用へ変わる）。
        if (options.keepCaches && (navigator.onLine === false || ['TypeError', 'AbortError'].includes(err?.name)
          || Number(err?.status) === 429 || Number(err?.status) >= 500)) throw err;
        access = 'viewer';
      }
      let vaultMeta = await this.readVaultMetadata();
      if (access === 'editor') {
        try {
          vaultMeta = await this.ensureVaultMetadataOwner(vaultMeta, account);
        } catch {}
      }
      let sourceRegistry = null;
      try {
        sourceRegistry = await _sourceRegistry()?.loadRegistry?.({ writeIfMissing: access === 'editor' });
      } catch {}
      // A source folder can be used without a collaborative workspace. Keep
      // credential keys scoped to the authenticated account and stable Dropbox
      // folder ID in that case; a mutable path is not a key identity.
      const connection = await window.MeldexDropboxManagementRootResolver.resolveConnectionInfo(this);
      const accountId = String(account?.account_id || '').trim();
      const securityScopeId = connection?.kind === 'shared'
        ? String(connection.workspace?.id || '').trim()
        : connection?.kind === 'personal' && accountId && rootMeta.id
          ? `dropbox:${accountId}:${rootMeta.id}` : '';
      if (!securityScopeId) access = 'viewer';
      const nextState = {
        kind: 'dropbox',
        securityScopeId,
        name: mountInfo?.name || rootMeta.name || this.getVaultName(),
        path: vaultPath,
        // 次の起動で、確認を待たずに画面を出してよいかの判定に使う（gb-cloud-bootstrap.js）
        vaultNamespace: _auth()?.getVaultNamespaceKind?.() || '',
        connectionKind: connection?.kind || '',
        access,
        shared: !!mountInfo,
        accountId: account?.account_id || '',
        accountName: account?.name?.display_name || account?.email || '',
        ownerId: vaultMeta?.ownerId || '',
        ownerName: vaultMeta?.ownerName || '',
        isOwner: this.isCurrentAccountVaultOwner(vaultMeta, account),
        sourceFolders: Array.isArray(sourceRegistry?.roots) ? sourceRegistry.roots.length : 0,
        cursorTopology: {
          vault: 'source-folder-registry',
          liveEvents: 'reserved-events-cursor',
        },
      };
      _runtime()?.setWorkspaceState?.(nextState);
      if (!options.keepCaches && securityScopeId) window.MeldexFileLockStore?.warmDropboxWorkspace?.(this);
      return {
        ok: true,
        mounted: true,
        access,
        mountInfo,
        account,
        vaultMeta,
        state: nextState,
      };
    }
  }

  const _providers = {
    dropbox: new DropboxStorageProvider(),
    browser: null,
    legacy: null,
  };

  function _getBrowserProvider() {
    const ctor = window.MeldexStorageAdapter?.BrowserStorageProvider;
    if (typeof ctor !== 'function') throw new Error('ブラウザ内ストレージが未読み込みです');
    if (!_providers.browser || !(_providers.browser instanceof ctor)) _providers.browser = new ctor();
    return _providers.browser;
  }

  function _getLegacyProvider() {
    const ctor = window.MeldexStorageAdapter?.LocalFsStorageProvider;
    if (typeof ctor !== 'function') throw new Error('LocalFS storage provider が未読み込みです');
    if (!_providers.legacy || !(_providers.legacy instanceof ctor)) _providers.legacy = new ctor();
    return _providers.legacy;
  }

  function _activeProvider() {
    if (_runtime()?.isDropboxMode?.()) return _providers.dropbox;
    if (_runtime()?.isBrowserMode?.()) return _getBrowserProvider();
    return _getLegacyProvider();
  }

  window.MeldexStorageAdapter = {
    DropboxStorageProvider,
    BrowserStorageProvider: null,
    LocalFsStorageProvider: null,
    isSupported() {
      return _activeProvider().constructor.isSupported();
    },
    getProvider() {
      return _activeProvider();
    },
    async restoreWorkspace() {
      return _activeProvider().restoreWorkspace();
    },
    async clearWorkspace() {
      return _activeProvider().clearWorkspace();
    },
    async ensureWorkspacePermission(mode) {
      return _activeProvider().ensureWorkspacePermission(mode);
    },
    async describeWorkspace() {
      return _activeProvider().getWorkspaceInfo(true);
    },
    async preflight(options) {
      return _activeProvider().preflight(options);
    },
  };
})();
/* Fresh, bounded Dropbox reads used only by destructive-operation confirmation. */
(function () {
  'use strict';

  function _normalize(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function _basename(path) { return _normalize(path).split('/').pop() || ''; }

  function _modifiedMs(value) {
    const parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  async function statDropbox(provider, relativePath, { skipMissingGuard = false } = {}) {
    const normalized = _normalize(relativePath);
    const location = provider._dropboxLocation(normalized);
    let meta;
    try {
      meta = await provider._rpc('files/get_metadata', {
        path: location.path, include_deleted: false,
        include_has_explicit_shared_members: false,
      }, skipMissingGuard ? { ...location, skipMissingGuard: true } : location);
    } catch (error) {
      if (/not_found/i.test(error?.message || '')) return null;
      throw error;
    }
    const modified = meta.server_modified || meta.client_modified || '';
    return { kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
      name: meta.name || _basename(normalized), path: normalized,
      size: Number(meta.size || 0), modified, modifiedMs: _modifiedMs(modified), meta };
  }

  async function walkDropbox(provider, relativePath, limits = {}) {
    const normalized = _normalize(relativePath);
    const maxEntries = Number(limits.maxEntries || 20000);
    const maxPathBytes = Number(limits.maxPathBytes || 4 * 1024 * 1024);
    const sourceId = window.MeldexSourceFolderRegistry?.parseSourcePath?.(normalized)?.sourceId || '';
    const location = provider._dropboxLocation(normalized);
    const generation = provider._folderSnapshotGeneration;
    const locationKey = JSON.stringify(location);
    const rootPrefix = location.path.replace(/\/$/, '').toLowerCase() + '/';
    const assertCurrent = () => {
      if (generation !== provider._folderSnapshotGeneration || locationKey !== JSON.stringify(provider._dropboxLocation(normalized))) {
        throw Object.assign(new Error('一覧の取得中にDropboxの保存先が変更されました'), { status: 409 });
      }
    };
    const rows = [];
    const cursors = new Set();
    const encoder = new TextEncoder();
    let pathBytes = 0;
    let payload = await provider._rpc('files/list_folder', {
      path: location.path, recursive: true, include_deleted: false,
      include_has_explicit_shared_members: false, include_mounted_folders: true,
    }, { ...location, skipMissingGuard: true });
    while (true) {
      assertCurrent();
      if (!Array.isArray(payload?.entries)) {
        throw Object.assign(new Error('Dropboxの参照確認の一覧が不完全です'), { status: 503 });
      }
      for (const entry of payload.entries) {
        if (entry['.tag'] !== 'file' && entry['.tag'] !== 'folder') continue;
        const remotePath = entry.path_display || entry.path_lower || '';
        if (!remotePath.toLowerCase().startsWith(rootPrefix)) {
          throw Object.assign(new Error('Dropboxの一覧が確認対象の範囲を超えています'), { status: 503 });
        }
        const path = provider._relativeFromDropboxPath(remotePath, sourceId);
        pathBytes += encoder.encode(path).byteLength;
        if (rows.length >= maxEntries || pathBytes > maxPathBytes) {
          throw Object.assign(new Error('フォルダの確認上限を超えました'), {
            status: 503, code: 'dropbox_walk_budget_exceeded',
          });
        }
        const modified = entry.server_modified || entry.client_modified || '';
        rows.push({ path, kind: entry['.tag'] === 'folder' ? 'directory' : 'file',
          size: Number(entry.size || 0), modified, modifiedMs: _modifiedMs(modified), meta: entry });
      }
      if (!payload.has_more) break;
      if (!payload.cursor || cursors.has(payload.cursor)) {
        throw Object.assign(new Error('Dropboxの参照確認のカーソルが進みません'), { status: 503 });
      }
      cursors.add(payload.cursor);
      payload = await provider._rpc('files/list_folder/continue', { cursor: payload.cursor }, location);
    }
    return rows;
  }

  function _parseJson(value) {
    try { return JSON.parse(String(value || '')); } catch (_) { return {}; }
  }

  async function readDropboxTextBounded(provider, relativePath, maxBytes, listedVersion) {
    const normalized = _normalize(relativePath);
    const location = provider._dropboxLocation(normalized);
    const metadata = () => provider._rpc('files/get_metadata', {
      path: location.path, include_deleted: false, include_has_explicit_shared_members: false,
    }, location);
    const before = await metadata();
    const changed = () => Object.assign(new Error('Dropboxファイルの読込中に内容が変わりました'), {
      status: 409, meldexCode: 'etag_conflict',
    });
    if (listedVersion && (before?.id !== listedVersion.id || before?.rev !== listedVersion.rev)) throw changed();
    if (!Number.isFinite(maxBytes) || maxBytes < 0 || Number(before?.size || 0) > maxBytes) {
      throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
    }
    const response = await provider._content('files/download', { path: location.path }, undefined, location);
    const downloaded = _parseJson(response.headers.get('dropbox-api-result'));
    const reader = response.body?.getReader?.();
    if (!reader) throw Object.assign(new Error('Dropboxのbounded読込を利用できません'), { status: 503 });
    const decoder = new TextDecoder();
    let total = 0, text = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error('参照影響の読取上限を超えました'), { status: 503 });
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    const after = await metadata();
    if (!before?.rev || before.rev !== downloaded.rev || before.rev !== after?.rev
        || (listedVersion && (downloaded.id !== listedVersion.id || after?.id !== listedVersion.id))) {
      throw changed();
    }
    provider._rememberMeta(normalized, after);
    return text;
  }

  const contract = window.MeldexStorageDeleteConfirmationFresh = Object.freeze({
    statDropbox, walkDropbox, readDropboxTextBounded,
  });
  const prototype = window.MeldexStorageAdapter?.DropboxStorageProvider?.prototype;
  if (!prototype) throw new Error('DropboxStorageProvider is not loaded');
  prototype.statPathFresh = function (path, options) { return contract.statDropbox(this, path, options); };
  prototype.walkEntriesFresh = function (path, limits) { return contract.walkDropbox(this, path, limits); };
  prototype.readTextBounded = function (path, maxBytes, listedVersion) {
    return contract.readDropboxTextBounded(this, path, maxBytes, listedVersion);
  };
})();
/* gb-storage-adapter-trash-evacuation.js
 * DropboxStorageProvider.evacuatePathToTrash(): 実Dropbox完全復元の削除全廃
 * (ゴミ箱退避方式、app/docs/scheduler-dropbox-restore-trash-evacuation_plan_2026-08-20.md)
 * が使う削除代替プリミティブ。part01.js を1500行未満に保つため別ファイルへ分離し、
 * split loader (gb-storage-adapter.js) の一部として part01/part02 の後に読み込む。
 */
(function () {
  'use strict';

  function _normalize(path) {
    return String(path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
  }

  function _join() {
    return Array.from(arguments).map(_normalize).filter(Boolean).join('/');
  }

  function _basename(path) {
    const normalized = _normalize(path);
    if (!normalized) return '';
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? normalized.slice(index + 1) : normalized;
  }

  const DropboxStorageProvider = window.MeldexStorageAdapter?.DropboxStorageProvider;
  if (!DropboxStorageProvider) throw new Error('gb-storage-adapter.js (part01/part02) is not loaded');

  // fresh-readで現状を確認し、ゴミ箱ルート配下のユニーク名へ ._trash_meta.json と
  // 共に no-replace移動する。物理削除は一切行わない(既存ゴミ箱UI・/trash/restore が
  // そのまま個別復元に使える)。ディレクトリは中身ごと1回のmoveで退避する。
  DropboxStorageProvider.prototype.evacuatePathToTrash = async function evacuatePathToTrash(fullPath, expectedRevision, marker) {
    const normalized = _normalize(fullPath);
    const before = await this.getMetadata(normalized);
    if (!before) return { evacuated: false, missing: true };
    const isDirectory = before['.tag'] === 'folder';
    const beforeRevision = String(before.rev || '');
    const beforeContentHash = isDirectory ? '' : String(before.content_hash || '');
    const matchedExpected = expectedRevision == null || beforeRevision === String(expectedRevision);

    const registry = window.MeldexSourceFolderRegistry;
    const parsedSource = registry?.parseSourcePath?.(normalized);
    const trashRoot = parsedSource && typeof registry?.sourcePath === 'function'
      ? registry.sourcePath(parsedSource.sourceId, '_trash')
      : '_trash';
    await this.ensureDirectory(trashRoot);
    const baseName = _basename(normalized);
    const dot = baseName.lastIndexOf('.');
    const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
    const ext = dot > 0 ? baseName.slice(dot) : '';
    let destPath = _join(trashRoot, baseName);
    for (let counter = 1; await this.getMetadata(destPath); counter += 1) {
      const suffix = `_${String(counter).padStart(4, '0')}`;
      destPath = _join(trashRoot, isDirectory ? `${baseName}${suffix}` : `${stem}${suffix}${ext}`);
      if (counter > 9999) throw new Error('ゴミ箱内の退避先名を決定できません');
    }
    const metaPath = `${destPath}._trash_meta.json`;
    const metaBytes = new TextEncoder().encode(JSON.stringify({
      original_path: normalized,
      trash_root: trashRoot,
      deleted_at: new Date().toISOString(),
      evacuation_marker: marker?.name || '',
      evacuation_reason: 'scheduler-folder-restore',
    }, null, 2));
    await this._uploadBytesWithMode(metaPath, metaBytes, 'add');
    try {
      await this.movePathNoReplace(normalized, destPath);
    } catch (error) {
      await this.deletePath(metaPath).catch(() => {});
      throw error;
    }
    let afterContentHash = beforeContentHash;
    let contentStable = true;
    if (!isDirectory) {
      const after = await this.getMetadata(destPath);
      afterContentHash = String(after?.content_hash || '');
      contentStable = afterContentHash === beforeContentHash;
    }
    return {
      evacuated: true,
      kind: isDirectory ? 'directory' : 'file',
      trashPath: destPath,
      trashRoot,
      beforeRevision,
      beforeContentHash,
      afterContentHash,
      matchedExpected,
      contentStable,
    };
  };
})();
