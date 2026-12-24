/* gb-data-access-dropbox-fileops-annotations.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の③アノテートクラスタ。Phase 4でこのクラスタを実際に共通ストレージ層
 * (gb-system-storage.js、種別 annotations)へ載せ替える。
 *
 * ## 保存先の変更
 *
 * 旧: `_events/annotations/<id>.json` への直接読み書き。
 * 新: 共通ストレージ層(document_id = アノテートid)。個人領域は `/MeldexSettings/system/v1`、
 *     参加中の共有ワークスペースに接続している場合は `<ワークスペース>/MeldexShare/system/v1`
 *     (gb-dropbox-management-root-resolver.js が判定)。
 *
 * 旧パスは読取フォールバックとしてのみ残す(移行はPhase 5。新規の書込は一切
 * 旧パスへ行わない)。SystemStorage上の削除は対象scope/revisionを一意に確定し、
 * CAS tombstoneとして保持する。旧パスだけに存在するrecordのみ旧削除経路を使う。
 */

// 同じ画面からの注釈の保存・復元・削除・一覧の読み直しは、前の処理の完了を待ってから1つずつ行う
// （取り消し・やり直しを続けて押すと、重なった読み書きが 409・410 になり失敗の表示が出ていた）。
let _annotationStoreTail = null;
function _annotationStoreInOrder(task) {
  const waiting = _annotationStoreTail;
  const run = waiting ? waiting.then(task, task) : Promise.resolve().then(task);
  const tail = run.then(() => {}, () => {});
  _annotationStoreTail = tail;
  tail.then(() => { if (_annotationStoreTail === tail) _annotationStoreTail = null; });
  return run;
}
// 各処理の本体はそのままにして、入口だけを順番待ちに通す。
function _annotationInOrder(run) {
  return function (...args) { return _annotationStoreInOrder(() => run.apply(this, args)); };
}
_writeAnnotationRecord = _annotationInOrder(_writeAnnotationRecord);
_restoreAnnotationRecord = _annotationInOrder(_restoreAnnotationRecord);
_deleteAnnotationRecordFully = _annotationInOrder(_deleteAnnotationRecordFully);
_listAnnotationRecords = _annotationInOrder(_listAnnotationRecords);


const ANNOTATION_DIR = '_events/annotations'; // 旧パス読取フォールバック専用(新規書込では使わない)
const _annotationMovedPathByProviderId = new Map();
const _annotationMovedPathByOldPath = new Map();
window.__MeldexPwaPathMutationHooks = window.__MeldexPwaPathMutationHooks || [];
window.__MeldexPwaPathMutationHooks.push(event => {
  if (!event || !['move', 'rename'].includes(String(event.action || ''))) return;
  const oldP = typeof _normalizeFolderPath === 'function' ? _normalizeFolderPath(event.oldPath || '') : String(event.oldPath || '');
  const newP = typeof _normalizeFolderPath === 'function' ? _normalizeFolderPath(event.newPath || '') : String(event.newPath || '');
  if (!oldP || !newP || oldP === newP) return;
  const pid = String(event.providerId || '').trim();
  if (pid && !event.isFolder) _annotationMovedPathByProviderId.set(pid, newP);
  if (event.isFolder) {
    for (const [k, v] of [..._annotationMovedPathByProviderId.entries()]) {
      if (v === oldP || v.startsWith(oldP + '/')) _annotationMovedPathByProviderId.set(k, newP + v.slice(oldP.length));
    }
    for (const [k, v] of [..._annotationMovedPathByOldPath.entries()]) {
      if (v === oldP || v.startsWith(oldP + '/')) _annotationMovedPathByOldPath.set(k, newP + v.slice(oldP.length));
    }
  } else {
    for (const [k, v] of [..._annotationMovedPathByOldPath.entries()]) {
      if (v === oldP) _annotationMovedPathByOldPath.set(k, newP);
    }
  }
  _annotationMovedPathByOldPath.set(oldP, newP);
});

async function _probeAnnotationFileMeta(provider, rawPath) {
  if (!rawPath || !provider) return { supported: false, exists: null, id: '', rev: '' };
  if (typeof provider.statPathFresh !== 'function' && typeof provider.refreshMetadata !== 'function'
      && provider._metaCache instanceof Map) {
    const cached = provider._metaCache.get(rawPath);
    if (cached && cached['.tag'] !== 'folder' && cached.id) {
      return { supported: true, exists: true, id: String(cached.id), rev: String(cached.rev || '') };
    }
  }
  if (typeof provider.statPathFresh === 'function') {
    try {
      const stat = await provider.statPathFresh(rawPath, { skipMissingGuard: true });
      if (!stat) return { supported: true, exists: false, id: '', rev: '' };
      const m = stat.meta || stat;
      return { supported: true, exists: stat.kind !== 'directory', id: String(m?.id || m?.provider_id || '').trim(), rev: String(m?.rev || m?.revision || '').trim() };
    } catch { return { supported: false, exists: null, id: '', rev: '' }; }
  }
  if (typeof provider.refreshMetadata === 'function') {
    try {
      const meta = await provider.refreshMetadata(rawPath, { skipMissingGuard: true });
      if (!meta) return { supported: true, exists: false, id: '', rev: '' };
      const m = meta.meta || meta;
      return { supported: true, exists: true, id: String(m?.id || m?.provider_id || '').trim(), rev: String(m?.rev || m?.revision || '').trim() };
    } catch { return { supported: false, exists: null, id: '', rev: '' }; }
  }
  return { supported: false, exists: null, id: '', rev: '' };
}

