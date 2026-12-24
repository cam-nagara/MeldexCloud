/* gb-data-access-dropbox-fileops-versions.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される継続ファイル。IIFEは開かない・閉じない)。
 * 版クラスタ(ファイル版の自動作成・一覧・復元・論理削除/復元)。共有編集履歴は直前の
 * gb-data-access-dropbox-fileops-edit-history.js、フォルダ版は直後の gb-data-access-dropbox-fileops-folder-versions.js。
 * 版履歴は共通ストレージ層（種別 versions）へ保存し、`_meldex/versions/files` / `_meldex/versions/folders` は
 * 移行時の読取・照合・検証済み削除にのみ使用する。
 *
 * 版の定数（旧パス・フォルダ版の除外）はフォルダ版の folder-versions.js とも共有する。
 */

const LEGACY_VERSION_FILE_DIR = '_meldex/versions/files';
const LEGACY_VERSION_FOLDER_DIR = '_meldex/versions/folders';
const FOLDER_VERSION_EXCLUDE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg',
  '.mp4', '.avi', '.mov', '.wmv', '.mkv', '.webm',
  '.mp3', '.wav', '.ogg', '.flac', '.aac',
  '.zip', '.rar', '.7z', '.tar', '.gz',
  '.exe', '.dll', '.so', '.dylib', '.psd', '.ai', '.sketch',
]);
const FOLDER_VERSION_EXCLUDE_PREFIXES = ['_meldex/', '_events/', '_trash/', 'node_modules/'];

