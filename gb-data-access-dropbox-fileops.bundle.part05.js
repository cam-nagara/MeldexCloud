// 保存の前処理が読む編集履歴は、対象パスのものだけ（記録名の先頭が対象パスのハッシュ）。
// 種別全体を読むと、無関係な履歴・フォルダの控え（実データで3199件・307MB）を保存のたびに
// ダウンロードし、スマホのクイックメモ送信が終わらなかった（2026-11-26）。
// 移動で付け替えた記録は元の名前のままなので、ここでは読まない（直前の編集者の判定と
// 未確定の記録の回収が、移動後の最初の1回だけ効かない。内容は失われない）。
function _editRecordPrefix(path) {
  return `edit-${_fnvFileId(_normalizeFolderPath(path))}-`;
}

async function _reconcileCloudEditIntents(provider, path, currentContent, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.includeAllRecords ? undefined : {provider, path:normalized});
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const records = await adapter.listDocuments(kind, options.includeAllRecords
    ? undefined : { documentIdPrefix: _editRecordPrefix(normalized) });
  const currentHash = _contentHistoryHash(currentContent);
  let changed = false;
  for (const row of records) {
    const payload = row?.payload || {};
    if (payload.object_type !== 'edit-record' || payload.original_relative_path !== normalized
        || payload.committed || payload.aborted) continue;
    const intentAge = Date.now() - Date.parse(payload.timestamp || '');
    // 書こうとした内容が今の本文と一致していれば、その保存は成立している。保存直後に
    // 画面を閉じて確定が終わらなかった記録も、何日後でもここで確定する（期限切れ扱いに
    // して履歴から落とさない）。
    const contentWritten = payload.planned_content_hash === currentHash;
    if (!contentWritten && (!Number.isFinite(intentAge) || intentAge > 24 * 60 * 60 * 1000)) {
      changed = true;
      await _markSharedEditMutationPending(provider, adapter, row).catch(() => null);
      const saved = await adapter.save(kind, row.documentId, {
        ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'expired_intent',
      }, { expectedRevision: row.revision }).catch(() => null);
      if (saved) await _protectSharedEditRevision(provider, adapter, saved).catch(() => null);
      continue;
    }
    if (payload.planned_content_hash !== currentHash) continue;
    changed = true;
    await _markSharedEditMutationPending(provider, adapter, row).catch(() => null);
    const saved = await adapter.save(kind, row.documentId, {
      ...payload, committed: true, committed_at: _nowIso(), recovered_from_intent: true,
    }, { expectedRevision: row.revision }).catch(() => null);
    if (saved) await _protectSharedEditRevision(provider, adapter, saved).catch(() => null);
  }
  // 何も書き換えなかった時だけ、読んだ一覧を直後の処理で使い回せるように返す。
  return { adapter, kind, records: changed ? null : records };
}