function _projectAnnotationPath(payload, newSourcePath) {
  if (!payload || !newSourcePath) return payload;
  const resolver = _annotationTargetResolver();
  const currentTarget = String(payload.target_path || '');
  const oldSource = typeof resolver?.sourcePath === 'function'
    ? resolver.sourcePath(currentTarget)
    : currentTarget.replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
  if (!oldSource || oldSource === newSourcePath) return payload;
  const suffix = currentTarget.slice(oldSource.length);
  const nextTargetPath = newSourcePath + suffix;
  let projected = {
    ...payload,
    target_path: nextTargetPath,
    target_id: typeof _fnvFileId === 'function' ? _fnvFileId(nextTargetPath) : payload.target_id,
  };
  if (typeof resolver?.rewriteRefPaths === 'function') {
    projected = resolver.rewriteRefPaths(projected, currentTarget, nextTargetPath);
  } else if (projected.target_ref) {
    const isStr = typeof projected.target_ref === 'string';
    let ref = isStr ? _jsonMaybeParse(projected.target_ref, null) : projected.target_ref;
    if (ref && typeof ref === 'object') {
      ref = { ...ref };
      for (const key of ['file', 'path', 'targetPath', 'target_path']) {
        const val = String(ref[key] || '');
        const valSrc = val.replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
        if (valSrc === oldSource) ref[key] = newSourcePath + val.slice(oldSource.length);
      }
      projected.target_ref = isStr ? JSON.stringify(ref) : ref;
    }
  }
  return projected;
}
const ANNOTATION_EXT_KEYS = [
  'target_kind', 'target_ref', 'target_file_name', 'target_snapshot',
  'orphan', 'orphaned_at', 'resolved', 'thread_parent_id', 'body',
  'copied_to_refs', 'monitor_id', 'monitor_w', 'monitor_h',
  'desktop_x', 'desktop_y', 'width', 'height', 'always_on_top',
  'z_order', 'collapsed', 'last_seen_at',
];
const ANNOTATION_UPDATE_KEYS = [
  'data', 'color', 'opacity', 'shape', 'type',
  'target_provider_id', 'target_provider_rev', 'provider_id', 'provider_rev',
  ...ANNOTATION_EXT_KEYS,
];

function _annotationTargetResolver() {
  const resolver = window.MeldexCloudAnnotationTargetResolver;
  if (!resolver) throw new Error('gb-cloud-annotation-target-resolver.js が読み込まれていません');
  return resolver;
}

async function _migrateAnnotationStoredRecord(provider, adapter, docId) {
  const contract = window.MeldexSystemStorage;
  const boundary = adapter?.describe?.().boundary;
  if (!boundary) throw new Error('アノテートのDropbox adapter boundaryを確認できません');
  return _annotationTargetResolver().migrateRecord({
    provider, adapter, boundary, kind: contract.SystemStorageKind.ANNOTATIONS,
    documentId: docId, operationId: `annotation-lazy-migrate:${docId}`,
  });
}

function _annotationPath(id) {
  return _joinPath(ANNOTATION_DIR, _safeId(id, 'annotation id') + '.json');
}

function _annotationJsonField(value, fallback) {
  const parsed = _jsonMaybeParse(value, null);
  if (parsed && typeof parsed === 'object') return parsed;
  if (value && typeof value !== 'string') return value;
  return fallback;
}

function _annotationFlag(value) {
  if (value === true || value === 1 || value === '1') return 1;
  if (String(value || '').toLowerCase() === 'true') return 1;
  return 0;
}

function _currentUserName(body) {
  const fromBody = String(body?.user || '').trim();
  if (fromBody) return fromBody;
  try {
    const username = typeof getUsername === 'function' ? getUsername() : '';
    if (username) return username;
  } catch {}
  return 'anonymous';
}

function _annotationRow(record) {
  const out = { ...(record || {}) };
  out.id = String(out.id || '');
  out.data = typeof out.data === 'string'
    ? out.data
    : JSON.stringify(out.data && typeof out.data === 'object' ? out.data : {}, null, 0);
  if (out.target_ref && typeof out.target_ref !== 'string') out.target_ref = JSON.stringify(out.target_ref, null, 0);
  if (out.copied_to_refs && typeof out.copied_to_refs !== 'string') out.copied_to_refs = JSON.stringify(out.copied_to_refs, null, 0);
  out.orphan = _annotationFlag(out.orphan);
  out.resolved = _annotationFlag(out.resolved);
  out.created = out.created || out.created_at || '';
  out.modified = out.modified || out.modified_at || out.created;
  out.created_at = out.created_at || out.created;
  out.modified_at = out.modified_at || out.modified;
  return out;
}

function _mergeAnnotationRecord(existing, body, options) {
  const now = options?.now || _nowIso();
  const record = { ...(existing || {}) };
  const read = existing && _annotationReadVersions.get(existing);
  if (read) _annotationReadVersions.set(record, read);
  if (!record.id) record.id = options?.id || _randomId('ann');
  if (!record.created) record.created = now;
  if (!record.created_at) record.created_at = record.created;
  record.modified = now;
  record.modified_at = now;
  if (!record.target_path && body?.target_path) record.target_path = _normalizeFolderPath(body.target_path);
  if (!record.target_id && record.target_path) record.target_id = _fnvFileId(record.target_path);
  if (!record.user) record.user = _currentUserName(body);
  if (body && Object.prototype.hasOwnProperty.call(body, 'target_path')) {
    record.target_path = _normalizeFolderPath(body.target_path || '');
    record.target_id = body.target_id || (record.target_path ? _fnvFileId(record.target_path) : '');
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'target_id')) record.target_id = String(body.target_id || '');
  if (body && (Object.prototype.hasOwnProperty.call(body, 'target_provider_id')
      || Object.prototype.hasOwnProperty.call(body, 'provider_id'))) {
    record.target_provider_id = String(body.target_provider_id || body.provider_id || '').trim();
  }
  if (body && (Object.prototype.hasOwnProperty.call(body, 'target_provider_rev')
      || Object.prototype.hasOwnProperty.call(body, 'provider_rev'))) {
    record.target_provider_rev = String(body.target_provider_rev || body.provider_rev || '').trim();
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'type')) record.type = String(body.type || 'stroke');
  if (body && Object.prototype.hasOwnProperty.call(body, 'shape')) record.shape = String(body.shape || '');
  if (body && Object.prototype.hasOwnProperty.call(body, 'data')) record.data = _annotationJsonField(body.data, {});
  if (body && Object.prototype.hasOwnProperty.call(body, 'color')) record.color = String(body.color || '#ffeb3b');
  if (body && Object.prototype.hasOwnProperty.call(body, 'opacity')) record.opacity = Number(body.opacity == null ? 1 : body.opacity);
  if (body && Object.prototype.hasOwnProperty.call(body, 'user')) record.user = _currentUserName(body);
  ANNOTATION_EXT_KEYS.forEach((key) => {
    if (!body || !Object.prototype.hasOwnProperty.call(body, key)) return;
    if (key === 'target_ref' || key === 'copied_to_refs') record[key] = _annotationJsonField(body[key], key === 'copied_to_refs' ? [] : null);
    else if (key === 'orphan' || key === 'resolved') record[key] = _annotationFlag(body[key]);
    else record[key] = body[key];
  });
  if (!record.type) record.type = 'stroke';
  if (record.data == null) record.data = {};
  if (!record.color) record.color = '#ffeb3b';
  if (record.opacity == null || !Number.isFinite(Number(record.opacity))) record.opacity = 1;
  return record;
}

