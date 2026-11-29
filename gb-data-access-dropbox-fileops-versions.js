/* gb-data-access-dropbox-fileops-versions.js
 *
 * gb-data-access-dropbox-fileops-core.js の続き(同じ関数スコープに連結される
 * 継続ファイル。IIFEはここでは開かない・閉じない。詳細は core.js 冒頭コメント参照)。
 *
 * 固有形式付随物廃止・管理データ一元化計画 Phase 0 監査ノート§5「切り出し範囲の
 * 決定」の④版クラスタ(ファイル版・フォルダ版の自動作成・一覧・復元・
 * 論理削除/復元)。フォルダ版のヘルパーは兄弟ファイル
 * gb-data-access-dropbox-fileops-folder-versions.js が担当し、このファイルの
 * 旧パス読取ヘルパーと共通管理領域アダプターを共有する。
 *
 * 版履歴は共通ストレージ層（種別 versions）へ内容とメタデータを保存する。
 * `_meldex/versions/files` / `_meldex/versions/folders` は移行時の読取・照合・
 * 検証済み削除にのみ使用し、通常運用では作成・更新しない。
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
const SHARED_EDIT_SIGNATURE_SCOPE = 'shared-edit-history';

function _versionActor(url, body) {
  const query = url?.searchParams;
  const snapshot = window.MeldexProfileIdentity?.getActorSnapshot?.() || {};
  return {
    actor_id: String(query?.get('_actor_id') || body?._actor_id || snapshot.actorId || '').trim(),
    user: String(query?.get('_user') || body?._user || snapshot.displayName || 'anonymous').trim() || 'anonymous',
    actor_kind: String(query?.get('_actor_kind') || body?._actor_kind || snapshot.kind || 'human'),
    actor_model: String(query?.get('_actor_model') || body?._actor_model || ''),
    actor_provider: String(query?.get('_actor_provider') || body?._actor_provider || ''),
    chat_session_id: String(query?.get('_chat_session_id') || body?._chat_session_id || ''),
    tool_name: String(query?.get('_tool_name') || body?._tool_name || 'cloud_file'),
  };
}

function _actorMetadata(actor, prefix) {
  return {
    [`${prefix}_id`]: String(actor?.actor_id || ''),
    [`${prefix}_display_name`]: String(actor?.user || 'anonymous'),
    [`${prefix}_kind`]: String(actor?.actor_kind || 'human'),
    [`${prefix}_model`]: String(actor?.actor_model || ''),
    [`${prefix}_provider`]: String(actor?.actor_provider || ''),
    [`${prefix}_session_id`]: String(actor?.chat_session_id || ''),
    [`${prefix}_tool`]: String(actor?.tool_name || ''),
  };
}

function _snapshotActorMetadata(previous, creator, reason, eventId, nextEditor, sourceRevision) {
  return {
    metadata_schema_version: 2,
    restore_point_kind: _restorePointKind(reason, true),
    snapshot_reason: String(reason || ''),
    source_revision: String(sourceRevision || ''),
    event_id: String(eventId || ''),
    ..._actorMetadata(previous, 'content_last_editor'),
    ..._actorMetadata(creator, 'snapshot_created_by'),
    ...(nextEditor ? _actorMetadata(nextEditor, 'next_editor') : {}),
  };
}

function _restorePointKind(labelOrReason, auto, metadata) {
  const explicit = String(metadata?.restore_point_kind || '');
  const allowed = new Set([
    'manual', 'periodic', 'before_restore', 'before_llm', 'before_editor_transition',
    'before_migration', 'before_bulk_operation', 'before_external_sync',
    'before_permanent_delete', 'before_conflict_resolution', 'disaster_recovery', 'legacy',
  ]);
  if (allowed.has(explicit)) return explicit;
  const text = `${labelOrReason || ''} ${metadata?.snapshot_reason || ''}`.toLowerCase();
  const rules = [
    ['before_editor_transition', ['before_editor_transition', '編集者交代']],
    ['before_restore', ['before_restore', 'pre_restore', '復元前', '復元直前']],
    ['before_llm', ['before_llm', 'llm', 'ai編集']],
    ['before_migration', ['before_migration', '移行前', '変換前', '取り込み前']],
    ['before_bulk_operation', ['before_bulk', '一括', 'bulk', 'replace']],
    ['before_external_sync', ['before_external_sync', '同期前', '取得前']],
    ['before_permanent_delete', ['before_permanent_delete', '完全削除前', '空にする前']],
    ['before_conflict_resolution', ['before_conflict', '競合解決前']],
    ['disaster_recovery', ['disaster_recovery', '災害復旧', '安全網']],
    ['periodic', ['periodic', '周期復元', '定期復元']],
  ];
  for (const [kind, tokens] of rules) {
    if (tokens.some(token => text.includes(token))) return kind;
  }
  return auto ? 'legacy' : 'manual';
}

function _restorePointMetadata(label, auto, metadata) {
  return {
    ...(metadata || {}),
    metadata_schema_version: Math.max(2, Number(metadata?.metadata_schema_version || 0)),
    restore_point_kind: _restorePointKind(label, auto, metadata),
  };
}

function _shouldCreateRestorePoint(label, auto, metadata) {
  if (!auto) return true;
  if (_restorePointKind(label, auto, metadata) !== 'legacy') return true;
  const text = String(label || '').toLowerCase();
  if (!text) return true;
  return text !== 'file write before' && text !== 'file write create before'
    && !text.endsWith('更新前') && !text.endsWith('作成前') && !text.endsWith('通常保存前');
}

function _stableHistoryContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  const canonicalize = value => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (typeof value === 'object') {
      return `{${Object.keys(value).sort().map(key =>
        `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  };
  return canonicalize(content);
}

function _contentHistoryHash(content) {
  return `fnv64:${_fnvFileId(_stableHistoryContent(content))}`;
}

function _historyFileKind(path, content) {
  const name = _basename(_normalizeFolderPath(path)).toLowerCase();
  const text = String(content || '').slice(0, 4000).toLowerCase();
  if (name.endsWith('.mel-scenario') || name.endsWith('.scriptnote.json')) return 'scenario';
  if (name.endsWith('.mel-board') || name.endsWith('.board.json')) return 'board';
  if (name.endsWith('.mel-form')) return 'form';
  if (name.endsWith('.mel-map')) return 'map';
  if (name.endsWith('.mel-sheet')) return 'sheet';
  if (name.endsWith('.md')) {
    if (text.includes('type: settings-entry')) return 'settings-entry';
    if (text.includes('type: calendar-event')) return 'calendar-event';
    if (text.includes('type: board')) return 'board';
    return 'note';
  }
  const ext = _splitNameAndExt(name).ext.replace(/^\./, '');
  return ext || 'file';
}

function _historyDiffSummary(before, after) {
  const previous = _stableHistoryContent(before);
  const current = _stableHistoryContent(after);
  if (previous === current) return '';
  const beforeLines = previous.split(/\r?\n/).length;
  const afterLines = current.split(/\r?\n/).length;
  const preview = current.replace(/\s+/g, ' ').trim().slice(0, 200);
  const delta = afterLines - beforeLines;
  return `行数 ${beforeLines} → ${afterLines} (${delta >= 0 ? '+' : ''}${delta})${preview ? ': ' + preview : ''}`;
}

function _editDocumentId(path, eventId) {
  return `edit-${_fnvFileId(_normalizeFolderPath(path))}-${_fnvFileId(eventId)}`;
}

function _isSharedHistoryOwner() {
  let role = '';
  try { role = String(window.MeldexKnowledgeCloudStore?.role?.() || '').toLowerCase(); } catch {}
  let workspace = null;
  try { workspace = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || null; } catch {}
  const workspaceRole = String(workspace?.access?.role || workspace?.role || workspace?.access || '').toLowerCase();
  return role === 'owner' || workspace?.isOwner === true || workspaceRole === 'owner';
}

async function _protectSharedEditRevision(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature || !record?.documentId) return { ok: false, skipped: true };
  const actor = record.payload || {};
  if (_isSharedHistoryOwner()) {
    return signature.signRecord?.(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
      managementAdapter: adapter,
      signer: String(actor.user || ''),
      createKey: true,
    });
  }
  return signature.markRecordPending?.(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
    requestedBy: String(actor.user || ''),
  });
}

async function _markSharedEditMutationPending(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature?.markRecordPending || !record?.documentId) return;
  await signature.markRecordPending(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
    requestedBy: String(record?.payload?.user || ''),
  });
}

async function _editRecordIntegrity(provider, adapter, record) {
  const signature = window.MeldexKnowledgeSignature;
  if (!signature?.verifyRecord) {
    return Number(record?.payload?.integrity_schema_version || 0) >= 1
      ? { ok: false, status: 'pending-owner-signature' }
      : { ok: false, status: 'legacy-unsigned' };
  }
  if (Number(record?.payload?.integrity_schema_version || 0) < 1) {
    return { ok: false, status: 'legacy-unsigned', reason: 'legacy-unsigned' };
  }
  if (!_isSharedHistoryOwner()) {
    const saved = await signature.readRecordSignature?.(
      provider, SHARED_EDIT_SIGNATURE_SCOPE, record.documentId, { managementAdapter: adapter },
    );
    return saved?.hmac
      ? { ok: false, status: 'owner-verification-required', reason: 'owner-key-not-distributed' }
      : { ok: false, status: 'pending-owner-signature', reason: 'pending-owner-signature' };
  }
  let result = await signature.verifyRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
    managementAdapter: adapter,
  });
  if (result?.status === 'pending-owner-signature' && _isSharedHistoryOwner()) {
    const signed = await signature.signRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
      managementAdapter: adapter,
      signer: String(record?.payload?.user || ''),
      createKey: true,
    }).catch(() => null);
    if (signed?.ok) {
      result = await signature.verifyRecord(provider, SHARED_EDIT_SIGNATURE_SCOPE, record, {
        managementAdapter: adapter,
      });
    }
  }
  return result || { ok: false, status: 'pending-owner-signature' };
}

// 所有者の保存のたびに行っていた「署名待ちの記録への自動署名」を、保存を待たせない形で
// 続ける。対象は新しい順に数件、同じファイルにつき一定間隔まで。
const _backgroundSignedAt = new Map();
const BACKGROUND_SIGN_INTERVAL_MS = 10 * 60 * 1000;
const BACKGROUND_SIGN_RECORD_LIMIT = 10;

function _signPendingEditRecordsInBackground(provider, adapter, path, records) {
  if (!_isSharedHistoryOwner() || !records?.length) return;
  const last = _backgroundSignedAt.get(path) || 0;
  if (Date.now() - last < BACKGROUND_SIGN_INTERVAL_MS) return;
  if (_backgroundSignedAt.size >= 500) _backgroundSignedAt.clear();
  _backgroundSignedAt.set(path, Date.now());
  const targets = records.slice(0, BACKGROUND_SIGN_RECORD_LIMIT);
  (async () => {
    for (const row of targets) {
      await _editRecordIntegrity(provider, adapter, row).catch(() => null);
    }
  })().catch(() => {});
}

async function _listSharedEditRecords(provider, path, recursive, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.skipIntegrity && !recursive ? {provider, path:normalized} : undefined);
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const records = options.records || await adapter.listDocuments(kind,
    options.documentIdPrefix ? { documentIdPrefix: options.documentIdPrefix } : undefined);
  const visible = records.filter(row => {
    const payload = row?.payload || {};
    const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
    return payload.object_type === 'edit-record'
      && (currentPath === normalized || (recursive && currentPath.startsWith(normalized + '/')))
      && payload.committed && !payload.aborted;
  }).sort((a, b) => String(b.payload?.committed_at || b.payload?.timestamp || '')
    .localeCompare(String(a.payload?.committed_at || a.payload?.timestamp || '')));
  // 保存の前処理は「直前の編集者」を知るために最新1件の内容を見るだけで、署名の検証結果は
  // 使わない。検証は履歴1件ごとに通信が発生し、保存のたびに履歴の件数ぶん遅くなっていた。
  // 履歴画面など検証結果を表示する呼び出しでは従来どおり全件を検証する。
  if (options.skipIntegrity) {
    _signPendingEditRecordsInBackground(provider, adapter, normalized, visible);
    return visible;
  }
  // 署名の確認は1件ごとに通信が要る。順番に行うと履歴が十数件を超えた時点で履歴画面が
  // 時間切れになっていたので、同時4件で進める。確認が取れた結果は同じ版の記録に限り
  // 2分間だけ使い回す（パネルを開き直すたびに全件を取り直さない）。
  let next = 0;
  const worker = async () => {
    while (next < visible.length) {
      const row = visible[next++];
      const memoKey = `${row.documentId}|${row.revision || ''}`;
      const memo = _verifiedIntegrityMemo.get(memoKey);
      if (memo && Date.now() - memo.at < 120000) { row.integrity = memo.result; continue; }
      row.integrity = await _editRecordIntegrity(provider, adapter, row).catch(() => ({
        ok: false, status: 'pending-owner-signature', reason: 'integrity-check-failed',
      }));
      if (row.integrity?.ok === true && row.revision) {
        if (_verifiedIntegrityMemo.size >= 5000) _verifiedIntegrityMemo.clear();
        _verifiedIntegrityMemo.set(memoKey, { at: Date.now(), result: row.integrity });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, visible.length) }, worker));
  return visible;
}
const _verifiedIntegrityMemo = new Map();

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
  const { adapter, kind, records } = await _reconcileCloudEditIntents(provider, normalized, currentContent);
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) {
    return { adapter, kind, skipped: true, eventId: '', documentId: '', payload: null };
  }
  const latest = (await _listSharedEditRecords(provider, normalized, false, {
    skipIntegrity: true, records, documentIdPrefix: _editRecordPrefix(normalized),
  }))[0]?.payload || {};
  const previous = latest.actor_id ? latest : actor;
  const transition = !!(latest.actor_id && actor.actor_id && latest.actor_id !== actor.actor_id);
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
  const intent = await adapter.save(kind, documentId, payload, { expectedRevision: null });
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
      }, { expectedRevision: intent?.revision || undefined }).catch(() => null);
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
    }, { expectedRevision: intent?.revision || undefined }).catch(() => null);
    if (aborted) await _protectSharedEditRevision(provider, adapter, aborted).catch(() => null);
    throw error;
  }
  return { provider, adapter, kind, documentId, intentRevision: intent?.revision || '', payload, eventId, intentRecord: intent };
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
  const normalized = target?.path ? _normalizeFolderPath(target.path) : '';
  const deadline = Date.now() + PENDING_EDIT_FINALIZATION_WAIT_MS;
  while (_pendingEditFinalizations.size) {
    const pending = [..._pendingEditFinalizations].filter(promise => {
      if (!target?.provider || !normalized) return true;
      const scope = _pendingEditFinalizationScopes.get(promise);
      // Unknown scopes remain conservative. Global history/exit callers still wait for all.
      return !scope?.provider || !scope.path || (scope.provider === target.provider && scope.path === normalized);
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
    await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
    const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
      ...prepared.payload, committed: true, committed_at: _nowIso(),
      committed_revision: String(committedRevision || ''),
    }, { expectedRevision: prepared.intentRevision || undefined });
    await _protectSharedEditRevision(prepared.provider, prepared.adapter, saved);
    return false;
  } catch {
    return true;
  }
}

async function _abortCloudFileEdit(prepared) {
  if (!prepared || prepared.skipped || !prepared.documentId) return;
  await _markSharedEditMutationPending(prepared.provider, prepared.adapter, prepared.intentRecord).catch(() => null);
  const saved = await prepared.adapter.save(prepared.kind, prepared.documentId, {
    ...prepared.payload, aborted: true, aborted_at: _nowIso(), abort_reason: 'content_write_failed',
  }, { expectedRevision: prepared.intentRevision || undefined }).catch(() => null);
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

async function _relocateVersionHistory(provider, oldPath, newPath, isFolder) {
  await _awaitPendingEditFinalizations();
  const normalizedOld = _normalizeFolderPath(oldPath);
  const normalizedNew = _normalizeFolderPath(newPath);
  if (!normalizedOld || normalizedOld === normalizedNew) return false;
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalizedOld);
  const records = await adapter.listDocuments(kind);
  let moved = 0;
  for (const record of records) {
    const payload = record?.payload || {};
    const current = _normalizeFolderPath(payload.original_relative_path || '');
    const matches = current === normalizedOld || (isFolder && current.startsWith(normalizedOld + '/'));
    if (!matches) continue;
    const suffix = current === normalizedOld ? '' : current.slice(normalizedOld.length);
    await adapter.save(
      kind,
      record.documentId,
      { ...payload, original_relative_path: normalizedNew + suffix },
      { expectedRevision: record.revision },
    );
    moved += 1;
  }
  return moved > 0;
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

async function _saveFileVersion(provider, path, options) {
  const normalized = _normalizeFolderPath(path);
  const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
  if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
    return { ok: true, skipped: true, reason: 'ordinary_write' };
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const textFile = _isTextLikePath(normalized);
  const versionName = _fileVersionName(normalized, options || {});
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  const expectedRevision = String(options?.expectedRevision || '');
  const revisionOf = value => String(value?.revision || value?.rev || value?.etag || '');
  const before = expectedRevision ? await provider.getMetadata(normalized) : null;
  const content = textFile ? await provider.readText(normalized) : '';
  const binary = textFile ? {} : await _versionFileBase64(provider, normalized);
  const after = expectedRevision ? await provider.getMetadata(normalized) : null;
  if (expectedRevision && (revisionOf(before) !== expectedRevision || revisionOf(after) !== expectedRevision)) {
    throw Object.assign(new Error('Version保存中にCloudファイルが変更されました'), { status: 409 });
  }
  const payload = {
    object_type: 'text-file',
    original_relative_path: normalized,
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
  let documentId = `file-${_fnvFileId(normalized)}-${_fnvFileId(versionName)}`;
  if (pointMetadata.restore_point_kind === 'periodic') {
    payload.content_hash = _contentHistoryHash((textFile ? content : binary.content_base64) + JSON.stringify(payload.annotation_snapshot));
    await _awaitPendingEditFinalizations();
    const rows = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
    const existing = rows.find(row => {
      const value = row.payload || {};
      if (value.object_type !== 'text-file' || value.original_relative_path !== normalized || value.deleted_at) return false;
      const sameBucket = value.schedule_id === payload.schedule_id
        && value.schedule_bucket_id === payload.schedule_bucket_id;
      return sameBucket || value.content_hash === payload.content_hash;
    });
    if (existing) {
      return { ok: true, skipped: true, reason: 'unchanged_or_duplicate', version: existing.payload?.version_name || '' };
    }
    if (payload.schedule_id && payload.schedule_bucket_id) {
      documentId = `file-${_fnvFileId(normalized)}-periodic-${_fnvFileId(`${payload.schedule_id}:${payload.schedule_bucket_id}`)}`;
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
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw Object.assign(new Error(`ファイルが見つかりません: ${normalized}`), { status: 404, code: 'file_missing' });
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  await _awaitPendingEditFinalizations();
  const entries = options.records || await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  if (typeof options.onManagementRecords === 'function') options.onManagementRecords(entries);
  const versions = [];
  for (const entry of entries) {
    const payload = entry.payload || {};
    if (payload.original_relative_path !== normalized || payload.object_type !== 'text-file' || payload.deleted_at) continue;
    const entryInfo = _fileVersionInfoFromName(payload.version_name);
    versions.push({
      name: payload.version_name,
      auto: !!payload.auto,
      label: payload.label || entryInfo.label,
      created: payload.created_at || entryInfo.created || '',
      modified: payload.created_at || '',
      file_kind: String(payload.file_kind || _historyFileKind(normalized, payload.content || '')),
      size: new TextEncoder().encode(payload.content || '').length,
      _modifiedMs: Date.parse(payload.created_at || '') || 0,
      ...Object.fromEntries(Object.entries(payload).filter(([key]) =>
        key === 'event_id' || key === 'snapshot_reason' || key === 'restore_point_kind'
        || key === 'content_hash' || key === 'stable_document_id' || key === 'schedule_id'
        || key === 'schedule_bucket_id' || key === 'transaction_id' || key === 'created_by'
        || key.startsWith('content_last_editor_')
        || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
    });
  }
  const known = new Set(versions.map(row => row.name));
  for (const entry of await _listEntriesSafe(provider, _fileVersionDir(normalized))) {
    if (entry.handle.kind !== 'file' || known.has(entry.name)) continue;
    const entryInfo = _fileVersionInfoFromName(entry.name);
    if (!entryInfo.created) continue;
    const stats = await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '', modifiedMs: 0 }));
    versions.push({
      name: entry.name,
      auto: entryInfo.auto,
      label: entryInfo.label,
      created: entryInfo.created || stats.modified || '',
      modified: stats.modified || '',
      size: stats.size || 0,
      _modifiedMs: stats.modifiedMs || Date.parse(entryInfo.created || '') || 0,
    });
  }
  versions.sort((a, b) => (b._modifiedMs || 0) - (a._modifiedMs || 0));
  return versions.map(({ _modifiedMs, ...row }) => row);
}

async function _buildCloudVersionTimeline(provider, url) {
  const path = _normalizeFolderPath(url.searchParams.get('target_path') || url.searchParams.get('path') || '');
  if (!path) return { ok: true, total: 0, entries: [] };
  const kinds = new Set(String(url.searchParams.get('kinds') || 'named,auto,edit').split(',').filter(Boolean));
  const entries = [];
  const target = await _resolveEntryHandle(provider, path);
  const folderTarget = target?.kind === 'directory';
  const includeFileVersions = !folderTarget && url.searchParams.get('include_file_versions') === '1';
  let fullFileVersions, managementRecords, reconciledRecords;
  if (target?.kind === 'file') {
    try {
      const reconciled = await _reconcileCloudEditIntents(provider, path, await provider.readText(path),
        includeFileVersions ? { includeAllRecords: true } : undefined);
      if (includeFileVersions) reconciledRecords = reconciled?.records || undefined;
    } catch (error) {
      console.warn('編集履歴の同期待ち確認に失敗しました:', error);
    }
  }
  if (kinds.has('named') || kinds.has('auto') || includeFileVersions) {
    const versions = folderTarget ? await _listFolderVersions(provider, path) : await _listFileVersions(provider, path,
      includeFileVersions ? { records: reconciledRecords,
        onManagementRecords: kinds.has('edit') ? records => { managementRecords = records; } : undefined } : undefined);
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
      });
    }
  }
  if (kinds.has('edit')) {
    // Both panels use this one post-reconciliation snapshot. Integrity checks
    // remain in _listSharedEditRecords; no records survive into another request.
    for (const record of await _listSharedEditRecords(provider, path, folderTarget,
      managementRecords ? { records: managementRecords } : undefined)) {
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
  const normalized = _normalizeFolderPath(path);
  const name = _safeVersionName(version);
  const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(storageKind);
  let record = records.find(row => {
    const payload = row?.payload || {};
    return payload.object_type === 'text-file'
      && payload.original_relative_path === normalized
      && payload.version_name === name
      && (includeDeleted || !payload.deleted_at);
  });
  if (!record) {
    const legacyPath = _joinPath(_fileVersionDir(normalized), name);
    const legacyEntry = await _resolveEntryHandle(provider, legacyPath);
    if (legacyEntry?.kind === 'file') {
      const info = _fileVersionInfoFromName(name);
      const stats = await _fileStats(legacyEntry.handle).catch(() => ({ modified: '' }));
      const payload = {
        object_type: 'text-file',
        original_relative_path: normalized,
        version_name: name,
        content: await provider.readText(legacyPath),
        auto: info.auto,
        label: info.label,
        created_at: info.created || stats.modified || '',
        deleted_at: '',
        deleted_token: '',
        migrated_from_legacy: true,
      };
      if (migrateLegacy) {
        const documentId = `file-${_fnvFileId(normalized)}-${_fnvFileId(name)}`;
        record = await adapter.save(storageKind, documentId, payload, { expectedRevision: null });
      } else {
        record = { documentId: '', revision: '', payload };
      }
    }
  }
  return { adapter, storageKind, record, name };
}

async function _readFileVersion(provider, path, version) {
  const { record, name } = await _findFileVersionRecord(provider, path, version, false);
  if (!record || record.payload?.deleted_at) throw new Error('バージョンが見つかりません');
  const current = await _readConflictSnapshot(provider, _normalizeFolderPath(path));
  const currentAnnotations = record.payload?.annotation_snapshot == null ? null : await _captureVersionAnnotations(provider, path);
  return { content: String(record.payload?.content || ''), name,
    ...(record.payload?.content_base64 != null ? { binary: true, content_base64: record.payload.content_base64,
      size: record.payload.byte_length, sha256: await _conflictSnapshotSha256(Uint8Array.from(atob(record.payload.content_base64), c=>c.charCodeAt(0))), current_sha256: current.sha256 } : {}),
    annotation_snapshot: _rebindVersionAnnotations(record.payload?.annotation_snapshot, _normalizeFolderPath(path)), current_annotation_snapshot: currentAnnotations,
    annotation_revision: currentAnnotations ? _contentHistoryHash(JSON.stringify(currentAnnotations)) : '',
    etag: current.revision, transport_revision: { transport: 'provider-revision', token: current.revision } };
}

async function _restoreFileVersion(provider, path, version, options = {}) {
  const normalized = _normalizeFolderPath(path);
  if (_isProductionFolderNotePath(normalized)) {
    throw new Error('制作管理の列定義ファイルは汎用バージョン履歴から復元できません');
  }
  const source = await _resolveEntryHandle(provider, normalized);
  if (!source || source.kind !== 'file') throw new Error(`ファイルが見つかりません: ${normalized}`);
  const data = await _readFileVersion(provider, normalized, version);
  const transport = options.transport_revision;
  if (transport && transport.transport !== 'provider-revision') {
    throw Object.assign(new Error('復元のrevision transportが一致しません'), { status: 409 });
  }
  if (options.if_match_etag && transport?.token && options.if_match_etag !== transport.token) {
    throw Object.assign(new Error('復元のrevision指定が一致しません'), { status: 400 });
  }
  const expected = String(options.if_match_etag || options.transport_revision?.token || '').trim();
  if (!expected || expected !== data.etag) throw Object.assign(new Error('復元対象が更新されました。再確認してください'), { status: 409 });
  _rejectProductionLegacyEntryContent(normalized, data.content || '');
  await _saveFileVersion(provider, normalized, { auto: true, label: 'pre_restore', max_auto: 30 });
  const rollbackAnnotations = await _restoreVersionAnnotations(provider, normalized, data.annotation_snapshot, options.annotation_revision);
  let saved;
  try { saved = await provider.uploadBytesConditional(normalized, data.binary
    ? Uint8Array.from(atob(data.content_base64),c=>c.charCodeAt(0)) : new TextEncoder().encode(data.content || ''), expected); }
  catch(error) { await rollbackAnnotations(); throw error; }
  const token = String(saved?.rev || saved?.revision || '');
  return { ok: true, etag: token, transport_revision: { transport: 'provider-revision', token } };
}

async function _captureVersionAnnotations(provider, path) {
  const normalized = _normalizeFolderPath(path);
  const rows = (await _listAnnotationRecords(provider, { targetPath: normalized, includePdfPages: true }))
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