async function _prepareCloudFileEdit(provider, path, currentContent, nextContent, actor, sourceRevision, exists, options = {}) {
  const normalized = _normalizeFolderPath(path);
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const actorScopeKey = await _editHistoryActorScopeKey(adapter, normalized);
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) {
    await _reconcileCloudEditIntents(provider, normalized, currentContent);
    return { adapter, kind, skipped: true, eventId: '', documentId: '', payload: null };
  }
  const actorToken = _actorIdentityToken(actor);
  const knownActor = exists && options.snapshotKind !== 'folder' && actorScopeKey
    ? _lastKnownEditActors.get(actorScopeKey)
    : null;
  if (knownActor && actorToken && knownActor.token === actorToken) {
    return {
      deferredSameActor: true,
      provider, adapter, kind, actorScopeKey,
      path: normalized, currentContent, nextContent, actor, sourceRevision, options,
    };
  }
  const reconciled = await _reconcileCloudEditIntents(provider, normalized, currentContent);
  const latest = (await _listSharedEditRecords(provider, normalized, false, {
    skipIntegrity: true, records: reconciled.records, documentIdPrefix: _editRecordPrefix(normalized),
  }))[0]?.payload || {};
  const previous = latest.actor_id ? latest : actor;
  const transition = !!(latest.actor_id && actor.actor_id && latest.actor_id !== actor.actor_id);
  if (exists && options.snapshotKind !== 'folder' && !transition && actorToken && actorScopeKey) {
    _rememberLastKnownEditActor(actorScopeKey, actor);
    return {
      deferredSameActor: true,
      provider, adapter, kind, actorScopeKey,
      path: normalized, currentContent, nextContent, actor, sourceRevision, options,
    };
  }
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(normalized, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    timestamp: _nowIso(), ...actor, action: exists ? 'update_body' : 'create_file',
    file_kind: String(options.fileKind || _historyFileKind(normalized, nextContent)),
    entity_name: _splitNameAndExt(_basename(normalized)).stem,
    property_name: String(options.propertyName || ''),
    body_diff_summary: String(options.bodyDiffSummary || _historyDiffSummary(currentContent, nextContent)).slice(0, 1000),
    planned_content_hash: _contentHistoryHash(nextContent), previous_revision: String(sourceRevision || ''),
    committed: false, committed_at: '', committed_revision: '', aborted: false,
    integrity_schema_version: 1,
  };
  const accountOpts = await _editHistorySaveAccountOpts();
  const intent = await adapter.save(kind, documentId, payload, {
    expectedRevision: null,
    baseRecordMissing: true,
    ...accountOpts,
  });
  if (_isSharedHistoryOwner()) {
    let protectedIntent = null;
    let protectionError = null;
    try {
      protectedIntent = await _protectSharedEditRevision(provider, adapter, intent);
    } catch (error) {
      protectionError = error;
    }
    if ((!protectedIntent?.ok && !protectedIntent?.skipped) || protectionError) {
      await adapter.save(kind, documentId, {
        ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'owner_signature_failed',
      }, { expectedRevision: intent?.revision || undefined, baseRecord: intent, ...accountOpts }).catch(() => null);
      throw protectionError || new Error('変更レコードへ管理者署名を保存できませんでした');
    }
  } else {
    await _protectSharedEditRevision(provider, adapter, intent).catch(() => null);
  }
  const metadata = _snapshotActorMetadata(
    previous, actor, transition ? 'before_editor_transition' : 'before_write',
    eventId, transition ? actor : null, sourceRevision,
  );
  try {
    const snapshotPath = _normalizeFolderPath(options.snapshotPath || normalized);
    if (options.snapshotKind === 'folder') {
      if (transition) await _saveFolderVersion(provider, snapshotPath, {
        auto: true, label: '編集者交代前', metadata,
      });
    } else if (exists && transition) {
      await _saveFileVersion(provider, snapshotPath, {
        auto: true, label: '編集者交代前', max_auto: 30,
        expectedRevision: sourceRevision, metadata,
      });
    }
  } catch (error) {
    await _markSharedEditMutationPending(provider, adapter, intent).catch(() => null);
    const aborted = await adapter.save(kind, documentId, {
      ...payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'snapshot_failed',
    }, { expectedRevision: intent?.revision || undefined, baseRecord: intent, ...accountOpts }).catch(() => null);
    if (aborted) await _protectSharedEditRevision(provider, adapter, aborted).catch(() => null);
    throw error;
  }
  return { provider, adapter, kind, documentId, intentRevision: intent?.revision || '', payload, eventId, intentRecord: intent, actorScopeKey, actor };
}

// 同一操作者の連続保存では、履歴レコード作成・署名を保存応答の後ろでファイル単位に集約する。
const _lastKnownEditActors = new Map();
const _coalescedEditHistoryQueues = new Map();

try {
  for (const eventName of ['meldex:dropbox-auth-session-changed', 'meldex:workspaces-changed']) {
    window.addEventListener?.(eventName, () => {
      _lastKnownEditActors.clear();
      _coalescedEditHistoryQueues.clear();
    });
  }
} catch {}