function _versionTimestamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${y}${m}${day}T${hh}${mm}${ss}_${ms}_${_randomId('v').replace(/[^a-z0-9]/gi, '').slice(-6)}`;
}

function _fileVersionDir(path) {
  const normalized = _normalizeFolderPath(path);
  return _joinPath(LEGACY_VERSION_FILE_DIR, _fnvFileId(normalized));
}

function _folderVersionDir(path) {
  const normalized = _normalizeFolderPath(path);
  return _joinPath(LEGACY_VERSION_FOLDER_DIR, _fnvFileId(normalized || '.'));
}

async function _fileEtag(provider, path, entry, writeMeta) {
  const meta = writeMeta?.meta || writeMeta || {};
  const metaToken = meta.rev || meta.revision || meta.content_hash || meta.etag || '';
  if (metaToken) return String(metaToken);
  if (window.MeldexRuntimeAdapter?.isBrowserMode?.() && typeof provider.getMetadata === 'function') {
    const browserMeta = await provider.getMetadata(path);
    return String(browserMeta?.revision || '');
  }
  const stat = typeof provider.statPath === 'function' ? await provider.statPath(path).catch(() => null) : null;
  const statMeta = stat?.meta || {};
  const statToken = statMeta.rev || statMeta.revision || statMeta.content_hash || statMeta.etag || '';
  if (statToken) return String(statToken);
  const handle = entry?.handle || (await _resolveEntryHandle(provider, path))?.handle;
  const stats = handle ? await _fileStats(handle).catch(() => null) : null;
  return stats ? `${Number(stats.modifiedMs || 0)}:${Number(stats.size || 0)}` : '';
}

function _throwEtagConflict(path, expected, current) {
  const error = new Error('他のタブまたは別プロセスで更新されたため保存を中止しました');
  error.status = 409;
  error.code = 'etag_conflict';
  error.detail = {
    code: 'etag_conflict',
    path: _normalizeFolderPath(path),
    expected_etag: String(expected || ''),
    current_etag: String(current || ''),
  };
  throw error;
}

async function _relocateVersionHistory(provider, oldPath, newPath, isFolder, { providerId = '' } = {}) {
  const normalizedOld = _normalizeFolderPath(oldPath);
  const normalizedNew = _normalizeFolderPath(newPath);
  if (!normalizedOld || normalizedOld === normalizedNew) return false;
  await _awaitPendingEditFinalizations({ provider, moves: [{ oldPath: normalizedOld, newPath: normalizedNew, isFolder }] });
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalizedOld);
  const scope = await adapter.describe?.();
  const accountId = window.MeldexRuntimeAdapter?.isBrowserMode?.() ? ''
    : String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
  const scopeKey = _relocationVersionScopeKey(scope, accountId);
  const projected = await _relocationVersionCandidates(adapter, kind, scopeKey, accountId,
    current => current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/')));
  const records = projected || await adapter.listDocuments(kind);
  const legacyIdentityChecks = new Map();
  let moved = 0;
  for (const record of records) {
    const payload = record?.payload || {};
    const current = _normalizeFolderPath(payload.original_relative_path || '');
    const matches = current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/'));
    if (!matches) continue;
    if (!isFolder && !await _canRelocateFileVersion(provider, payload, normalizedOld, providerId, legacyIdentityChecks)) continue;
    const suffix = current === normalizedOld ? '' : current.slice(normalizedOld.length);
    const nextPath = normalizedNew + suffix;
    _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
    const saved = await adapter.save(
      kind,
      record.documentId,
      { ...payload, original_relative_path: nextPath },
      { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
    );
    if (scopeKey && saved?.revision) {
      _rememberRelocationPath(scopeKey + '\0' + record.documentId, String(saved.revision), nextPath);
    }
    moved += 1;
  }
  return moved > 0;
}

async function _relocateMovedVersionHistory(provider, moves) {
  if (!moves.length) return;
  await _awaitPendingEditFinalizations({ provider, moves: moves.map(({ mapping }) => mapping) });
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const auth = window.MeldexDropboxAuth;
  const currentAccountId = async () => (await auth?.getCurrentAccount?.(false))?.account_id || '';
  const accountId = window.MeldexRuntimeAdapter?.isBrowserMode?.() ? '' : await currentAccountId();
  const groups = new Map();
  for (const { mapping, warnings, value } of moves) {
    await _runPostMutationStep(warnings, 'version-history', async () => {
      const adapter = await _managementAdapterForProvider(provider, kind, mapping.oldPath);
      const scope = await adapter.describe?.();
      if (scope?.environment?.startsWith('dropbox') && !accountId) {
        throw new Error('版履歴のDropboxアカウントを確認できません');
      }
      const key = scope?.boundary && scope.management_root && scope.namespace_kind
        ? JSON.stringify([scope.environment, scope.boundary, scope.management_root, scope.namespace_kind])
        : adapter;
      if (!groups.has(key)) groups.set(key, { adapter, moves: [] });
      groups.get(key).moves.push({ mapping, warnings, value });
    });
  }
  for (const { adapter, moves: group } of groups.values()) {
    const groupWarnings = [];
    await _runPostMutationStep(groupWarnings, 'version-history', async () => {
      if (accountId && await currentAccountId() !== accountId) {
        throw new Error('版履歴の確認中にDropboxアカウントが変わりました');
      }
      const scope = await adapter.describe?.();
      const scopeKey = _relocationVersionScopeKey(scope, accountId);
      const records = await _relocationVersionCandidates(adapter, kind, scopeKey, accountId,
        current => group.some(({ mapping }) => current === mapping.oldPath
          || (mapping.isFolder && current.startsWith(mapping.oldPath + '/'))));
      const legacyIdentityChecks = new Map();
      for (const record of records || await adapter.listDocuments(kind)) {
        const payload = record?.payload || {};
        const current = _normalizeFolderPath(payload.original_relative_path || '');
        let next = current;
        const affected = [];
        for (const { mapping, warnings, value } of group) {
          const { oldPath, newPath, isFolder } = mapping;
          if (next !== oldPath && !(isFolder && next.startsWith(oldPath + '/'))) continue;
          if (!isFolder && !await _canRelocateFileVersion(provider, payload, oldPath, value?.provider_id, legacyIdentityChecks)) continue;
          next = newPath + next.slice(oldPath.length);
          affected.push(warnings);
        }
        if (next === current) continue;
        _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
        const saveWarnings = [];
        await _runPostMutationStep(saveWarnings, 'version-history', async () => {
          const saved = await adapter.save(
            kind, record.documentId, { ...payload, original_relative_path: next },
            { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
          );
          if (scopeKey && saved?.revision) {
            _rememberRelocationPath(scopeKey + '\0' + record.documentId, String(saved.revision), next);
          }
        });
        for (const warnings of affected) warnings.push(...saveWarnings);
      }
    });
    for (const { warnings } of group) warnings.push(...groupWarnings);
  }
}

async function _canRelocateFileVersion(provider, payload, oldPath, providerId, checks) {
  if (!providerId) return true;
  if (payload.target_provider_id) return payload.target_provider_id === providerId;
  // 識別番号を持たない古い版は場所だけで結び付いている。その場所を別のファイルが使い直していたら引き継がない。
  const key = JSON.stringify([oldPath, providerId]);
  if (!checks.has(key)) checks.set(key, _legacyVersionPathIsReused(provider, oldPath, providerId));
  return !(await checks.get(key));
}

const _relocationPathProjection = new Map();
const _relocationProjectionLoads = new Map();
const _relocationHeaderSnapshots = new Map();
const _relocationHeaderFlights = new Map();
window.addEventListener?.('meldex:dropbox-auth-session-changed', () => {
  _relocationPathProjection.clear();
  _relocationProjectionLoads.clear();
  _relocationHeaderSnapshots.clear();
  _relocationHeaderFlights.clear();
});

function _relocationVersionScopeKey(scope, accountId) {
  const parts = [accountId, scope?.environment, scope?.boundary, scope?.management_root, scope?.namespace_kind];
  return parts.every(Boolean) ? JSON.stringify(parts) : '';
}

function _rememberRelocationPath(key, revision, path) {
  _relocationPathProjection.set(key, { revision, path });
  if (_relocationPathProjection.size > 100000) {
    _relocationPathProjection.delete(_relocationPathProjection.keys().next().value);
  }
}

async function _loadRelocationPaths(scopeKey, accountId) {
  const storage = window.MeldexSystemStorageDropbox;
  if (!storage?.readVersionPathProjection) return;
  let load = _relocationProjectionLoads.get(scopeKey);
  if (!load) {
    load = (async () => {
      const entries = await storage.readVersionPathProjection(scopeKey, accountId);
      for (const [id, revision, path] of entries || []) {
        const key = scopeKey + '\0' + id;
        if (!_relocationPathProjection.has(key)) _rememberRelocationPath(key, revision, path);
      }
    })().catch(() => {});
    if (_relocationProjectionLoads.size >= 8) {
      _relocationProjectionLoads.delete(_relocationProjectionLoads.keys().next().value);
    }
    _relocationProjectionLoads.set(scopeKey, load);
  }
  await load;
}

async function _readDropboxVersionHeadersIncremental(adapter, kind, scopeKey, accountId) {
  const auth = window.MeldexDropboxAuth;
  const contract = window.MeldexSystemStorage;
  if (typeof adapter?._folderFor !== 'function' || typeof auth?.apiRpc !== 'function' || !contract?.sanitizeDocumentId) {
    return null;
  }
  if (scopeKey && _relocationHeaderFlights.has(scopeKey)) {
    return _relocationHeaderFlights.get(scopeKey);
  }
  const run = (async () => {
    const folder = adapter._folderFor(kind);
    const namespaceKind = adapter.namespaceKind || 'home';
    const applyEntries = (entriesMap, rawEntries) => {
      for (const entry of rawEntries || []) {
        if (!/\.json$/i.test(entry?.name || '')) continue;
        const documentId = String(entry.name).slice(0, -5);
        try { contract.sanitizeDocumentId(documentId); } catch { continue; }
        if (entry['.tag'] === 'deleted') {
          entriesMap.delete(documentId);
        } else if (entry['.tag'] === 'file') {
          entriesMap.set(documentId, {
            documentId,
            revision: String(entry.rev || ''),
            size: Number(entry.size || 0),
            modified: String(entry.server_modified || entry.client_modified || ''),
          });
        }
      }
    };
    const rpcOpts = { namespaceKind, skipMissingGuard: true, ...(accountId ? { expectedAccountId: accountId } : {}) };
    const existing = _relocationHeaderSnapshots.get(scopeKey);
    if (existing?.cursor && existing.entriesMap instanceof Map) {
      try {
        const nextMap = new Map(existing.entriesMap);
        let payload = await auth.apiRpc('files/list_folder/continue', { cursor: existing.cursor }, rpcOpts);
        applyEntries(nextMap, payload?.entries);
        const seen = new Set([existing.cursor]);
        while (payload?.has_more) {
          if (!payload.cursor || seen.has(payload.cursor)) throw new Error('broken_cursor');
          seen.add(payload.cursor);
          payload = await auth.apiRpc('files/list_folder/continue', { cursor: payload.cursor }, rpcOpts);
          applyEntries(nextMap, payload?.entries);
        }
        if (payload?.cursor) {
          _relocationHeaderSnapshots.set(scopeKey, { cursor: String(payload.cursor), entriesMap: nextMap });
        }
        return [...nextMap.values()];
      } catch (err) {
        _relocationHeaderSnapshots.delete(scopeKey);
        const msg = String(err?.message || '');
        if (Number(err?.httpStatus || err?.status) !== 409 && msg !== 'broken_cursor') throw err;
      }
    }
    const freshMap = new Map();
    let payload;
    try {
      payload = await auth.apiRpc('files/list_folder', {
        path: folder, recursive: false, limit: 2000, include_deleted: true,
      }, rpcOpts);
    } catch (err) {
      if (Number(err?.httpStatus || err?.status) === 409 && /^(?:path(?:_lookup)?\/)?not_found(?:\/|$)/i.test(String(err?.message || ''))) {
        return [];
      }
      throw err;
    }
    applyEntries(freshMap, payload?.entries);
    const seen = new Set();
    while (payload?.has_more) {
      if (!payload.cursor || seen.has(payload.cursor)) return null;
      seen.add(payload.cursor);
      payload = await auth.apiRpc('files/list_folder/continue', { cursor: payload.cursor }, rpcOpts);
      applyEntries(freshMap, payload?.entries);
    }
    if (payload?.cursor) {
      if (_relocationHeaderSnapshots.size >= 8) {
        _relocationHeaderSnapshots.delete(_relocationHeaderSnapshots.keys().next().value);
      }
      _relocationHeaderSnapshots.set(scopeKey, { cursor: String(payload.cursor), entriesMap: freshMap });
    }
    return [...freshMap.values()];
  })();
  if (scopeKey) {
    _relocationHeaderFlights.set(scopeKey, run);
    return run.finally(() => {
      if (_relocationHeaderFlights.get(scopeKey) === run) _relocationHeaderFlights.delete(scopeKey);
    });
  }
  return run;
}

async function _relocationVersionCandidates(adapter, kind, scopeKey, accountId, matches) {
  // Enumerate only headers. A warm projection lets us skip unchanged,
  // unrelated bodies; unknown or revision-changed headers are hydrated once
  // to establish the path projection. Never use document-ID prefixes: IDs are
  // intentionally stable across moves and retain their original path hash.
  if (!scopeKey || typeof adapter.listDocumentHeaders !== 'function' || typeof adapter.load !== 'function') return null;
  let headers = await _readDropboxVersionHeadersIncremental(adapter, kind, scopeKey, accountId);
  if (!headers) {
    headers = [];
    let cursor = '';
    const cursors = new Set();
    do {
      // 移動のたびに読むので、1回で多く読む（200件ずつだと3,000件で約20回の通信になり移動が遅かった、2026-12-03）
      const page = await adapter.listDocumentHeaders(kind, cursor ? { cursor, limit: 2000 } : { limit: 2000 });
      if (!page || !Array.isArray(page.entries) || (!page.complete && !page.cursor)) return null;
      headers.push(...page.entries);
      if (page.complete) break;
      const nextCursor = String(page.cursor);
      if (cursors.has(nextCursor)) return null;
      cursors.add(nextCursor);
      cursor = nextCursor;
    } while (true);
  }
  await _loadRelocationPaths(scopeKey, accountId);
  const prefix = scopeKey + '\0';
  let projectionChanged = false;
  const rows = [];
  for (let offset = 0; offset < headers.length; offset += 4) {
    const batch = await Promise.all(headers.slice(offset, offset + 4).map(async ({ documentId, revision }) => {
      const key = prefix + documentId;
      const previous = _relocationPathProjection.get(key);
      if (revision && previous?.revision === revision && !matches(previous.path)) return null;
      const row = await adapter.load(kind, documentId, { fresh: true, expectedAccountId: accountId });
      if (!row) {
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
        return null;
      }
      const path = _normalizeFolderPath(row.payload?.original_relative_path || '');
      if (matches(path)) {
        // This version can now be changed using CAS. Do not publish its old
        // path in the index that another tab might read during that write.
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
        return row;
      }
      if (revision && row.revision === revision) {
        _rememberRelocationPath(key, revision, path);
        projectionChanged = true;
      } else {
        projectionChanged = _relocationPathProjection.delete(key) || projectionChanged;
      }
      return null;
    }));
    rows.push(...batch.filter(Boolean));
  }
  const storage = window.MeldexSystemStorageDropbox;
  if (storage?.writeVersionPathProjection) {
    const ids = new Set(headers.map(header => header.documentId));
    const saved = [];
    for (const [key, value] of _relocationPathProjection) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      if (ids.has(id)) saved.push([id, value.revision, value.path]);
      else {
        _relocationPathProjection.delete(key);
        projectionChanged = true;
      }
    }
    if (projectionChanged) {
      await storage.writeVersionPathProjection(scopeKey, accountId, saved).catch(() => {});
    }
  }
  return rows;
}

function _fileVersionName(path, options) {
  const split = _splitNameAndExt(_basename(path));
  const label = _safeNamePart(options?.label || '', '').replace(/^_+|_+$/g, '');
  const prefix = options?.auto ? 'auto_' : '';
  return `${_safeNamePart(split.stem, 'file')}_${prefix}${_versionTimestamp()}${label ? '_' + label : ''}${split.ext || '.txt'}`;
}

function _fileVersionInfoFromName(name) {
  const stem = _splitNameAndExt(name).stem;
  const match = /(?:^|_)(auto_)?(\d{8})T(\d{6})_(\d{3})_[A-Za-z0-9]+(?:_(.*))?$/.exec(stem);
  if (!match) return { auto: false, label: '', created: '' };
  const date = match[2];
  const time = match[3];
  return {
    auto: !!match[1],
    label: match[5] || '',
    created: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.${match[4]}`,
  };
}