// --- 保存(共通ストレージ層。固有形式付随物廃止・管理データ一元化計画 Phase 4) ---
//
// 書込は record.target_path から個人/共有ワークスペースの管理スコープを解決する。
// 一方、idしか受け取らない読取・削除と全件一覧は書込先スコープを一意に特定
// できないため、resolveManagementScopesForProvider が返す全スコープ(接続中
// ルート + 登録ソース由来の共有ワークスペース)を集約して、書込先と読取・
// 削除先が分裂しないようにする(個人Vault接続のまま共有ソースの文書へアノテートを
// 付けた場合、共有管理領域に保存されたそのアノテートを同じセッションで読めること)。

async function _annotationScopes(provider) {
  const resolver = window.MeldexDropboxManagementRootResolver;
  if (!resolver || typeof resolver.resolveManagementScopesForProvider !== 'function') {
    throw new Error('gb-dropbox-management-root-resolver.js が読み込まれていません');
  }
  return resolver.resolveManagementScopesForProvider(provider);
}

function _annotationUnavailable(error, operation) {
  if (error?.status === 409 || error?.status === 410 || error?.status === 503) return error;
  const wrapped = new Error(`アノテートSystemStorageの${operation}に失敗しました`);
  wrapped.status = 503; wrapped.code = 'annotation_storage_unavailable'; wrapped.cause = error;
  return wrapped;
}

function _annotationDeleted(record) {
  return record?.deleted === true || record?.tombstone === true
    || String(record?.state || '') === 'deleted' || String(record?.status || '') === 'tombstoned';
}

async function _findAnnotationRecordsById(provider, docId) {
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  let scopes;
  try { scopes = await _annotationScopes(provider); } catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
  const matches = [];
  for (const scope of scopes) {
    let stored;
    try { stored = await scope.adapter.load(kind, docId); } catch (error) { throw _annotationUnavailable(error, '読込'); }
    if (stored) matches.push({ scope, stored });
  }
  if (matches.length > 1) {
    const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
    error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
  }
  return matches;
}

// Keep the scope and CAS version out of serialized annotations and user input.
const _annotationReadVersions = new WeakMap();
function _annotationReadPayload(migrated, adapter) {
  const payload = migrated.record?.payload;
  if (!payload || typeof payload !== 'object') return null;
  _annotationReadVersions.set(payload, { scope: adapter.describe(), revision: migrated.record.revision });
  return payload;
}

function _sameAnnotationScope(a, b) {
  return !!a?.boundary && ['boundary', 'namespace_kind', 'management_root'].every(key => a[key] === b?.[key]);
}

async function _prepareAnnotationEdit(provider, adapter, saved, record, movedTo, moveProof) {
  return _annotationTargetResolver().prepareBoundEdit({
    provider, adapter, saved, record, fileId: _fnvFileId, movedTo, moveProof,
    async checkScope(locator, relocated) {
      if (window.isItemDropboxReadOnly?.(locator, provider)) {
        throw Object.assign(new Error('Dropboxの閲覧専用フォルダです'), { status: 403, code: 'dropbox_read_only' });
      }
      if (window.getItemDropboxLockInfo?.(locator, provider)?.dropbox_locked) {
        throw Object.assign(new Error('Dropboxの対象ファイルはロック中です'), { status: 423, code: 'dropbox_file_locked' });
      }
      if (!relocated) return;
      const target = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, locator);
      if (!_sameAnnotationScope(adapter.describe(), target?.describe())) {
        const error = new Error('アノテート対象の管理スコープが変更されました');
        error.status = 409; error.code = 'annotation_scope_mismatch'; throw error;
      }
    },
  });
}

// Only for synchronous compatibility moves and explicit journal replay.
// No collection reads, legacy migration, or path-only fallback on a move.
async function _resumeBoundAnnotationMove(provider, event) {
  const { oldPath, newPath, providerId, providerRev } = event;
  if (event.isFolder || !providerId || !providerRev || !oldPath || !newPath || oldPath === newPath) return;
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  const resolver = _annotationTargetResolver();
  const adapter = await _managementAdapterForProvider(provider, kind, oldPath);
  const ids = await resolver.indexedMoveIds(adapter, kind, providerId, oldPath);
  for (const id of ids) {
    for (let attempt = 0; ; attempt += 1) {
      const current = await adapter.load(kind, id);
      const row = current?.payload;
      if (!row || _annotationDeleted(row)) break;
      const source = resolver.sourcePath(row.target_path);
      if (row.id !== id || !row.target_identity || ![oldPath, newPath].includes(source)
          || (row.target_provider_id || row.target_canonical?.provider_id) !== providerId) {
        throw Object.assign(new Error('移動後に注釈の対象が変わりました'), { status: 409 });
      }
      event.checkWorkspace?.();
      const next = await _prepareAnnotationEdit(provider, adapter, row, row, newPath, { id: providerId, rev: providerRev });
      event.checkWorkspace?.();
      try {
        if (source !== newPath) {
          await adapter.save(kind, id, next, { expectedRevision: current.revision });
        }
        // A previous attempt may have saved the annotation but not its index.
        const persisted = await adapter.load(kind, id);
        if (!persisted?.payload || _annotationDeleted(persisted.payload)) break;
        if (resolver.sourcePath(persisted.payload.target_path) !== newPath
            || persisted.payload.target_provider_id !== providerId) {
          throw Object.assign(new Error('移動後の注釈を検証できません'), { status: 409 });
        }
        await resolver.indexUpsert(adapter, kind, persisted.payload);
        break;
      } catch (error) {
        if (error?.name !== 'SystemStorageConflictError' || attempt >= 4) throw error;
      }
    }
  }
}

