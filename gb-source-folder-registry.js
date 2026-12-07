(function () {
  'use strict';

  if (window.MeldexSourceFolderRegistry) return;

  const SETTINGS_PATH_KEY = 'meldex-dropbox-settings-path';
  const DEFAULT_SETTINGS_PATH = '/MeldexSettings';
  const REGISTRY_DOCUMENT_ID = 'source-folders';
  // 型付き管理領域上の台帳ドキュメントの設定パス起点相対パス。
  // gb-system-storage-dropbox.js の personalManagementRoot()（<設定パス>/system/v1）と
  // gb-system-storage.js の documentRelativePath(FOLDER_ASSOCIATIONS, REGISTRY_DOCUMENT_ID)
  // の合成結果に一致させる（デスクトップ版 meldex_dropbox_desktop_link.managed_ledger_file_path
  // と同一ファイル）。
  const MANAGED_REGISTRY_RELATIVE_PATH = `system/v1/folder-associations/${REGISTRY_DOCUMENT_ID}.json`;
  const REGISTRY_RELATIVE_PATH = MANAGED_REGISTRY_RELATIVE_PATH;
  const CACHE_KEY = 'meldex-source-folders-cache-v1';
  const OLD_PWA_ROOTS_KEY = 'meldex-cloud-outliner-roots';
  const SOURCE_PREFIX = '__dropbox_root__';
  let _lastRegistry = null;
  // フェーズ3c: loadOutlinerRoots() が最後に合流させたワークスペース由来
  // ルートの sourceId -> {dropboxPath} キャッシュ。_lastRegistry と同じ
  // 「直近の読み込み結果を同期的に参照するための思想」で、_findRoot /
  // virtualPathFromDropboxPath から使う。
  let _lastWorkspaceRootsById = new Map();
  let _registryReadCache = null;
  let _outlinerRootsReadCache = null;

  function _clearRegistryReadCaches() {
    _registryReadCache = null;
    _outlinerRootsReadCache = null;
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('meldex:workspaces-changed', _clearRegistryReadCaches);
    window.addEventListener('meldex:dropbox-auth-session-changed', _clearRegistryReadCaches);
  }

  function _auth() {
    return window.MeldexDropboxAuth;
  }

  function _readStorage(key, fallbackValue) {
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallbackValue : value;
    } catch {
      return fallbackValue;
    }
  }

  function _writeStorage(key, value) {
    try {
      if (value == null || value === '') localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {}
  }

  function _readJson(key, fallbackValue) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallbackValue;
    } catch {
      return fallbackValue;
    }
  }

  function _writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  }

  function normalizeDropboxPath(path) {
    const raw = String(path || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/');
    if (raw === '/') return '/';
    const normalized = raw.replace(/\/$/, '');
    if (!normalized) return '';
    return normalized.startsWith('/') ? normalized : ('/' + normalized);
  }

  function normalizeRelativePath(path) {
    return String(path || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
  }

  function normalizeNamespaceKind(value) {
    return value === 'team_root' ? 'team_root' : 'home';
  }

  function joinDropboxPath() {
    const parts = Array.from(arguments);
    const first = normalizeDropboxPath(parts.shift() || '');
    const rest = parts.map(normalizeRelativePath).filter(Boolean).join('/');
    if (!rest) return first;
    return first === '/' ? `/${rest}` : `${first}/${rest}`;
  }

  function getSettingsPath() {
    const fromAuth = _auth()?.getSettingsPath?.();
    return normalizeDropboxPath(fromAuth || _readStorage(SETTINGS_PATH_KEY, DEFAULT_SETTINGS_PATH)) || DEFAULT_SETTINGS_PATH;
  }

  function setSettingsPath(path) {
    _clearRegistryReadCaches();
    _writeStorage(SETTINGS_PATH_KEY, normalizeDropboxPath(path) || DEFAULT_SETTINGS_PATH);
  }

  function managedRegistryDropboxPath() {
    return joinDropboxPath(getSettingsPath(), MANAGED_REGISTRY_RELATIVE_PATH);
  }

  function registryDropboxPath() {
    return managedRegistryDropboxPath();
  }

  function _basename(path) {
    const normalized = normalizeDropboxPath(path) || normalizeRelativePath(path);
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function _slug(text) {
    const raw = String(text || '')
      .trim()
      .toLowerCase()
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .join('-')
      .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return raw || 'root';
  }

  function sourceIdForDropboxPath(dropboxPath, existingIds, namespaceKind) {
    const namespacePrefix = normalizeNamespaceKind(namespaceKind) === 'team_root' ? 'team-root:' : '';
    const base = `dropbox:${namespacePrefix}${_slug(normalizeDropboxPath(dropboxPath))}`;
    const used = new Set(existingIds || []);
    if (!used.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  function sourcePath(sourceId, relativePath) {
    const id = encodeURIComponent(String(sourceId || '').trim());
    if (!id) return normalizeRelativePath(relativePath);
    const relative = normalizeRelativePath(relativePath);
    return [SOURCE_PREFIX, id, relative].filter(Boolean).join('/');
  }

  function parseSourcePath(path) {
    const normalized = normalizeRelativePath(path);
    const parts = normalized.split('/').filter(Boolean);
    if (parts[0] !== SOURCE_PREFIX || !parts[1]) return null;
    let sourceId = '';
    try { sourceId = decodeURIComponent(parts[1]); } catch { sourceId = parts[1]; }
    return {
      sourceId,
      relativePath: parts.slice(2).join('/'),
      virtualPath: sourcePath(sourceId, parts.slice(2).join('/')),
    };
  }

  function _now() {
    return new Date().toISOString();
  }

  function _isRegistryNotFoundError(err) {
    return /not_found|path\/not_found/i.test(err?.message || '');
  }

  function _normalizeRoot(root, existingIds, priorRootsById) {
    const provider = String(root?.provider || (root?.dropboxPath ? 'dropbox' : '')).trim();
    if (provider !== 'dropbox') return null;
    const dropboxPath = normalizeDropboxPath(root?.dropboxPath || root?.path || '');
    if (!dropboxPath) return null;
    const explicitId = String(root?.id || root?.sourceId || '').trim();
    const priorRoot = explicitId && priorRootsById ? priorRootsById.get(explicitId) : null;
    // namespaceKind省略時の巻き戻り防止（2026-08、meldex_path_scope_fullwidth_plan_2026-07-31.md
    // 第2層タスク1対応）: 一部の呼び出し元（例: 設定ダイアログのソースフォルダ保存経路）が
    // フィールドごと namespaceKind を省略して台帳へ書き戻すことがある。ここで単純に
    // 'home' へデフォルトすると、既に team_root で正しく登録済みのエントリが、無関係な
    // 保存操作（名前変更・表示切替・他フォルダの追加削除等）のたびに home へ黙って
    // 巻き戻ってしまう。同一idの既存エントリが台帳にあれば、その namespaceKind を
    // 継承することでフィールド欠落がデータ破壊に直結しないようにする。呼び出し元が
    // root.namespaceKind を明示的に指定した場合は常にそちらを優先する（意図的な
    // namespaceKind変更を妨げない）。
    const namespaceKind = (root?.namespaceKind == null && priorRoot)
      ? normalizeNamespaceKind(priorRoot.namespaceKind)
      : normalizeNamespaceKind(root?.namespaceKind);
    const id = explicitId || sourceIdForDropboxPath(dropboxPath, existingIds, namespaceKind);
    const timestamp = _now();
    return {
      id,
      sourceId: id,
      provider: 'dropbox',
      namespaceKind,
      dropboxPath,
      path: sourcePath(id, ''),
      name: String(root?.name || _basename(dropboxPath) || dropboxPath).trim(),
      visible: root?.visible !== false,
      createdAt: root?.createdAt || timestamp,
      updatedAt: root?.updatedAt || timestamp,
      deleted: root?.deleted === true,
      deletedAt: root?.deletedAt || '',
    };
  }

  function normalizeRegistryPayload(payload) {
    const timestamp = _now();
    const usedIds = new Set();
    const roots = [];
    for (const raw of Array.isArray(payload?.roots) ? payload.roots : []) {
      const root = _normalizeRoot(raw, usedIds);
      if (!root) continue;
      usedIds.add(root.id);
      roots.push(root);
    }
    return {
      version: 1,
      updatedAt: payload?.updatedAt || timestamp,
      roots,
    };
  }

  function toOutlinerRoot(root) {
    const normalized = _normalizeRoot(root, new Set());
    if (!normalized) return null;
    return {
      id: normalized.id,
      sourceId: normalized.id,
      provider: 'dropbox',
      namespaceKind: normalized.namespaceKind,
      dropboxPath: normalized.dropboxPath,
      path: sourcePath(normalized.id, ''),
      name: normalized.name,
      visible: normalized.visible,
      deleted: normalized.deleted,
    };
  }

  function _registryFromCache() {
    return normalizeRegistryPayload(_readJson(CACHE_KEY, null) || {});
  }

  async function _content(route, arg, init, namespaceKind) {
    const auth = _auth();
    if (!auth?.apiContent) throw new Error('Dropboxへ接続してください');
    return auth.apiContent(route, arg, init, {
      checkMissing: route === 'files/download',
      namespaceKind: normalizeNamespaceKind(namespaceKind),
    });
  }

  async function ensureRegistryFolders() {
    // 管理領域アダプターが必要な親フォルダを作る。ユーザー保存領域には作らない。
    await _managementRegistryRecord();
    return true;
  }

  async function _managementRegistryRecord() {
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    const resolver = window.MeldexDropboxManagementRootResolver;
    const kind = window.MeldexSystemStorage?.SystemStorageKind?.FOLDER_ASSOCIATIONS;
    if (!provider || !resolver?.resolveTypedAdapterForProvider || !kind) {
      throw new Error('フォルダ台帳の管理データ保存先を安全に判定できません');
    }
    const adapter = await resolver.resolveTypedAdapterForProvider(provider, kind, { personalOnly: true });
    const record = await adapter.load(kind, REGISTRY_DOCUMENT_ID);
    return { adapter, kind, record };
  }

  function _rootMergeKey(root) {
    const normalized = _normalizeRoot(root, new Set());
    if (!normalized) return '';
    return JSON.stringify({
      id: normalized.id,
      namespaceKind: normalized.namespaceKind,
      dropboxPath: normalized.dropboxPath,
      name: normalized.name,
      visible: normalized.visible,
      deleted: normalized.deleted,
    });
  }

  function _mergeRegistryForWrite(incomingRegistry, remoteRegistry, baseRegistry) {
    const incoming = normalizeRegistryPayload(incomingRegistry || {});
    const remote = normalizeRegistryPayload(remoteRegistry || {});
    const base = baseRegistry ? normalizeRegistryPayload(baseRegistry) : null;
    const rootsById = new Map();
    const baseById = new Map();
    const touchedIds = new Set(incoming.roots.map(root => root.id));
    const timestamp = _now();

    if (base) base.roots.forEach(root => baseById.set(root.id, root));
    remote.roots.forEach(root => rootsById.set(root.id, root));

    if (base) {
      base.roots.forEach((root) => {
        if (touchedIds.has(root.id)) return;
        const current = rootsById.get(root.id) || root;
        rootsById.set(root.id, {
          ...current,
          visible: false,
          deleted: true,
          deletedAt: current.deletedAt || timestamp,
          updatedAt: timestamp,
        });
      });
    }

    incoming.roots.forEach((root) => {
      const baseRoot = baseById.get(root.id);
      const remoteRoot = rootsById.get(root.id);
      if (baseRoot && remoteRoot && _rootMergeKey(root) === _rootMergeKey(baseRoot)) return;
      rootsById.set(root.id, root);
    });
    return normalizeRegistryPayload({
      ...remote,
      ...incoming,
      roots: Array.from(rootsById.values()),
    });
  }

  async function _readRemoteRegistry() {
    const managed = await _managementRegistryRecord();
    if (managed.record?.payload) return normalizeRegistryPayload(managed.record.payload);
    throw new Error('path/not_found');
  }

  let _registryWriteLock = null;

  async function writeRegistry(registry, options = {}) {
    const previous = _registryWriteLock;
    let release;
    const currentLock = new Promise(resolve => { release = resolve; });
    _registryWriteLock = currentLock;
    try {
      if (previous) await previous;
      _clearRegistryReadCaches();
      const incoming = normalizeRegistryPayload(registry || {});
      let lastError = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const managed = await _managementRegistryRecord();
        const remote = managed.record?.payload
          ? { registry: normalizeRegistryPayload(managed.record.payload), rev: managed.record.revision }
          : null;
        const normalized = remote
          ? _mergeRegistryForWrite(incoming, remote.registry, options.baseRegistry)
          : normalizeRegistryPayload(incoming);
        if (remote && JSON.stringify(normalized.roots.map(_rootMergeKey))
            === JSON.stringify(remote.registry.roots.map(_rootMergeKey))) {
          _lastRegistry = remote.registry;
          _writeJson(CACHE_KEY, remote.registry);
          return remote.registry;
        }
        const initialSnapshot = options.initialSnapshot === true && !managed.record;
        normalized.updatedAt = initialSnapshot ? '1970-01-01T00:00:00.000Z' : _now();
        if (initialSnapshot) {
          normalized.roots = normalized.roots.map(root => ({...root,
            createdAt: normalized.updatedAt, updatedAt: normalized.updatedAt,
          }));
        }
        try {
          await managed.adapter.save(managed.kind, REGISTRY_DOCUMENT_ID, normalized, {
            expectedRevision: managed.record?.revision ?? null,
            ...(initialSnapshot ? {initialSnapshot: true} : {}),
          });
          _lastRegistry = normalized;
          _writeJson(CACHE_KEY, normalized);
          _clearRegistryReadCaches();
          return normalized;
        } catch (err) {
          lastError = err;
          if (attempt < 4 && options.mergeRemote !== false
            && (err?.name === 'SystemStorageConflictError' || err?.code === 'system_storage_conflict')) continue;
          throw err;
        }
      }
      throw lastError;
    } finally {
      release();
      if (_registryWriteLock === currentLock) _registryWriteLock = null;
    }
  }

  function _legacyRoots() {
    const oldRoots = _readJson(OLD_PWA_ROOTS_KEY, []);
    const vaultPath = normalizeDropboxPath(_auth()?.getVaultPath?.() || '/MeldexVault') || '/MeldexVault';
    const vaultNamespaceKind = normalizeNamespaceKind(_auth()?.getVaultNamespaceKind?.());
    const candidates = [];
    if (Array.isArray(oldRoots)) {
      oldRoots.forEach((root) => {
        if (!root?.path) return;
        const raw = String(root.path);
        if (raw === '.' || raw === '') {
          candidates.push({ dropboxPath: vaultPath, namespaceKind: vaultNamespaceKind, name: root.name || _basename(vaultPath), visible: root.visible !== false });
        } else if (raw.startsWith('/')) {
          candidates.push({ dropboxPath: raw, namespaceKind: vaultNamespaceKind, name: root.name || _basename(raw), visible: root.visible !== false });
        } else {
          candidates.push({ dropboxPath: joinDropboxPath(vaultPath, raw), namespaceKind: vaultNamespaceKind, name: root.name || _basename(raw), visible: root.visible !== false });
        }
      });
    }
    if (!candidates.length) {
      candidates.push({
        dropboxPath: vaultPath,
        namespaceKind: vaultNamespaceKind,
        name: _basename(vaultPath) || 'Meldex',
        visible: true,
      });
    }
    const usedIds = new Set();
    return candidates.map((candidate) => {
      const root = _normalizeRoot(candidate, usedIds);
      if (root) usedIds.add(root.id);
      return root;
    }).filter(Boolean);
  }

  async function refreshRegistry() {
    // Recovery reads must not seed/migrate a missing registry or silently reuse
    // a stale cache when Dropbox is unavailable.
    _clearRegistryReadCaches();
    const remote = await _readRemoteRegistry();
    _lastRegistry = remote;
    _writeJson(CACHE_KEY, remote);
    return remote;
  }

  async function loadRegistry(options) {
    const readOnlyLookup = options?.force !== true && (options?.writeIfMissing === false || options?.readOnly === true);
    const scopeKey = `${getSettingsPath()}|${_auth()?.getVaultPath?.() || ''}|${_auth()?.getVaultNamespaceKind?.() || ''}`;
    if (readOnlyLookup && _registryReadCache?.scopeKey === scopeKey) {
      if (_registryReadCache.promise) {
        const shared = await _registryReadCache.promise;
        return normalizeRegistryPayload(shared);
      }
      if (Date.now() - _registryReadCache.at < 2500) {
        return normalizeRegistryPayload(_registryReadCache.value);
      }
    }
    const run = (async () => {
      try {
        const remote = await _readRemoteRegistry();
        if (remote.roots.length) {
          _lastRegistry = remote;
          _writeJson(CACHE_KEY, remote);
          return remote;
        }
        const seeded = normalizeRegistryPayload({ roots: _legacyRoots() });
        if (options?.writeIfMissing !== false) return await writeRegistry(seeded, {initialSnapshot: true});
        return seeded;
      } catch (err) {
        if (_isRegistryNotFoundError(err)) {
          const seeded = normalizeRegistryPayload({ roots: _legacyRoots() });
          if (options?.writeIfMissing !== false) {
            try { return await writeRegistry(seeded, {initialSnapshot: true}); } catch {}
          }
          _lastRegistry = seeded;
          _writeJson(CACHE_KEY, seeded);
          return seeded;
        }
        const cached = _registryFromCache();
        if (cached.roots.length) {
          _lastRegistry = cached;
          return cached;
        }
        throw err;
      }
    })();
    if (readOnlyLookup) {
      const entry = { scopeKey, promise: run };
      _registryReadCache = entry;
      try {
        const value = await run;
        if (_registryReadCache === entry) {
          _registryReadCache = { scopeKey, at: Date.now(), value: normalizeRegistryPayload(value) };
        }
        return value;
      } catch (err) {
        if (_registryReadCache === entry) _registryReadCache = null;
        throw err;
      }
    }
    return run;
  }

  async function ensureDefaultRoots() {
    const registry = await loadRegistry({ writeIfMissing: true });
    return registry.roots;
  }

  // フェーズ3c: アカウント台帳 + 参加中ワークスペースのフォルダ内台帳を
  // MeldexWorkspaceSharedLedger.mergeSourceRoots() で統合し、フロント向け
  // outliner root 形式へ変換する。
  //
  // 最重要の安全要件: アカウント由来（origin==='account'）の要素は、従来の
  // toOutlinerRoot() と完全に同じ7キー構成で返す。これにより参加中
  // ワークスペースが0件のユーザーは、この変更の前後で戻り値が完全に同一
  // になる（回帰防止の最優先要件）。
  async function loadOutlinerRoots({ readOnly = false, force = false } = {}) {
    const joinedSnapshot = window.MeldexWorkspaceLedgerIO?.listJoinedWorkspaces?.() || [];
    const cacheKey = JSON.stringify([
      getSettingsPath(),
      _auth()?.getVaultPath?.() || '',
      _auth()?.getVaultNamespaceKind?.() || '',
      joinedSnapshot.map(ws => [ws?.id || '', ws?.dropboxPath || '', ws?.namespaceKind || '']),
    ]);
    if (!force && _outlinerRootsReadCache?.key === cacheKey) {
      if (_outlinerRootsReadCache.promise) {
        const shared = await _outlinerRootsReadCache.promise;
        return shared.map(item => ({ ...item }));
      }
      if (Date.now() - _outlinerRootsReadCache.at < 2500 && (readOnly || _outlinerRootsReadCache.seeded)) {
        return _outlinerRootsReadCache.roots.map(item => ({ ...item }));
      }
    }
    const run = (async () => {
      const registry = await loadRegistry({ writeIfMissing: !readOnly, readOnly });
      if (readOnly) {
        _lastRegistry = registry;
        _writeJson(CACHE_KEY, registry);
      }

      const joined = window.MeldexWorkspaceLedgerIO?.listJoinedWorkspaces?.() || [];
      const workspacesForMerge = [];
      for (const ws of joined) {
        if (!ws?.id || !ws?.dropboxPath) continue;
        let wsRoots = [];
        try {
          wsRoots = await window.MeldexWorkspaceLedgerIO.readWorkspaceLedger(ws.dropboxPath, ws.namespaceKind);
        } catch (err) {
          // 1つのワークスペースの読み込み失敗が、フォルダツリー全体の読み込みを
          // 止めてはならない（best-effort。他のアカウント/ワークスペースは正常に出す）。
          console.warn('[MeldexSourceFolderRegistry] ワークスペース台帳の読み込みに失敗:', ws.dropboxPath, err);
          continue;
        }
        workspacesForMerge.push({
          id: ws.id,
          dropboxPath: ws.dropboxPath,
          namespaceKind: normalizeNamespaceKind(ws.namespaceKind),
          roots: wsRoots,
        });
      }

      const merged = window.MeldexWorkspaceSharedLedger?.mergeSourceRoots
        ? window.MeldexWorkspaceSharedLedger.mergeSourceRoots(registry.roots, workspacesForMerge)
        : registry.roots.filter((root) => !root.deleted); // フォールバック: モジュール未読込時は従来どおり

      const workspaceRootsById = new Map();
      const outlinerRoots = [];
      for (const entry of merged) {
        const origin = String(entry?.origin || '');
        if (origin.startsWith('ws:')) {
          const dropboxPath = normalizeDropboxPath(entry.resolvedDropboxPath || '');
          const workspaceId = String(entry?.workspaceId || '').trim();
          if (!dropboxPath || !entry?.id || !workspaceId) continue;
          // フェーズ3c-hotfix: entry.id（wsrc:...）はワークスペースの
          // フォルダ内台帳ごとに独立採番される（parseWsLedger内でワークス
          // ペース単位に新規生成）ため、2つの異なる参加ワークスペースが
          // 同名フォルダ（例: 両方とも relPath:"第1話"）を持つと entry.id が
          // 衝突する。ここで workspaceId を名前空間として付与し、
          // ws:<workspaceId>:<entry.id> の形で最終idを一意化する
          // （デスクトップ側 meldex_workspace_service.py の
          // _normalize_joined_workspace_source_root と同一方式）。
          // これにより悪意ある entry.id によるアカウントroot（dropbox:xxx）への
          // なりすましも、workspaceIdプレフィックスがある限り構造的に不可能になる。
          const namespacedId = `ws:${workspaceId}:${entry.id}`;
          outlinerRoots.push({
            id: namespacedId,
            sourceId: namespacedId,
            provider: 'dropbox',
            namespaceKind: normalizeNamespaceKind(entry.namespaceKind),
            dropboxPath,
            path: sourcePath(namespacedId, ''),
            name: entry.name,
            visible: entry.visible,
            deleted: false, // mergeSourceRootsは既にdeleted除外済み
            origin: entry.origin,
            workspaceId: entry.workspaceId,
          });
          workspaceRootsById.set(namespacedId, {
            dropboxPath,
            namespaceKind: normalizeNamespaceKind(entry.namespaceKind),
          });
        } else {
          const outlinerRoot = toOutlinerRoot(entry);
          if (outlinerRoot) outlinerRoots.push(outlinerRoot);
        }
      }
      // 旧仕様で作成されフォルダ内共有台帳がまだ無い参加ワークスペースでも、
      // ルート仮想パス ws:<id>:wsrc:root を必ず解決できるように登録する。
      for (const ws of workspacesForMerge) {
        const rootId = `ws:${ws.id}:wsrc:root`;
        const wsDropboxPath = normalizeDropboxPath(ws.dropboxPath);
        if (wsDropboxPath && !workspaceRootsById.has(rootId)) {
          workspaceRootsById.set(rootId, {
            dropboxPath: wsDropboxPath,
            namespaceKind: normalizeNamespaceKind(ws.namespaceKind),
          });
        }
      }
      _lastWorkspaceRootsById = workspaceRootsById;
      return outlinerRoots;
    })();
    const cacheEntry = { key: cacheKey, promise: run };
    _outlinerRootsReadCache = cacheEntry;
    try {
      const result = await run;
      if (_outlinerRootsReadCache === cacheEntry) {
        _outlinerRootsReadCache = {
          key: cacheKey,
          at: Date.now(),
          seeded: !readOnly,
          roots: result.map(item => ({ ...item })),
        };
      }
      return result;
    } catch (err) {
      if (_outlinerRootsReadCache === cacheEntry) _outlinerRootsReadCache = null;
      throw err;
    }
  }

  async function saveOutlinerRoots(roots) {
    const source = Array.isArray(roots) ? roots : [];
    const existing = await loadRegistry({ writeIfMissing: false }).catch(() => _registryFromCache());
    const usedIds = new Set(existing.roots.map((root) => root.id));
    // 同一idの既存エントリを引けるようにする（_normalizeRootのnamespaceKind継承用。
    // 上のコメント参照）。
    const priorRootsById = new Map(existing.roots.map((root) => [root.id, root]));
    const nextRoots = [];
    for (const root of source) {
      // ワークスペース由来（フェーズ3c合流分）はアカウント台帳へ書き戻さない。
      // 設定画面がGETしたワークスペース由来の項目を表示切替等でPUTし返した際、
      // _normalizeRootが仮想パスをdropboxPathとして誤解釈しアカウント台帳
      // (source-folders.v1.json)を破壊する事故を防ぐ。
      if (typeof root?.origin === 'string' && root.origin.startsWith('ws:')) continue;
      if (root?.provider !== 'dropbox' && !root?.dropboxPath) continue;
      const normalized = _normalizeRoot(root, usedIds, priorRootsById);
      if (!normalized) continue;
      usedIds.add(normalized.id);
      nextRoots.push(normalized);
    }
    return writeRegistry({ ...existing, roots: nextRoots }, { baseRegistry: existing });
  }

  async function addDropboxRoot(dropboxPath, name, options) {
    const normalizedPath = normalizeDropboxPath(dropboxPath);
    if (!normalizedPath) throw new Error('Dropbox内フォルダを選択してください');
    const namespaceKind = normalizeNamespaceKind(options?.namespaceKind);
    const registry = await loadRegistry({ writeIfMissing: true });
    const existing = registry.roots.find((root) => (
      normalizeNamespaceKind(root.namespaceKind) === namespaceKind
      && normalizeDropboxPath(root.dropboxPath).toLowerCase() === normalizedPath.toLowerCase()
      && !root.deleted
    ));
    if (existing) return toOutlinerRoot(existing);
    const usedIds = new Set(registry.roots.map((root) => root.id));
    const root = _normalizeRoot({ dropboxPath: normalizedPath, name, namespaceKind }, usedIds);
    const next = { ...registry, roots: [...registry.roots, root] };
    await writeRegistry(next, { baseRegistry: registry });
    return toOutlinerRoot(root);
  }

  function _fallbackWorkspaceRoot(sourceId) {
    const match = /^ws:([^:]+):wsrc:root$/.exec(String(sourceId || ''));
    if (!match) return null;
    const wantedId = match[1];
    const sources = [
      ...(window.MeldexWorkspaceLedgerIO?.listJoinedWorkspaces?.() || []),
      ...(window.MeldexWorkspaces?.getCached?.() || []),
    ];
    for (const ws of sources) {
      const wsId = String(ws?.workspaceId || ws?.id || '').trim();
      const dropboxPath = normalizeDropboxPath(ws?.dropboxPath || '');
      if (wsId === wantedId && dropboxPath) {
        return {
          id: sourceId,
          sourceId,
          provider: 'dropbox',
          namespaceKind: normalizeNamespaceKind(ws?.namespaceKind),
          dropboxPath,
        };
      }
    }
    return null;
  }

  function _findRoot(sourceId) {
    const registry = _lastRegistry || _registryFromCache();
    const accountRoot = registry.roots.find((root) => root.id === sourceId && !root.deleted) || null;
    if (accountRoot) return accountRoot;
    // アカウント台帳に無ければ、直近の loadOutlinerRoots() が合流させた
    // ワークスペース由来ルートを見る（フェーズ3c）。
    const wsRoot = _lastWorkspaceRootsById?.get?.(sourceId);
    if (wsRoot?.dropboxPath) {
      return {
        id: sourceId,
        sourceId,
        provider: 'dropbox',
        namespaceKind: normalizeNamespaceKind(wsRoot.namespaceKind),
        dropboxPath: wsRoot.dropboxPath,
      };
    }
    return _fallbackWorkspaceRoot(sourceId);
  }

  function resolveDropboxLocation(path, fallbackVaultPath) {
    // デスクトップ版のドライブ付きパスは、保存先フォルダ名の下へそのままつなげると存在しない場所になる。
    const desktopMapped = isDesktopDrivePath(path) ? virtualPathFromDesktopPath(path) : '';
    if (desktopMapped) return resolveDropboxLocation(desktopMapped === '.' ? '' : desktopMapped, fallbackVaultPath);
    const parsed = parseSourcePath(path);
    if (!parsed) {
      const fallback = normalizeDropboxPath(fallbackVaultPath || _auth()?.getVaultPath?.() || '');
      if (!fallback) throw new Error('Dropboxの保存先フォルダが未設定です');
      const relative = normalizeRelativePath(path);
      return {
        path: relative ? joinDropboxPath(fallback, relative) : fallback,
        namespaceKind: normalizeNamespaceKind(_auth()?.getVaultNamespaceKind?.()),
      };
    }
    const root = _findRoot(parsed.sourceId);
    if (!root) throw new Error('ソースフォルダ設定が見つかりません。フォルダツリーを更新してください。');
    return {
      path: parsed.relativePath ? joinDropboxPath(root.dropboxPath, parsed.relativePath) : normalizeDropboxPath(root.dropboxPath),
      namespaceKind: normalizeNamespaceKind(root.namespaceKind),
    };
  }

  function resolveDropboxPath(path, fallbackVaultPath) {
    return resolveDropboxLocation(path, fallbackVaultPath).path;
  }

  function virtualPathFromDropboxPath(dropboxPath, sourceId, namespaceKind) {
    const normalized = normalizeDropboxPath(dropboxPath);
    const registry = _lastRegistry || _registryFromCache();
    const roots = registry.roots.filter((root) => !root.deleted);
    // フェーズ3c: 直近の loadOutlinerRoots() が合流させたワークスペース由来
    // ルートも逆引き候補に含める（_findRoot と対称に対応させる）。
    if (_lastWorkspaceRootsById) {
      for (const [id, info] of _lastWorkspaceRootsById.entries()) {
        if (info?.dropboxPath) {
          roots.push({
            id,
            dropboxPath: info.dropboxPath,
            namespaceKind: normalizeNamespaceKind(info.namespaceKind),
          });
        }
      }
    }
    if (sourceId && !roots.some(root => root.id === sourceId)) {
      const fallback = _fallbackWorkspaceRoot(sourceId);
      if (fallback?.dropboxPath) roots.push(fallback);
    }
    const candidates = roots.filter(root => !sourceId || root.id === sourceId).flatMap(root => {
      const named = { path: root.dropboxPath, namespaceKind: normalizeNamespaceKind(root.namespaceKind) };
      const resolved = _auth()?.resolveFileLocation?.(named.path, named.namespaceKind);
      return [named, resolved].filter(location => location?.path && (!namespaceKind || location.namespaceKind === namespaceKind))
        .map(location => ({ id: root.id, base: normalizeDropboxPath(location.path) }));
    }).sort((left, right) => right.base.length - left.base.length);
    const lower = normalized.toLowerCase();
    for (const { id, base } of candidates) {
      const baseLower = base.toLowerCase();
      if (lower === baseLower) return sourcePath(id, '');
      if (base === '/') return sourcePath(id, normalized.replace(/^\/+/, ''));
      if (lower.startsWith(baseLower + '/')) return sourcePath(id, normalized.slice(base.length + 1));
    }
    return normalizeRelativePath(normalized);
  }

  // デスクトップ版が書いたドライブ付きのパス（例: D:/Dropbox/MeldexVault/MeldexHome/シート）を、
  // Cloud版のパス（保存先フォルダ内の相対パス、またはソースフォルダの仮想パス）へ置き換える。
  // 端末のDropboxフォルダの場所はCloud版からは分からないため、先頭から1段ずつ外した残りが
  // 保存先フォルダか登録済みのソースフォルダの中に入る候補を作る。候補が複数ある時は、実在を確かめて
  // 覚えた場所に当たるもの、次に外す段数の少ないものを採る（リンクを開く時の確認は GBLinkRouter）。
  // どこにも入らなければ '' を返す（呼び出し側は元のパスのまま扱い、見つからない表示になる）。
  // ドライブ付き（C:/…・D:\…）とネットワーク共有（\\サーバー\共有\…）。Dropboxフォルダがどこに
  // 置かれていても、先頭側の端末ごとの部分は下の照合で読み飛ばす。
  const DESKTOP_DRIVE_PATH_RE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/;
  function isDesktopDrivePath(path) {
    return DESKTOP_DRIVE_PATH_RE.test(String(path || '').trim());
  }

  // 照合で確かめられた「端末側のDropboxフォルダの場所」（小文字・区切りは/）。
  // 同じ名前のフォルダが端末側の上の階層にもある時に、取り違えないために使う。
  const DESKTOP_PREFIX_KEY = 'meldex-desktop-dropbox-prefixes-v1';
  const DESKTOP_PREFIX_LIMIT = 8;

  function _desktopPathSegments(path) {
    const raw = String(path || '').trim();
    if (!DESKTOP_DRIVE_PATH_RE.test(raw)) return null;
    // 先頭のドライブ名（D:）やサーバー名も1段として扱う（保存先フォルダ名とは一致しない）。
    const segments = raw.replace(/\\/g, '/').split('/').filter(Boolean);
    return segments.some(segment => segment === '.' || segment === '..') ? null : segments;
  }

  function _desktopMappingBases() {
    const bases = [];
    const vault = normalizeDropboxPath(_auth()?.getVaultPath?.() || '');
    if (vault && vault !== '/') bases.push({ id: '', base: vault });
    const registry = _lastRegistry || _registryFromCache();
    const roots = (registry?.roots || []).filter(root => !root.deleted)
      .map(root => ({ id: root.id, dropboxPath: root.dropboxPath }));
    if (_lastWorkspaceRootsById) {
      for (const [id, info] of _lastWorkspaceRootsById.entries()) {
        if (info?.dropboxPath) roots.push({ id, dropboxPath: info.dropboxPath });
      }
    }
    for (const root of roots) {
      const base = normalizeDropboxPath(root.dropboxPath);
      if (base && base !== '/') bases.push({ id: root.id, base });
    }
    // 同じ長さの候補では深いフォルダ（保存先の中に登録したソースフォルダ等）を優先する。
    return bases.sort((left, right) => right.base.length - left.base.length);
  }

  function _learnedDesktopPrefixes() {
    const value = _readJson(DESKTOP_PREFIX_KEY, []);
    return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : [];
  }

  // 置き換え先の候補を、端末側の上の階層を外す段数の少ない順に全部返す。
  // 各候補の prefix は外した部分（端末側のDropboxフォルダの場所）。
  function desktopPathCandidates(path) {
    const segments = _desktopPathSegments(path);
    if (!segments) return [];
    const bases = _desktopMappingBases();
    if (!bases.length) return [];
    const candidates = [];
    for (let start = 0; start < segments.length; start += 1) {
      const candidate = '/' + segments.slice(start).join('/');
      const lower = candidate.toLowerCase();
      const hit = bases.find(({ base }) => lower === base.toLowerCase() || lower.startsWith(base.toLowerCase() + '/'));
      if (!hit) continue;
      const relative = candidate.slice(hit.base.length + 1);
      candidates.push({
        virtualPath: hit.id ? sourcePath(hit.id, relative) : (relative || '.'),
        prefix: segments.slice(0, start).join('/').toLowerCase(),
      });
    }
    // 確かめ済みの場所に当たる候補を先頭へ。無ければ外す段数の少ない順のまま。
    const learned = _learnedDesktopPrefixes();
    const rank = item => { const index = learned.indexOf(item.prefix); return index < 0 ? learned.length : index; };
    return candidates.map((item, order) => ({ item, order }))
      .sort((left, right) => rank(left.item) - rank(right.item) || left.order - right.order)
      .map(({ item }) => item);
  }

  // 実在を確かめた候補の場所を覚える（新しいものほど先）。
  function rememberDesktopPrefix(prefix) {
    const value = String(prefix || '').toLowerCase();
    if (!value) return;
    const next = [value, ..._learnedDesktopPrefixes().filter(item => item !== value)].slice(0, DESKTOP_PREFIX_LIMIT);
    _writeJson(DESKTOP_PREFIX_KEY, next);
  }

  function virtualPathFromDesktopPath(path) {
    return desktopPathCandidates(path)[0]?.virtualPath || '';
  }

  window.MeldexSourceFolderRegistry = {
    SETTINGS_PATH_KEY,
    DEFAULT_SETTINGS_PATH,
    REGISTRY_RELATIVE_PATH,
    MANAGED_REGISTRY_RELATIVE_PATH,
    SOURCE_PREFIX,
    CACHE_KEY,
    getSettingsPath,
    setSettingsPath,
    registryDropboxPath,
    managedRegistryDropboxPath,
    normalizeDropboxPath,
    normalizeRelativePath,
    normalizeNamespaceKind,
    sourceIdForDropboxPath,
    sourcePath,
    parseSourcePath,
    toOutlinerRoot,
    normalizeRegistryPayload,
    ensureRegistryFolders,
    loadRegistry,
    refreshRegistry,
    writeRegistry,
    ensureDefaultRoots,
    loadOutlinerRoots,
    saveOutlinerRoots,
    addDropboxRoot,
    resolveDropboxLocation,
    resolveDropboxPath,
    virtualPathFromDropboxPath,
    isDesktopDrivePath,
    desktopPathCandidates,
    rememberDesktopPrefix,
    virtualPathFromDesktopPath,
  };
})();
