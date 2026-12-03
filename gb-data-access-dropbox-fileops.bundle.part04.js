  for (const entry of legacyEntries) {
    if (entry.handle.kind !== 'file' || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (seenIds.has(id)) continue;
    const record = await _readJsonSafe(provider, _annotationPath(id), null);
    if (!record?.id) continue;
    if (query?.providerId) {
      if (!query.includeLegacyPath
          || _normalizeFolderPath(record.target_path || '') !== _normalizeFolderPath(query.targetPath || '')) continue;
      const alias = window.MeldexCloudPathAlias;
      if (typeof alias?.hasDifferentIdentity === 'function') {
        const different = await alias.hasDifferentIdentity(
          provider, _annotationTargetResolver().sourcePath(record.target_path), query.providerId,
        );
        if (different) continue;
      }
    }
    records.push(record);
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
/* gb-data-access-dropbox-fileops-edit-history.js: versions.js から分けた共有編集履歴（操作者・復元点・編集記録の署名と確定）。
 * 分割: 2026-12-01（ソース1ファイル1000行の上限のため。動作は変えない）。
 * core.js の続きの継続ファイル（IIFEは開かない・閉じない）。版の保存・一覧・復元は直後の versions.js が担当する。
 */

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