function _versionLabelFromName(path, name) {
  return _fileVersionInfoFromName(name).label || '';
}

function _versionCreatedFromName(name) {
  return _fileVersionInfoFromName(name).created || '';
}

async function _listEntriesSafe(provider, dir) {
  try {
    return await _listDirectoryEntries(provider, dir);
  } catch {
    return [];
  }
}

async function _fileVersionSubject(provider, path) {
  if (typeof provider.readBytesIdentityFresh !== 'function' || typeof provider.statPathFresh !== 'function') return null;
  const stat = await provider.statPathFresh(path, { skipMissingGuard: true });
  if (stat?.kind !== 'file') return '';
  return String(stat.meta?.id || '');
}

// A moved Cloud file may still be addressed by an old path while its version
// records are being reconciled. Resolve that path only through the durable
// provider-ID alias, and keep the caller's path for display/error messages.
async function _resolveCloudVersionTarget(provider, path, expectedKind = 'file') {
  const normalized = _normalizeFolderPath(path);
  if (typeof provider?.statPathFresh !== 'function') return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const direct = await provider.statPathFresh(normalized, { skipMissingGuard: true });
  if (direct?.kind === expectedKind) return { requestedPath: normalized, effectivePath: normalized,
    providerId: String(direct.meta?.id || direct.meta?.provider_id || '') };
  if (direct) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const alias = await window.MeldexCloudPathAlias?.resolve?.(provider, normalized) || '';
  if (!alias) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  const moved = await provider.statPathFresh(alias, { skipMissingGuard: true });
  if (!moved || moved.kind !== expectedKind) return { requestedPath: normalized, effectivePath: normalized, providerId: '' };
  return { requestedPath: normalized, effectivePath: _normalizeFolderPath(alias),
    providerId: String(moved.meta?.id || moved.meta?.provider_id || '') };
}

