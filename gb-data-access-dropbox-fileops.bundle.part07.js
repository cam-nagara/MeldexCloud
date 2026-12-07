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
    for (const entry of entries) {
      const meta = entry?.payload || {};
      if (meta.object_type !== 'folder' || meta.deleted_at) continue;
      if (meta.target_provider_id ? meta.target_provider_id !== subject : meta.original_relative_path !== normalized) continue;
      const files = Array.isArray(meta.files) ? meta.files : [];
      versions.push({
        name: meta.version_name,
        created: meta.created_at || _versionCreatedFromName(meta.version_name) || '',
        label: meta.label || '',
        auto: !!meta.auto,
        file_count: files.length,
        total_size: files.reduce((sum, file) => sum + Number(file?.size || 0), 0),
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
    return { adapter, storageKind, record };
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
    const { record } = await _findFolderVersionRecord(provider, folderPath, version, false);
    if (!record) throw new Error('フォルダバージョンが見つかりません');
    const effectivePath = _normalizeFolderPath(record.payload.original_relative_path || folderPath);
    const payload={...record.payload,annotation_snapshot:_rebindVersionAnnotations(record.payload.annotation_snapshot,effectivePath)};
    if (!includeRevision) return payload;
    const baseline = await _folderRestoreBaseline(provider, effectivePath, record.payload.files || []);
    return { ...payload, restore_revision: baseline.token };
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

  handlers.push(async ({ method, body, url, pathname, signal, headers, onBrowsePreview }) => {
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
      const textLike = _isTextLikePath(conflictPath) && (!originalEntry || _isTextLikePath(originalPath));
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
      if (!conflictEntry || conflictEntry.kind !== 'file') throw new Error(`競合コピーが見つかりません: ${conflictPath}`);
      const originalEntry = await _resolveEntryHandle(provider, originalPath);
      const expectedConflictRevision = String(body?.conflict_revision || '').trim();
      const expectedConflictSha256 = String(body?.conflict_sha256 || '').trim();
      const expectedOriginalRevision = String(body?.original_revision || '').trim();
      const expectedOriginalSha256 = String(body?.original_sha256 || '').trim();
      if (!expectedConflictRevision || !expectedConflictSha256) {
        const error = new Error('競合詳細を再読込してから解消してください');
        error.status = 428;
        error.code = 'precondition_required';
        throw error;
      }
      const conflictSnapshot = await _readConflictSnapshot(provider, conflictPath);
      const originalSnapshot = originalEntry?.kind === 'file' ? await _readConflictSnapshot(provider, originalPath) : null;
      if (conflictSnapshot.revision !== expectedConflictRevision || conflictSnapshot.sha256 !== expectedConflictSha256
        || String(originalSnapshot?.revision || '') !== expectedOriginalRevision
        || String(originalSnapshot?.sha256 || '') !== expectedOriginalSha256) {
        const error = new Error('比較後に原本または競合コピーが更新されました。詳細を再確認してください');
        error.status = 409;
        error.code = 'conflict_generation_changed';
        throw error;
      }
      const backups = {};
      const backupStamp = _conflictBackupStamp();
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, conflictPath, { action: 'conflict-resolve' });

      if (action === 'keep_original') {
        if (originalEntry?.kind !== 'file') throw new Error('元ファイルが見つからないため、元ファイルを残す解消はできません');
        backups.conflict = await _backupConflictSide(
          provider,
          'discarded-conflict',
          conflictPath,
          backupStamp,
          conflictSnapshot,
        );
        const retired = await _retireResolvedConflict(provider, conflictSnapshot, action, backups.conflict);
        return { ok: true, action, original_path: originalPath, backups, ...retired };
      }

      if (_productionReservedEntryProperties(originalPath).length) {
        _rejectProductionLegacyEntryContent(originalPath, new TextDecoder().decode(conflictSnapshot.bytes));
      }
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, originalPath, { action: 'conflict-resolve' });
      backups.conflict = await _backupConflictSide(
        provider,
        'applied-conflict',
        conflictPath,
        backupStamp,
        conflictSnapshot,
      );
      if (!backups.conflict) {
        throw Object.assign(new Error('競合コピーのバックアップを確認できません。詳細を再確認してください'), {
          status: 409, code: 'conflict_generation_changed',
        });
      }
      if (originalSnapshot) {
        backups.original = await _backupConflictSide(
          provider,
          'replaced-original',
          originalPath,
          backupStamp,
          originalSnapshot,
        );
      }
      // null は、同名の項目がない場合だけ通常名への作成を許す。
      const applied = await provider.uploadBytesConditional(originalPath, conflictSnapshot.bytes, originalSnapshot?.revision ?? null);
      const appliedRevision = String(applied?.revision || applied?.rev || '').trim();
      if (!appliedRevision) {
        const error = new Error('競合コピー適用後の原本世代を確認できません');
        error.status = 503;
        error.code = 'strict_cas_unavailable';
        throw error;
      }
      let retired;
      try {
        retired = await _retireResolvedConflict(provider, conflictSnapshot, action, backups.conflict);
      } catch (error) {
        if (!originalSnapshot) {
          // Dropboxにrev条件付き削除がないため、復元後に編集された可能性のある原本を保全する。
          throw Object.assign(new Error('通常名で復元しました。競合コピーの整理を完了できなかったため、詳細を再確認してください', { cause: error }), {
            status: error?.status || 500, code: 'conflict_restore_cleanup_failed', backups,
            recoveryPath: error?.recoveryPath,
          });
        }
        try {
          await provider.uploadBytesConditional(originalPath, originalSnapshot.bytes, appliedRevision);
        } catch (rollbackError) {
          const failed = new Error('競合解消の補償復旧に失敗しました。両世代のbackupを保持しています');
          failed.status = 500;
          failed.code = 'conflict_resolution_compensation_failed';
          failed.backups = backups;
          throw failed;
        }
        throw error;
      }
      return { ok: true, action, original_path: originalPath, backups, ...retired };
    }

    if (pathname === '/home-folder' && method === 'PUT') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(body?.path || '');
      if (!targetPath) throw new Error('path は必須です');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry || entry.kind !== 'directory') throw new Error(`フォルダが見つかりません: ${targetPath}`);
      _safeWriteJson(PWA_HOME_KEY, {
        path: targetPath,
        name: _basename(targetPath),
        namespaceKind: body?.namespaceKind === 'team_root' ? 'team_root' : 'home',
        exists: true,
        locked_folders: [],
        locked_paths: [],
      });
      return { ok: true, path: targetPath };
    }

    if (pathname === '/add-outliner-root' && method === 'POST') {
      const provider = await _requirePwaProvider('read');
      const rawPath = _normalizeFolderPath(body?.path || '');
      if (!rawPath) return { ok: false, needManualInput: true };
      const entry = await _resolveEntryHandle(provider, rawPath);
      if (!entry || entry.kind !== 'directory') return { ok: false, error: 'フォルダが見つかりません' };
      return { ok: true, path: rawPath, name: _basename(rawPath) || rawPath || 'vault' };
    }

    if (pathname === '/browse' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const browsePath = _normalizeFolderPath(url.searchParams.get('path') || url.searchParams.get('root') || '');
      const sort = url.searchParams.get('sort') || 'name';
      const order = url.searchParams.get('order') || 'asc';

/* === gb-data-access-dropbox-folder-links.js === */
/* Atomic, retry-safe batch folder-link routes shared by Cloud/PWA surfaces. */
const _folderLinkBatchFlights = new Map();
const _FOLDER_LINK_REQUEST_LIMIT = 512;

function _folderLinkBatchSummary(operation, requestId, results) {
  const summary = { ok: !results.some(row => row.status === 'failed'), operation, request_id: requestId, results };
  ['created', 'removed', 'unchanged', 'failed'].forEach(status => {
    summary[`${status}_count`] = results.filter(row => row.status === status).length;
  });
  return summary;
}

function _folderLinkBatchFingerprint(operation, body) {
  return JSON.stringify({
    operation,
    folder_path: _normalizeFolderPath(body?.folder_path || ''),
    folder_id: String(body?.folder_id || '').trim(),
    items: (Array.isArray(body?.items) ? body.items : []).map(item => ({
      file_path: _normalizeFolderPath(item?.file_path || item?.path || ''),
      file_id: String(item?.file_id || '').trim(),
    })),
  });
}

function _assertFolderLinkRequestFingerprint(record, operation, fingerprint, scopeId) {
  if (record && (record.operation !== operation || record.fingerprint !== fingerprint || record.scope_id !== scopeId)) {
    throw new Error('同じ request_id を異なるリンク操作へ再利用できません');
  }
}

async function _resolveCloudLinkFolder(provider, body) {
  const requestedPath = _normalizeFolderPath(body?.folder_path || '');
  let folderId = String(body?.folder_id || '').trim();
  if (requestedPath && folderId && folderId !== _fnvFileId(requestedPath)) {
    throw new Error('folder_path と folder_id が同じフォルダを指していません');
  }
  const folderPath = requestedPath || (folderId ? _normalizeFolderPath(await _findPathByFileId(provider, folderId)) : '');
  if (!folderPath && folderId) throw new Error('folder_id に対応するフォルダが見つかりません');
  if (!folderPath) throw new Error('リンク先フォルダが見つかりません');
  const folderEntry = await _resolveEntryHandle(provider, folderPath);
  if (!folderEntry || folderEntry.kind !== 'directory') throw new Error('リンク先フォルダが見つかりません');
  const canonicalId = _fnvFileId(folderPath);
  if (folderId && folderId !== canonicalId) throw new Error('folder_id が現在のフォルダ識別子と一致しません');
  folderId = canonicalId;
  if (typeof isItemLocked === 'function' && isItemLocked(folderPath)) throw new Error('編集ロック中のフォルダにはリンクを変更できません');
  return { folderPath, folderId };
}

function _cloudFolderLinkMatches(link, fileId, folderPath, folderId, filePath, pathKey) {
  if (pathKey) {
    const folderKey = pathKey(folderPath);
    const fileKey = filePath ? pathKey(filePath) : '';
    return !!folderKey && folderKey === pathKey(link.folder_path)
      && (link.file_id === fileId || (!!fileKey && fileKey === pathKey(link.path)));
  }
  return link.file_id === fileId && (link.folder_id === folderId || (!link.folder_id && link.folder_path === folderPath));
}

async function _dropboxFolderLinkId(provider, path) {
  if (typeof provider.resolveFileIdentity !== 'function' || typeof provider.statPathFresh !== 'function') return '';
  const id = (await provider.statPathFresh(path))?.meta?.id;
  return /^id:[A-Za-z0-9_-]+$/.test(String(id || '')) ? id : '';
}

async function _cloudFolderLinkLocation(provider, hint, providerId) {
  if (!providerId) return hint;
  try {
    const path = await provider.resolveFileIdentity(providerId, hint);
    const parsed = window.MeldexSourceFolderRegistry?.parseSourcePath?.(path);
    const relative = _normalizeFolderPath(parsed?.relativePath ?? path);
    if (relative.split('/').some(part => part.startsWith('.') || /^_(?:trash|versions|backup|meldex|meldex_pwa)$/i.test(part))) {
      return null;
    }
    return path;
  } catch {
    // A replaced old path is not a fallback for a resolved identity.
    return null;
  }
}

async function _cloudFolderLinksInFolder(provider, folderPath, folderId = '') {
  const links = await _folderLinksForProvider(provider);
  const key = folderPath ? _folderLinkPathKey(provider, folderPath) : '';
  const scoped = !!key && links.some(link => link.provider_folder_id);
  const currentFolderId = scoped ? await _dropboxFolderLinkId(provider, folderPath).catch(() => '') : '';
  const matching = links.filter(link => {
    if (folderId) return link.folder_id === folderId && (!scoped || !link.provider_folder_id
      || link.provider_folder_id === currentFolderId);
    if (link.provider_folder_id) return link.provider_folder_id === currentFolderId;
    return !!key && key === _folderLinkPathKey(provider, link.folder_path);
  });
  const result = [];
  for (let offset = 0; offset < matching.length; offset += 6) {
    result.push(...await Promise.all(matching.slice(offset, offset + 6).map(async link => {
      const path = await _cloudFolderLinkLocation(provider, link.path, link.provider_file_id);
      const linkFolderPath = folderPath || await _cloudFolderLinkLocation(provider, link.folder_path, link.provider_folder_id);
      return { ...link, path: path ?? link.path, folder_path: linkFolderPath ?? link.folder_path,
        resolved: path !== null && linkFolderPath !== null };
    })));
  }
  return result;
}

async function _validateFolderLinkBatch(provider, operation, body) {
  const { folderPath, folderId } = await _resolveCloudLinkFolder(provider, body);
  const providerFolderId = await _dropboxFolderLinkId(provider, folderPath);
  const inputItems = Array.isArray(body?.items) ? body.items : [];
  if (!inputItems.length) throw new Error('items は1件以上必要です');
  const validated = [];
  const validationFailures = [];
  for (const input of inputItems) {
    const filePath = _normalizeFolderPath(input?.file_path || input?.path || '');
    let fileId = String(input?.file_id || '').trim();
    try {
      if (operation === 'add') {
        const entry = await _resolveEntryHandle(provider, filePath);
        if (!entry) throw new Error('ファイル/フォルダが見つかりません');
        if (entry.kind === 'directory' && (filePath === folderPath || folderPath.startsWith(`${filePath}/`))) {
          throw new Error('元フォルダ自身またはその配下にはリンクできません');
        }
      }
      fileId = fileId || (filePath ? _fnvFileId(filePath) : '');
      if (!fileId) throw new Error('file_id が見つかりません');
      const providerFileId = filePath ? await _dropboxFolderLinkId(provider, filePath) : '';
      validated.push({ file_path: filePath, file_id: fileId,
        ...(providerFileId ? { provider_file_id: providerFileId } : {}) });
    } catch (error) {
      validationFailures.push({ file_path: filePath, file_id: fileId, folder_path: folderPath, folder_id: folderId, status: 'failed', error: error?.message || String(error) });
    }
  }
  return { folderPath, folderId, providerFolderId, validated, validationFailures };
}

function _applyFolderLinkBatch(currentLinks, operation, validated, folderPath, folderId, pathKey, providerFolderId = '') {
  const next = currentLinks.map(link => ({ ...link }));
  const results = validated.map(item => {
    const result = { ...item, folder_path: folderPath, folder_id: folderId };
    const index = next.findIndex(link => {
      if (!link.provider_folder_id && !link.provider_file_id) {
        return _cloudFolderLinkMatches(link, item.file_id, folderPath, folderId, item.file_path, pathKey);
      }
      const sameFolder = link.provider_folder_id ? link.provider_folder_id === providerFolderId
        : pathKey ? pathKey(link.folder_path) === pathKey(folderPath) : link.folder_id === folderId;
      if (!sameFolder) return false;
      if (operation === 'remove' && item.file_id === link.file_id) return true;
      if (link.provider_file_id && item.provider_file_id) return link.provider_file_id === item.provider_file_id;
      return !link.provider_file_id && item.file_id === link.file_id;
    });
    if (operation === 'add') {
      if (index >= 0) {
        const existing = next[index];
        if (!existing.folder_id) next[index] = { ...existing, folder_path: folderPath, folder_id: folderId };
        result.status = 'unchanged';
      } else {
        const collision = next.some(link => link.file_id === item.file_id && link.folder_id === folderId);
        if (collision) {
          result.status = 'failed';
          result.error = '同じパスの旧リンクが別の実体を指しています。旧リンクを解除してください';
        } else {
          next.push({ ...item, path: item.file_path, name: _displayLabelForPath(item.file_path, ''),
            folder_path: folderPath, folder_id: folderId, added_at: new Date().toISOString(),
            ...(providerFolderId ? { provider_folder_id: providerFolderId } : {}) });
          result.status = 'created';
        }
      }
    } else if (index < 0) result.status = 'unchanged';
    else {
      next.splice(index, 1);
      result.status = 'removed';
    }
    return result;
  });
  return { links: next, results };
}

async function _executeFolderLinkBatch(provider, operation, body, scopeId, fingerprint) {
  const requestId = String(body?.request_id || '').trim();
  if (requestId) {
    const current = await _folderLinksStateForProvider(provider);
    if (!Array.isArray(current?.requests)) throw new Error('フォルダリンクの再試行履歴が破損しています');
    const previous = current.requests.find(record => record.request_id === requestId);
    _assertFolderLinkRequestFingerprint(previous, operation, fingerprint, scopeId);
    if (previous) return previous.result;
  }
  const { folderPath, folderId, providerFolderId, validated, validationFailures } = await _validateFolderLinkBatch(provider, operation, body);
  const committed = await _updateFolderLinksStateForProvider(provider, (state) => {
    if (!Array.isArray(state?.links) || !Array.isArray(state?.requests)) {
      throw new Error('フォルダリンクの再試行履歴が破損しています');
    }
    const previous = requestId ? state.requests.find(record => record.request_id === requestId) : null;
    _assertFolderLinkRequestFingerprint(previous, operation, fingerprint, scopeId);
    if (previous) return { ...state, result: previous.result };
    const applied = _applyFolderLinkBatch(state.links, operation, validated, folderPath, folderId,
      typeof _folderLinkPathKey === 'function' ? path => _folderLinkPathKey(provider, path) : undefined, providerFolderId);
    const result = _folderLinkBatchSummary(operation, requestId, applied.results.concat(validationFailures));
    const requests = requestId ? [...state.requests, {
      request_id: requestId,
      operation,
      fingerprint,
      scope_id: scopeId,
      result,
      saved_at: new Date().toISOString(),
    }].slice(-_FOLDER_LINK_REQUEST_LIMIT) : state.requests;
    return { ...state, links: applied.links, requests, result };
  });
  return committed.result;
}

async function _handleFolderLinkBatchRoute(pathname, method, body) {
  const operation = pathname === '/folder-links/batch/add' && method === 'POST' ? 'add'
    : (pathname === '/folder-links/batch/remove' && method === 'POST' ? 'remove' : '');
  if (!operation) return undefined;
  const provider = await _requirePwaProvider('readwrite');
  const scopeId = await _folderLinksManagementScope(provider);
  const requestId = String(body?.request_id || '').trim();
  const fingerprint = _folderLinkBatchFingerprint(operation, body);
  const key = `${scopeId}:${requestId}`;
  if (requestId) {
    const flight = _folderLinkBatchFlights.get(key);
    _assertFolderLinkRequestFingerprint(flight, operation, fingerprint, scopeId);
    if (flight) return flight.promise;
  }
  const promise = _executeFolderLinkBatch(provider, operation, body, scopeId, fingerprint);
  if (requestId) _folderLinkBatchFlights.set(key, { operation, fingerprint, scope_id: scopeId, promise });
  try { return await promise; }
  finally { if (requestId) _folderLinkBatchFlights.delete(key); }
}

// Generated split parts execute at separate script boundaries in real browsers.
// Export through the established internals object instead of relying on a cross-part lexical binding.
if (globalThis.__MeldexPwaDataAccessInternals) {
  globalThis.__MeldexPwaDataAccessInternals._handleFolderLinkBatchRoute = _handleFolderLinkBatchRoute;
}

/* === gb-data-access-dropbox-fileops.part02.js === */
      const allFiles = _boolParam(url.searchParams.get('all_files'));
      const detail = _boolParam(url.searchParams.get('detail'));
      const foldersOnly = _boolParam(url.searchParams.get('folders_only'));
      const formHierarchy = _boolParam(url.searchParams.get('form_hierarchy'));
      const treePreview = _boolParam(url.searchParams.get('tree_preview'));
      const showHidden = _boolParam(url.searchParams.get('show_hidden'));
      const isDropbox = typeof provider?._dropboxLocation === 'function';