async function _editHistoryActorScopeKey(adapter, normalizedPath) {
  try {
    const desc = await adapter?.describe?.();
    const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
    return JSON.stringify([
      accountId,
      String(desc?.boundary || ''),
      String(desc?.management_root || ''),
      String(desc?.namespace_kind || ''),
      normalizedPath,
    ]);
  } catch {
    return normalizedPath ? `default:${normalizedPath}` : '';
  }
}

function _actorIdentityToken(actor) {
  const id = String(actor?.actor_id || '').trim();
  if (id) return `id:${id}`;
  const user = String(actor?.user || '').trim();
  return `user:${user || 'anonymous'}`;
}

function _rememberLastKnownEditActor(actorScopeKey, actor) {
  const token = _actorIdentityToken(actor);
  if (!actorScopeKey || !token) return;
  if (_lastKnownEditActors.size >= 1024) {
    const oldest = _lastKnownEditActors.keys().next().value;
    if (oldest) _lastKnownEditActors.delete(oldest);
  }
  _lastKnownEditActors.set(actorScopeKey, {
    token,
    actor_id: String(actor?.actor_id || ''),
    user: String(actor?.user || 'anonymous'),
  });
}

async function _editHistorySaveAccountOpts() {
  const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
  return accountId ? { expectedAccountId: accountId, reuseLoadedBaseWithExpectedAccount: true } : {};
}

async function _writeCommittedSameActorEditRecord(item) {
  const { provider, adapter, kind, path: normalized, currentContent, nextContent, actor, sourceRevision, committedRevision, options = {} } = item;
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) return false;
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(normalized, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    timestamp: _nowIso(), ...actor, action: 'update_body',
    file_kind: String(options.fileKind || _historyFileKind(normalized, nextContent)),
    entity_name: _splitNameAndExt(_basename(normalized)).stem,
    property_name: String(options.propertyName || ''),
    body_diff_summary: String(options.bodyDiffSummary || _historyDiffSummary(currentContent, nextContent)).slice(0, 1000),
    planned_content_hash: _contentHistoryHash(nextContent), previous_revision: String(sourceRevision || ''),
    committed: true, committed_at: _nowIso(), committed_revision: String(committedRevision || ''), aborted: false,
    integrity_schema_version: 1,
  };
  const accountOpts = await _editHistorySaveAccountOpts();
  const saved = await adapter.save(kind, documentId, payload, {
    expectedRevision: null,
    baseRecordMissing: true,
    ...accountOpts,
  });
  await _protectSharedEditRevision(provider, adapter, saved);
  return false;
}

function _enqueueCoalescedSameActorEdit(prepared, committedRevision) {
  const key = prepared.actorScopeKey || `path:${prepared.path}`;
  _rememberLastKnownEditActor(key, prepared.actor);
  const incoming = {
    provider: prepared.provider,
    adapter: prepared.adapter,
    kind: prepared.kind,
    path: prepared.path,
    currentContent: prepared.currentContent,
    nextContent: prepared.nextContent,
    actor: prepared.actor,
    sourceRevision: prepared.sourceRevision,
    committedRevision: String(committedRevision || ''),
    options: prepared.options || {},
  };
  const existing = _coalescedEditHistoryQueues.get(key);
  if (existing) {
    if (existing.pending) {
      existing.pending.nextContent = incoming.nextContent;
      existing.pending.committedRevision = incoming.committedRevision;
      existing.pending.actor = incoming.actor;
      existing.pending.options = incoming.options;
    } else {
      existing.pending = incoming;
    }
    return Promise.resolve(false);
  }
  const state = { pending: incoming };
  _coalescedEditHistoryQueues.set(key, state);
  const runner = (async () => {
    let anyFailed = false;
    try {
      while (state.pending) {
        const nextItem = state.pending;
        state.pending = null;
        try {
          await _writeCommittedSameActorEditRecord(nextItem);
        } catch {
          anyFailed = true;
        }
      }
      if (anyFailed && typeof showStatus === 'function') {
        showStatus('本文は保存しました。変更履歴は接続回復後に同期します', true);
      }
      return anyFailed;
    } finally {
      if (_coalescedEditHistoryQueues.get(key) === state) _coalescedEditHistoryQueues.delete(key);
      _pendingEditFinalizations.delete(runner);
      _pendingEditFinalizationScopes.delete(runner);
    }
  })();
  _pendingEditFinalizationScopes.set(runner, { provider: prepared.provider, path: prepared.path });
  _pendingEditFinalizations.add(runner);
  return Promise.resolve(false);
}