function _extractFileVersionStableDocId(path, content) {
  if (typeof content !== 'string' || !content) return '';
  const identity = typeof window !== 'undefined' ? window.MeldexDocumentIdentity : null;
  if (!identity || typeof identity.formatForPath !== 'function' || typeof identity.readDocumentId !== 'function') return '';
  try {
    const format = identity.formatForPath(path, content);
    return format ? String(identity.readDocumentId(content, format) || '').trim() : '';
  } catch {
    return '';
  }
}

async function _readTargetStableDocIdIfNeeded(provider, path, entries, hintContent) {
  if (typeof hintContent === 'string') return _extractFileVersionStableDocId(path, hintContent);
  const hasStableDocRecords = Array.isArray(entries) && entries.some(row => {
    const p = row?.payload;
    return p && (p.object_type === 'text-file' || p.object_type === 'edit-record') && p.stable_document_id;
  });
  if (!hasStableDocRecords || typeof _isTextLikePath !== 'function' || !_isTextLikePath(path)) return '';
  if (typeof provider?.readText !== 'function') return '';
  try {
    const text = await provider.readText(path);
    return _extractFileVersionStableDocId(path, text);
  } catch {
    return '';
  }
}

function _matchesFileVersionSubject(payload, path, providerId, stableDocId = '') {
  if (payload?.object_type !== 'text-file') return false;
  const recProviderId = String(payload.target_provider_id || '').trim();
  const recStableId = String(payload.stable_document_id || '').trim();
  const targetPid = String(providerId || '').trim();
  const targetSid = String(stableDocId || '').trim();
  if (targetPid && recProviderId === targetPid) return true;
  if (targetSid && recStableId === targetSid) return true;
  if (recProviderId && targetPid && recProviderId !== targetPid) return false;
  if (recStableId && targetSid && recStableId !== targetSid) return false;
  if (!recProviderId && !recStableId) {
    return _normalizeFolderPath(payload.original_relative_path || '') === _normalizeFolderPath(path);
  }
  return !targetPid && !targetSid
    && _normalizeFolderPath(payload.original_relative_path || '') === _normalizeFolderPath(path);
}

// While a moved file's history relocation waits for the recovery worker, its
// path-only records still name a previous location. Accept those paths only
// for moves of the same provider identity that this tab knows are pending;
// nothing is read when no move is pending for the file.
async function _pendingMoveVersionPaths(provider, path, providerId) {
  const journal = window.MeldexCloudCopyOperationJournal;
  if (!providerId || typeof journal?.pendingDeferredMovePaths !== 'function') return new Set();
  let candidates = [];
  try { candidates = await journal.pendingDeferredMovePaths(provider, providerId, path); }
  catch (_) { return new Set(); }
  const accepted = new Set();
  for (const candidate of candidates) {
    const oldPath = _normalizeFolderPath(candidate);
    if (!oldPath || oldPath === path) continue;
    // A different file now at that name keeps its own path-only history.
    const current = typeof provider.statPathFresh === 'function'
      ? await provider.statPathFresh(oldPath, { skipMissingGuard: true }).catch(() => undefined) : null;
    if (current === undefined || (current && String(current.meta?.id || current.meta?.provider_id || '') !== providerId)) continue;
    if (await _legacyVersionPathIsReused(provider, oldPath, providerId)) continue;
    accepted.add(oldPath);
  }
  return accepted;
}

function _matchesPendingMoveVersion(payload, pendingPaths) {
  return pendingPaths.size > 0 && payload?.object_type === 'text-file' && !payload.target_provider_id
    && pendingPaths.has(_normalizeFolderPath(payload.original_relative_path || ''));
}

// 古い版（識別番号なし）の使い直しの確認・持ち主の引き当て・識別番号の刻み込みは、続きの folder-versions.js の先頭にある。

function _isVersionTargetMissingError(error) {
  return error?.status === 404 || error?.code === 'file_missing'
    || (error?.httpStatus === 409 && /^path\/not_found(?:\/|$)/i.test(String(error?.message || '')));
}

async function _saveFileVersion(provider, path, options) {
  try {
    return await _saveFileVersionAt(provider, _normalizeFolderPath(path), options);
  } catch (error) {
    if (!_isVersionTargetMissingError(error)) throw error;
    // 移動・改名の直後に古い場所で版を取ろうとした時は、移動先を引き継いで取る。
    // どこにも無い時は、Dropboxの生の応答（path/not_found）ではなく「ファイルが見つからない」で返す。
    const target = await _resolveCloudVersionTarget(provider, path).catch(() => null);
    if (target && target.effectivePath !== target.requestedPath && target.providerId) {
      return _saveFileVersionAt(provider, target.effectivePath, { ...options, expectedProviderId: options?.expectedProviderId || target.providerId });
    }
    throw Object.assign(new Error(`ファイルが見つかりません: ${_normalizeFolderPath(path)}`), { status: 404, code: 'file_missing' });
  }
}