async function _readAnnotationRecord(provider, id, targetPathHint) {
  const docId = _safeId(id, 'annotation id');
  const contract = window.MeldexSystemStorage;
  const hint = _normalizeFolderPath(targetPathHint || '');
  if (hint) {
    let scope; let stored;
    try { scope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, hint); }
    catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
    try { stored = await scope.adapter.load(contract.SystemStorageKind.ANNOTATIONS, docId); }
    catch (error) { throw _annotationUnavailable(error, '読込'); }
    if (stored) {
      const migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, docId);
      return _annotationReadPayload(migrated, scope.adapter);
    }
    return null;
  }
  const matches = await _findAnnotationRecordsById(provider, docId);
  if (matches.length === 1) {
    const migrated = await _migrateAnnotationStoredRecord(provider, matches[0].scope.adapter, docId);
    return _annotationReadPayload(migrated, matches[0].scope.adapter);
  }
  return null;
}

async function _writeAnnotationRecord(provider, record, options = {}) {
  const docId = _safeId(record.id, 'annotation id');
  const adapter = await _managementAdapterForProvider(
    provider,
    window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
    record.target_path || record.path || '',
  );
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  let saveOptions;
  let verifiedEdit = false;
  if ('expectedModified' in options || (record.orphan && _annotationReadVersions.has(record))) {
    const read = _annotationReadVersions.get(record);
    const current = await adapter.load(kind, docId);
    if (!current || _annotationDeleted(current.payload)
        || ('expectedModified' in options && _annotationRow(current.payload || {}).modified !== options.expectedModified)
        || (read && (read.revision !== current.revision || !_sameAnnotationScope(read.scope, adapter.describe())))) {
      const error = new Error('他の画面で更新されたためアノテートを変更できません');
      error.status = 409; throw error;
    }
    saveOptions = { expectedRevision: current.revision };
    const saved = current.payload;
    if (saved.target_identity || saved.target_provider_id || saved.target_canonical?.provider_id) {
      record = await _prepareAnnotationEdit(provider, adapter, saved, record);
      verifiedEdit = true;
    }
  }
  // provider id is an optimization only when it was proven at the write
  // boundary.  Never let a caller bind an annotation to a reused path by
  // trusting an arbitrary id/revision pair.
  if (!record.target_provider_id && !record.target_identity && !record.target_canonical && (record.target_path || record.path) && typeof _probeAnnotationFileMeta === 'function') {
    const resolver = _annotationTargetResolver();
    const rawPath = typeof resolver?.sourcePath === 'function'
      ? resolver.sourcePath(record.target_path || record.path)
      : String(record.target_path || record.path).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
    const probed = await _probeAnnotationFileMeta(provider, rawPath);
    if (probed.id) {
      record = {
        ...record,
        target_provider_id: probed.id,
        ...(!record.target_provider_rev && probed.rev ? { target_provider_rev: probed.rev } : {}),
      };
    }
  }
  if (!verifiedEdit && options.verifyProviderIdentity === true && record.target_provider_id) {
    const verified = await _annotationTargetResolver().freshProviderIdentity(provider, record.target_path || record.path || '');
    if (verified.id !== String(record.target_provider_id).trim()
        || (record.target_provider_rev && verified.rev !== String(record.target_provider_rev).trim())) {
      const error = new Error('アノテート対象のprovider identityが現在のファイルと一致しません');
      error.status = 409; error.code = 'annotation_target_provider_mismatch'; throw error;
    }
    record.target_provider_id = verified.id;
    record.target_provider_rev = verified.rev;
  }
  if (!record.target_identity) {
    record = await _annotationTargetResolver().prepareWrite({
      provider, adapter, boundary: adapter.describe().boundary, record,
      operationId: `annotation-write:${docId}`,
    });
  }
  const resolver = _annotationTargetResolver();
  const [written, indexBase] = await Promise.allSettled([
    adapter.save(kind, docId, record, saveOptions),
    adapter.load(kind, resolver.INDEX_ID),
  ]);
  // Both operations must finish even when one fails: a retry must not race
  // a write still running from the previous request.
  if (written.status === 'rejected') throw written.reason;
  if (indexBase.status === 'rejected') throw indexBase.reason;
  const migrated = await _migrateAnnotationStoredRecord(provider, adapter, docId);
  await resolver.indexUpsert(adapter, kind, migrated.record?.payload || record, { baseRecord: indexBase.value });
  return migrated.record?.payload || record;
}

// 履歴復元では、削除記録を通常の読込・移行へ渡さない。削除記録は残したまま
// 読んだ版を条件に復元するので、取り消し後の他画面の更新を上書きしない。
async function _restoreAnnotationRecord(provider, body) {
  const id = _safeId(body.id, 'annotation id');
  const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, body.target_path || '');
  const matches = await _findAnnotationRecordsById(provider, id);
  const match = matches[0];
  const current = match?.stored || null;
  const existing = current?.payload || null;
  const reject = () => { const error = new Error('他の画面で更新されたためアノテートを復元できません'); error.status = 409; throw error; };
  if (match && match.scope.adapter.describe().boundary !== adapter.describe().boundary) reject();
  if (body.expected_absent && existing && !_annotationDeleted(existing)) reject();
  if (body.expected_modified && (!existing || _annotationDeleted(existing) || existing.modified !== body.expected_modified)) reject();
  let record = _mergeAnnotationRecord(existing, body, { id, now: _nowIso() });
  if (body.created) { record.created = body.created; record.created_at = body.created_at || body.created; }
  if (body.modified) { record.modified = body.modified; record.modified_at = body.modified_at || body.modified; }
  delete record.tombstone; delete record.deleted; delete record.deleted_at;
  if (record.state === 'deleted') delete record.state;
  if (record.status === 'tombstoned') delete record.status;
  if (existing?.target_identity || existing?.target_provider_id || existing?.target_canonical?.provider_id) {
    record = await _prepareAnnotationEdit(provider, adapter, existing, record);
  } else if (record.target_provider_id) {
    const meta = await _annotationTargetResolver().freshProviderIdentity(provider, record.target_path);
    if (record.target_provider_id !== meta.id || (record.target_provider_rev && record.target_provider_rev !== meta.rev)) reject();
  }
  await adapter.save(kind, id, record, { expectedRevision: current?.revision || null });
  const migrated = await _migrateAnnotationStoredRecord(provider, adapter, id);
  await _annotationTargetResolver().indexUpsert(adapter, kind, migrated.record?.payload || record);
  return { ok: true, id };
}

