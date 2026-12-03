/* gb-system-storage-dropbox.js
 *
 * Dropbox個人領域/共有ワークスペース向け管理領域アダプター(ブラウザ側。
 * 固有形式付随物廃止・管理データ一元化計画 Phase 1b)。
 *
 * 計画書: app/docs/proprietary-format-sidecar-cleanup-plan-2026-07-31.md (§4.1・§4.3)
 * 契約: gb-system-storage.js(window.MeldexSystemStorage)
 * 対応するPython側: meldex_system_storage_dropbox.py(サーバー経由。PC本体はDropbox
 * デスクトップアプリが同期済みのローカルフォルダをファイルシステム経由で読み書きする)
 *
 * ## 保存先
 *
 * - 個人: /MeldexSettings/system/v1 (Dropboxアカウントの home namespace 直下)
 * - 共有ワークスペース: <ワークスペース>/MeldexShare/system/v1
 *
 * Phase 1aと同じパス規約。ただし本モジュールは「ブラウザから直接Dropbox Web API
 * を呼ぶ」経路(Phase 0監査ノート§1.1 系統D)であり、Python版のような
 * 「ローカル同期フォルダ経由」ではない。
 *
 * ## 既存基盤の再利用（新しい認証経路を作らない）
 * - HTTP: MeldexDropboxAuth.apiRpc / apiContent（トークン・401再試行も委任）。
 * - 個人ルート: MeldexSourceFolderRegistry.getSettingsPath()（既定 /MeldexSettings）。
 * - 共有名: MeldexWorkspaceSharedLedger.WORKSPACE_SHARE_DIR（既定 MeldexShare）。
 * - パス整形: Registryの非公開実装へ依存せず、gb-workspace-ledger-io.jsと同じ方針で保持。
 *
 * ## revisionについて(重要)
 *
 * 真のDropbox rev(Web APIが発行する不透明文字列)をそのまま
 * expected_revision/revision として使う(meldex_system_storage_dropbox.py の
 * モジュールdocstringと同じ設計判断)。ただし「ファイルの中身に書き込む
 * revisionフィールド」と「実際にCAS判定へ使うrevision」は別の値になる
 * (鶏と卵の問題): Dropboxのrevはアップロードが成功して初めてサーバーから
 * 返るため、アップロードするJSON本文自身に「これからアップロードされる
 * rev」を事前に書き込むことはできない。そのため:
 *
 * - 書き込むJSON本文の meldex_system_storage.revision には
 *   「書込直前に確認した現在のrev(または空文字)」を参考情報として入れる。
 * - 実際のCAS判定・戻り値の revision は、常にDropbox APIのレスポンス
 *   メタデータ(get_metadata / upload / download の `.rev`)から取得し、
 *   JSON本文に書かれた値は信用しない。
 *
 * ## オフライン時の送信待ち
 *
 * save() は成功/失敗を返し、黙って保留しない。送信待ちは saveWithOfflineQueue() を明示する。
 * standalone-offline-outbox.js は apiPost/apiPut を横取りするため転用せず、
 * localStorageの上限付き再試行キューを使う。無制限の再試行はしない。
 */