async function _saveFileVersionAt(provider, path, options) {
  const normalized = _normalizeFolderPath(path);
  const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
  if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
    return { ok: true, skipped: true, reason: 'ordinary_write' };
  }
  const readIdentity = typeof provider.readBytesIdentityFresh === 'function';
  if (!readIdentity && (await _resolveEntryHandle(provider, normalized))?.kind !== 'file') {
    throw new Error(`ファイルが見つかりません: ${normalized}`);
  }
  // 標準の形式（.mscn / .mnot など）は ZIP。本文として文字に直すと中身が壊れ、その版を復元するとファイルが開けなくなる
  // （M-014 の実測で発見）。バイト列のまま保存する。
  const textFile = _isTextLikePath(normalized) && !window.MeldexDocumentPackage?.formatForPath?.(normalized);
  const versionName = _fileVersionName(normalized, options || {});
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  const expectedRevision = String(options?.expectedRevision || '');
  const snapshot = readIdentity
    ? await provider.readBytesIdentityFresh(normalized, { reuseVerifiedDownload: true }) : null;
  const subject = String(snapshot?.provider_id || '');
  const revisionOf = value => String(value?.revision || value?.rev || value?.etag || '');
  const before = !snapshot && expectedRevision ? await provider.getMetadata(normalized) : snapshot;
  const content = textFile ? (snapshot ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes)
    : await provider.readText(normalized)) : '';
  const binary = textFile ? {} : (snapshot ? _versionBytesBase64(snapshot.bytes) : await _versionFileBase64(provider, normalized));
  const after = !snapshot && expectedRevision ? await provider.getMetadata(normalized) : snapshot;
  if ((expectedRevision && (revisionOf(before) !== expectedRevision || revisionOf(after) !== expectedRevision))
      || (options?.expectedProviderId && subject !== options.expectedProviderId)) {
    throw Object.assign(new Error('Version保存中にCloudファイルが変更されました'), { status: 409 });
  }
  const extractedDocId = textFile ? _extractFileVersionStableDocId(normalized, content) : '';
  const stableDocId = String(extractedDocId || pointMetadata.stable_document_id || '').trim();
  const payload = {
    object_type: 'text-file',
    original_relative_path: normalized,
    ...(subject ? { target_provider_id: subject } : {}),
    version_name: versionName,
    content,
    ...binary,
    annotation_snapshot: await _captureVersionAnnotations(provider, normalized),
    auto: !!options?.auto,
    label: String(options?.label || ''),
    file_kind: _historyFileKind(normalized, content),
    created_at: _nowIso(),
    deleted_at: '',
    ...pointMetadata,
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
  };
  const docIdSubject = subject || extractedDocId || normalized;
  let documentId = `file-${_fnvFileId(docIdSubject)}-${_fnvFileId(versionName)}`;
  if (pointMetadata.restore_point_kind === 'periodic') {
    payload.content_hash = _contentHistoryHash((textFile ? content : binary.content_base64) + JSON.stringify(payload.annotation_snapshot));
    await _awaitPendingEditFinalizations();
    const rows = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
    const matching = rows.filter(row => {
      const value = row.payload || {};
      if (!_matchesFileVersionSubject(value, normalized, subject, stableDocId) || value.deleted_at) return false;
      const sameBucket = value.schedule_id === payload.schedule_id
        && value.schedule_bucket_id === payload.schedule_bucket_id;
      return sameBucket || value.content_hash === payload.content_hash;
    });
    const existing = matching.find(row => row.payload.target_provider_id || row.payload.stable_document_id) || matching[0];
    // 持ち主を確かめられない古い版（場所だけで結び付いた版）は「同じ内容の版が既にある」とみなさない
    if (existing && (!subject || !_isPathOnlyVersion(existing.payload))) {
      return { ok: true, skipped: true, reason: 'unchanged_or_duplicate', version: existing.payload?.version_name || '' };
    }
    if (payload.schedule_id && payload.schedule_bucket_id) {
      documentId = `file-${_fnvFileId(docIdSubject)}-periodic-${_fnvFileId(`${payload.schedule_id}:${payload.schedule_bucket_id}`)}`;
    }
  }
  try {
    await adapter.save(window.MeldexSystemStorage.SystemStorageKind.VERSIONS, documentId, payload, { expectedRevision: null });
  } catch (error) {
    if (pointMetadata.restore_point_kind === 'periodic' && (error?.status === 409 || error?.code === 'revision_conflict')) {
      return { ok: true, skipped: true, reason: 'duplicate_schedule_bucket' };
    }
    throw error;
  }
  return { ok: true, version: versionName };
}