// 本文の保存が終わった後の「履歴の確定」は、通信を10回以上（実測で約15秒）使う。
// 本文はこの時点で保存済みなので、確定は裏で続け、保存の完了を待たせない。
// 確定が終わる前に同じ履歴を読む処理（次の保存・履歴表示・移動に伴う付け替え）は、
// _awaitPendingEditFinalizations で先に完了を待つので、順序は従来と変わらない。
// 確定できなかった場合は従来どおり、次回の保存時に内容の一致で回収される。
const _pendingEditFinalizations = new Set();
const _pendingEditFinalizationScopes = new WeakMap();

const PENDING_EDIT_FINALIZATION_WAIT_MS = 45000;

async function _awaitPendingEditFinalizations(target) {
  const paths = (target?.moves
    ? target.moves.flatMap(({ oldPath, newPath, isFolder }) => [
      { path: oldPath, isFolder }, { path: newPath, isFolder },
    ])
    : [{ path: target?.path }]
  ).map(({ path, isFolder }) => ({ path: _normalizeFolderPath(path || '').toLowerCase(), isFolder }))
    .filter(({ path }) => path);
  const deadline = Date.now() + PENDING_EDIT_FINALIZATION_WAIT_MS;
  while (_pendingEditFinalizations.size) {
    const pending = [..._pendingEditFinalizations].filter(promise => {
      if (!target?.provider || !paths.length) return true;
      const scope = _pendingEditFinalizationScopes.get(promise);
      // Unknown scopes remain conservative. Global history/exit callers still wait for all.
      if (!scope?.provider || !scope.path) return true;
      if (scope.provider !== target.provider) return false;
      const pendingPath = scope.path.toLowerCase();
      return paths.some(({ path, isFolder }) => pendingPath === path || (isFolder && pendingPath.startsWith(path + '/')));
    });
    if (!pending.length) return;
    const remaining = deadline - Date.now();
    // 通信が返らず確定が終わらない場合でも、以後の保存や履歴表示を止め続けない。
    // 待ちきれなかった記録は未確定のまま残り、次回の保存時に内容の一致で回収される。
    if (remaining <= 0) return;
    const settled = Promise.allSettled(pending);
    await (typeof setTimeout === 'function'
      ? Promise.race([settled, new Promise(resolve => setTimeout(resolve, remaining))])
      : settled);
  }
}

// 確定が終わる前に画面を閉じようとしたら、ブラウザの離脱確認を出す。
try {
  window.addEventListener?.('beforeunload', (event) => {
    if (!_pendingEditFinalizations.size) return;
    event.preventDefault();
    event.returnValue = '';
  });
} catch {}