(function () {
  'use strict';

  if (window.MeldexSystemStorageDropbox) return;

  const MANAGEMENT_SUBPATH = 'system/v1';
  const OUTBOX_KEY_PREFIX = 'meldex-system-storage-dropbox-outbox-v1';
  const MAX_OFFLINE_QUEUE_ATTEMPTS = 8;
  let _migrationWriteScopeDepth = 0;

  function _contract() {
    const contract = window.MeldexSystemStorage;
    if (!contract) throw new Error('gb-system-storage.js が読み込まれていません');
    return contract;
  }

  // --- Dropboxパス正規化・結合(gb-workspace-ledger-io.js と同じ方針で複製) ------

  function _normalizeDropboxPath(path) {
    const raw = String(path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (raw === '/') return '/';
    const normalized = raw.replace(/\/$/, '');
    if (!normalized) return '';
    return normalized.startsWith('/') ? normalized : ('/' + normalized);
  }

  function _normalizeRelativePath(path) {
    return String(path || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
  }
  // 一覧読み込み用：ファイルの版番号（rev）ごとに読んだ内容を覚えておく。revが同じなら
  // Dropbox上の内容は同一なので、読み直しを省いても結果は変わらない。
  const _ENVELOPE_REV_CACHE = new Map();
  const ENVELOPE_REV_CACHE_LIMIT = 4000;
  const ENVELOPE_CACHE_MAX_TEXT_LENGTH = 16 * 1024;
  // 同じ控えを端末内（IndexedDB）にも置く。使えない時は通常のダウンロードに戻る。接続解除で消す。
  const ENVELOPE_STORE_DB = 'meldex-system-storage-envelopes';
  const ENVELOPE_STORE_NAME = 'by-revision';
  const VERSION_PROJECTION_KEY_PREFIX = 'meldex-version-path-projection-v1|';
  const _indexedDb = window.MeldexSystemStorage?.createIndexedDbKeyValueStore?.({ dbName: ENVELOPE_STORE_DB, storeName: ENVELOPE_STORE_NAME });
  const _noLocalStorage = () => Promise.resolve(null);
  const _envelopeStoreRun = _indexedDb?.run || _noLocalStorage;
  const _envelopeStoreTransaction = _indexedDb?.transaction || _noLocalStorage;
  const _envelopeStorePut = (key, entry) => { _envelopeStoreRun('readwrite', store => store.put(entry, key)); };
  function _envelopeStoreGet(key) {
    return _envelopeStoreRun('readonly', store => new Promise((resolve) => {
      setTimeout(() => resolve(null), 1500);
      const request = store.get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => resolve(null);
    }));
  }
  const _envelopePrunedAt = new Map();
  function _envelopeStorePrune(prefix, keepNames) {
    if (Date.now() - (_envelopePrunedAt.get(prefix) || 0) < 10 * 60 * 1000 || typeof IDBKeyRange === 'undefined') return;
    if (_envelopePrunedAt.size >= 200) _envelopePrunedAt.clear();
    _envelopePrunedAt.set(prefix, Date.now());
    _envelopeStoreRun('readwrite', (store) => {
      const request = store.openKeyCursor(IDBKeyRange.bound(prefix, prefix + String.fromCharCode(0xffff)));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const name = String(cursor.key).slice(prefix.length).toLowerCase();
        if (!name.includes('/') && !keepNames.has(name)) {
          store.delete(cursor.key);
          _ENVELOPE_REV_CACHE.delete(cursor.key);
        }
        cursor.continue();
      };
    });
  }

  function _envelopeStoreClear() {
    _ENVELOPE_REV_CACHE.clear();
    _envelopeStoreRun('readwrite', store => { store.clear(); });
  }

  async function _envelopeCacheAccount() {
    try {
      const account = await window.MeldexDropboxAuth?.getCurrentAccount?.(false);
      return String(account?.account_id || '');
    } catch { return ''; }
  }
  const _versionProjection = window.MeldexSystemStorage?.createVersionPathProjectionAdapter?.({
    currentAccount: _envelopeCacheAccount,
    read: scopeKey => _envelopeStoreGet(VERSION_PROJECTION_KEY_PREFIX + scopeKey),
    write: (scopeKey, value) => _envelopeStoreTransaction('readwrite', store => new Promise((resolve, reject) => {
      const projectionKey = VERSION_PROJECTION_KEY_PREFIX + scopeKey;
      try {
        const indexKey = VERSION_PROJECTION_KEY_PREFIX + '__index__';
        const request = store.get(indexKey);
        request.onerror = () => reject(request.error || Error('projection index read failed'));
        request.onsuccess = () => {
          const rows = Array.isArray(request.result?.scopes) ? request.result.scopes.filter(row => row?.key !== projectionKey) : [];
          rows.push({ key: projectionKey, updatedAt: value.updatedAt });
          rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
          const keep = rows.slice(0, _contract().VERSION_PROJECTION_MAX_SCOPES);
          const keepKeys = new Set(keep.map(row => row.key));
          store.put(value, projectionKey);
          rows.slice(_contract().VERSION_PROJECTION_MAX_SCOPES).forEach(row => { if (!keepKeys.has(row.key)) store.delete(row.key); });
          store.put({ version: 1, scopes: keep }, indexKey);
          resolve(true);
        };
      } catch (error) { reject(error); }
    })),
  });
  const readVersionPathProjection = async (...args) => _versionProjection?.read(...args) ?? [];
  const writeVersionPathProjection = async (...args) => _versionProjection?.write(...args) ?? false;
  try {
    window.addEventListener?.('meldex:dropbox-auth-session-changed', (event) => {
      _VERIFIED_FOLDERS.clear(); // 接続先が変わったら、フォルダの確認もやり直す
      if (event?.detail?.connected === false) _envelopeStoreClear();
    });
  } catch {}

  // 読み取りを同時数を抑えて並行実行し、入力と同じ並び順で結果を返す。
  async function _mapInOrder(items, worker, limit = 4) {
    const results = new Array(items.length);
    let next = 0;
    const run = async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
  }

  function _joinDropboxPath(base, relative) {
    const normalizedBase = _normalizeDropboxPath(base);
    const normalizedRelative = _normalizeRelativePath(relative);
    if (!normalizedRelative) return normalizedBase;
    return normalizedBase === '/' ? `/${normalizedRelative}` : `${normalizedBase}/${normalizedRelative}`;
  }

  function _normalizeNamespaceKind(value) {
    return value === 'team_root' ? 'team_root' : 'home';
  }

  // --- 保存先ルート解決 --------------------------------------------------------

  function personalManagementRoot() {
    const registry = window.MeldexSourceFolderRegistry;
    if (!registry || typeof registry.getSettingsPath !== 'function') {
      throw new (_contract().SystemStorageError)('gb-source-folder-registry.js が読み込まれていません');
    }
    return _joinDropboxPath(registry.getSettingsPath(), MANAGEMENT_SUBPATH);
  }

  function sharedWorkspaceManagementRoot(workspaceDropboxPath) {
    if (!workspaceDropboxPath) {
      throw new (_contract().SystemStorageError)('共有ワークスペースフォルダの位置が指定されていません');
    }
    const sharedLedger = window.MeldexWorkspaceSharedLedger;
    const shareDir = (sharedLedger && sharedLedger.WORKSPACE_SHARE_DIR) || 'MeldexShare';
    return _joinDropboxPath(workspaceDropboxPath, `${shareDir}/${MANAGEMENT_SUBPATH}`);
  }

  async function _resolveApiLocation(path, namespaceKind) {
    const auth = window.MeldexDropboxAuth;
    if (path && typeof auth?.resolveFileLocation === 'function') {
      await auth.getCurrentAccount(false);
      return auth.resolveFileLocation(path, _normalizeNamespaceKind(namespaceKind));
    }
    return { path, namespaceKind: _normalizeNamespaceKind(namespaceKind) };
  }

  async function _rpc(route, body, namespaceKind, contextPath) {
    const auth = window.MeldexDropboxAuth;
    if (!auth || typeof auth.apiRpc !== 'function') {
      throw new (_contract().SystemStorageError)('Dropboxへ接続してください');
    }
    const location = await _resolveApiLocation(body?.path || contextPath, namespaceKind);
    return auth.apiRpc(route, body?.path ? { ...body, path: location.path } : body, {
      namespaceKind: location.namespaceKind,
    });
  }

  async function _content(route, arg, init, namespaceKind, expectedAccountId) {
    const auth = window.MeldexDropboxAuth;
    if (!auth || typeof auth.apiContent !== 'function') {
      throw new (_contract().SystemStorageError)('Dropboxへ接続してください');
    }
    const location = await _resolveApiLocation(arg?.path, namespaceKind);
    return auth.apiContent(route, arg?.path ? { ...arg, path: location.path } : arg, init, {
      namespaceKind: location.namespaceKind, expectedAccountId,
    });
  }

  // Except for an explicit Dropbox not_found, preserve lookup failures so
  // ownership, permission and transport errors cannot become an empty store.
  function _isNotFoundError(err) {
    const status = Number(err?.httpStatus || err?.status || 0);
    return (!status || status === 409)
      && /^(?:path(?:_lookup)?\/)?not_found(?:\/|$)/i.test(String(err?.message || ''));
  }

  function _isConflictError(err) {
    return /conflict|too_many_write_operations|path\/conflict/i.test((err && err.message) || '');
  }

  const _RETRYABLE_ERROR_RE = /offline|network|failed to fetch|fetch failed|timeout|timed out|接続|認証|unauthori|access.?token/i;

  function _isRetryableOfflineError(error) {
    if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false) return true;
    return _RETRYABLE_ERROR_RE.test(String((error && error.message) || error || ''));
  }

  const _VERIFIED_FOLDERS = new Set();

  async function _ensureFolder(dropboxPath, namespaceKind) {
    const normalized = _normalizeDropboxPath(dropboxPath);
    if (!normalized || normalized === '/') return true;
    // 一度フォルダだと確認できた場所は、この画面を開いている間は確認し直さない。
    // 管理データを1件保存するたびに2回ずつ確認の通信が走っていた。確認後に外部で
    // 消されていても、Dropboxのアップロードは親フォルダを自動で作るので保存は成立する。
    const verifiedKey = `${namespaceKind || ''}|${normalized.toLowerCase()}`;
    if (_VERIFIED_FOLDERS.has(verifiedKey)) return true;
    // Existing management folders are the normal case. Do not create them on
    // every save: Dropbox reports an HTTP 409 even though nothing is wrong.
    try {
      const meta = await _rpc('files/get_metadata', {
        path: normalized, include_deleted: false, include_has_explicit_shared_members: false,
      }, namespaceKind);
      if (meta?.['.tag'] === 'folder') {
        _VERIFIED_FOLDERS.add(verifiedKey);
        return true;
      }
      throw new (_contract().SystemStorageError)(`${normalized} はDropbox上でフォルダではありません`);
    } catch (err) {
      if (!_isNotFoundError(err)) throw err;
    }
    try {
      await _rpc('files/create_folder_v2', { path: normalized, autorename: false }, namespaceKind);
      _VERIFIED_FOLDERS.add(verifiedKey);
      return true;
    } catch (err) {
      if (!_isConflictError(err)) throw err;
      let meta = null;
      try {
        meta = await _rpc('files/get_metadata', {
          path: normalized, include_deleted: false, include_has_explicit_shared_members: false,
        }, namespaceKind);
      } catch { /* メタデータ取得も失敗した場合は直前の create_folder_v2 のエラーをそのまま投げる */ }
      if (meta && meta['.tag'] === 'folder') return true;
      if (meta) throw new (_contract().SystemStorageError)(`${normalized} はDropbox上でフォルダではありません`);
      throw err;
    }
  }

  async function _downloadEnvelope(fullPath, namespaceKind, expectedAccountId) {
    let response;
    try {
      response = await _content('files/download', { path: fullPath }, undefined, namespaceKind, expectedAccountId);
    } catch (err) {
      if (_isNotFoundError(err)) return null;
      throw err;
    }
    const text = await response.text();
    let rev = '';
    try {
      const metaText = (response.headers && response.headers.get && response.headers.get('dropbox-api-result')) || '';
      const meta = metaText ? JSON.parse(metaText) : null;
      rev = String((meta && meta.rev) || '');
    } catch { /* dropbox-api-result ヘッダーが無い/壊れている場合は rev 無しのまま扱う */ }
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new (_contract().SystemStorageCorruptRecordError)(`管理データを読み込めません(${fullPath}): ${err && err.message}`);
    }
    return { data, rev };
  }

  // --- localStorageベースの最小限の送信待ちキュー ------------------------------

  function _outboxKey(boundary) {
    return `${OUTBOX_KEY_PREFIX}:${boundary}`;
  }

  function _readOutbox(boundary) {
    let raw;
    try {
      raw = localStorage.getItem(_outboxKey(boundary));
    } catch (error) {
      throw new (_contract().SystemStorageWriteError)(
        `送信待ちデータを読み込めません: ${error && error.message}`,
      );
    }
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('配列ではありません');
      return parsed;
    } catch (error) {
      throw new (_contract().SystemStorageCorruptRecordError)(
        `送信待ちデータが破損しています: ${error && error.message}`,
      );
    }
  }

  async function runMigrationWriteScope(callback) {
    if (typeof callback !== 'function') {
      throw new (_contract().SystemStorageError)('移行処理が指定されていません');
    }
    _migrationWriteScopeDepth += 1;
    try {
      return await callback();
    } finally {
      _migrationWriteScopeDepth = Math.max(0, _migrationWriteScopeDepth - 1);
    }
  }

  function _writeOutbox(boundary, rows) {
    const key = _outboxKey(boundary);
    let serialized;
    try {
      serialized = JSON.stringify(rows);
      localStorage.setItem(key, serialized);
      const reloaded = localStorage.getItem(key);
      if (reloaded !== serialized) {
        throw new Error('保存後の再読込内容が一致しません');
      }
      const parsed = JSON.parse(reloaded);
      if (!Array.isArray(parsed)) throw new Error('保存後の送信待ちデータが配列ではありません');
    } catch (error) {
      throw new (_contract().SystemStorageWriteError)(
        `送信待ちデータを永続化できません: ${error && error.message}`,
      );
    }
  }

  // --- アダプター本体 ----------------------------------------------------------

  class DropboxSystemStorageAdapter {
    constructor({ managementRoot, boundary, environment, namespaceKind, auditSink, compatibilityLockProvider } = {}) {
      if (!managementRoot) throw new (_contract().SystemStorageError)('管理領域のパスが指定されていません');
      this._managementRoot = _normalizeDropboxPath(managementRoot);
      this._boundary = String(boundary || 'dropbox');
      this._environment = String(environment || 'dropbox');
      this._namespaceKind = _normalizeNamespaceKind(namespaceKind);
      this._auditSink = typeof auditSink === 'function' ? auditSink : null;
      this._compatibilityLockProvider = compatibilityLockProvider || null;
      this._loadedWriteBases = new WeakMap();
      this._loadDirect = _contract().createDirectRecordLoader((...args) => this._readExisting(...args));
    }
    get boundary() { return this._boundary; }
    get environment() { return this._environment; }
    get namespaceKind() { return this._namespaceKind; }
    _pathFor(kind, documentId) {
      return _joinDropboxPath(this._managementRoot, _contract().documentRelativePath(kind, documentId));
    }
    _folderFor(kind) {
      return _joinDropboxPath(this._managementRoot, _contract().kindSubpathSegment(kind));
    }
    async _assertCompatibilityWriteAllowed(kind) {
      if (this._environment !== 'dropbox-shared-workspace' || _migrationWriteScopeDepth > 0) return;
      const contract = _contract();
      if (kind === contract.SystemStorageKind.ADMIN_TAG_DICTIONARY) {
        const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
        const role = String(state.access?.role || state.role || state.access || '').trim().toLowerCase();
        if (state.isOwner !== true && role !== 'owner' && role !== 'admin') {
          const denied = new contract.SystemStorageWriteError('管理者タグ辞書を変更できるのはowner／adminだけです');
          denied.status = 403;
          denied.code = 'admin_tag_dictionary_forbidden';
          denied.meldexCode = 'admin_tag_dictionary_forbidden';
          throw denied;
        }
      }
      if (kind === contract.SystemStorageKind.MIGRATION_LEDGER) return;
      const migration = window.MeldexSidecarMigration;
      const provider = this._compatibilityLockProvider || window.MeldexStorageAdapter?.getProvider?.();
      let lock;
      if (!migration || typeof migration.getCompatibilityLock !== 'function') {
        lock = { locked: true, unavailable: true };
      } else try {
        lock = provider ? await migration.getCompatibilityLock(provider) : { locked: true, unavailable: true };
      } catch (error) {
        lock = { locked: true, unavailable: true, detail: String((error && error.message) || error) };
      }
      if (!lock?.locked && !lock?.unavailable) return;
      const error = new contract.SystemStorageWriteError(
        '共有ワークスペースは互換性確認のため閲覧専用です。全員を最新版へ更新し、所有者が再移行してください',
      );
      error.code = 'compatibility_lock';
      error.meldexCode = 'compatibility_lock';
      error.compatibilityLock = lock || { locked: true };
      throw error;
    }
    _audit(level, operation, kind, documentId, extra) {
      _contract().recordStorageAuditEvent(this._auditSink, {
        level, operation, kind, documentId, environment: this._environment,
        message: (extra && extra.message) || '',
        detail: extra && extra.detail,
      });
    }
    async _readExisting(kind, documentId, expectedAccountId) {
      const path = this._pathFor(kind, documentId);
      const result = await _downloadEnvelope(path, this._namespaceKind, expectedAccountId);
      if (!result) return null;
      const contract = _contract();
      try {
        const record = contract.recordFromEnvelope(result.data, { revisionOverride: result.rev });
        return record;
      } catch (error) {
        this._audit('error', 'load', kind, documentId, { message: '破損した管理データを検出しました' });
        throw error;
      }
    }
    async _readExistingAtRevision(kind, documentId, listedRev) {
      const contract = _contract();
      const docId = contract.sanitizeDocumentId(documentId);
      if (!listedRev) return this._readExisting(kind, docId);
      const path = this._pathFor(kind, docId);
      const cacheKey = `${await _envelopeCacheAccount()}|${this._namespaceKind}|${path}`;
      let cached = _ENVELOPE_REV_CACHE.get(cacheKey);
      if (!cached || cached.rev !== listedRev) {
        // この端末に前回までに読んだ内容が残っていれば、それを使う（画面を開き直した直後の
        // 最初の保存で、過去の履歴を全件ダウンロードし直さないため）。
        const stored = await _envelopeStoreGet(cacheKey);
        if (stored && stored.rev === listedRev && typeof stored.text === 'string') {
          cached = stored;
          _ENVELOPE_REV_CACHE.set(cacheKey, cached);
        }
      }
      if (cached && cached.rev === listedRev) {
        try {
          return contract.recordFromEnvelope(JSON.parse(cached.text), { revisionOverride: cached.rev });
        } catch {
          _ENVELOPE_REV_CACHE.delete(cacheKey); // 壊れた控えは捨てて読み直す
        }
      }
      const result = await _downloadEnvelope(path, this._namespaceKind);
      if (!result) {
        _ENVELOPE_REV_CACHE.delete(cacheKey);
        return null;
      }
      let record;
      try {
        record = contract.recordFromEnvelope(result.data, { revisionOverride: result.rev });
      } catch (error) {
        this._audit('error', 'load', kind, docId, { message: '破損した管理データを検出しました' });
        throw error;
      }
      if (result.rev) {
        const text = JSON.stringify(result.data);
        // 控えるのは編集履歴の見出しのような小さい記録だけ。本文全文を持つ版データなどの
        // 大きい記録は、メモリにも端末内にも残さない（毎回ダウンロードする）。
        if (text.length <= ENVELOPE_CACHE_MAX_TEXT_LENGTH) {
          if (_ENVELOPE_REV_CACHE.size >= ENVELOPE_REV_CACHE_LIMIT) _ENVELOPE_REV_CACHE.clear();
          const entry = { rev: result.rev, text };
          _ENVELOPE_REV_CACHE.set(cacheKey, entry);
          _envelopeStorePut(cacheKey, entry);
        } else {
          _ENVELOPE_REV_CACHE.delete(cacheKey);
        }
      }
      return record;
    }
    async load(kind, documentId, options) {
      const contract = _contract();
      const docId = contract.sanitizeDocumentId(documentId);
      const account = options?.expectedAccountId || await _envelopeCacheAccount();
      const record = await (options?.fresh
        ? this._readExisting(kind, docId, account)
        : this._loadDirect(kind, docId, account));
      if (record) {
        this._loadedWriteBases.set(record, {
          kind, documentId: docId, account,
          record: JSON.parse(JSON.stringify(record)),
        });
      }
      return record;
    }
    async _listFolderEntries(folderPath, { reuseRecent = false } = {}) {
      // A direct, authorized listing supplies both contents and existence.
      // Only the quota estimate may reuse a recent listing.
      const auth = window.MeldexDropboxAuth;
      if (typeof auth?.readFolderEntries === 'function') {
        const location = await _resolveApiLocation(folderPath, this._namespaceKind);
        const opts = { namespaceKind: location.namespaceKind, freshMissingCheck: !reuseRecent, directFolderRead: true };
        try { return [...(await auth.readFolderEntries(location.path, opts)).values()]; }
        catch (err) {
          if (_isNotFoundError(err)) return [];
          throw err;
        }
      }
      const entries = [];
      let payload;
      try {
        payload = await _rpc('files/list_folder', { path: folderPath, recursive: false }, this._namespaceKind);
      } catch (err) {
        if (_isNotFoundError(err)) return [];
        throw err;
      }
      entries.push(...(payload.entries || []));
      while (payload.has_more) {
        payload = await _rpc('files/list_folder/continue', { cursor: payload.cursor }, this._namespaceKind, folderPath);
        entries.push(...(payload.entries || []));
      }
      return entries;
    }
    async listDocuments(kind, options) {
      const contract = _contract(), prefix = String(options?.documentIdPrefix || ''); // 契約側の説明を参照
      const entries = await this._listFolderEntries(this._folderFor(kind));
      const documents = [];
      for (const entry of entries) {
        if (entry['.tag'] !== 'file' || !/\.json$/i.test(entry.name || '') || (prefix && !String(entry.name).startsWith(prefix))) continue;
        const documentId = String(entry.name).slice(0, -5);
        try {
          contract.sanitizeDocumentId(documentId);
        } catch {
          continue; // 本契約が作成したものではない未知のファイルは無視する
        }
        documents.push({ documentId, rev: String(entry.rev || '') });
      }
      // 1件ずつ順番に読むと件数ぶんの通信待ちが直列に積み上がる（保存のたびに呼ばれる）。
      // 読み取りだけなので並行して取得し、結果は一覧の並び順のまま返す。
      // さらに、一覧が返す版番号（rev）が前回読んだ時と同じファイルは内容も同じなので、
      // 読み直さずに覚えている内容から組み立てる。編集履歴のように増え続けるデータでも、
      // 保存のたびに全件を読み直さずに済む（新しく増えた・変わった分だけ通信する）。
      const loaded = await _mapInOrder(documents, async ({ documentId, rev }) => {
        try {
          return await this._readExistingAtRevision(kind, documentId, rev);
        } catch (error) {
          this._audit('error', 'list_documents', kind, documentId, {
            message: `破損データをスキップしました: ${error && error.message}`,
          });
          return null;
        }
      });
      // 一覧から消えた記録の控えを端末内から片付ける（待たせない。絞り込んだ一覧では他の控えを消すので行わない）。
      if (!prefix) _envelopeStorePrune(
        `${await _envelopeCacheAccount()}|${this._namespaceKind}|${this._folderFor(kind)}/`,
        new Set(documents.map(({ documentId }) => `${documentId}.json`.toLowerCase())),
      );
      return loaded.filter(Boolean);
    }
    async listActiveLeaseRecords() {
      // Include valid legacy conflict copies, without renaming or deleting them.
      // A broken lease record must not become an empty/unlocked store.
      const contract = _contract();
      const kind = contract.SystemStorageKind.EDIT_LOCKS;
      const folder = this._folderFor(kind);
      const files = await this._listFolderEntries(folder);
      const names = [];
      for (const file of files) {
        const name = String(file.name || '');
        if (file['.tag'] !== 'file' || !/\.json$/i.test(name)
            || !(name.startsWith('active-lock-store') || name.startsWith('active-lock-owner-'))) continue;
        if (/[\\/]/.test(name)) throw new contract.SystemStorageCorruptRecordError('編集リースのファイル名が不正です');
        names.push(name);
      }
      // 編集中ロックの確認は書き込み操作のたびに走る。読み取りだけなので並行して取得する
      // （1件でも読めなければ全体を失敗にする点は従来どおり）。
      return _mapInOrder(names, async (name) => {
        const downloaded = await contract.readAtListedRevision(`${await _envelopeCacheAccount()}|${this._namespaceKind}|${folder}/${name}`, String(files.find(file => file.name === name)?.rev || ''), () => _downloadEnvelope(_joinDropboxPath(folder, name), this._namespaceKind)); // listed just above (fresh); a vanished file still fails the null check below
        if (!downloaded) throw new contract.SystemStorageError('編集中ロックの読込中に同期状態が変わりました');
        const record = contract.recordFromEnvelope(downloaded.data, { revisionOverride: downloaded.rev });
        if (record.kind !== kind || !(record.documentId === 'active-lock-store'
            || /^active-lock-owner-[0-9a-f]{64}$/.test(record.documentId))) {
          throw new contract.SystemStorageCorruptRecordError('編集リースの管理情報が一致しません');
        }
        this._loadedWriteBases.set(record, { kind, documentId: record.documentId, account: await _envelopeCacheAccount(), record: JSON.parse(JSON.stringify(record)) });
        return record;
      });
    }
    async listDocumentHeaders(kind, options) {
      const contract = _contract();
      const opts = options || {};
      const limit = Math.max(1, Math.min(2000, Number(opts.limit || 50)));
      let payload;
      if (opts.cursor) {
        payload = await _rpc('files/list_folder/continue', { cursor: String(opts.cursor) }, this._namespaceKind, this._folderFor(kind));
      } else {
        payload = await _rpc('files/list_folder', {
          path: this._folderFor(kind), recursive: false, limit,
        }, this._namespaceKind).catch((error) => {
          if (_isNotFoundError(error)) return { entries: [], has_more: false, cursor: '' };
          throw error;
        });
      }
      const entries = [];
      for (const entry of payload.entries || []) {
        if (entry['.tag'] !== 'file' || !/\.json$/i.test(entry.name || '')) continue;
        const documentId = String(entry.name).slice(0, -5);
        try { contract.sanitizeDocumentId(documentId); } catch { continue; }
        entries.push({
          documentId, revision: String(entry.rev || ''), size: Number(entry.size || 0),
          modified: String(entry.server_modified || entry.client_modified || ''),
        });
      }
      return {
        entries, cursor: String(payload.cursor || ''), complete: !payload.has_more,
        revision: String(payload.cursor || ''),
      };
    }
    async documentCollectionGeneration(kind, options) {
      const contract = _contract();
      const excluded = new Set((options?.excludeDocumentIds || []).map(String));
      const headers = [];
      for (const entry of await this._listFolderEntries(this._folderFor(kind))) {
        if (entry['.tag'] !== 'file' || !/\.json$/i.test(entry.name || '')) continue;
        const documentId = String(entry.name).slice(0, -5);
        try { contract.sanitizeDocumentId(documentId); } catch { continue; }
        if (!excluded.has(documentId)) headers.push([documentId, String(entry.rev || '')]);
      }
      headers.sort((a, b) => a[0].localeCompare(b[0]));
      return contract.computeRevision(headers);
    }
    async _totalBytesForKind(kind, excludeDocumentId) {
      let entries;
      try {
        // The total is only a quota estimate: reuse the listing the save just fetched.
        entries = await this._listFolderEntries(this._folderFor(kind), { reuseRecent: true });
      } catch (err) {
        if (_isNotFoundError(err)) return 0;
        throw err;
      }
      const excludeName = excludeDocumentId ? `${excludeDocumentId}.json` : null;
      return entries
        .filter(entry => entry['.tag'] === 'file' && (!excludeName || entry.name !== excludeName))
        .reduce((sum, entry) => sum + Number(entry.size || 0), 0);
    }
    async _preserveConflictBackup(kind, documentId, attemptedPayload, existing, options) {
      const contract = _contract();
      const backupId = `${documentId}-conflict-${Math.random().toString(16).slice(2, 14)}${Date.now().toString(36)}`;
      const backupPayload = {
        original_kind: kind,
        original_document_id: documentId,
        attempted_payload: attemptedPayload,
        current_payload_at_conflict: existing ? existing.payload : null,
        attempted_at: contract.nowIso(),
      };
      try {
        await this.save(contract.SystemStorageKind.CONFLICT_BACKUPS, backupId, backupPayload,
          options?.expectedAccountId ? { expectedAccountId: options.expectedAccountId } : undefined);
        return backupId;
      } catch {
        this._audit('error', 'conflict_backup_failed', kind, documentId, { message: '競合バックアップの保全に失敗しました' });
        return '';
      }
    }
    async save(kind, documentId, payload, options) {
      const contract = _contract();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new contract.SystemStorageError('payload はオブジェクトである必要があります');
      }
      const docId = contract.sanitizeDocumentId(documentId);
      const opts = options || {};
      const expectedRevision = Object.prototype.hasOwnProperty.call(opts, 'expectedRevision') ? opts.expectedRevision : undefined;
      const initialSnapshot = opts.initialSnapshot === true;
      const initialEpoch = '1970-01-01T00:00:00.000Z';
      const initialRegistry = kind === contract.SystemStorageKind.FOLDER_ASSOCIATIONS && docId === 'source-folders'
        && payload.version === 1 && Array.isArray(payload.roots) && payload.roots.every(root =>
          root && root.createdAt === initialEpoch && root.updatedAt === initialEpoch
          && root.deleted === false && root.deletedAt === '');
      const initialBoundary = initialRegistry ? `initial-source-registry:${docId}` : `initial-preference:${docId}`;
      if (initialSnapshot && !(((kind === contract.SystemStorageKind.USER_PREFERENCES
          && ['theme-settings', 'restore-point-policy'].includes(docId)) || initialRegistry)
          && expectedRevision === null && payload.updatedAt === initialEpoch)) {
        throw new contract.SystemStorageError('初期設定の作成条件が不正です');
      }
      const path = this._pathFor(kind, docId);
      await this._assertCompatibilityWriteAllowed(kind);
      const loadedBase = opts.baseRecord && this._loadedWriteBases.get(opts.baseRecord);
      if (opts.baseRecord) this._loadedWriteBases.delete(opts.baseRecord);
      // load→更新→save の直列処理だけは、同じアダプタ・アカウントで取得した控えを再利用する。
      // 外部更新は後段の Dropbox update(rev) が必ず検出し、競合時は従来の退避経路へ進む。
      // 変更なし・初期設定は直前に読み直す。アカウント指定の控え利用は明示要求と同じ所有者に限定。
      const canReuseBase = loadedBase?.account && loadedBase.kind === kind && loadedBase.documentId === docId
        && !initialSnapshot && (!opts.expectedAccountId || (opts.reuseLoadedBaseWithExpectedAccount === true
          && opts.expectedAccountId === loadedBase.account)) && expectedRevision === loadedBase.record.revision
        && loadedBase.account === await _envelopeCacheAccount()
        && contract.canonicalJsonStringify(loadedBase.record.payload) !== contract.canonicalJsonStringify(payload);
      const existing = canReuseBase ? loadedBase.record : await this._readExisting(kind, docId, opts.expectedAccountId);
      const currentRevision = existing ? existing.revision : null;
      const sameInitial = record => initialSnapshot && !opts.expectedAccountId && record
        && record.boundary === initialBoundary && record.createdAt === initialEpoch
        && contract.canonicalJsonStringify(record.payload) === contract.canonicalJsonStringify(payload);
      if (sameInitial(existing)) return existing;
      // undefined は「CAS指定なし」。明示 null は「未作成を期待する
      // create-only CAS」なので、既存レコードがあれば必ず競合にする。
      if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
        const conflictBackupDocumentId = await this._preserveConflictBackup(kind, docId, payload, existing, opts);
        this._audit('warning', 'save_conflict', kind, docId, {
          message: 'revisionが一致しないため書込を中止しました',
          detail: { expected_revision: expectedRevision, current_revision: currentRevision },
        });
        throw new contract.SystemStorageConflictError({
          kind, documentId: docId, expectedRevision, currentRevision, conflictBackupDocumentId,
        });
      }
      // Account-bound writes retain the transport's explicit account check.
      if (!opts.expectedAccountId && existing
          && contract.canonicalJsonStringify(existing.payload) === contract.canonicalJsonStringify(payload)) {
        return existing;
      }
      await _ensureFolder(this._managementRoot, this._namespaceKind);
      await _ensureFolder(this._folderFor(kind), this._namespaceKind);

      const policy = contract.retentionPolicyFor(kind);
      const timestamp = initialSnapshot ? initialEpoch : contract.nowIso();
      const record = {
        kind,
        documentId: docId,
        schemaVersion: contract.CURRENT_SCHEMA_VERSION,
        // 書込直前に確認できた現在のrev(参考情報。CAS判定・戻り値は常に
        // Dropbox APIレスポンスの真のrevを使う。ファイル冒頭コメント参照)。
        revision: initialSnapshot ? await contract.computeRevision(payload) : (currentRevision || ''),
        payload,
        createdAt: existing ? existing.createdAt : timestamp,
        updatedAt: timestamp,
        boundary: initialSnapshot ? initialBoundary : this._boundary,
      };
      const envelope = contract.recordToEnvelope(record);
      const bytes = new TextEncoder().encode(initialSnapshot
        ? contract.canonicalJsonStringify(envelope) : JSON.stringify(envelope, null, 2));
      contract.checkDocumentSizeQuota(kind, bytes.length, { policy });
      const existingTotal = policy.maxTotalBytes == null ? 0 : await this._totalBytesForKind(kind, docId);
      contract.checkTotalSizeQuota(kind, existingTotal, bytes.length, { policy });

      const mode = currentRevision ? { '.tag': 'update', update: currentRevision } : 'add';
      let uploadMeta, uploadResponse;
      try {
        const response = await _content('files/upload', {
          path, mode, autorename: false, mute: false, strict_conflict: true,
        }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
        }, this._namespaceKind, opts.expectedAccountId);
        uploadResponse = response;
        uploadMeta = await response.json();
      } catch (error) {
        if (_isConflictError(error)) {
          if (initialSnapshot && !opts.expectedAccountId) {
            const winner = await this._readExisting(kind, docId);
            if (sameInitial(winner)) return winner;
          }
          // 事前確認とアップロードの間にDropbox側で更新された(実レース)。
          const refreshed = await _downloadEnvelope(path, this._namespaceKind, opts.expectedAccountId).catch(() => null);
          const conflictBackupDocumentId = await this._preserveConflictBackup(kind, docId, payload, existing, opts);
          const refreshedRevision = refreshed ? refreshed.rev : currentRevision;
          this._audit('warning', 'save_conflict', kind, docId, {
            message: 'Dropbox側で更新競合を検出しました',
            detail: { expected_revision: expectedRevision, current_revision: refreshedRevision },
          });
          throw new contract.SystemStorageConflictError({
            kind,
            documentId: docId,
            expectedRevision: expectedRevision === undefined ? currentRevision : expectedRevision,
            currentRevision: refreshedRevision,
            conflictBackupDocumentId,
          });
        }
        this._audit('error', 'save', kind, docId, { message: `書込に失敗しました: ${error && error.message}` });
        // 失敗番号を保ち、権限不足や通信失敗を「未対応の操作」へ変換させない。
        throw Object.assign(new contract.SystemStorageWriteError(`管理データの書込に失敗しました: ${error && error.message}`), { status: error?.status || error?.status_code || error?.httpStatus });
      }
      record.revision = String((uploadMeta && uploadMeta.rev) || currentRevision || '');
      if (kind === contract.SystemStorageKind.EDIT_LOCKS && uploadMeta?.rev) {
        // A later lease check still lists the directory afresh. It may reuse
        // these exact uploaded bytes only if that listing reports this rev.
        // Bind the cache to the request's account, never a later login state.
        try {
          const account = window.MeldexDropboxAuth?.getResponseAccountId?.(uploadResponse);
          if (account) await contract.readAtListedRevision(`${account}|${this._namespaceKind}|${path}`, record.revision,
            async () => ({ data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), rev: record.revision }));
        } catch (_) { /* Optional cache failure must not turn a saved lease into a failed write. */ }
      }
      this._audit('info', 'save', kind, docId, { message: '保存しました' });
      this._loadedWriteBases.set(record, { kind, documentId: docId, account: await _envelopeCacheAccount(), record: JSON.parse(JSON.stringify(record)) });
      return record;
    }

    async delete(kind, documentId) {
      const contract = _contract();
      const docId = contract.sanitizeDocumentId(documentId);
      const path = this._pathFor(kind, docId);
      await this._assertCompatibilityWriteAllowed(kind);
      try {
        await _rpc('files/delete_v2', { path }, this._namespaceKind);
        this._audit('info', 'delete', kind, docId, { message: '削除しました' });
        return true;
      } catch (error) {
        if (_isNotFoundError(error)) return false;
        this._audit('error', 'delete', kind, docId, { message: `削除に失敗しました: ${error && error.message}` });
        throw Object.assign(new contract.SystemStorageWriteError(`管理データの削除に失敗しました: ${error && error.message}`), { status: error?.status || error?.status_code || error?.httpStatus });
      }
    }

    describe() {
      return {
        environment: this._environment,
        boundary: this._boundary,
        namespace_kind: this._namespaceKind,
        management_root: this._managementRoot,
      };
    }

    // --- オフライン送信待ち(save() 自体の契約は変えず、opt-inの別APIとして提供) ---

    _enqueuePending(kind, documentId, payload, expectedRevision, hasExpectedRevision, errorMessage) {
      const rows = _readOutbox(this._boundary);
      const now = _contract().nowIso();
      const existingIndex = rows.findIndex(row => row.kind === kind && row.documentId === documentId);
      const entry = {
        id: existingIndex >= 0 ? rows[existingIndex].id : `${kind}:${documentId}:${Date.now().toString(36)}`,
        kind,
        documentId,
        payload,
        expectedRevision: expectedRevision == null ? null : expectedRevision,
        // 旧キューにはこのフィールドが無い。旧実装は省略時にも null を保存して
        // いたため、再送時は安全側(create-only)として扱う。
        // オフライン時に現在revを確認できない無指定保存も、再送では
        // create-only(null)として扱う。無条件再送は他端末の更新を失わせる。
        hasExpectedRevision: true,
        attempts: existingIndex >= 0 ? Number(rows[existingIndex].attempts || 0) : 0,
        state: 'pending',
        createdAt: existingIndex >= 0 ? rows[existingIndex].createdAt : now,
        updatedAt: now,
        lastError: String(errorMessage || ''),
      };
      if (existingIndex >= 0) rows[existingIndex] = entry;
      else rows.push(entry);
      _writeOutbox(this._boundary, rows);
      return entry;
    }

    listPending() {
      return _readOutbox(this._boundary);
    }

    async saveWithOfflineQueue(kind, documentId, payload, options) {
      const contract = _contract();
      try {
        return await this.save(kind, documentId, payload, options);
      } catch (error) {
        if (error instanceof contract.SystemStorageConflictError) throw error; // 競合は自動キューしない(ユーザー判断が必要)
        if (!_isRetryableOfflineError(error)) throw error; // 恒久的エラー(権限不足等)はそのまま伝える
        const docId = contract.sanitizeDocumentId(documentId);
        const opts = options || {};
        const hasExpectedRevision = Object.prototype.hasOwnProperty.call(opts, 'expectedRevision');
        const expectedRevision = hasExpectedRevision ? opts.expectedRevision : null;
        const entry = this._enqueuePending(
          kind, docId, payload, expectedRevision, hasExpectedRevision, error && error.message,
        );
        this._audit('warning', 'save_queued_offline', kind, docId, { message: 'オフラインのため送信待ちに登録しました' });
        return { queued: true, operationId: entry.id, kind, documentId: docId };
      }
    }

    async flushPending() {
      const rows = _readOutbox(this._boundary);
      if (!rows.length) return { flushed: 0, remaining: 0, failed: 0 };
      let remaining = rows.slice();
      let flushed = 0;
      for (const row of rows) {
        if (row.state === 'failed') {
          continue;
        }
        try {
          const replayOptions = row.hasExpectedRevision === false
            ? {}
            : { expectedRevision: row.expectedRevision };
          await this.save(row.kind, row.documentId, row.payload, replayOptions);
          const next = remaining.filter(item => item.id !== row.id);
          try {
            // リモート成功ごとに送信待ちを確定する。ここが失敗した場合は
            // 直ちに停止し、CAS付きの行を残して安全に再判定できるようにする。
            _writeOutbox(this._boundary, next);
          } catch (checkpointError) {
            const durableError = new (_contract().SystemStorageWriteError)(
              `リモート保存後の送信待ち確定に失敗しました: ${checkpointError && checkpointError.message}`,
            );
            durableError.code = 'outbox_checkpoint_failed';
            durableError.meldexCode = 'outbox_checkpoint_failed';
            throw durableError;
          }
          remaining = next;
          flushed += 1;
        } catch (error) {
          if (error && (error.code === 'outbox_checkpoint_failed' || error.meldexCode === 'outbox_checkpoint_failed')) {
            throw error;
          }
          const contract = _contract();
          const attempts = Number(row.attempts || 0) + 1;
          const isConflict = error instanceof contract.SystemStorageConflictError;
          const permanentFailure = !isConflict && !_isRetryableOfflineError(error);
          const updated = {
            ...row,
            attempts,
            state: (permanentFailure || attempts >= MAX_OFFLINE_QUEUE_ATTEMPTS) ? 'failed' : 'pending',
            updatedAt: contract.nowIso(),
            lastError: String((error && error.message) || error).slice(0, 500),
          };
          remaining = remaining.map(item => item.id === row.id ? updated : item);
          _writeOutbox(this._boundary, remaining);
        }
      }
      const failed = remaining.filter(row => row.state === 'failed').length;
      return { flushed, remaining: remaining.length, failed };
    }
  }

  // --- ファクトリ ---------------------------------------------------------------

  function createPersonalAdapter({ accountBoundary, auditSink, namespaceKind } = {}) {
    return new DropboxSystemStorageAdapter({
      managementRoot: personalManagementRoot(),
      boundary: `dropbox-personal:${String(accountBoundary || 'unknown').trim()}`,
      environment: 'dropbox-personal',
      namespaceKind: namespaceKind || 'home',
      auditSink,
    });
  }

  function createSharedWorkspaceAdapter({
    workspaceDropboxPath, workspaceId, namespaceKind, auditSink, compatibilityLockProvider,
  } = {}) {
    return new DropboxSystemStorageAdapter({
      managementRoot: sharedWorkspaceManagementRoot(workspaceDropboxPath),
      boundary: `dropbox-shared-workspace:${String(workspaceId || workspaceDropboxPath).trim()}`,
      environment: 'dropbox-shared-workspace',
      namespaceKind: namespaceKind || 'home',
      auditSink,
      compatibilityLockProvider,
    });
  }

  window.MeldexSystemStorageDropbox = {
    MANAGEMENT_SUBPATH,
    DropboxSystemStorageAdapter,
    personalManagementRoot,
    sharedWorkspaceManagementRoot,
    readVersionPathProjection,
    writeVersionPathProjection,
    runMigrationWriteScope,
    createPersonalAdapter,
    createSharedWorkspaceAdapter,
  };
})();
