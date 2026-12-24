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