async function _listFileVersions(provider, path, options = {}) {
  const normalized = _normalizeFolderPath(path);
  const target = await _resolveCloudVersionTarget(provider, normalized);
  const subject = target.providerId || await _fileVersionSubject(provider, target.effectivePath);
  const missing = subject === null ? (await _resolveEntryHandle(provider, target.effectivePath))?.kind !== 'file' : !subject;
  if (missing) throw Object.assign(new Error(`ファイルが見つかりません: ${normalized}`), { status: 404, code: 'file_missing' });
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, target.effectivePath);
  await _awaitPendingEditFinalizations();
  const entries = options.records || await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  if (typeof options.onManagementRecords === 'function') options.onManagementRecords(entries);
  const stableDocId = String(
    options.stableDocumentId
    || await _readTargetStableDocIdIfNeeded(provider, target.effectivePath, entries, options.currentContent)
    || '',
  ).trim();
  const pendingPaths = await _pendingMoveVersionPaths(provider, target.effectivePath, subject);
  const movedPaths = await _movedLegacyVersionPaths(provider, target.effectivePath, subject, entries);
  const matched = entries.filter(({ payload }) => !payload.deleted_at
    && (_matchesFileVersionSubject(payload, target.effectivePath, subject, stableDocId)
      || _matchesPendingMoveVersion(payload, pendingPaths) || _matchesPendingMoveVersion(payload, movedPaths)));
  const ownLegacy = matched.filter(({ payload }) => _isPathOnlyVersion(payload)
    && !_matchesPendingMoveVersion(payload, pendingPaths) && !_matchesPendingMoveVersion(payload, movedPaths));
  const legacyPathReused = ownLegacy.length > 0 && await _legacyVersionPathIsReused(provider, target.effectivePath, subject);
  const matching = legacyPathReused ? matched.filter(row => !ownLegacy.includes(row)) : matched;
  // 対応表で持ち主が1つに決まる古い版は、今のうちに識別番号を刻む（対応表の記録が消えた後も取り違えない）。
  const adopted = matched.filter(({ payload }) => _matchesPendingMoveVersion(payload, movedPaths));
  if (adopted.length) await _bindLegacyVersions(adapter, adopted, subject, target.effectivePath);
  if (legacyPathReused) {
    const owners = await _legacyVersionFormerOwners(provider, target.effectivePath, { left: 1 });
    if (owners?.length === 1 && owners[0] !== subject) await _bindLegacyVersions(adapter, ownLegacy, owners[0], '');
  }
  // 残った「場所だけで結び付いた版」は持ち主を確かめられない（別のファイルの版かもしれない）。一覧には出すが印を付け、
  // 復元は利用者が中身を確かめて進めた時だけにする。開いただけでは識別番号を刻まない。
  const unverified = new Set(legacyPathReused || !subject ? [] : ownLegacy.map(({ payload }) => payload.version_name));
  const versions = [];
  for (const { payload } of matching) {
    const entryInfo = _fileVersionInfoFromName(payload.version_name);
    versions.push({
      name: payload.version_name,
      auto: !!payload.auto,
      label: payload.label || entryInfo.label,
      created: payload.created_at || entryInfo.created || '',
      modified: payload.created_at || '',
      file_kind: String(payload.file_kind || _historyFileKind(normalized, payload.content || '')),
      size: payload.content_base64 != null ? Number(payload.byte_length || 0) : new TextEncoder().encode(payload.content || '').length,
      // 標準の形式（ZIP）を以前の方法で文字として積んだ版は中身が壊れていて復元できない。一覧の行で分かるようにする。
      ...(payload.content_base64 == null && window.MeldexDocumentPackage?.formatForPath?.(normalized) ? { unrestorable: true } : {}),
      _modifiedMs: Date.parse(payload.created_at || '') || 0,
      ...Object.fromEntries(Object.entries(payload).filter(([key]) =>
        key === 'event_id' || key === 'snapshot_reason' || key === 'restore_point_kind'
        || key === 'content_hash' || key === 'stable_document_id' || key === 'schedule_id'
        || key === 'schedule_bucket_id' || key === 'transaction_id' || key === 'created_by'
        || key.startsWith('content_last_editor_')
        || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
    });
  }
  versions.sort((a, b) => (b._modifiedMs || 0) - (a._modifiedMs || 0));
  return versions.map(({ _modifiedMs, ...row }) => (unverified.has(row.name) ? { ...row, owner_unverified: true } : row));
}

async function _buildCloudVersionTimeline(provider, url) {
  const path = _normalizeFolderPath(url.searchParams.get('target_path') || url.searchParams.get('path') || '');
  if (!path) return { ok: true, total: 0, entries: [] };
  const kinds = new Set(String(url.searchParams.get('kinds') || 'named,auto,edit').split(',').filter(Boolean));
  const entries = [];
  let cloudTarget = await _resolveCloudVersionTarget(provider, path, 'file');
  let effectivePath = cloudTarget.effectivePath;
  let target = await _resolveEntryHandle(provider, effectivePath);
  if (!target) {
    const folderAlias = await _resolveCloudVersionTarget(provider, path, 'directory');
    if (folderAlias.effectivePath !== effectivePath) {
      cloudTarget = folderAlias;
      effectivePath = folderAlias.effectivePath;
      target = await _resolveEntryHandle(provider, effectivePath);
    }
  }
  const folderTarget = target?.kind === 'directory';
  const includeFileVersions = !folderTarget && url.searchParams.get('include_file_versions') === '1';
  const targetProviderId = folderTarget ? '' : String(cloudTarget.providerId || await _fileVersionSubject(provider, effectivePath) || '');
  let targetStableDocId = '';
  let currentFileText;
  let fullFileVersions, managementRecords, reconciledRecords;
  if (target?.kind === 'file') {
    try {
      currentFileText = await provider.readText(effectivePath);
      targetStableDocId = _extractFileVersionStableDocId(effectivePath, currentFileText);
      const reconciled = await _reconcileCloudEditIntents(provider, effectivePath, currentFileText, {
        ...(includeFileVersions ? { includeAllRecords: true } : {}),
        ...(targetProviderId ? { targetProviderId } : {}),
        ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
      });
      if (includeFileVersions) reconciledRecords = reconciled?.records || undefined;
    } catch (error) {
      console.warn('編集履歴の同期待ち確認に失敗しました:', error);
    }
  }
  if (kinds.has('named') || kinds.has('auto') || includeFileVersions) {
    const versions = folderTarget ? await _listFolderVersions(provider, path) : await _listFileVersions(provider, effectivePath, {
      ...(includeFileVersions ? { records: reconciledRecords,
        onManagementRecords: kinds.has('edit') ? records => { managementRecords = records; } : undefined } : {}),
      ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
      ...(typeof currentFileText === 'string' ? { currentContent: currentFileText } : {}),
    });
    if (includeFileVersions) fullFileVersions = versions;
    for (const row of versions) {
      const auto = !!row.auto;
      if (!kinds.has(auto ? 'auto' : 'named')) continue;
      const previousName = row.content_last_editor_display_name || '';
      const nextName = row.next_editor_display_name || '';
      entries.push({
        ...row, id: `file:${path}:${row.name}`, type: auto ? 'auto' : 'named',
        timestamp: row.created || row.modified || '', path,
        file_kind: folderTarget ? 'folder' : (row.file_kind || _historyFileKind(path, '')),
        user: previousName, actor_id: row.content_last_editor_id || '',
        actor_kind: row.content_last_editor_kind || '', actor_model: row.content_last_editor_model || '',
        actor_provider: row.content_last_editor_provider || '',
        chat_session_id: row.content_last_editor_session_id || '', tool_name: row.content_last_editor_tool || '',
        label: row.snapshot_reason === 'before_editor_transition'
          ? `${previousName || '編集者不明'}の最終編集 — ${nextName || '別のユーザー'}が編集を開始する前に自動保存`
          : (row.label || (auto ? '自動復元ポイント' : 'スナップショット')),
        snapshot_ref: row.name, snapshot_kind: folderTarget ? 'folder' : 'file', snapshot_version: row.name,
        version_type: folderTarget ? 'folder' : 'file', auto,
        ...(row.owner_unverified ? { owner_unverified: true } : {}),
      });
    }
  }
  if (kinds.has('edit')) {
    // Both panels use this one post-reconciliation snapshot. Integrity checks
    // remain in _listSharedEditRecords; no records survive into another request.
    for (const record of await _listSharedEditRecords(provider, effectivePath, folderTarget, {
      ...(managementRecords ? { records: managementRecords } : {}),
      ...(targetProviderId ? { targetProviderId } : {}),
      ...(targetStableDocId ? { stableDocumentId: targetStableDocId } : {}),
    })) {
      const row = record.payload || {};
      const integrityStatus = String(record.integrity?.status || 'pending-owner-signature');
      entries.push({
        ...row, id: `edit:${row.event_id || record.documentId}`, type: 'edit',
        timestamp: row.committed_at || row.timestamp || '',
        path: row.original_relative_path || path,
        label: row.body_diff_summary || row.action || '編集', auto: false,
        snapshot_ref: '', snapshot_kind: '', snapshot_version: '', version_type: '',
        integrity_status: integrityStatus,
        integrity_verified: record.integrity?.ok === true,
        integrity_warning: integrityStatus === 'tampered'
          ? '署名後に変更レコードが改変された可能性があります。内容を残したまま、管理者鍵の復旧または安全な版への復元を確認してください。'
          : (integrityStatus === 'owner-key-missing'
            ? 'この端末に検証用の管理者鍵がありません。管理者鍵を復旧してから整合性を確認してください。'
            : ''),
        integrity_recovery_action: ['tampered', 'owner-key-missing'].includes(integrityStatus)
          ? 'open-owner-key-recovery' : '',
      });
    }
  }
  const filters = {
    actor_id: 'actor_id', actor_kind: 'actor_kind', actor_model: 'actor_model',
    actor_provider: 'actor_provider', chat_session_id: 'chat_session_id', user: 'user',
    tool_name: 'tool_name', file_kind: 'file_kind', action: 'action',
    entity: 'entity_name', prop: 'property_name',
  };
  const since = String(url.searchParams.get('since') || '');
  const until = String(url.searchParams.get('until') || '');
  const filtered = entries.filter(entry => Object.entries(filters).every(([queryKey, entryKey]) => {
    const expected = String(url.searchParams.get(queryKey) || '');
    return !expected || String(entry[entryKey] || '') === expected;
  }) && (!since || String(entry.timestamp || '') >= since)
    && (!until || String(entry.timestamp || '') <= until))
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
  return { ok: true, total: filtered.length, entries: filtered.slice(offset, offset + limit),
    ...(includeFileVersions ? { file_versions: fullFileVersions } : {}) };
}

function _safeVersionName(value) {
  const name = _decodePathPart(value).trim();
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('version が不正です');
  return name;
}

function _deletedVersionToken() {
  return `d_${_versionTimestamp()}`;
}

async function _findFileVersionRecord(provider, path, version, includeDeleted, migrateLegacy) {
  void migrateLegacy;
  const normalized = _normalizeFolderPath(path);
  const name = _safeVersionName(version);
  const target = await _resolveCloudVersionTarget(provider, normalized);
  const effectivePath = target.effectivePath;
  const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, storageKind, effectivePath);
  const subject = target.providerId || await _fileVersionSubject(provider, effectivePath);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(storageKind);
  const stableDocId = await _readTargetStableDocIdIfNeeded(provider, effectivePath, records);
  const pendingPaths = await _pendingMoveVersionPaths(provider, effectivePath, subject);
  const named = records.filter(row => row?.payload?.version_name === name);
  const movedPaths = await _movedLegacyVersionPaths(provider, effectivePath, subject, named);
  const matching = named.filter(row => {
    const payload = row?.payload || {};
    return (_matchesFileVersionSubject(payload, effectivePath, subject, stableDocId)
        || _matchesPendingMoveVersion(payload, pendingPaths) || _matchesPendingMoveVersion(payload, movedPaths))
      && (includeDeleted || !payload.deleted_at);
  });
  const record = matching.find(row => row.payload.target_provider_id)
    || matching.find(row => row.payload.stable_document_id)
    || matching.find(row => row.payload.original_relative_path === effectivePath)
    || matching[0]
    || null;
  // 場所だけで結び付いた古い版は、その場所を別のファイルが使い直していたら、このファイルの版として渡さない。
  if (record && _isPathOnlyVersion(record.payload) && !_matchesPendingMoveVersion(record.payload, pendingPaths)
      && !_matchesPendingMoveVersion(record.payload, movedPaths)
      && await _legacyVersionPathIsReused(provider, effectivePath, subject)) {
    return { adapter, storageKind, record: null, name, target };
  }
  const ownerUnverified = !!(record && subject && _isPathOnlyVersion(record.payload)
    && !_matchesPendingMoveVersion(record.payload, pendingPaths) && !_matchesPendingMoveVersion(record.payload, movedPaths));
  return { adapter, storageKind, record, name, target, ownerUnverified, subject };
}

