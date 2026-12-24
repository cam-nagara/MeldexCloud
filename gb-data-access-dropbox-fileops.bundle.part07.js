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
  /* Folder-version helpers share the enclosing Dropbox file-operations scope. */
  /* 以下の3つは gb-data-access-dropbox-fileops-versions.js が1000行を超えたため、ここへ移した（同じ関数スコープに連結される）: フォルダの中身の件数・ファイルの版の論理削除と復元。 */
async function _countFolderEntriesIncludingTrash(provider, folderPath) {
  let size = 0;
  async function walk(current) {
    for (const entry of await _listDirectoryEntries(provider, current)) {
      if (entry.handle.kind === 'directory') await walk(entry.path || _joinPath(current, entry.name));
      else size += 1;
    }
  }
  await walk(folderPath);
  return size;
}

// ---- 場所だけで結び付いた古い版の持ち主（versions.js の1000行上限のためここに置く。同じ関数スコープ）----
// 識別番号を持たない古い版は、その場所にあったファイルのもの。旧パス対応表が「この場所から別のファイルが
// 移動していった」と示す時は、今その場所にあるファイルの版として扱わない（一覧・読み取り・復元・削除で同じ）。
async function _legacyVersionPathIsReused(provider, path, providerId) {
  return !!providerId && !!await window.MeldexCloudPathAlias?.hasDifferentIdentity?.(provider, path, providerId);
}

function _isPathOnlyVersion(payload) {
  return payload?.object_type === 'text-file' && !payload.target_provider_id && !payload.stable_document_id;
}

const LEGACY_VERSION_OWNER_LOOKUPS = 24;
const LEGACY_VERSION_OWNER_TTL_MS = 60000;
const _legacyVersionOwners = new WeakMap();

// 旧パス対応表が記録している「その場所から移動していったファイル」の識別番号。通信は版の一覧に古い版が
// 残っている場所の分だけで、移動の時には何も読まない。結果は保存先ごとに、対応表が変わるまで（長くて1分）覚える。
async function _legacyVersionFormerOwners(provider, path, budget) {
  const alias = window.MeldexCloudPathAlias;
  if (typeof alias?.formerIdentities !== 'function') return null;
  let known = _legacyVersionOwners.get(provider);
  const stamp = String(alias.formerGeneration?.() ?? 0);
  if (!known || known.stamp !== stamp) {
    known = { stamp, paths: new Map() };
    _legacyVersionOwners.set(provider, known);
  }
  const cached = known.paths.get(path);
  if (cached && Date.now() - cached.at < LEGACY_VERSION_OWNER_TTL_MS) return cached.ids;
  if (budget.left <= 0) return null;
  budget.left -= 1;
  let ids;
  try { ids = [...new Set(await alias.formerIdentities(provider, path))]; }
  catch (_) { return null; }
  known.paths.set(path, { ids, at: Date.now() });
  return ids;
}

// 移動の時に版の付け替えをしないので、識別番号を持たない古い版は元の場所の名前のまま残る。
// 対応表が「その場所から移動していったのはこのファイルだけ」と示す場所を返す（曖昧な場所は返さない）。
async function _movedLegacyVersionPaths(provider, path, providerId, records) {
  const accepted = new Set();
  if (!providerId) return accepted;
  const budget = { left: LEGACY_VERSION_OWNER_LOOKUPS };
  const seen = new Set([path]);
  for (const row of records || []) {
    const payload = row?.payload;
    if (!_isPathOnlyVersion(payload)) continue;
    const oldPath = _normalizeFolderPath(payload.original_relative_path || '');
    if (!oldPath || seen.has(oldPath)) continue;
    seen.add(oldPath);
    const owners = await _legacyVersionFormerOwners(provider, oldPath, budget);
    if (owners?.length === 1 && owners[0] === providerId) accepted.add(oldPath);
  }
  return accepted;
}

// 持ち主が分かった古い版へ識別番号を刻む（以後は場所に関係なくそのファイルの版として引ける）。
// 失敗しても一覧は変えない（読み取り専用の共有では書けない。次に開いた時にまた引き当てる）。
async function _bindLegacyVersions(adapter, rows, providerId, path) {
  const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
  for (const row of rows) {
    try {
      const saved = await adapter.save(kind, row.documentId,
        { ...row.payload, target_provider_id: providerId, ...(path ? { original_relative_path: path } : {}) },
        { expectedRevision: row.revision });
      row.payload = { ...row.payload, target_provider_id: providerId, ...(path ? { original_relative_path: path } : {}) };
      if (saved?.revision) row.revision = saved.revision;
    } catch (_) { return; }
  }
}

