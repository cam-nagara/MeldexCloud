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

function _isEditStableKey(value) {
  const raw = String(value || '').trim();
  return /^id:[A-Za-z0-9_-]+$/.test(raw)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
}

function _normalizeEditSubjectKey(subjectOrPath) {
  const raw = String(subjectOrPath || '').trim();
  return _isEditStableKey(raw) ? raw : _normalizeFolderPath(raw);
}

function _editDocumentId(subjectOrPath, eventId) {
  return `edit-${_fnvFileId(_normalizeEditSubjectKey(subjectOrPath))}-${_fnvFileId(eventId)}`;
}

function _extractEditStableDocumentId(path, content) {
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

function _cachedEditProviderId(provider, normalizedPath) {
  if (!provider || !normalizedPath) return '';
  if (provider._metaCache instanceof Map) {
    const direct = provider._metaCache.get(normalizedPath);
    if (direct?.id) return String(direct.id).trim();
    if (typeof provider._dropboxLocation === 'function') {
      try {
        const targetLoc = provider._dropboxLocation(normalizedPath);
        for (const [k, meta] of provider._metaCache.entries()) {
          if (!meta?.id) continue;
          const loc = provider._dropboxLocation(k);
          if (loc.namespaceKind === targetLoc.namespaceKind
              && String(loc.path || '').toLowerCase() === String(targetLoc.path || '').toLowerCase()) {
            return String(meta.id).trim();
          }
        }
      } catch {}
    }
  }
  if (provider._idPathIndex instanceof Map) {
    for (const [pid, mappedPath] of provider._idPathIndex.entries()) {
      if (_normalizeFolderPath(mappedPath) === normalizedPath) return String(pid).trim();
    }
  }
  return '';
}

function _matchesSharedEditSubject(payload, normalizedPath, recursive, targetProviderId, targetStableDocId) {
  if (payload?.object_type !== 'edit-record') return false;
  const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
  if (recursive) {
    return currentPath === normalizedPath || currentPath.startsWith(normalizedPath + '/');
  }
  const recProviderId = String(payload.target_provider_id || '').trim();
  const recStableId = String(payload.stable_document_id || '').trim();
  if (targetProviderId && recProviderId === targetProviderId) return true;
  if (targetStableDocId && recStableId === targetStableDocId) return true;
  if (recProviderId && targetProviderId && recProviderId !== targetProviderId) return false;
  if (recStableId && targetStableDocId && recStableId !== targetStableDocId) return false;
  if (!recProviderId && !recStableId) return currentPath === normalizedPath;
  return !targetProviderId && !targetStableDocId && currentPath === normalizedPath;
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
  const targetProviderId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const targetStableDocId = String(options.stableDocumentId || '').trim();
  let records = options.records;
  if (!records) {
    const prefixes = Array.isArray(options.documentIdPrefixes) && options.documentIdPrefixes.length
      ? [...new Set(options.documentIdPrefixes.filter(Boolean))]
      : (options.documentIdPrefix ? [options.documentIdPrefix] : null);
    if (prefixes && prefixes.length === 1) {
      records = await adapter.listDocuments(kind, { documentIdPrefix: prefixes[0] });
    } else if (prefixes && prefixes.length > 1) {
      const batches = await Promise.all(prefixes.map(prefix => adapter.listDocuments(kind, { documentIdPrefix: prefix })));
      const byId = new Map();
      for (const batch of batches) {
        for (const row of batch || []) {
          if (row?.documentId && !byId.has(row.documentId)) byId.set(row.documentId, row);
        }
      }
      records = [...byId.values()];
    } else {
      records = await adapter.listDocuments(kind);
    }
  }
  const visible = records.filter(row => {
    const payload = row?.payload || {};
    if (!payload.committed || payload.aborted) return false;
    if (typeof _matchesSharedEditSubject === 'function') {
      return _matchesSharedEditSubject(payload, normalized, recursive, targetProviderId, targetStableDocId);
    }
    const currentPath = _normalizeFolderPath(payload.original_relative_path || '');
    return payload.object_type === 'edit-record'
      && (currentPath === normalized || (recursive && currentPath.startsWith(normalized + '/')));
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
function _editRecordPrefix(subjectOrPath) {
  const key = typeof _normalizeEditSubjectKey === 'function'
    ? _normalizeEditSubjectKey(subjectOrPath)
    : _normalizeFolderPath(subjectOrPath);
  return `edit-${_fnvFileId(key)}-`;
}

function _editRecordPrefixesForTarget(normalized, providerId, stableDocId) {
  const subjects = [providerId, stableDocId, normalized].map(v => String(v || '').trim()).filter(Boolean);
  return [...new Set(subjects.map(s => _editRecordPrefix(s)))];
}

async function _reconcileCloudEditIntents(provider, path, currentContent, options = {}) {
  const normalized = _normalizeFolderPath(path);
  await _awaitPendingEditFinalizations(options.includeAllRecords ? undefined : {provider, path:normalized});
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  const adapter = await _managementAdapterForProvider(provider, kind, normalized);
  const targetProviderId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const targetStableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function' ? _extractEditStableDocumentId(normalized, currentContent) : '')
    || '',
  ).trim();
  let records;
  if (options.includeAllRecords) {
    records = await adapter.listDocuments(kind);
  } else {
    const prefixes = typeof _editRecordPrefixesForTarget === 'function'
      ? _editRecordPrefixesForTarget(normalized, targetProviderId, targetStableDocId)
      : [_editRecordPrefix(normalized)];
    if (prefixes.length <= 1) {
      records = await adapter.listDocuments(kind, { documentIdPrefix: prefixes[0] || _editRecordPrefix(normalized) });
    } else {
      const batches = await Promise.all(prefixes.map(prefix => adapter.listDocuments(kind, { documentIdPrefix: prefix })));
      const byId = new Map();
      for (const batch of batches) {
        for (const row of batch || []) {
          if (row?.documentId && !byId.has(row.documentId)) byId.set(row.documentId, row);
        }
      }
      records = [...byId.values()];
    }
  }
  const currentHash = _contentHistoryHash(currentContent);
  let changed = false;
  for (const row of records) {
    const payload = row?.payload || {};
    const matchesTarget = typeof _matchesSharedEditSubject === 'function'
      ? _matchesSharedEditSubject(payload, normalized, false, targetProviderId, targetStableDocId)
      : (payload.object_type === 'edit-record' && _normalizeFolderPath(payload.original_relative_path || '') === normalized);
    if (!matchesTarget || payload.committed || payload.aborted) continue;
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
  const providerId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const stableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function'
      ? (_extractEditStableDocumentId(normalized, nextContent) || _extractEditStableDocumentId(normalized, currentContent))
      : '')
    || '',
  ).trim();
  const subjectKey = providerId || stableDocId || normalized;
  const enrichedOptions = (providerId || stableDocId)
    ? { ...options, ...(providerId ? { targetProviderId: providerId } : {}), ...(stableDocId ? { stableDocumentId: stableDocId } : {}) }
    : options;
  const actorScopeKey = await _editHistoryActorScopeKey(adapter, subjectKey);
  if (_stableHistoryContent(currentContent) === _stableHistoryContent(nextContent)) {
    await _reconcileCloudEditIntents(provider, normalized, currentContent, enrichedOptions);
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
      path: normalized, currentContent, nextContent, actor, sourceRevision, options: enrichedOptions,
    };
  }
  const prefixes = typeof _editRecordPrefixesForTarget === 'function'
    ? _editRecordPrefixesForTarget(normalized, providerId, stableDocId)
    : [_editRecordPrefix(normalized)];
  const reconciled = await _reconcileCloudEditIntents(provider, normalized, currentContent, enrichedOptions);
  const latest = (await _listSharedEditRecords(provider, normalized, false, {
    skipIntegrity: true, records: reconciled.records,
    documentIdPrefixes: prefixes, documentIdPrefix: prefixes[0],
    targetProviderId: providerId, stableDocumentId: stableDocId,
  }))[0]?.payload || {};
  const previous = latest.actor_id ? latest : actor;
  const transition = !!(latest.actor_id && actor.actor_id && latest.actor_id !== actor.actor_id);
  if (exists && options.snapshotKind !== 'folder' && !transition && actorToken && actorScopeKey) {
    _rememberLastKnownEditActor(actorScopeKey, actor);
    return {
      deferredSameActor: true,
      provider, adapter, kind, actorScopeKey,
      path: normalized, currentContent, nextContent, actor, sourceRevision, options: enrichedOptions,
    };
  }
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(subjectKey, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    ...(providerId ? { target_provider_id: providerId } : {}),
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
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
  const providerId = String(
    options.targetProviderId || options.providerId
    || (typeof _cachedEditProviderId === 'function' ? _cachedEditProviderId(provider, normalized) : '')
    || '',
  ).trim();
  const stableDocId = String(
    options.stableDocumentId
    || (typeof _extractEditStableDocumentId === 'function'
      ? (_extractEditStableDocumentId(normalized, nextContent) || _extractEditStableDocumentId(normalized, currentContent))
      : '')
    || '',
  ).trim();
  const subjectKey = providerId || stableDocId || normalized;
  const eventId = `edit-${_versionTimestamp()}-${_randomId('e').slice(-8)}`;
  const documentId = _editDocumentId(subjectKey, eventId);
  const payload = {
    object_type: 'edit-record', original_relative_path: normalized, event_id: eventId,
    ...(providerId ? { target_provider_id: providerId } : {}),
    ...(stableDocId ? { stable_document_id: stableDocId } : {}),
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