async function _readFileVersion(provider, path, version, { forRestore = false } = {}) {
  const { record, name, target, adapter, ownerUnverified, subject } = await _findFileVersionRecord(provider, path, version, false);
  if (!record || record.payload?.deleted_at) throw new Error('バージョンが見つかりません');
  const effectivePath = target?.effectivePath || _normalizeFolderPath(path);
  const current = await _readConflictSnapshot(provider, effectivePath);
  const expectedProviderId = record.payload.target_provider_id || target?.providerId;
  if (expectedProviderId && expectedProviderId !== current.providerId) {
    throw Object.assign(new Error('バージョンの対象ファイルが変更されました'), { status: 409 });
  }
  const currentAnnotations = record.payload?.annotation_snapshot == null ? null : await _captureVersionAnnotations(provider, effectivePath);
  return { content: String(record.payload?.content || ''), name,
    ...(record.payload?.content_base64 != null ? { binary: true, content_base64: record.payload.content_base64,
      size: record.payload.byte_length, sha256: await _conflictSnapshotSha256(Uint8Array.from(atob(record.payload.content_base64), c=>c.charCodeAt(0))), current_sha256: current.sha256 } : {}),
    annotation_snapshot: _rebindVersionAnnotations(record.payload?.annotation_snapshot, effectivePath), current_annotation_snapshot: currentAnnotations,
    annotation_revision: currentAnnotations ? _contentHistoryHash(JSON.stringify(currentAnnotations)) : '',
    etag: current.revision,
    ...(ownerUnverified ? { owner_unverified: true } : {}),
    ...(forRestore ? { currentBytes: current.bytes, currentProviderId: expectedProviderId || '',
      bindOwner: ownerUnverified ? () => _bindLegacyVersions(adapter, [record], subject, '') : null } : {}),
    transport_revision: { transport: 'provider-revision', token: current.revision } };
}

