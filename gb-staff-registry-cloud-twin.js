/* ==============================
   gb-staff-registry-cloud-twin.js: 正本「スタッフ管理シート」のクラウド静的版twin

   M-038 管理系 .md 専用形式化 + 単一ストア統合:
   - シート定義は <root>/_meldex_sheet.json (storage: "sqlite", cloud_storage: "sheet-store-v1", meldex_registry: "staff-v1")
   - 行データは <root>/_meldex_sheet.cloud.json (kind: "meldex-cloud-sheet-store-v1") に集約保存し、個別 <name>.md を生成しない
   - provider 単位のメモリキャッシュ (rev / TTL 付き) と起動時自己登録 (/staff-registry/upsert fill_only) のセッション内重複スキップを備え、ファイル移動中の不要な通信をゼロにする
   ============================== */
(function () {
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const handlers = window.__MeldexPwaDataAccessExtensions;
  if (!internals || !Array.isArray(handlers)) return;

  const {
    NOT_HANDLED,
    _normalizeFolderPath,
    _joinPath,
    _basename,
    _requirePwaProvider,
    _directoryHandle,
    _resolveEntryHandle,
    _listDirectoryEntries,
    _safeReadJson,
    _safeWriteJson,
  } = internals;

  const UI_CONFIG_KEY = 'meldex-cloud-ui-config';
  const CONFIG_SUBKEY = 'staff_registry';
  const STAFF_STATUS = '採用';
  const SHEET_SCHEMA_FILE = '_meldex_sheet.json';
  const SHEET_CLOUD_STORE_FILE = '_meldex_sheet.cloud.json';
  const SHEET_CLOUD_STORE_KIND = 'meldex-cloud-sheet-store-v1';
  const SRT_CACHE_TTL_MS = 60_000;
  const SRT_DISCOVERY_SCAN_LIMIT = 8000;

  function _schema() {
    return window.MeldexStaffRegistrySchema;
  }

  function _nowIso() {
    return new Date().toISOString();
  }

  const {
    isNotFoundError: _srtIsNotFoundError,
    isWriteAccessError: _srtIsWriteAccessError,
    readFrontmatter: _srtReadFrontmatter,
    writeFrontmatter: _srtWriteFrontmatter,
  } = window.MeldexCloudFrontmatterLite;

  // ============================================================
  // Provider 単位のインメモリキャッシュ（rev / TTL + セッション自己登録スキップ）
  // ============================================================

  const _srtProviderCache = new WeakMap();

  function _srtGetProviderBucket(provider) {
    if (!provider || typeof provider !== 'object') {
      return { roots: new Map(), schemaWrites: new Map(), rowWrites: new Map(), sessionUpserts: new Map(), discoveredRoot: null, discoveredAt: 0 };
    }
    let bucket = _srtProviderCache.get(provider);
    if (!bucket) {
      bucket = { roots: new Map(), schemaWrites: new Map(), rowWrites: new Map(), sessionUpserts: new Map(), discoveredRoot: null, discoveredAt: 0 };
      _srtProviderCache.set(provider, bucket);
    }
    return bucket;
  }

  function _srtGetRootCache(provider, root) {
    const bucket = _srtGetProviderBucket(provider);
    const key = _normalizeFolderPath(root);
    let entry = bucket.roots.get(key);
    if (!entry) {
      entry = {
        rootEnsuredAt: 0,
        sheetRevision: null,
        storeRevision: null,
        storeSnapshot: null,
        storeData: null,
        staffResult: null,
        cachedAt: 0,
      };
      bucket.roots.set(key, entry);
    }
    return entry;
  }

  function _srtInvalidateRootCache(provider, root) {
    const bucket = _srtGetProviderBucket(provider);
    if (root == null) {
      bucket.roots.clear();
      bucket.sessionUpserts.clear();
      bucket.discoveredRoot = null;
      bucket.discoveredAt = 0;
      return;
    }
    const key = _normalizeFolderPath(root);
    bucket.roots.delete(key);
    for (const sessionKey of [...bucket.sessionUpserts.keys()]) {
      if (sessionKey.startsWith(key + '::')) bucket.sessionUpserts.delete(sessionKey);
    }
  }

  function _srtInvalidateAllConfigCaches(provider) {
    if (provider) _srtInvalidateRootCache(provider, null);
  }

  // ============================================================
  // パス・エントリ・JSON条件付き読み書きの下請け
  // ============================================================

  function _srtSafeName(value) {
    return String(value || '無題').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 100) || '無題';
  }

  function _srtRandomHex(len) {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '').slice(0, len);
    let hex = '';
    while (hex.length < len) hex += Math.random().toString(16).slice(2);
    return hex.slice(0, len);
  }

  async function _srtDirectoryEntries(provider, path) {
    try {
      return await _listDirectoryEntries(provider, path);
    } catch (error) {
      if (_srtIsNotFoundError(error)) return [];
      throw error;
    }
  }

  async function _srtEntryKind(provider, path) {
    if (typeof provider?.statPath === 'function') {
      const stat = await provider.statPath(path).catch(() => null);
      return stat?.kind || null;
    }
    try {
      const entry = await _resolveEntryHandle(provider, path);
      return entry?.kind || null;
    } catch {
      return null;
    }
  }

  async function _srtPathExists(provider, path) {
    return !!(await _srtEntryKind(provider, path));
  }

  async function _srtIsDirectory(provider, path) {
    return (await _srtEntryKind(provider, path)) === 'directory';
  }

  function _srtSheetSchemaPath(root) {
    return _joinPath(_normalizeFolderPath(root), SHEET_SCHEMA_FILE);
  }

  function _srtSheetStorePath(root) {
    return _joinPath(_normalizeFolderPath(root), SHEET_CLOUD_STORE_FILE);
  }

  async function _srtReadJsonSnapshot(provider, path) {
    try {
      if (typeof provider?.readBytesSnapshot === 'function') {
        const snap = await provider.readBytesSnapshot(path);
        const rawBytes = snap?.bytes instanceof Uint8Array ? snap.bytes : new Uint8Array(snap?.bytes || []);
        const sourceText = new TextDecoder('utf-8').decode(rawBytes).replace(/^\uFEFF/, '');
        const parsed = sourceText.trim() ? JSON.parse(sourceText) : null;
        return { exists: true, data: parsed, revision: snap?.revision ?? null, sourceText };
      }
      if (typeof provider?.readText === 'function') {
        const sourceText = String(await provider.readText(path) || '').replace(/^\uFEFF/, '');
        const parsed = sourceText.trim() ? JSON.parse(sourceText) : null;
        return { exists: true, data: parsed, revision: null, sourceText };
      }
      if (typeof provider?.readJson === 'function') {
        const parsed = await provider.readJson(path);
        return { exists: parsed != null, data: parsed, revision: null, sourceText: parsed ? JSON.stringify(parsed) : '' };
      }
      return { exists: false, data: null, revision: null, sourceText: '' };
    } catch (error) {
      if (_srtIsNotFoundError(error)) {
        return { exists: false, data: null, revision: null, sourceText: '' };
      }
      throw error;
    }
  }

  async function _srtWriteJsonConditional(provider, path, data, loadedSnapshot) {
    const sourceText = JSON.stringify(data, null, 2) + '\n';
    if (typeof provider?.uploadBytesConditional === 'function') {
      const bytes = new TextEncoder().encode(sourceText);
      const expected = loadedSnapshot?.exists ? loadedSnapshot.revision : null;
      const saved = await provider.uploadBytesConditional(path, bytes, expected);
      return { exists: true, data, revision: saved?.revision ?? null, sourceText };
    }
    if (typeof provider?.writeText === 'function') {
      await provider.writeText(path, sourceText);
      return { exists: true, data, revision: null, sourceText };
    }
    if (typeof provider?.writeJson === 'function') {
      await provider.writeJson(path, data);
      return { exists: true, data, revision: null, sourceText };
    }
    throw new Error('書き込み手段がありません');
  }

  function _srtEmptyStore(root) {
    const now = _nowIso();
    return {
      kind: SHEET_CLOUD_STORE_KIND,
      schema_version: 1,
      db_path: _normalizeFolderPath(root),
      created: now,
      modified: now,
      rows: {},
    };
  }

  function _srtNormalizeStore(raw, root) {
    const normalizedRoot = _normalizeFolderPath(root);
    const base = _srtEmptyStore(normalizedRoot);
    const store = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {
      ...base,
      ...store,
      kind: SHEET_CLOUD_STORE_KIND,
      schema_version: Number(store.schema_version || 1) || 1,
      db_path: normalizedRoot,
      rows: {},
    };
    const rawRows = store.rows && typeof store.rows === 'object' && !Array.isArray(store.rows) ? store.rows : {};
    Object.entries(rawRows).forEach(([key, row]) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const rawName = _basename(String(row.file_name || row.path || key || '').trim());
      if (!rawName) return;
      const fileName = /\.md$/i.test(rawName) ? rawName : `${rawName}.md`;
      if (row.deleted) {
        out.rows[fileName] = {
          file_name: fileName,
          deleted: true,
          deletedAt: String(row.deletedAt || row.updated || ''),
          updated: String(row.deletedAt || row.updated || ''),
        };
        return;
      }
      const fm = row.frontmatter && typeof row.frontmatter === 'object' && !Array.isArray(row.frontmatter)
        ? structuredClone(row.frontmatter)
        : {};
      if (!fm.type) fm.type = 'settings-entry';
      if (!fm.properties || typeof fm.properties !== 'object' || Array.isArray(fm.properties)) fm.properties = {};
      const stem = fileName.replace(/\.md$/i, '');
      out.rows[fileName] = {
        file_name: fileName,
        name: String(row.name || stem),
        path: _joinPath(normalizedRoot, fileName),
        frontmatter: fm,
        body: String(row.body || ''),
        updated: String(row.updated || ''),
      };
    });
    return out;
  }

  async function _srtLoadStoreWithLegacyFallback(provider, root, options = {}) {
    const forceFresh = !!options.forceFresh;
    const normalizedRoot = _normalizeFolderPath(root);
    const cache = _srtGetRootCache(provider, normalizedRoot);
    const now = Date.now();
    if (!forceFresh && cache.storeData && (now - cache.cachedAt) < SRT_CACHE_TTL_MS) {
      return { store: cache.storeData, snapshot: cache.storeSnapshot, fromCache: true };
    }
    const storePath = _srtSheetStorePath(normalizedRoot);
    const snap = await _srtReadJsonSnapshot(provider, storePath);
    if (snap.exists && snap.data && typeof snap.data === 'object') {
      if (!forceFresh && cache.storeData && snap.revision != null && snap.revision === cache.storeRevision
          && snap.sourceText === cache.storeSnapshot?.sourceText) {
        cache.cachedAt = now;
        cache.storeSnapshot = snap;
        return { store: cache.storeData, snapshot: snap, fromCache: true };
      }
      const store = _srtNormalizeStore(snap.data, normalizedRoot);
      if (forceFresh) {
        const entries = await _srtDirectoryEntries(provider, normalizedRoot);
        const mdEntries = entries.filter(e => e?.handle?.kind === 'file' && e.name.endsWith('.md') && !e.name.startsWith('_'));
        for (const item of mdEntries) {
          if (store.rows[item.name]) continue;
          const entryPath = _joinPath(normalizedRoot, item.name);
          let parsed;
          try { parsed = await _srtReadFrontmatter(provider, entryPath); } catch { continue; }
          if (!parsed?.frontmatter || typeof parsed.frontmatter !== 'object') continue;
          if (parsed.frontmatter.type && parsed.frontmatter.type !== 'settings-entry') continue;
          const stem = item.name.replace(/\.md$/i, '');
          store.rows[item.name] = {
            file_name: item.name,
            name: stem,
            path: entryPath,
            frontmatter: structuredClone(parsed.frontmatter),
            body: String(parsed.body || ''),
            updated: String(parsed.frontmatter.modified || ''),
          };
        }
      }
      cache.storeData = store;
      cache.storeRevision = snap.revision;
      cache.storeSnapshot = snap;
      cache.staffResult = _srtBuildStaffResultFromStore(store);
      cache.cachedAt = now;
      return { store, snapshot: snap, fromCache: false };
    }
    const store = _srtEmptyStore(normalizedRoot);
    // ストア未作成時のみ、万一フォルダ内に旧 .md 行が残っていれば読み取り合流する（新規 .md は作らない）
    const entries = await _srtDirectoryEntries(provider, normalizedRoot);
    const mdEntries = entries.filter(e => e?.handle?.kind === 'file' && e.name.endsWith('.md') && !e.name.startsWith('_'));
    for (const item of mdEntries) {
      const entryPath = _joinPath(normalizedRoot, item.name);
      let parsed;
      try { parsed = await _srtReadFrontmatter(provider, entryPath); } catch { continue; }
      if (!parsed?.frontmatter || typeof parsed.frontmatter !== 'object') continue;
      if (parsed.frontmatter.type && parsed.frontmatter.type !== 'settings-entry') continue;
      const stem = item.name.replace(/\.md$/i, '');
      store.rows[item.name] = {
        file_name: item.name,
        name: stem,
        path: entryPath,
        frontmatter: structuredClone(parsed.frontmatter),
        body: String(parsed.body || ''),
        updated: String(parsed.frontmatter.modified || ''),
      };
    }
    cache.storeData = store;
    cache.storeRevision = null;
    cache.storeSnapshot = snap;
    cache.staffResult = _srtBuildStaffResultFromStore(store);
    cache.cachedAt = now;
    return { store, snapshot: snap, fromCache: false };
  }

  // ============================================================
  // 設定（正本の置き場所）— /ui-config と同じ localStorage キーを共有する
  // ============================================================

  function _srtGetConfig() {
    const cfg = _safeReadJson(UI_CONFIG_KEY, {});
    const raw = cfg && typeof cfg === 'object' ? cfg[CONFIG_SUBKEY] : null;
    if (!raw || typeof raw !== 'object') return { path: '', updated: '' };
    return { path: String(raw.path || ''), updated: String(raw.updated || '') };
  }

  function _srtSetConfig(path) {
    const cfg = _safeReadJson(UI_CONFIG_KEY, {});
    const base = cfg && typeof cfg === 'object' ? { ...cfg } : {};
    const value = { path: _normalizeFolderPath(path || ''), updated: _nowIso() };
    base[CONFIG_SUBKEY] = value;
    _safeWriteJson(UI_CONFIG_KEY, base);
    return value;
  }

  function _srtRole() {
    const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
    if (state.isOwner) return 'owner';
    if (state.access === 'viewer') return 'viewer';
    return 'editor';
  }

  function _srtRequireOwner() {
    if (_srtRole() !== 'owner') throw new Error('ユーザー管理シートの保存先変更は管理者のみ可能です');
  }

  // ============================================================
  // 正本の場所解決（自己修復・自動発見・無ダイアログ既定作成）
  // ============================================================

  async function _srtDiscoverExistingRootUnder(provider, schema, dir, state) {
    if (state.checked > SRT_DISCOVERY_SCAN_LIMIT) return null;
    const entries = await _srtDirectoryEntries(provider, dir);
    for (const entry of entries) {
      if (entry?.handle?.kind !== 'directory') continue;
      const name = String(entry.name || '');
      if (!name || name.startsWith('.') || name.startsWith('_')) continue;
      const folderPath = dir ? _joinPath(dir, name) : name;
      state.checked += 1;
      if (state.checked > SRT_DISCOVERY_SCAN_LIMIT) return null;
      const note = _srtSheetSchemaPath(folderPath);
      if (await _srtPathExists(provider, note)) {
        let parsed = null;
        try { parsed = await _srtReadFrontmatter(provider, note); } catch { parsed = null; }
        if (parsed && schema.isStaffRegistryFrontmatter(parsed.frontmatter)) return folderPath;
      }
      const nested = await _srtDiscoverExistingRootUnder(provider, schema, folderPath, state);
      if (nested) return nested;
      if (state.checked > SRT_DISCOVERY_SCAN_LIMIT) return null;
    }
    return null;
  }

  async function _srtDiscoverExistingRoot(provider, options = {}) {
    const bucket = _srtGetProviderBucket(provider);
    if (!options.forceFresh && bucket.discoveredRoot && (Date.now() - bucket.discoveredAt) < SRT_CACHE_TTL_MS) {
      return bucket.discoveredRoot;
    }
    const found = await _srtDiscoverExistingRootUnder(provider, _schema(), '', { checked: 0 });
    if (found) {
      bucket.discoveredRoot = found;
      bucket.discoveredAt = Date.now();
    }
    return found;
  }

  async function _srtEnsureOrDiscoverRoot(provider) {
    const configured = _normalizeFolderPath(_srtGetConfig().path || '');
    if (configured) {
      if (await _srtIsDirectory(provider, configured)) {
        await _srtEnsureRegistrySheet(provider, configured);
        return configured;
      }
    }
    const discovered = await _srtDiscoverExistingRoot(provider, { forceFresh: Boolean(configured) });
    if (discovered) {
      _srtInvalidateAllConfigCaches(provider);
      _srtSetConfig(discovered);
      await _srtEnsureRegistrySheet(provider, discovered);
      return discovered;
    }
    if (configured) {
      await _srtEnsureRegistrySheet(provider, configured);
      return configured;
    }
    const defaultRoot = _schema().DEFAULT_SHEET_NAME;
    await _directoryHandle(provider, defaultRoot, true);
    _srtSetConfig(defaultRoot);
    await _srtEnsureRegistrySheet(provider, defaultRoot);
    return defaultRoot;
  }

  // ============================================================
  // シート定義JSON（_meldex_sheet.json）の自己修復
  // ============================================================

  function _srtSameSpec(a, b) {
    const canonical = value => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    try { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); } catch { return a === b; }
  }

  async function _srtEnsureRegistrySheet(provider, root, options = {}) {
    const normalizedRoot = _normalizeFolderPath(root);
    const schemaWrites = _srtGetProviderBucket(provider).schemaWrites;
    const pending = schemaWrites.get(normalizedRoot);
    if (pending) return pending;
    const cache = _srtGetRootCache(provider, normalizedRoot);
    if (!options.forceFresh && cache.rootEnsuredAt && (Date.now() - cache.rootEnsuredAt) < SRT_CACHE_TTL_MS) {
      return;
    }
    const task = (async () => {
      const schema = _schema();
      await _directoryHandle(provider, normalizedRoot, true);
      const note = _srtSheetSchemaPath(normalizedRoot);
      const parsed = await _srtReadFrontmatter(provider, note);
      const frontmatter = { ...(parsed.frontmatter || {}) };
      frontmatter.fileType = 'meldex-sheet-schema';
      frontmatter.type = 'settings-db';
      if (!frontmatter.schema_version) frontmatter.schema_version = 1;
      frontmatter.storage = 'sqlite';
      frontmatter.cloud_storage = 'sheet-store-v1';
      frontmatter[schema.REGISTRY_MARKER_KEY] = schema.REGISTRY_MARKER_VALUE;
      const propTypes = { ...(frontmatter.property_types || {}) };
      Object.entries(schema.REQUIRED_PROPERTY_TYPES).forEach(([name, spec]) => {
        if (!_srtSameSpec(propTypes[name], spec)) propTypes[name] = spec;
      });
      frontmatter.property_types = propTypes;
      const viewConfig = frontmatter.view_config;
      if (!viewConfig || typeof viewConfig !== 'object' || !Array.isArray(viewConfig.savedViews) || !viewConfig.savedViews.length) {
        frontmatter.view_config = { savedViews: [{ name: 'テーブル', viewMode: 'pivot' }], currentViewIdx: 0 };
      }
      if (!parsed.exists || !_srtSameSpec(frontmatter, parsed.frontmatter || {})) {
        await _srtWriteFrontmatter(provider, note, frontmatter, parsed.body || `# ${_basename(normalizedRoot)}\n\n`, parsed);
      }
      cache.rootEnsuredAt = Date.now();
    })();
    // 設定画面の初期化と起動時の登録が、同じシート定義を新規作成しないようにする。
    schemaWrites.set(normalizedRoot, task);
    try {
      await task;
    } finally {
      schemaWrites.delete(normalizedRoot);
    }
  }

  // ============================================================
  // スタッフ行の読み書き（単一シートストア _meldex_sheet.cloud.json 方式）
  // ============================================================

  function _srtPropValue(frontmatter, propName) {
    const raw = (frontmatter?.properties || {})[propName];
    const values = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
    const adopted = values.find(v => v && typeof v === 'object' && (v.status === '採用' || v.status === '掲載済み'));
    const value = adopted !== undefined ? adopted : (values.length ? values[0] : '');
    return String(value && typeof value === 'object' ? (value.value ?? '') : (value ?? ''));
  }

  function _srtRowFromFrontmatter(stem, frontmatter) {
    const schema = _schema();
    const rawUser = _srtPropValue(frontmatter, schema.USER_KEY_PROPERTY).trim();
    const display = _srtPropValue(frontmatter, schema.DISPLAY_NAME_PROPERTY).trim() || stem;
    const meta = frontmatter?.[schema.USER_META_KEY] && typeof frontmatter[schema.USER_META_KEY] === 'object'
      ? frontmatter[schema.USER_META_KEY] : {};
    const types = Array.isArray(schema.USER_TYPES) ? schema.USER_TYPES : ['account', 'virtual'];
    const userType = types.includes(String(meta.type || '')) ? String(meta.type) : (rawUser ? 'account' : 'virtual');
    const workspaceIds = [...new Set((Array.isArray(meta.workspace_ids) ? meta.workspace_ids : []).map(value => String(value || '').trim()).filter(Boolean))];
    return {
      user: rawUser || display,
      user_id: String(meta.id || frontmatter?.id || '').trim(),
      user_type: userType,
      workspace_ids: workspaceIds,
      entry_name: stem,
      display,
      role: _srtPropValue(frontmatter, '権限'),
      work_hours: _srtPropValue(frontmatter, '作業可能時間'),
      break_hours: _srtPropValue(frontmatter, '休憩時間'),
      hourly_rate: _srtPropValue(frontmatter, '標準時間単価'),
      holidays: _srtPropValue(frontmatter, '休日'),
      active_from: _srtPropValue(frontmatter, '参加開始日'),
      active_to: _srtPropValue(frontmatter, '参加終了日'),
      google_url: _srtPropValue(frontmatter, '外部カレンダーURL（Google）'),
      caldav_url: _srtPropValue(frontmatter, '外部カレンダーURL（CalDAV）'),
      sync_enabled: ['true', 'True', '1'].includes(_srtPropValue(frontmatter, '同期有効')),
      note: _srtPropValue(frontmatter, '備考'),
    };
  }

  function _srtLiveRows(store) {
    return Object.values(store?.rows || {})
      .filter(row => row && typeof row === 'object' && !row.deleted)
      .sort((a, b) => String(a.file_name || '').localeCompare(String(b.file_name || ''), 'ja'));
  }

  function _srtBuildStaffResultFromStore(store) {
    const rows = [];
    const duplicates = [];
    const seen = new Map();
    for (const item of _srtLiveRows(store)) {
      const stem = String(item.name || String(item.file_name || '').replace(/\.md$/i, ''));
      const row = _srtRowFromFrontmatter(stem, item.frontmatter);
      const user = String(row.user || '').trim();
      if (!user) continue;
      if (seen.has(user)) duplicates.push({ user, entries: [seen.get(user), stem] });
      else seen.set(user, stem);
      rows.push(row);
    }
    return { staff: rows, duplicates };
  }

  async function _srtLoadStaff(provider, root) {
    const normalizedRoot = _normalizeFolderPath(root);
    const cache = _srtGetRootCache(provider, normalizedRoot);
    if (cache.staffResult && (Date.now() - cache.cachedAt) < SRT_CACHE_TTL_MS) {
      return structuredClone(cache.staffResult);
    }
    const { store } = await _srtLoadStoreWithLegacyFallback(provider, normalizedRoot);
    const result = _srtBuildStaffResultFromStore(store);
    cache.staffResult = result;
    cache.cachedAt = Date.now();
    return structuredClone(result);
  }

  function _srtFindRecordByUser(store, user) {
    const wanted = String(user || '').trim();
    if (!wanted) return null;
    const schema = _schema();
    for (const item of _srtLiveRows(store)) {
      if (_srtPropValue(item.frontmatter, schema.USER_KEY_PROPERTY) === wanted) return item;
    }
    return null;
  }

  function _srtEnsureUniqueUserInStore(store, user, excludeFileName) {
    const identity = String(user || '').trim();
    if (!identity) return;
    const schema = _schema();
    for (const item of _srtLiveRows(store)) {
      if (excludeFileName && item.file_name === excludeFileName) continue;
      if (_srtPropValue(item.frontmatter, schema.USER_KEY_PROPERTY) === identity) {
        const stem = String(item.name || item.file_name.replace(/\.md$/i, ''));
        const error = new Error(`ユーザー「${identity}」は「${stem}」に設定済みです`);
        error.status = 409;
        error.code = 'staff_registry_duplicate_user';
        throw error;
      }
    }
  }

  function _srtFindUnlinkedRecordByDisplay(store, displayName) {
    const wanted = String(displayName || '').trim();
    if (!wanted) return null;
    const schema = _schema();
    for (const item of _srtLiveRows(store)) {
      if (_srtPropValue(item.frontmatter, schema.USER_KEY_PROPERTY)) continue;
      const stem = String(item.name || item.file_name.replace(/\.md$/i, ''));
      if (_srtPropValue(item.frontmatter, schema.DISPLAY_NAME_PROPERTY) === wanted || stem === wanted) return item;
    }
    return null;
  }

  function _srtFindRecordByUserId(store, userId) {
    const wanted = String(userId || '').trim();
    if (!wanted) return null;
    const schema = _schema();
    for (const item of _srtLiveRows(store)) {
      const meta = item.frontmatter?.[schema.USER_META_KEY];
      const identity = String((meta && typeof meta === 'object' ? meta.id : '') || item.frontmatter?.id || '').trim();
      if (identity === wanted) return item;
    }
    return null;
  }

  function _srtCandidate(value) {
    return { value: String(value), status: STAFF_STATUS, note: '', created: _nowIso() };
  }

  function _srtSessionUpsertKey(root, payload) {
    const canonical = Object.keys(payload || {}).sort().reduce((acc, key) => {
      acc[key] = payload[key];
      return acc;
    }, {});
    return `${_normalizeFolderPath(root)}::${JSON.stringify(canonical)}`;
  }

  async function _srtUpsertStaff(provider, root, entry, fillOnly) {
    const normalizedRoot = _normalizeFolderPath(root);
    const rowWrites = _srtGetProviderBucket(provider).rowWrites;
    const previous = rowWrites.get(normalizedRoot);
    // 1つの行ストアを共有するため、同じ画面内では前の保存後に読み直す。
    const ready = previous ? previous.catch(() => {}) : Promise.resolve();
    const task = ready.then(() => _srtWriteStaffRow(provider, normalizedRoot, entry, fillOnly));
    rowWrites.set(normalizedRoot, task);
    try {
      return await task;
    } finally {
      if (rowWrites.get(normalizedRoot) === task) rowWrites.delete(normalizedRoot);
    }
  }

  async function _srtWriteStaffRow(provider, normalizedRoot, entry, fillOnly) {
    const schema = _schema();
    const payload = entry || {};
    const user = String(payload.user || '').trim();
    const rawDisplay = String(payload.display || user).trim();
    const requestedUserId = String(payload.user_id || '').trim();
    const requestedUserType = String(payload.user_type || '').trim();
    const userTypes = Array.isArray(schema.USER_TYPES) ? schema.USER_TYPES : ['account', 'virtual'];
    if (requestedUserType && !userTypes.includes(requestedUserType)) {
      const error = new Error('ユーザー種別が不正です');
      error.status = 400;
      throw error;
    }
    if (!user && !rawDisplay) {
      const error = new Error('ユーザー名または表示名のいずれかは必須です');
      error.status = 400;
      throw error;
    }

    const bucket = _srtGetProviderBucket(provider);
    const sessionKey = fillOnly ? _srtSessionUpsertKey(normalizedRoot, payload) : '';
    if (fillOnly && sessionKey && bucket.sessionUpserts.has(sessionKey)) {
      return structuredClone(bucket.sessionUpserts.get(sessionKey));
    }

    await _srtEnsureRegistrySheet(provider, normalizedRoot, { forceFresh: !fillOnly });

    // fillOnly はキャッシュがあれば通信0回で判定し、明示更新（!fillOnly）は最新スナップショットを読む
    const { store: loadedStore, snapshot: loadedSnapshot } = await _srtLoadStoreWithLegacyFallback(
      provider,
      normalizedRoot,
      { forceFresh: !fillOnly }
    );
    const store = structuredClone(loadedStore);

    let existingRecord = _srtFindRecordByUserId(store, requestedUserId);
    const prospectiveType = requestedUserType || (user ? 'account' : 'virtual');
    if (existingRecord && requestedUserType) {
      const existingRow = _srtRowFromFrontmatter(existingRecord.name, existingRecord.frontmatter);
      if (existingRow.user_type !== requestedUserType) {
        const error = new Error('既存ユーザーの種別は変更できません');
        error.status = 409;
        throw error;
      }
    }
    const lookupUser = user || (prospectiveType === 'virtual' ? rawDisplay : '');
    if (!existingRecord && lookupUser) {
      existingRecord = _srtFindRecordByUser(store, lookupUser);
      if (existingRecord && requestedUserType) {
        const existingRow = _srtRowFromFrontmatter(existingRecord.name, existingRecord.frontmatter);
        if (existingRow.user_type !== requestedUserType) {
          const error = new Error(`同じ名前の${existingRow.user_type === 'account' ? 'アカウント' : '仮ユーザー'}が既にあります`);
          error.status = 409;
          throw error;
        }
      }
      try {
        _srtEnsureUniqueUserInStore(store, lookupUser, existingRecord?.file_name || '');
      } catch (error) {
        if (!fillOnly || !existingRecord || error.code !== 'staff_registry_duplicate_user') throw error;
        const dupRow = { ..._srtRowFromFrontmatter(existingRecord.name, existingRecord.frontmatter), path: existingRecord.path };
        if (sessionKey) bucket.sessionUpserts.set(sessionKey, structuredClone(dupRow));
        return dupRow;
      }
    }
    if (!existingRecord && prospectiveType === 'virtual') {
      existingRecord = _srtFindUnlinkedRecordByDisplay(store, rawDisplay);
    }

    const displayName = rawDisplay || user;
    let currentFrontmatter = {};
    let currentBody = '';
    let fileName = '';
    if (existingRecord) {
      fileName = existingRecord.file_name;
      currentFrontmatter = structuredClone(existingRecord.frontmatter || {});
      currentBody = String(existingRecord.body || '');
    } else {
      const safeName = _srtSafeName(displayName);
      fileName = `${safeName}.md`;
      let suffix = 2;
      while (store.rows[fileName] && !store.rows[fileName].deleted) {
        fileName = `${safeName}_${suffix}.md`;
        suffix += 1;
      }
    }

    const frontmatter = structuredClone(currentFrontmatter);
    if (!frontmatter.type) frontmatter.type = 'settings-entry';
    if (!frontmatter.id) frontmatter.id = 'ent_' + _srtRandomHex(10);
    frontmatter.category = _basename(normalizedRoot);
    const currentMeta = frontmatter[schema.USER_META_KEY] && typeof frontmatter[schema.USER_META_KEY] === 'object'
      ? frontmatter[schema.USER_META_KEY] : {};
    const currentType = String(currentMeta.type || '');
    const userType = requestedUserType || (userTypes.includes(currentType) ? currentType : (user ? 'account' : 'virtual'));
    const workspaceIds = 'workspace_ids' in payload
      ? [...new Set((Array.isArray(payload.workspace_ids) ? payload.workspace_ids : []).map(value => String(value || '').trim()).filter(Boolean))]
      : [...new Set((Array.isArray(currentMeta.workspace_ids) ? currentMeta.workspace_ids : []).map(value => String(value || '').trim()).filter(Boolean))];
    frontmatter[schema.USER_META_KEY] = {
      schema_version: Number(schema.USER_META_SCHEMA_VERSION || 1),
      id: requestedUserId || String(currentMeta.id || '').trim() || (existingRecord ? String(frontmatter.id || '').trim() : '') || ('usr_' + _srtRandomHex(12)),
      type: userType,
      workspace_ids: workspaceIds,
    };
    const properties = frontmatter.properties && typeof frontmatter.properties === 'object' ? { ...frontmatter.properties } : {};

    const setIfAllowed = (propName, value) => {
      if (value == null || value === '') return;
      if (fillOnly && _srtPropValue({ properties }, propName)) return;
      properties[propName] = [_srtCandidate(value)];
    };
    setIfAllowed(schema.USER_KEY_PROPERTY, user || (userType === 'virtual' ? displayName : ''));
    setIfAllowed(schema.DISPLAY_NAME_PROPERTY, payload.display || displayName);
    setIfAllowed('権限', payload.role);
    setIfAllowed('作業可能時間', payload.work_hours);
    setIfAllowed('休憩時間', payload.break_hours);
    setIfAllowed('標準時間単価', payload.hourly_rate);
    setIfAllowed('休日', payload.holidays);
    setIfAllowed('参加開始日', payload.active_from);
    setIfAllowed('参加終了日', payload.active_to);
    setIfAllowed('外部カレンダーURL（Google）', payload.google_url);
    setIfAllowed('外部カレンダーURL（CalDAV）', payload.caldav_url);
    if ('sync_enabled' in payload) setIfAllowed('同期有効', payload.sync_enabled ? 'true' : '');
    setIfAllowed('備考', payload.note);

    frontmatter.properties = properties;
    const stem = fileName.replace(/\.md$/i, '');
    const logicalPath = _joinPath(normalizedRoot, fileName);

    if (!existingRecord || !_srtSameSpec(frontmatter, currentFrontmatter)) {
      const now = _nowIso();
      frontmatter.modified = now;
      store.modified = now;
      store.rows[fileName] = {
        file_name: fileName,
        name: stem,
        path: logicalPath,
        frontmatter,
        body: currentBody,
        updated: now,
      };
      try {
        const savedSnap = await _srtWriteJsonConditional(provider, _srtSheetStorePath(normalizedRoot), store, loadedSnapshot);
        const cache = _srtGetRootCache(provider, normalizedRoot);
        cache.storeData = store;
        cache.storeRevision = savedSnap.revision;
        cache.storeSnapshot = savedSnap;
        cache.staffResult = _srtBuildStaffResultFromStore(store);
        cache.cachedAt = Date.now();
      } catch (error) {
        _srtInvalidateRootCache(provider, normalizedRoot);
        throw error;
      }
    }

    const row = _srtRowFromFrontmatter(stem, frontmatter);
    row.path = logicalPath;
    if (sessionKey) {
      bucket.sessionUpserts.set(sessionKey, structuredClone(row));
    }
    return row;
  }

  // ============================================================
  // ルート本体
  // ============================================================

  async function _srtSetConfigRoute(body) {
    _srtRequireOwner();
    const path = String(body?.path || '').trim();
    if (!path) {
      const error = new Error('パスは必須です');
      error.status = 400;
      throw error;
    }
    const provider = await _requirePwaProvider('readwrite');
    const normalized = _normalizeFolderPath(path);
    if (await _srtIsDirectory(provider, normalized)) {
      for (const candidateName of [SHEET_SCHEMA_FILE, '_meldex_calendar.json', '_meldex_folder.json']) {
        const candidate = _joinPath(normalized, candidateName);
        if (await _srtPathExists(provider, candidate)) {
          const parsed = await _srtReadFrontmatter(provider, candidate);
          if (parsed.frontmatter?.type && parsed.frontmatter.type !== 'folder' && !_schema().isStaffRegistryFrontmatter(parsed.frontmatter)) {
            const error = new Error('指定先は別の種類のシートです。空の新規フォルダかユーザー管理シートを指定してください');
            error.status = 409;
            throw error;
          }
        }
      }
    }
    _srtInvalidateAllConfigCaches(provider);
    const config = _srtSetConfig(normalized);
    await _srtEnsureRegistrySheet(provider, normalized);
    return { ok: true, ...config };
  }

  async function _srtEnsureRoute() {
    const provider = await _requirePwaProvider('readwrite');
    const root = await _srtEnsureOrDiscoverRoot(provider);
    const result = await _srtLoadStaff(provider, root);
    return { ok: true, ..._srtGetConfig(), ...result };
  }

  async function _srtListRoute() {
    const configured = _normalizeFolderPath(_srtGetConfig().path || '');
    if (!configured) return { ok: true, ..._srtGetConfig(), staff: [], duplicates: [] };
    let provider = await _requirePwaProvider('read');
    const cache = _srtGetRootCache(provider, configured);
    if (cache.staffResult && (Date.now() - cache.cachedAt) < SRT_CACHE_TTL_MS) {
      return { ok: true, ..._srtGetConfig(), ...structuredClone(cache.staffResult) };
    }
    if (!await _srtIsDirectory(provider, configured)) {
      return { ok: true, ..._srtGetConfig(), staff: [], duplicates: [] };
    }
    try {
      const writableProvider = await _requirePwaProvider('readwrite');
      await _srtEnsureRegistrySheet(writableProvider, configured);
      provider = writableProvider;
    } catch (error) {
      if (!_srtIsWriteAccessError(error)) throw error;
    }
    const result = await _srtLoadStaff(provider, configured);
    return { ok: true, ..._srtGetConfig(), ...result };
  }

  async function _srtUpsertRoute(body) {
    const payload = { ...(body || {}) };
    const fillOnly = !!payload.fill_only;
    delete payload.fill_only;
    const configured = _normalizeFolderPath(_srtGetConfig().path || '');
    if (fillOnly && configured) {
      const readProvider = await _requirePwaProvider('read').catch(() => null);
      if (readProvider) {
        const bucket = _srtGetProviderBucket(readProvider);
        const sessionKey = _srtSessionUpsertKey(configured, payload);
        if (bucket.sessionUpserts.has(sessionKey)) {
          return { ok: true, staff: structuredClone(bucket.sessionUpserts.get(sessionKey)) };
        }
      }
    }
    const provider = await _requirePwaProvider('readwrite');
    const root = await _srtEnsureOrDiscoverRoot(provider);
    const row = await _srtUpsertStaff(provider, root, payload, fillOnly);
    return { ok: true, staff: row };
  }

  window.MeldexStaffRegistryCloudTwin = Object.freeze({
    createBoundStaffResolver(provider, requestIdentity) {
      if (!provider) throw new Error('Cloudユーザーデータを利用できません');
      const identity = Object.freeze({
        actor: String(requestIdentity?.actor || ''),
        role: String(requestIdentity?.role || ''),
        workspaceId: String(requestIdentity?.workspaceId || ''),
      });
      const configuredPath = _normalizeFolderPath(_srtGetConfig().path || '');
      return Object.freeze({
        identity,
        async resolve() {
          if (!configuredPath) {
            return { identity, staff: [], duplicates: [] };
          }
          const cache = _srtGetRootCache(provider, configuredPath);
          if (cache.staffResult && (Date.now() - cache.cachedAt) < SRT_CACHE_TTL_MS) {
            const cloned = structuredClone(cache.staffResult);
            return { identity, staff: cloned.staff || [], duplicates: cloned.duplicates || [] };
          }
          if (!await _srtIsDirectory(provider, configuredPath)) {
            return { identity, staff: [], duplicates: [] };
          }
          const result = await _srtLoadStaff(provider, configuredPath);
          return { identity, staff: structuredClone(result.staff || []), duplicates: structuredClone(result.duplicates || []) };
        },
      });
    },
    invalidateCache(provider, root) {
      _srtInvalidateRootCache(provider, root ?? null);
    },
  });

  handlers.push(async function _staffRegistryCloudHandler({ method, body, pathname }) {
    if (!/^\/staff-registry(\/|$)/.test(pathname)) return NOT_HANDLED;
    if (pathname === '/staff-registry/config' && method === 'GET') {
      return { ok: true, ..._srtGetConfig() };
    }
    if (pathname === '/staff-registry/config' && method === 'PUT') {
      return _srtSetConfigRoute(body || {});
    }
    if (pathname === '/staff-registry/ensure' && method === 'POST') {
      return _srtEnsureRoute();
    }
    if (pathname === '/staff-registry/list' && method === 'GET') {
      return _srtListRoute();
    }
    if (pathname === '/staff-registry/upsert' && method === 'POST') {
      return _srtUpsertRoute(body || {});
    }
    return NOT_HANDLED;
  });
})();