// created-image-identity aftercare(gb-created-image-identity-aftercare.js)が
// identity claimと同じ保留/復帰の対象へアノテート書込みを含められるようにする登録。
// 素のオブジェクトへの代入のみで行い、2ファイル間の読込順に依存しない
// (aftercare側は実行時にこのレジストリを参照するため、このファイルが
// aftercare側より先に読み込まれても後に読み込まれても問題ない)。
window.MeldexCreatedImageIdentityAftercarePendingWriters = window.MeldexCreatedImageIdentityAftercarePendingWriters || {};
window.MeldexCreatedImageIdentityAftercarePendingWriters['annotation-record'] = (provider, payload) => _writeAnnotationRecord(provider, payload);

async function _deleteAnnotationRecordFully(provider, id, options = {}) {
  const docId = _safeId(id, 'annotation id');
  const contract = window.MeldexSystemStorage;
  const matches = await _findAnnotationRecordsById(provider, docId);
  if (matches.length === 1) {
    const match = matches[0];
    if (options.expectedModified && _annotationRow(match.stored.payload || {}).modified !== options.expectedModified) {
      const error = new Error('他の画面で更新されたためアノテートを削除できません');
      error.status = 409; throw error;
    }
    const tombstoned = await _annotationTargetResolver().tombstoneStoredRecord({
      adapter: match.scope.adapter, kind: contract.SystemStorageKind.ANNOTATIONS,
      documentId: docId, expectedRevision: match.stored.revision,
    });
    await _annotationTargetResolver().indexTombstone(
      match.scope.adapter, contract.SystemStorageKind.ANNOTATIONS, tombstoned.payload,
    );
    return;
  }
  if (options.expectedModified) {
    const error = new Error('他の画面で更新されたためアノテートを削除できません');
    error.status = 409; throw error;
  }
}

async function _coverAnnotationIndexBatch(provider, scope, kind) {
  const resolver = _annotationTargetResolver();
  const coverage = await resolver.indexCoverage(scope.adapter, kind);
  if (typeof scope.adapter.listDocumentHeaders !== 'function'
      || typeof scope.adapter.documentCollectionGeneration !== 'function') {
    throw _annotationUnavailable(new Error('metadata generation API unavailable'), '索引coverage確認');
  }
  const reportMissing = coverage.indexAbsent && !coverage.cursor;
  const generation = await scope.adapter.documentCollectionGeneration(kind, {
    excludeDocumentIds: [resolver.INDEX_ID], reportMissing,
  });
  if (reportMissing && generation?.folderMissing === true) {
    // A definite missing annotation directory contains neither typed rows nor
    // tombstones. The caller still checks for records in the legacy location.
    return { cursor: '', revision: generation.revision, complete: true, empty: true };
  }
  if (coverage.complete && coverage.revision === generation) return coverage;
  // Dropboxは保存済みの続き位置を無効にして「最初から取り直し」（reset）を返すことがある。
  // 同じ位置で再試行し続けるとアノテート一覧が読めないままになるため、その時だけ先頭から取り直す。
  let page;
  try {
    page = await scope.adapter.listDocumentHeaders(kind, { cursor: coverage.cursor, limit: 50 });
  } catch (error) {
    const status = Number(error?.httpStatus || error?.status || 0);
    if (!coverage.cursor || (status && status !== 409) || !/^reset(?:\/|$)/i.test(String(error?.message || ''))) throw error;
    page = await scope.adapter.listDocumentHeaders(kind, { cursor: '', limit: 50 });
  }
  const rows = [];
  for (const header of page.entries || []) {
    if (header.documentId === resolver.INDEX_ID) continue;
    const stored = await scope.adapter.load(kind, header.documentId);
    if (!stored?.payload) continue;
    if (_annotationDeleted(stored.payload)) { rows.push(stored.payload); continue; }
    let migrated;
    try { migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, header.documentId); }
    catch (error) {
      // 読んだ直後に別の画面・端末で削除された注釈は、削除済みとして数える（一覧全体を失敗にしない）。
      if (error?.status !== 410 || error?.meldexCode !== 'annotation_record_deleted') throw error;
      const deleted = await scope.adapter.load(kind, header.documentId);
      if (deleted?.payload) rows.push(deleted.payload);
      continue;
    }
    if (migrated.record?.payload) rows.push(migrated.record.payload);
  }
  let complete = page.complete === true;
  if (complete) {
    const readbackGeneration = await scope.adapter.documentCollectionGeneration(kind, {
      excludeDocumentIds: [resolver.INDEX_ID],
    });
    complete = readbackGeneration === generation;
  }
  const next = { cursor: page.cursor || '', revision: generation, complete };
  // A generation-confirmed, genuinely empty first page is a complete empty
  // scope.  Do not create an index document just to record that there are no
  // annotation documents; legacy event records are still scanned by the
  // caller below.  The marker also lets the caller avoid a second index read.
  if (complete && coverage.indexAbsent && !coverage.cursor && Array.isArray(page.entries) && page.entries.length === 0) {
    return { ...next, empty: true };
  }
  await resolver.indexCoverBatch(scope.adapter, kind, rows, next);
  return next;
}