function _commitCloudFileEdit(prepared, committedRevision) {
  if (!prepared || prepared.skipped) return Promise.resolve(false);
  if (prepared.deferredSameActor) return _enqueueCoalescedSameActorEdit(prepared, committedRevision);
  if (prepared.actorScopeKey && prepared.actor) _rememberLastKnownEditActor(prepared.actorScopeKey, prepared.actor);
  const finalization = _finalizeCloudFileEdit(prepared, committedRevision).then((pending) => {
    if (pending && typeof showStatus === 'function') {
      showStatus('本文は保存しました。変更履歴は接続回復後に同期します', true);
    }
    return pending;
  }).catch(() => true).finally(() => {
    _pendingEditFinalizations.delete(finalization);
    _pendingEditFinalizationScopes.delete(finalization);
  });
  _pendingEditFinalizationScopes.set(finalization, {provider:prepared.provider,
    path:_normalizeFolderPath(prepared.payload?.original_relative_path || '')});
  _pendingEditFinalizations.add(finalization);
  return Promise.resolve(false);
}

async function _finalizeCloudFileEdit(prepared, committedRevision) {
  if (!prepared || prepared.skipped) return false;
  try {
    const accountOpts = await _editHistorySaveAccountOpts();
    await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
    const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
      ...prepared.payload, committed: true, committed_at: _nowIso(),
      committed_revision: String(committedRevision || ''),
    }, {
      expectedRevision: prepared.intentRevision || undefined,
      baseRecord: prepared.intentRecord,
      ...accountOpts,
    });
    await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved);
    return false;
  } catch {
    return true;
  }
}

async function _abortCloudFileEdit(prepared) {
  if (!prepared || prepared.skipped || prepared.deferredSameActor || !prepared.documentId) return;
  const accountOpts = await _editHistorySaveAccountOpts();
  await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
  const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
    ...prepared.payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'content_write_failed',
  }, {
    expectedRevision: prepared.intentRevision || undefined,
    baseRecord: prepared.intentRecord,
    ...accountOpts,
  }).catch(() => null);
  if (saved) await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved).catch(() => null);
}

async function _trackCloudEdit(provider, options, mutation) {
  if (typeof mutation !== 'function') throw new Error('編集処理が指定されていません');
  const actor = options.actor || _versionActor(null, {});
  const prepared = await _prepareCloudFileEdit(
    provider,
    options.path,
    options.currentContent,
    options.nextContent,
    actor,
    options.sourceRevision || '',
    options.exists !== false,
    options,
  );
  let result;
  try {
    result = await mutation();
  } catch (error) {
    await _abortCloudFileEdit(prepared);
    throw error;
  }
  const pending = await _commitCloudFileEdit(prepared, options.committedRevision || '');
  if (result && typeof result === 'object') {
    result.history_recorded = !pending;
    result.history_sync_pending = pending;
  }
  return result;
}

window.MeldexSharedEditHistory = {
  actor: _versionActor,
  prepare: _prepareCloudFileEdit,
  commit: _commitCloudFileEdit,
  settled: _awaitPendingEditFinalizations,
  abort: _abortCloudFileEdit,
  track: _trackCloudEdit,
  fileKind: _historyFileKind,
  stableContent: _stableHistoryContent,
};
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
  const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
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
    _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
    await adapter.save(
      kind,
      record.documentId,
      { ...payload, original_relative_path: normalizedNew + suffix },
      { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
    );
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
  const accountId = await currentAccountId();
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
        await _runPostMutationStep(saveWarnings, 'version-history', () => adapter.save(
          kind, record.documentId, { ...payload, original_relative_path: next },
          { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) },
        ));
        for (const warnings of affected) warnings.push(...saveWarnings);
      }
    });
    for (const { warnings } of group) warnings.push(...groupWarnings);
  }
}

async function _canRelocateFileVersion(provider, payload, oldPath, providerId, checks) {
  if (!providerId) return true;
  if (payload.target_provider_id) return payload.target_provider_id === providerId;
  const key = JSON.stringify([oldPath, providerId]);
  if (!checks.has(key)) checks.set(key, _legacyVersionPathIsReused(provider, oldPath, providerId));
  return !(await checks.get(key));
}

const _relocationPathProjection = new Map();
const _relocationProjectionLoads = new Map();
window.addEventListener?.('meldex:dropbox-auth-session-changed', () => {
  _relocationPathProjection.clear();
  _relocationProjectionLoads.clear();
});