async function _restoreFileVersion(provider, path, version, options = {}) {
  const requestedPath = _normalizeFolderPath(path);
  const target = await _resolveCloudVersionTarget(provider, requestedPath, 'file');
  const normalized = target.effectivePath;
  if (_isProductionFolderNotePath(normalized)) {
    throw new Error('制作管理の列定義ファイルは汎用バージョン履歴から復元できません');
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const data = await _readFileVersion(provider, requestedPath, version, { forRestore: true });
  const transport = options.transport_revision;
  if (transport && transport.transport !== 'provider-revision') {
    throw Object.assign(new Error('復元のrevision transportが一致しません'), { status: 409 });
  }
  if (options.if_match_etag && transport?.token && options.if_match_etag !== transport.token) {
    throw Object.assign(new Error('復元のrevision指定が一致しません'), { status: 400 });
  }
  const expected = String(options.if_match_etag || options.transport_revision?.token || '').trim();
  if (!expected || expected !== data.etag) throw Object.assign(new Error('復元対象が更新されました。再確認してください'), { status: 409 });
  // 場所だけで結び付いた古い版は、別のファイルの版かもしれない。利用者が中身を確かめて進めた時だけ復元する。
  if (data.owner_unverified && options.confirm_unverified_owner !== true) {
    throw Object.assign(new Error('この版は持ち主を確認できていません（別のファイルの版の可能性があります）。現在のファイルは変更していません'),
      { status: 409, code: 'version_owner_unverified', detail: { code: 'version_owner_unverified' } });
  }
  _rejectProductionLegacyEntryContent(normalized, data.content || '');
  // 以前の保存で文字として積まれた標準の形式の版は中身が壊れている。書き戻すとファイルが開けなくなるので復元しない。
  if (!data.binary && window.MeldexDocumentPackage?.formatForPath?.(normalized)) {
    throw Object.assign(new Error('この版は以前の保存方法で内容が壊れているため復元できません。現在のファイルは変更していません'), { status: 409 });
  }
  let restoredContent = data.content || '';
  if (!data.binary) {
    const identity = window.MeldexDocumentIdentity;
    const currentText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data.currentBytes);
    const format = identity?.formatForPath?.(normalized, currentText);
    const existingId = format && identity.readDocumentId(currentText, format);
    if (existingId && identity.formatForPath(normalized, restoredContent) === format) {
      restoredContent = identity.ensureDocumentIdForOverwrite(restoredContent, format, existingId).text;
    }
  }
  await _saveFileVersion(provider, normalized, { auto: true, label: 'pre_restore', max_auto: 30,
    ...(data.currentProviderId ? { expectedRevision: expected, expectedProviderId: data.currentProviderId } : {}) });
  const rollbackAnnotations = await _restoreVersionAnnotations(provider, normalized, data.annotation_snapshot, options.annotation_revision);
  let saved;
  try { saved = await provider.uploadBytesConditional(normalized, data.binary
    ? Uint8Array.from(atob(data.content_base64),c=>c.charCodeAt(0)) : new TextEncoder().encode(restoredContent), expected); }
  catch(error) { await rollbackAnnotations(); throw error; }
  // 利用者が確かめて復元した版は、このファイルの版として識別番号を刻む（以後は確認なしで扱える）
  if (data.bindOwner) await data.bindOwner();
  const token = String(saved?.rev || saved?.revision || '');
  return { ok: true, etag: token, transport_revision: { transport: 'provider-revision', token } };
}

async function _captureVersionAnnotations(provider, path) {
  const normalized = _normalizeFolderPath(path);
  const rows = (await _listAnnotationRecords(provider, { targetPath: normalized, includePdfPages: true, allMatches: true }))
    .filter(row => _normalizeFolderPath(row.target_path) === normalized || _normalizeFolderPath(row.target_path).startsWith(normalized+'#page='))
    .sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  return { schemaVersion: 1, targets: { [normalized]: rows } };
}

function _rebindVersionAnnotations(snapshot, path) {
  if(snapshot==null)return snapshot;
  const invalid=()=>{throw Object.assign(new Error('アノテートの保存版の対象が不正です'),{status:400});};
  if(snapshot.schemaVersion!==1||!snapshot.targets||Array.isArray(snapshot.targets))invalid();
  const roots=[...new Set(Object.keys(snapshot.targets).map(key=>key.replace(/\\/g,'/').split('#page=')[0]))];
  if(roots.length!==1)invalid();
  const owner=roots[0],rows=[];
  const map=value=>{
    const parts=String(value||'').replace(/\\/g,'/').split('#page='),base=parts[0];
    if(base!==owner&&!(/^(?:[a-z]:\/|\/)/i.test(owner)&&owner.endsWith('/'+base))||parts.length>2||parts.length===2&&!/^[1-9]\d*$/.test(parts[1]))invalid();
    return path+(parts.length===2?'#page='+parts[1]:'');
  };
  for(const [key,items] of Object.entries(snapshot.targets)){
    map(key);if(!Array.isArray(items))invalid();
    for(const item of items){
      const row={...item,target_path:map(item.target_path)};
      let ref=row.target_ref;const stringRef=typeof ref==='string';
      if(stringRef){try{ref=JSON.parse(ref);}catch{ref=null;}}
      if(ref&&typeof ref==='object'){
        ref={...ref};for(const field of ['file','path'])if(field in ref)ref[field]=map(ref[field]);
        row.target_ref=stringRef?JSON.stringify(ref):ref;
      }
      if('target_file_name' in row)row.target_file_name=path.split('/').pop();
      rows.push(row);
    }
  }
  return {schemaVersion:1,targets:{[path]:rows}};
}

async function _restoreVersionAnnotations(provider, path, snapshot, expectedRevision) {
  if (snapshot == null) return async()=>{};
  const normalized = _normalizeFolderPath(path);
  const current = await _captureVersionAnnotations(provider, normalized);
  if (snapshot.schemaVersion !== 1 || !snapshot.targets || Object.keys(snapshot.targets).some(key=>key!==normalized))
    throw Object.assign(new Error('別ファイルのアノテートは復元できません'),{status:400});
  if (expectedRevision && expectedRevision !== _contentHistoryHash(JSON.stringify(current)))
    throw Object.assign(new Error('アノテートが更新されました。再確認してください'),{status:409});
  const desired = snapshot.targets[normalized] || [], before = current.targets[normalized];
  if (!Array.isArray(desired) || desired.some(row=>_normalizeFolderPath(row.target_path).replace(/#page=\d+$/,'')!==normalized)
    || new Set(desired.map(row=>row.id)).size!==desired.length) throw Object.assign(new Error('アノテートの版が不正です'),{status:400});
  const applied=[];
  async function restoreRow(row, previous) {
    if(row) {
      const existing=(await _findAnnotationRecordsById(provider,row.id))[0]?.stored?.payload;
      if(existing && !_annotationDeleted(existing) && _normalizeFolderPath(existing.target_path).replace(/#page=\d+$/,'')!==normalized)
        throw Object.assign(new Error('アノテートは別の対象へ移動されています'),{status:409});
      await _restoreAnnotationRecord(provider,{...row,...(previous?{expected_modified:previous.modified}:{expected_absent:true})});
    } else await _deleteAnnotationRecordFully(provider,previous.id,{expectedModified:previous.modified});
  }
  async function rollback() { for(const [old,next] of [...applied].reverse()) await restoreRow(old,next); }
  try {
    for(const row of desired) {
      const old=before.find(item=>item.id===row.id)||null;
      if(JSON.stringify(old)===JSON.stringify(row))continue;
      await restoreRow(row,old);applied.push([old,row]);
    }
    for(const old of before) if(!desired.some(row=>row.id===old.id)) { await restoreRow(null,old);applied.push([old,null]); }
  }catch(error){await rollback();throw error;}
  return rollback;
}

window.MeldexFileVersionProviderOps = Object.freeze({
  save: (provider, path, options) => _saveFileVersion(provider, path, options || {}),
  read: (provider, path, version) => _readFileVersion(provider, path, version),
  captureAnnotations: (provider,path) => _captureVersionAnnotations(provider,path),
});