async function _deleteFileVersion(provider, path, version) {
  const { adapter, storageKind, record, name } = await _findFileVersionRecord(provider, path, version, false, true);
  if (!record) throw new Error('バージョンが見つかりません');
  const token = _deletedVersionToken();
  await adapter.save(
    storageKind,
    record.documentId,
    { ...record.payload, deleted_at: _nowIso(), deleted_token: token },
    { expectedRevision: record.revision },
  );
  return { ok: true, token, version: name };
}

async function _undeleteFileVersion(provider, path, token) {
  const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(path), 'file');
  const normalized = target.effectivePath;
  const safeToken = _safeVersionName(token);
  const adapter = await _managementAdapterForProvider(provider, window.MeldexSystemStorage.SystemStorageKind.VERSIONS, normalized);
  await _awaitPendingEditFinalizations();
  const records = await adapter.listDocuments(window.MeldexSystemStorage.SystemStorageKind.VERSIONS);
  const subject = target.providerId || await _fileVersionSubject(provider, normalized);
  const stableDocId = typeof _readTargetStableDocIdIfNeeded === 'function'
    ? await _readTargetStableDocIdIfNeeded(provider, normalized, records)
    : '';
  const matching = records.filter(row => _matchesFileVersionSubject(row.payload, normalized, subject, stableDocId)
    && row.payload.deleted_at && row.payload.deleted_token === safeToken);
  const record = matching.find(row => row.payload.target_provider_id)
    || matching.find(row => row.payload.stable_document_id)
    || matching[0];
  if (!record || (_isPathOnlyVersion(record.payload) && await _legacyVersionPathIsReused(provider, normalized, subject))) {
    throw new Error('削除済みバージョンが見つかりません');
  }
  await adapter.save(
    window.MeldexSystemStorage.SystemStorageKind.VERSIONS,
    record.documentId,
    { ...record.payload, deleted_at: '', deleted_token: '' },
    { expectedRevision: record.revision },
  );
  return { ok: true, version: record.payload.version_name };
}

  function _relativeToFolder(folderPath, filePath) {
    const folder = _normalizeFolderPath(folderPath);
    const file = _normalizeFolderPath(filePath);
    if (!folder) return file;
    return file === folder ? '' : (file.startsWith(folder + '/') ? file.slice(folder.length + 1) : file);
  }

  function _isFormCandidateReceiptRelPath(relPath) {
    return _normalizeFolderPath(relPath).split('/').some(part => part === '_form-candidate-receipts'
      || /^_form-candidate-[a-f0-9]{64}\.json$/i.test(part));
  }

  function _skipFolderVersionRelPath(relPath) {
    const normalized = _normalizeFolderPath(relPath);
    return _isFormCandidateReceiptRelPath(normalized) || FOLDER_VERSION_EXCLUDE_PREFIXES.some(prefix => normalized === prefix.replace(/\/$/, '') || normalized.startsWith(prefix));
  }

  async function _versionFileBase64(provider, path) {
    const source = await provider.downloadAsFile(path);
    return _versionBytesBase64(new Uint8Array(await source.arrayBuffer()));
  }

  function _versionBytesBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return { content_base64: btoa(binary), byte_length: bytes.length };
  }

  async function _collectFolderVersionFiles(provider, folderPath, options = {}) {
    const base = _normalizeFolderPath(folderPath);
    const files = [];
    async function walk(current) {
      const entries = await _listDirectoryEntries(provider, current);
      for (const entry of entries) {
        if (!entry.name || (!options.includeAll && entry.name.startsWith('.'))) continue;
        const fullPath = _joinPath(current, entry.name);
        const relPath = _relativeToFolder(base, fullPath);
        if (!options.includeAll && _skipFolderVersionRelPath(relPath)) continue;
        if (entry.handle.kind === 'directory') {
          files.push({ rel_path: relPath, entry_type: 'directory', size: 0, modified: '', content_base64: null });
          await walk(fullPath);
          continue;
        }
        const ext = _splitNameAndExt(entry.name).ext.toLowerCase();
        if (!options.includeAll && FOLDER_VERSION_EXCLUDE.has(ext)) continue;
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '' }));
        const encoded = await _versionFileBase64(provider, fullPath);
        files.push({
          rel_path: relPath,
          entry_type: 'file',
          size: stats.size || encoded.byte_length,
          modified: stats.modified || '',
          content_base64: encoded.content_base64,
        });
      }
    }
    await walk(base);
    return files;
  }

  async function _saveFolderVersion(provider, folderPath, options) {
    const normalized = _normalizeFolderPath(folderPath);
    const pointMetadata = _restorePointMetadata(options?.label || '', !!options?.auto, options?.metadata);
    if (!_shouldCreateRestorePoint(options?.label || '', !!options?.auto, options?.metadata)) {
      return { ok: true, skipped: true, reason: 'ordinary_write' };
    }
    const folder = await _resolveEntryHandle(provider, normalized);
    if (!folder || folder.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${normalized}`);
    const folderIdentity = await _resolveCloudVersionTarget(provider, normalized, 'directory');
    const label = _safeNamePart(options?.label || '', '').replace(/^_+|_+$/g, '');
    const kind = options?.auto ? 'auto' : 'manual';
    const versionName = `v_${_versionTimestamp()}_${kind}${label ? '_' + label : ''}`;
    const files = await _collectFolderVersionFiles(provider, normalized, options || {});
    const totalSize = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const documentId = `folder-${_fnvFileId(normalized)}-${_fnvFileId(versionName)}`;
    await adapter.save(storageKind, documentId, {
      object_type: 'folder',
      original_relative_path: normalized,
      ...(folderIdentity.providerId ? { target_provider_id: folderIdentity.providerId } : {}),
      version_name: versionName,
      created_at: _nowIso(),
      label: options?.label || '',
      auto: !!options?.auto,
      files,
      ...(options?.include_annotations ? { annotation_snapshot: await _captureVersionAnnotations(provider, normalized) } : {}),
      exclude_patterns: [...FOLDER_VERSION_EXCLUDE],
      deleted_at: '',
      deleted_token: '',
      ...pointMetadata,
    }, { expectedRevision: null });
    return { ok: true, version: versionName, file_count: files.length, total_size: totalSize };
  }

async function _listFolderVersions(provider, folderPath) {
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const subject = target.providerId;
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const entries = await adapter.listDocuments(storageKind);
    const versions = [];
    let reused;
    for (const entry of entries) {
      const meta = entry?.payload || {};
      if (meta.object_type !== 'folder' || meta.deleted_at) continue;
      if (meta.target_provider_id ? meta.target_provider_id !== subject : meta.original_relative_path !== normalized) continue;
      // 識別番号を持たない古い版は場所だけで結び付いている（ファイルの版と同じ扱い: 使い直した場所には出さず、残りは印を付ける）
      if (!meta.target_provider_id && (reused ??= await _legacyVersionPathIsReused(provider, normalized, subject))) continue;
      const files = Array.isArray(meta.files) ? meta.files : [];
      versions.push({
        name: meta.version_name,
        created: meta.created_at || _versionCreatedFromName(meta.version_name) || '',
        label: meta.label || '',
        auto: !!meta.auto,
        file_count: files.length,
        total_size: files.reduce((sum, file) => sum + Number(file?.size || 0), 0),
        ...(!meta.target_provider_id && subject ? { owner_unverified: true } : {}),
        ...Object.fromEntries(Object.entries(meta).filter(([key]) =>
          key === 'event_id' || key === 'snapshot_reason' || key.startsWith('content_last_editor_')
          || key.startsWith('snapshot_created_by_') || key.startsWith('next_editor_'))),
      });
    }
    versions.sort((a, b) => String(b.name).localeCompare(String(a.name)));
    return versions;
  }

  async function _findFolderVersionRecord(provider, folderPath, version, includeDeleted, migrateLegacy) {
    void migrateLegacy;
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const subject = target.providerId;
    const safeVersion = _safeVersionName(version);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    const record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && (payload.target_provider_id ? payload.target_provider_id === subject : payload.original_relative_path === normalized)
        && payload.version_name === safeVersion
        && (includeDeleted || !payload.deleted_at);
    }) || null;
    const pathOnly = !!record && !record.payload.target_provider_id;
    if (pathOnly && await _legacyVersionPathIsReused(provider, normalized, subject)) return { adapter, storageKind, record: null };
    return { adapter, storageKind, record, effectivePath: normalized, subject, ownerUnverified: pathOnly && !!subject };
  }

  async function _folderRestoreBaseline(provider, folderPath, files) {
    const plans = [];
    const seen = new Set();
    for (const file of files) {
      if (file.entry_type === 'directory') continue;
      const relPath = _safeRelativeFile(file.rel_path, 'rel_path');
      // Older snapshots may contain a prepared receipt. Never roll operation
      // completion back together with user contents, or a replay could resurrect data.
      if (_isFormCandidateReceiptRelPath(relPath)) continue;
      if (seen.has(relPath.toLowerCase())) throw new Error('復元対象のパスが重複しています');
      seen.add(relPath.toLowerCase());
      const path = _joinPath(folderPath, relPath);
      const entry = await _resolveEntryHandle(provider, path);
      if (entry && entry.kind !== 'file') throw new Error('復元先にファイル以外の項目があります');
      const current = entry ? await _readConflictSnapshot(provider, path) : { bytes: null, revision: null };
      plans.push({ path, relPath, ...current });
    }
    const token = await _conflictSnapshotSha256(new TextEncoder().encode(JSON.stringify(plans.map(plan => [plan.relPath, plan.revision]))));
    return { plans, token };
  }

  async function _readFolderVersion(provider, folderPath, version, includeRevision = false) {
    const found = await _findFolderVersionRecord(provider, folderPath, version, false);
    const { record } = found;
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    // 復元先は「今そのフォルダがある場所」。保存した時の場所（移動・改名の前）を基準にすると、確認の時と復元の時で照合が食い違う。
    const effectivePath = found.effectivePath || _normalizeFolderPath(folderPath);
    const payload={...record.payload,annotation_snapshot:_rebindVersionAnnotations(record.payload.annotation_snapshot,effectivePath),
      ...(found.ownerUnverified ? { owner_unverified: true } : {})};
    if (!includeRevision) return payload;
    const baseline = await _folderRestoreBaseline(provider, effectivePath, record.payload.files || []);
    if (!found.ownerUnverified) return { ...payload, restore_revision: baseline.token };
    // 持ち主未確認の版は、復元の確認に「今の内容との違い」を添える（ここで既に読んだ現在の内容で判定。追加の通信なし）
    const stored = new Map((record.payload.files || []).map(file => [file.rel_path, file.content_base64]));
    const restore_preview = baseline.plans.map(plan => {
      if (plan.bytes === null) return { rel_path: plan.relPath, state: 'missing' };
      let binary = '';
      for (let i = 0; i < plan.bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, plan.bytes.subarray(i, i + 0x8000));
      return { rel_path: plan.relPath, state: btoa(binary) === stored.get(plan.relPath) ? 'same' : 'different' };
    });
    return { ...payload, restore_revision: baseline.token, restore_preview };
  }

  async function _readFolderVersionFile(provider, folderPath, version, file) {
    const relFile = _safeRelativeFile(file, 'file');
    const meta = await _readFolderVersion(provider, folderPath, version);
    const snapshot = (Array.isArray(meta.files) ? meta.files : []).find(row => row?.rel_path === relFile);
    if (!snapshot?.content_base64) throw new Error('バージョン内のファイルが見つかりません');
    const binary = atob(snapshot.content_base64);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return { content: new TextDecoder().decode(bytes) };
  }

  async function _restoreFolderVersion(provider, folderPath, version, options = {}) {
    const normalized = (await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory')).effectivePath;
    const folder = await _resolveEntryHandle(provider, normalized);
    if (!folder || folder.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${normalized}`);
    const safeVersion = _safeVersionName(version);
    const meta = await _readFolderVersion(provider, normalized, safeVersion);
    if (meta.owner_unverified && options.confirm_unverified_owner !== true) {
      throw Object.assign(new Error('この版は持ち主を確認できていません（別のフォルダの版の可能性があります）。現在のフォルダは変更していません'),
        { status: 409, code: 'version_owner_unverified' });
    }
    const protectedFile = (Array.isArray(meta.files) ? meta.files : []).find(file => {
      const relPath = _normalizeFolderPath(file?.rel_path || '');
      return relPath && _isProductionFolderNotePath(_joinPath(normalized, relPath));
    });
    if (protectedFile) {
      throw new Error('制作管理の列定義を含むフォルダ履歴は汎用復元できません');
    }
    for (const file of (Array.isArray(meta.files) ? meta.files : [])) {
      const relPath = _safeRelativeFile(file.rel_path, 'rel_path');
      const dst = _joinPath(normalized, relPath);
      if (!_productionReservedEntryProperties(dst).length) continue;
      const snapshot = meta.files.find(row => row?.rel_path === relPath);
      if (!snapshot?.content_base64) throw new Error('バージョン内のファイルが見つかりません');
      const binary = atob(snapshot.content_base64);
      _rejectProductionLegacyEntryContent(dst, new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
    }
    if (typeof provider.uploadBytesConditional !== 'function') throw new Error('安全な条件付き復元を利用できません');
    const baseline = await _folderRestoreBaseline(provider, normalized, meta.files || []);
    if (options.restore_revision && options.restore_revision !== baseline.token) {
      throw Object.assign(new Error('確認後にフォルダ内のファイルが更新されました。再確認してください'), { status: 409 });
    }
    for (const plan of baseline.plans) {
      const file = meta.files.find(file => file.rel_path === plan.relPath);
      if (typeof file.content_base64 !== 'string') throw new Error('保存版の内容がありません');
      plan.nextBytes = Uint8Array.from(atob(file.content_base64), char => char.charCodeAt(0));
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, plan.path, { action: 'folder-version-restore' });
    }
    const backup = await _saveFolderVersion(provider, normalized, { auto: true, label: 'pre_restore', include_annotations: meta.annotation_snapshot != null });
    const committed = [];
    try {
      for (const plan of baseline.plans) {
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, plan.path, { action: 'folder-version-restore' });
        const saved = await provider.uploadBytesConditional(plan.path, plan.nextBytes, plan.revision);
        const revision = String(saved?.rev || saved?.revision || '');
        committed.push({ plan, revision });
        if (!revision) throw new Error('復元後の更新情報を確認できません');
        const readback = await _readConflictSnapshot(provider, plan.path);
        if (readback.sha256 !== await _conflictSnapshotSha256(plan.nextBytes)) throw new Error('復元後の内容が一致しません');
      }
      await _restoreVersionAnnotations(provider, normalized, meta.annotation_snapshot, options.annotation_revision);
    } catch (error) {
      const incomplete = [];
      for (const { plan, revision } of [...committed].reverse()) {
        try {
          if (!revision) throw new Error('更新情報不明');
          if (plan.bytes === null) await provider.deletePathConditional(plan.path, revision);
          else await provider.uploadBytesConditional(plan.path, plan.bytes, revision);
        } catch { incomplete.push(plan.relPath); }
      }
      throw Object.assign(new Error(incomplete.length
        ? `復元を完了できませんでした。元データは復元前版「${backup.version}」に保持しています。再読込してください。`
        : '復元を完了できなかったため、変更したファイルを元に戻しました。' + (error?.message || '')), { status: Number(error?.status || 500) });
    }
    if (meta.owner_unverified) {
      // 利用者が確かめて復元した版だけ、このフォルダのものとして識別番号を刻む（失敗しても復元は済んでいる）
      try {
        const found = await _findFolderVersionRecord(provider, normalized, safeVersion, false);
        if (found.record && found.subject && !found.record.payload.target_provider_id) {
          await found.adapter.save(found.storageKind, found.record.documentId,
            { ...found.record.payload, target_provider_id: found.subject, original_relative_path: normalized },
            { expectedRevision: found.record.revision });
        }
      } catch (_) {}
    }
    return { ok: true, restored_count: baseline.plans.length, restored_files: baseline.plans.map(plan => plan.relPath) };
  }

  async function _deleteFolderVersion(provider, folderPath, version) {
    const { adapter, storageKind, record } = await _findFolderVersionRecord(provider, folderPath, version, false, true);
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    const token = _deletedVersionToken();
    await adapter.save(
      storageKind,
      record.documentId,
      { ...record.payload, deleted_at: _nowIso(), deleted_token: token },
      { expectedRevision: record.revision },
    );
    return { ok: true, token, version: record.payload.version_name };
  }

  async function _undeleteFolderVersion(provider, folderPath, token) {
    const target = await _resolveCloudVersionTarget(provider, _normalizeFolderPath(folderPath), 'directory');
    const normalized = target.effectivePath;
    const safeToken = _safeVersionName(token);
    const storageKind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
    const adapter = await _managementAdapterForProvider(provider, storageKind, normalized);
    const records = await adapter.listDocuments(storageKind);
    const record = records.find(row => {
      const payload = row?.payload || {};
      return payload.object_type === 'folder'
        && (payload.target_provider_id ? payload.target_provider_id === target.providerId : payload.original_relative_path === normalized)
        && payload.deleted_token === safeToken;
    });
    if (!record) throw new Error('削除済みバージョンが見つかりません');
    await adapter.save(
      storageKind,
      record.documentId,
      { ...record.payload, deleted_at: '', deleted_token: '' },
      { expectedRevision: record.revision },
    );
    return { ok: true, version: record.payload.version_name };
  }

  window.MeldexFolderVersionProviderOps = Object.freeze({
    save: (provider, path, options) => _saveFolderVersion(provider, path, options || {}),
    read: (provider, path, version) => _readFolderVersion(provider, path, version),
    readForRestore: (provider, path, version) => _readFolderVersion(provider, path, version, true),
    find: (provider, path, version) => _findFolderVersionRecord(provider, path, version, false),
    restoreRevision: async (provider,path,files) => (await _folderRestoreBaseline(provider,path,files)).token,
  });
  async function _findDropboxConflictedCopies(provider, limit) {
    const maxItems = Math.max(1, Math.min(Number(limit || 50), 200));
    const maxFiles = 2500;
    const maxDirs = 500;
    const items = [];
    let total = 0;
    let scannedFiles = 0;
    let scannedDirs = 0;
    let scanTruncated = false;
    let entriesByFolder = null;
    const generation = provider._folderSnapshotGeneration;
    const assertCurrent = () => {
      if (generation !== provider._folderSnapshotGeneration) {
        throw Object.assign(new Error('競合コピーの確認中にDropboxの保存先が変更されました'), { status: 409 });
      }
    };

    if (typeof provider._rpc === 'function' && typeof provider._dropboxLocation === 'function'
        && typeof provider._relativeFromDropboxPath === 'function') {
      const location = provider._dropboxLocation('');
      const basePath = String(location?.path || '').replace(/\/+$/, '');
      const baseLower = basePath.toLowerCase();
      const queries = ['conflicted copy', '競合コピー'];
      const seenPaths = new Set();
      const matchedEntries = [];
      let searchTruncated = false;
      for (const query of queries) {
        let payload = await provider._rpc('files/search_v2', {
          query,
          options: {
            path: basePath || '',
            max_results: Math.min(1000, Math.max(100, maxItems * 4)),
            file_status: 'active',
            filename_only: true,
          },
        }, { ...location, skipMissingGuard: true });
        assertCurrent();
        let pageCount = 0;
        while (payload) {
          for (const match of Array.isArray(payload?.matches) ? payload.matches : []) {
            const meta = match?.metadata?.metadata || match?.metadata;
            if (meta?.['.tag'] !== 'file') continue;
            const rawDisplay = String(meta.path_display || meta.path_lower || '');
            const lower = rawDisplay.toLowerCase();
            if (baseLower && lower !== baseLower && !lower.startsWith(baseLower + '/')) {
              throw Object.assign(new Error('競合コピー検索の対象範囲を確認できません'), { status: 503 });
            }
            const relPath = _normalizeFolderPath(provider._relativeFromDropboxPath(rawDisplay, ''));
            if (!relPath) continue;
            const parts = relPath.split('/');
            if (parts.some(part => !part || part.startsWith('.') || part === '_meldex' || part === '_trash' || part === 'node_modules')) {
              continue;
            }
            const name = _basename(relPath);
            if (!_isDropboxConflictName(name)) continue;
            const dedupeKey = relPath.toLowerCase();
            if (seenPaths.has(dedupeKey)) continue;
            seenPaths.add(dedupeKey);
            matchedEntries.push({
              path: relPath,
              name,
              size: Number(meta.size || 0),
              modified: String(meta.server_modified || meta.client_modified || ''),
            });
          }
          if (!payload.has_more || !payload.cursor || pageCount >= 10 || matchedEntries.length >= maxFiles) {
            if (payload.has_more) searchTruncated = true;
            break;
          }
          pageCount += 1;
          payload = await provider._rpc('files/search/continue_v2', {
            cursor: payload.cursor,
          }, { ...location, skipMissingGuard: true });
          assertCurrent();
        }
      }
      matchedEntries.sort((a, b) => a.path.localeCompare(b.path, 'ja', { sensitivity: 'base' }));
      for (const entry of matchedEntries) {
        scannedFiles += 1;
        try {
          const snapshot = await _readConflictSnapshot(provider, entry.path);
          assertCurrent();
          if (_resolvedConflictTombstone(snapshot.bytes)) continue;
        } catch {}
        assertCurrent();
        total += 1;
        if (items.length >= maxItems) continue;
        items.push({
          path: entry.path,
          name: entry.name,
          folder: _dirname(entry.path),
          original_path: _originalPathForConflict(entry.path),
          size: entry.size,
          modified: entry.modified,
        });
      }
      return {
        items,
        total,
        truncated: total > items.length || searchTruncated,
        scannedFiles,
        scannedDirs: 1,
      };
    }

    if (typeof provider.walkEntriesFresh === 'function') {
      try {
        const rows = await provider.walkEntriesFresh('', { maxEntries: 20000, maxPathBytes: 4 * 1024 * 1024 });
        entriesByFolder = new Map();
        for (const row of rows) {
          const path = _normalizeFolderPath(row.path);
          if (!path) continue;
          const folder = _dirname(path);
          if (!entriesByFolder.has(folder)) entriesByFolder.set(folder, []);
          entriesByFolder.get(folder).push({ path, name: _basename(path), kind: row.kind, stats: row });
        }
      } catch (error) {
        // Very large vaults still get the bounded conflict scan.
        if (error?.code !== 'dropbox_walk_budget_exceeded') throw error;
      }
    }

    async function walk(relativePath) {
      if (scanTruncated) return;
      scannedDirs += 1;
      if (scannedDirs > maxDirs) {
        scanTruncated = true;
        return;
      }
      const entries = entriesByFolder
        ? (entriesByFolder.get(relativePath) || []).sort((a, b) => a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' }))
        : await _listDirectoryEntries(provider, relativePath);
      assertCurrent();
      for (const entry of entries) {
        const nextPath = entry.path || _joinPath(relativePath, entry.name);
        if (!entry.name || entry.name.startsWith('.')) continue;
        if ((entry.kind || entry.handle.kind) === 'directory') {
          if (entry.name === '_meldex' || entry.name === '_trash' || entry.name === 'node_modules') continue;
          await walk(nextPath);
          if (scanTruncated) return;
          continue;
        }
        scannedFiles += 1;
        if (scannedFiles > maxFiles) {
          scanTruncated = true;
          return;
        }
        if (!_isDropboxConflictName(entry.name)) continue;
        try {
          const snapshot = await _readConflictSnapshot(provider, nextPath);
          assertCurrent();
          if (_resolvedConflictTombstone(snapshot.bytes)) continue;
        } catch {}
        assertCurrent();
        total += 1;
        if (items.length >= maxItems) continue;
        const stats = entry.stats || await _fileStats(entry.handle).catch(() => ({ size: 0, modified: '' }));
        const originalPath = _originalPathForConflict(nextPath);
        items.push({
          path: nextPath,
          name: entry.name,
          folder: _dirname(nextPath),
          original_path: originalPath,
          size: Number(stats.size || 0),
          modified: stats.modified || '',
        });
      }
    }

    await walk('');
    return { items, total, truncated: total > items.length || scanTruncated, scannedFiles, scannedDirs };
  }

  handlers.push(async ({ method, body, url, pathname, signal, headers, onBrowsePreview, onBacklinkProgress }) => {
    if (pathname === '/cloud/space-usage' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      if (typeof provider.refreshSharedSpaceUsage !== 'function') return { ok: false, error: 'Dropbox 容量確認に未対応です' };
      return provider.refreshSharedSpaceUsage();
    }

    if (pathname === '/cloud/conflicts' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const result = await _findDropboxConflictedCopies(provider, url.searchParams.get('limit') || 50);
      return {
        ok: true,
        count: result.total,
        truncated: result.truncated,
        scanned_files: result.scannedFiles,
        scanned_dirs: result.scannedDirs,
        items: result.items,
      };
    }

    if (pathname === '/cloud/conflict-detail' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const conflictPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!conflictPath || !_isDropboxConflictName(_basename(conflictPath))) throw new Error('競合コピーのパスが不正です');
      const originalPath = _originalPathForConflict(conflictPath);
      if (!originalPath) throw new Error('元ファイルの推定に失敗しました');
      const conflictEntry = await _resolveEntryHandle(provider, conflictPath);
      if (!conflictEntry || conflictEntry.kind !== 'file') throw new Error(`競合コピーが見つかりません: ${conflictPath}`);
      const originalEntry = await _resolveEntryHandle(provider, originalPath);
      const conflictSnapshot = await _readConflictSnapshot(provider, conflictPath);
      if (_resolvedConflictTombstone(conflictSnapshot.bytes)) throw new Error('この競合コピーは解消済みです');
      const originalSnapshot = originalEntry?.kind === 'file' ? await _readConflictSnapshot(provider, originalPath) : null;
      const conflictStats = await _fileStats(conflictEntry.handle).catch(() => ({ size: 0, modified: '' }));
      const originalStats = originalEntry?.kind === 'file'
        ? await _fileStats(originalEntry.handle).catch(() => ({ size: 0, modified: '' }))
        : { size: 0, modified: '' };
      // 標準の形式（ZIPのパッケージ）は文字として読むと意味のない文字になるため、内容の比較には出さない。
      const packageFormat = window.MeldexDocumentPackage?.formatForPath?.(conflictPath)
        || (originalEntry ? window.MeldexDocumentPackage?.formatForPath?.(originalPath) : null);
      const textLike = !packageFormat && _isTextLikePath(conflictPath) && (!originalEntry || _isTextLikePath(originalPath));
      const payload = {
        ok: true,
        text_like: textLike,
        original: {
          path: originalPath,
          name: _basename(originalPath),
          exists: originalEntry?.kind === 'file',
          size: Number(originalStats.size || 0),
          modified: originalStats.modified || '',
          content: '',
          truncated: false,
          length: 0,
          revision: originalSnapshot?.revision || '',
          sha256: originalSnapshot?.sha256 || '',
        },
        conflict: {
          path: conflictPath,
          name: _basename(conflictPath),
          exists: true,
          size: Number(conflictStats.size || 0),
          modified: conflictStats.modified || '',
          content: '',
          truncated: false,
          length: 0,
          revision: conflictSnapshot.revision,
          sha256: conflictSnapshot.sha256,
        },
      };
      if (textLike) {
        const conflictPreview = _conflictSnapshotPreview(conflictSnapshot, 200000);
        payload.conflict.content = conflictPreview.content;
        payload.conflict.truncated = conflictPreview.truncated;
        payload.conflict.length = conflictPreview.length;
        if (originalEntry?.kind === 'file') {
          const originalPreview = _conflictSnapshotPreview(originalSnapshot, 200000);
          payload.original.content = originalPreview.content;
          payload.original.truncated = originalPreview.truncated;
          payload.original.length = originalPreview.length;
        }
      }
      return payload;
    }

    if (pathname === '/cloud/conflict-resolve' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const conflictPath = _normalizeFolderPath(body?.conflict_path || '');
      const action = String(body?.action || '');
      if (!conflictPath || !_isDropboxConflictName(_basename(conflictPath))) throw new Error('競合コピーのパスが不正です');
      if (!['keep_original', 'keep_conflict'].includes(action)) throw new Error('競合解消アクションが不正です');
      const originalPath = _originalPathForConflict(conflictPath);
      if (!originalPath) throw new Error('元ファイルの推定に失敗しました');
      if (action === 'keep_conflict' && _isProductionFolderNotePath(originalPath)) {
        throw new Error('制作管理の列定義へ競合コピーを適用できません');
      }
      const conflictEntry = await _resolveEntryHandle(provider, conflictPath);