async function _ensureAnnotationIndexCoverage(provider, scope, kind) {
  // A normal first read can require several 50-record pages, followed by a
  // second pass after legacy migration changes the collection generation.
  // Finish that work before reporting a startup failure. Bound the work and
  // stop on stalled coverage; storage/CAS errors still propagate unchanged.
  const seen = new Set();
  let coverage;
  for (let batch = 0; batch < 200; batch++) {
    coverage = await _coverAnnotationIndexBatch(provider, scope, kind);
    if (coverage.complete) return coverage;
    const progress = JSON.stringify([coverage.cursor, coverage.revision]);
    if (seen.has(progress)) break;
    seen.add(progress);
  }
  return coverage;
}

// 同じ画面から出す注釈の読み書き（一覧・作成・更新・復元・削除）は、前の1件が終わってから次を始める。
// 続けて取り消し・やり直しを押した時や、保存の途中で一覧を読み直した時に、互いの照合（409・410）で
// 失敗しないようにする。待ちが無い通常の1件は、これまでと同じ通信のまま直ちに実行する。

async function _listAnnotationRecords(provider, query) {
  const contract = window.MeldexSystemStorage;
  const records = [];
  const seenIds = new Set();
  const scopeOwnersById = new Map();
  let scopes;
  try {
    // Always enumerate the complete authorized scope set. Nested/shared
    // management roots may contain typed tombstones or duplicate IDs, so a
    // path-derived single-scope shortcut is not safe for reads or mutations.
    scopes = await _annotationScopes(provider);
  } catch (error) { throw _annotationUnavailable(error, 'scope解決'); }
  let effectiveQuery = query;
  let queriedRawTarget = query?.providerId && query.scopeDescriptor?.boundary && query.targetPath
    ? _annotationTargetResolver().sourcePath(query.targetPath) : '';
  let targetProbe = { supported: false, exists: null, id: '', rev: '' };
  if (query && query.targetPath && !query.providerId && !query.folderPrefix && typeof _probeAnnotationFileMeta === 'function') {
    queriedRawTarget = typeof _normalizeFolderPath === 'function'
      ? _normalizeFolderPath(String(query.targetPath).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1'))
      : String(query.targetPath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
    targetProbe = await _probeAnnotationFileMeta(provider, queriedRawTarget);
    if (targetProbe.id) {
      effectiveQuery = { ...query, providerId: targetProbe.id, includeLegacyPath: true };
    }
  }
  for (const scope of scopes) {
    if (effectiveQuery?.scopeDescriptor && typeof scope.adapter?.describe === 'function') {
      const actual = await scope.adapter.describe();
      const expected = effectiveQuery.scopeDescriptor;
      if (String(actual?.boundary || '') !== String(expected?.boundary || '')
          || String(actual?.namespace_kind || '') !== String(expected?.namespace_kind || '')
          || String(actual?.management_root || '') !== String(expected?.management_root || '')) continue;
    }
    let stored = [];
    let knownIds = null;
    try {
      const kind = contract.SystemStorageKind.ANNOTATIONS;
      if (effectiveQuery && (effectiveQuery.bulk || effectiveQuery.annId || effectiveQuery.targetId || effectiveQuery.targetPath || effectiveQuery.providerId)) {
        const coverage = await _ensureAnnotationIndexCoverage(provider, scope, kind);
        if (!coverage.complete) {
          const error = new Error('アノテートmetadata indexを構築中です。再試行してください');
          error.status = 503; error.code = 'annotation_index_incomplete'; throw error;
        }
        const selection = coverage.empty
          ? { ids: [], knownIds: [] }
          : await _annotationTargetResolver().indexSelection(scope.adapter, kind, effectiveQuery);
        const ids = selection.ids;
        knownIds = selection.knownIds;
        for (const id of ids) {
          const item = await scope.adapter.load(kind, id);
          if (item) stored.push(item);
        }
      } else {
        let cursor = '';
        do {
          if (typeof scope.adapter.listDocumentHeaders !== 'function') throw new Error('metadata header API unavailable');
          const page = await scope.adapter.listDocumentHeaders(kind, { cursor, limit: 100 });
          for (const header of page.entries || []) {
            if (header.documentId === _annotationTargetResolver().INDEX_ID) continue;
            const item = await scope.adapter.load(kind, header.documentId);
            if (item) stored.push(item);
          }
          cursor = page.complete ? '' : page.cursor;
          if (!page.complete && !cursor) throw new Error('metadata cursor missing');
        } while (cursor);
      }
    } catch (error) { throw _annotationUnavailable(error, '一覧読込'); }
    for (const id of knownIds || await _annotationTargetResolver().indexedKnownIds(
      scope.adapter, contract.SystemStorageKind.ANNOTATIONS,
    )) {
      const key = String(id);
      const owners = scopeOwnersById.get(key) || new Set();
      owners.add(String(scope.scopeKey || scope.adapter?.describe?.().boundary || 'unknown'));
      scopeOwnersById.set(key, owners);
      if (owners.size > 1) {
        const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
        error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
      }
      seenIds.add(key);
    }
    for (const item of stored) {
      let payload = item?.payload;
      let migrated;
      // This typed record remains authoritative over its old path even if it
      // is deleted between the index read and target resolution below.
      if (payload && typeof payload === 'object' && payload.id) seenIds.add(String(payload.id));
      if (_annotationDeleted(payload)) continue;
      if (payload && typeof payload === 'object' && payload.id) {
        try { migrated = await _migrateAnnotationStoredRecord(provider, scope.adapter, String(payload.id)); }
        catch (error) {
          if (error?.status === 410 && error?.meldexCode === 'annotation_record_deleted') continue;
          throw error;
        }
        payload = migrated.record?.payload;
        if (!payload || _annotationDeleted(payload)) continue;
      }
      if (payload && typeof payload === 'object' && payload.id) {
        const id = String(payload.id);
        if (records.some(existing => String(existing.id) === id)) {
          const error = new Error('同じアノテートIDが複数の管理スコープに存在します');
          error.status = 409; error.code = 'annotation_scope_ambiguous'; throw error;
        }
        const recordPid = String(payload.target_provider_id || payload.target_canonical?.provider_id || '').trim();
        if (recordPid && effectiveQuery?.providerId && effectiveQuery.providerId !== recordPid) continue;
        if (query?.targetPath && !effectiveQuery?.providerId && targetProbe.supported && targetProbe.exists === false
            && recordPid && !_annotationFlag(payload.orphan)) {
          continue;
        }
        if (effectiveQuery?.providerId && effectiveQuery.includeLegacyPath
            && !recordPid
            && _normalizeFolderPath(payload.target_path || '') === _normalizeFolderPath(effectiveQuery.targetPath || '')) {
          const alias = window.MeldexCloudPathAlias;
          if (typeof alias?.hasDifferentIdentity === 'function') {
            const different = await alias.hasDifferentIdentity(
              provider, _annotationTargetResolver().sourcePath(payload.target_path), effectiveQuery.providerId,
            );
            if (different) continue;
          }
        }
        if (queriedRawTarget && recordPid && effectiveQuery?.providerId === recordPid && typeof _projectAnnotationPath === 'function') {
          payload = _projectAnnotationPath(payload, queriedRawTarget);
        } else if (!query?.targetPath && payload.target_path && typeof _projectAnnotationPath === 'function') {
          const resolver = _annotationTargetResolver();
          const curSource = typeof resolver?.sourcePath === 'function'
            ? resolver.sourcePath(payload.target_path)
            : String(payload.target_path).replace(/(\.pdf)#page=[1-9]\d*$/i, '$1');
          const byPid = typeof _annotationMovedPathByProviderId !== 'undefined' ? _annotationMovedPathByProviderId : null;
          const byOld = typeof _annotationMovedPathByOldPath !== 'undefined' ? _annotationMovedPathByOldPath : null;
          // A fresh typed resolution supersedes aliases from a previous move.
          let relocatedSource = migrated.currentPath || (recordPid ? byPid?.get(recordPid) : byOld?.get(curSource)) || '';
          if (!relocatedSource && recordPid && typeof provider?.resolveFileIdentity === 'function' && typeof _probeAnnotationFileMeta === 'function') {
            const checkCur = await _probeAnnotationFileMeta(provider, curSource);
            if (checkCur.supported && (!checkCur.exists || (checkCur.id && checkCur.id !== recordPid))) {
              relocatedSource = await provider.resolveFileIdentity(recordPid, curSource, { kind: 'file' }).catch(() => '') || '';
            }
          }
          if (relocatedSource && relocatedSource !== curSource) {
            payload = _projectAnnotationPath(payload, relocatedSource);
          }
        }
        if (migrated.record.revision != null) {
          _annotationReadVersions.set(payload, { scope: scope.adapter.describe(), revision: migrated.record.revision });
        }
        records.push(payload); seenIds.add(id);
      }
    }
  }
  return records;
}

function _annotationRef(record) {
  const ref = _annotationJsonField(record?.target_ref, null);
  return ref && typeof ref === 'object' ? ref : {};
}

function _annotationMatchesOrphan(record, body, cascade) {
  if (!record || _annotationFlag(record.orphan)) return false;
  const targetKind = String(body?.target_kind || '');
  const itemId = String(body?.item_id || '');
  const colId = String(body?.col_id || '');
  const targetFile = _normalizeFolderPath(body?.target_file || '');
  if (!targetKind || !itemId) return false;
  const ref = _annotationRef(record);
  if (targetFile && _normalizeFolderPath(ref.file || record.target_path || '') !== targetFile) return false;

  const kind = String(record.target_kind || '');
  const directKindOk = targetKind === 'sheet_col'
    ? (kind === 'sheet_col' || kind === 'sheet_cell')
    : kind === targetKind;
  if (directKindOk) {
    if ((targetKind === 'note_line' || targetKind === 'scriptnote_line') && String(ref.lineId || '') === itemId) return true;
    if (targetKind === 'board_card' && String(ref.cardId || '') === itemId) return true;
    if (targetKind === 'board_line' && String(ref.lineId || '') === itemId) return true;
    if (targetKind === 'sheet_entry' && String(ref.entryId || '') === itemId) return true;
    if (targetKind === 'sheet_cell' && String(ref.entryId || '') === itemId && (!colId || String(ref.colId || '') === colId)) return true;
    if (targetKind === 'sheet_col' && String(ref.colId || '') === itemId) return true;
    if (targetKind === 'calendar_event' && String(ref.eventId || '') === itemId) return true;
  }

  if (!cascade || kind !== 'text_range' || !ref.container) return false;
  const container = ref.container;
  if ((targetKind === 'note_line' || targetKind === 'scriptnote_line' || targetKind === 'board_card' || targetKind === 'board_line' || targetKind === 'calendar_event')) {
    const containerId = container.id || container.lineId || container.cardId || '';
    return String(container.kind || '') === targetKind && String(containerId || '') === itemId;
  }
  if (targetKind === 'sheet_cell') {
    return String(container.kind || '') === 'sheet_cell'
      && String(container.entryId || '') === itemId
      && (!colId || String(container.colId || '') === colId);
  }
  if (targetKind === 'sheet_entry') {
    return String(container.kind || '') === 'sheet_cell' && String(container.entryId || '') === itemId;
  }
  if (targetKind === 'sheet_col') {
    return String(container.kind || '') === 'sheet_cell' && String(container.colId || '') === itemId;
  }
  return false;
}

function _annotationPathMatches(path, targetPath, isFolder) {
  const normalized = _annotationTargetResolver().sourcePath(path);
  const target = _normalizeFolderPath(targetPath);
  if (!normalized || !target) return false;
  return normalized === target || (!!isFolder && normalized.startsWith(target + '/'));
}

function _rewriteAnnotationPath(path, oldPath, newPath, isFolder) {
  const normalized = _normalizeFolderPath(path);
  const oldNormalized = _normalizeFolderPath(oldPath);
  const newNormalized = _normalizeFolderPath(newPath);
  if (!normalized || !oldNormalized) return normalized;
  const source = _annotationTargetResolver().sourcePath(normalized);
  if (source === oldNormalized) return newNormalized + normalized.slice(source.length);
  if (isFolder && normalized.startsWith(oldNormalized + '/')) return newNormalized + normalized.slice(oldNormalized.length);
  return normalized;
}

async function _updateAnnotationsForPathMutation(provider, event) {
  const action = String(event?.action || '');
  const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
  const newPath = _normalizeFolderPath(event?.newPath || '');
  const isFolder = !!event?.isFolder;
  if (!oldPath || (action !== 'delete' && !newPath)) return { ok: true, updated: 0 };
  const now = _nowIso();
  let updated = 0;
  const plan = Array.isArray(event?.annotationPlan)
    ? event.annotationPlan
    : await _prepareAnnotationsForPathMutation(provider, { oldPath, newPath, isFolder, action });
  const rebound = new Set();
  for (const prepared of plan) {
    const record = prepared.record;
    let changed = false;
    const ref = _annotationRef(record);
    const recordPaths = [
      record.target_path,
      ref.file,
      ref.path,
      ref.targetPath,
      ref.target_path,
    ].filter(Boolean);
    const matches = recordPaths.some(path => _annotationPathMatches(path, oldPath, isFolder));
    if (!matches) continue;

    if (action === 'delete') {
      const saved = await _annotationTargetResolver().markStoredRecordOrphan({
        adapter: prepared.scope.adapter,
        kind: window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
        documentId: String(record.id), oldPath: record.target_path,
      });
      await _annotationTargetResolver().indexUpsert(
        prepared.scope.adapter, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, saved.payload,
      );
      Object.assign(record, saved.payload);
      changed = true;
    } else if (action === 'rename' || action === 'move') {
      if (record.target_path) {
        const nextTargetPath = _rewriteAnnotationPath(record.target_path, oldPath, newPath, isFolder);
        if (nextTargetPath !== _normalizeFolderPath(record.target_path)) {
          if (record.target_identity) {
            const resolver = _annotationTargetResolver();
            const key = JSON.stringify([prepared.boundary, record.target_identity, resolver.sourcePath(record.target_path),
              resolver.sourcePath(nextTargetPath), prepared.oldProviderIdentity]);
            if (!rebound.has(key)) {
              await resolver.rebindClaimAfterMove({
                provider, adapter: prepared.scope.adapter, boundary: prepared.boundary,
                targetIdentity: record.target_identity, oldPath: record.target_path,
                newPath: nextTargetPath, oldProviderIdentity: prepared.oldProviderIdentity,
              });
              rebound.add(key);
            }
          }
          const saved = await _annotationTargetResolver().rewriteStoredRecordAfterMove({
            adapter: prepared.scope.adapter,
            kind: window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS,
            documentId: String(record.id), oldPath: record.target_path, newPath: nextTargetPath,
            targetId: nextTargetPath ? _fnvFileId(nextTargetPath) : '',
            operationId: `annotation-${action}:${record.id}:${oldPath}`,
          });
          await _annotationTargetResolver().indexUpsert(
            prepared.scope.adapter, window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS, saved.payload,
          );
          Object.assign(record, saved.payload);
          changed = true;
        }
      }
      ['file', 'path', 'targetPath', 'target_path'].forEach((key) => {
        if (!ref[key]) return;
        const rewritten = _rewriteAnnotationPath(ref[key], oldPath, newPath, isFolder);
        if (rewritten !== _normalizeFolderPath(ref[key])) {
          ref[key] = rewritten;
          changed = true;
        }
      });
      if (changed) record.target_ref = ref;
    }
    if (!changed) continue;
    record.modified = now;
    record.modified_at = now;
    updated += 1;
  }
  return { ok: true, updated };
}

async function _prepareAnnotationsForPathMutation(provider, event) {
  const oldPath = _normalizeFolderPath(event?.oldPath || event?.path || '');
  const newPath = _normalizeFolderPath(event?.newPath || '');
  const action = String(event?.action || 'move');
  const isFolder = !!event?.isFolder;
  if (!oldPath) return [];
  const records = await _listAnnotationRecords(provider, {
    targetPath: oldPath, folderPrefix: isFolder, includePdfPages: true, allMatches: true,
  });
  const plan = [];
  const scopesBySource = new Map(), proofsBySource = new Map();
  for (const record of records) {
    if (!_annotationPathMatches(record.target_path, oldPath, isFolder)) continue;
    const resolver = _annotationTargetResolver();
    const source = resolver.sourcePath(record.target_path);
    let scope;
    try {
      scope = scopesBySource.get(source);
      if (!scope) {
        scope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, source);
        scopesBySource.set(source, scope);
      }
    } catch (error) { throw _annotationUnavailable(error, '移動scope解決'); }
    const boundary = scope.adapter?.describe?.().boundary;
    if (!boundary) throw _annotationUnavailable(new Error('adapter boundary missing'), '移動scope解決');
    const kind = window.MeldexSystemStorage.SystemStorageKind.ANNOTATIONS;
    let stored = await scope.adapter.load(kind, String(record.id));
    if (!stored) {
      if (!newPath || !new Set(['rename', 'move', 'delete']).has(action)) {
        throw Object.assign(new Error('legacyアノテートを安全に移行できません'), { status: 409 });
      }
      const nextTargetPath = _rewriteAnnotationPath(record.target_path, oldPath, newPath, isFolder);
      stored = await _annotationTargetResolver().prepareLegacyRecordForMove({
        provider, adapter: scope.adapter, boundary, kind, record,
        oldPath: record.target_path, newPath: nextTargetPath,
        operationId: `annotation-${action}:${record.id}:${record.target_path}:${nextTargetPath}`,
      });
      await _annotationTargetResolver().indexUpsert(scope.adapter, kind, stored.payload);
      Object.assign(record, stored.payload);
    }
    if (!proofsBySource.has(source)) {
      proofsBySource.set(source, await resolver.freshProviderIdentity(provider, source));
    }
    const oldProviderIdentity = proofsBySource.get(source);
    plan.push({ record, scope, boundary, oldProviderIdentity });
  }
  return plan;
}