function _relocationVersionScopeKey(scope, accountId) {
  const parts = [accountId, scope?.environment, scope?.boundary, scope?.management_root, scope?.namespace_kind];
  return parts.every(Boolean) ? JSON.stringify(parts) : '';
}

function _rememberRelocationPath(key, revision, path) {
  _relocationPathProjection.set(key, { revision, path });
  if (_relocationPathProjection.size > 10000) {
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

async function _relocationVersionCandidates(adapter, kind, scopeKey, accountId, matches) {
  // Enumerate only headers. A warm projection lets us skip unchanged,
  // unrelated bodies; unknown or revision-changed headers are hydrated once
  // to establish the path projection. Never use document-ID prefixes: IDs are
  // intentionally stable across moves and retain their original path hash.
  if (!scopeKey || typeof adapter.listDocumentHeaders !== 'function' || typeof adapter.load !== 'function') return null;
  const headers = [];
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

function _matchesFileVersionSubject(payload, path, providerId) {
  return payload?.object_type === 'text-file' && (payload.target_provider_id
    ? payload.target_provider_id === providerId
    : payload.original_relative_path === path);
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

async function _legacyVersionPathIsReused(provider, path, providerId) {
  return !!providerId && !!await window.MeldexCloudPathAlias?.hasDifferentIdentity?.(provider, path, providerId);
}

async function _saveFileVersion(provider, path, options) {
  const normalized = _normalizeFolderPath(path);
  const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
  if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
    return { ok: true, skipped: true, reason: 'ordinary_write' };
  }
  const readIdentity = typeof provider.readBytesIdentityFresh === 'function';
  if (!readIdentity && (await _resolveEntryHandle(provider, normalized))?.kind !== 'file') {
    throw new Error(`ファイルが見つかりません: ${normalized}`);
  }
  const textFile = _isTextLikePath(normalized);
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
  };
  let documentId = `file-${_fnvFileId(subject || normalized)}-${_fnvFileId(versionName)}`;
  if (pointMetadata.restore_point_kind === 'periodic') {
    payload.content_hash = _contentHistoryHash((textFile ? content : binary.content_base64) + JSON.stringify(payload.annotation_snapshot));
    await _awaitPendingEditFinalizations();
    const rows = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
    const matching = rows.filter(row => {
      const value = row.payload || {};
      if (!_matchesFileVersionSubject(value, normalized, subject) || value.deleted_at) return false;
      const sameBucket = value.schedule_id === payload.schedule_id
        && value.schedule_bucket_id === payload.schedule_bucket_id;
      return sameBucket || value.content_hash === payload.content_hash;
    });
    const existing = matching.find(row => row.payload.target_provider_id) || matching[0];
    if (existing && (existing.payload.target_provider_id || !await _legacyVersionPathIsReused(provider, normalized, subject))) {
      return { ok: true, skipped: true, reason: 'unchanged_or_duplicate', version: existing.payload?.version_name || '' };
    }
    if (payload.schedule_id && payload.schedule_bucket_id) {
      documentId = `file-${_fnvFileId(subject || normalized)}-periodic-${_fnvFileId(`${payload.schedule_id}:${payload.schedule_bucket_id}`)}`;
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
  const pendingPaths = await _pendingMoveVersionPaths(provider, target.effectivePath, subject);
  const matching = entries.filter(({ payload }) => !payload.deleted_at
    && (_matchesFileVersionSubject(payload, target.effectivePath, subject) || _matchesPendingMoveVersion(payload, pendingPaths)));
  const legacyFiles = (await _listEntriesSafe(provider, _fileVersionDir(target.effectivePath)))
    .filter(entry => entry.handle.kind === 'file')
    .map(entry => ({ entry, info: _fileVersionInfoFromName(entry.name) }))
    .filter(({ info }) => info.created);
  // Preserve path-only history when the alias ledger proves the name now
