      const conflictPath = _normalizeFolderPath(body?.conflict_path || '');
      const action = String(body?.action || '');
      if (!conflictPath || !_isDropboxConflictName(_basename(conflictPath))) throw new Error('競合コピーのパスが不正です');
      if (!['keep_original', 'keep_conflict'].includes(action)) throw new Error('競合解消アクションが不正です');
      const originalPath = _originalPathForConflict(conflictPath);
      if (!originalPath) throw new Error('元ファイルの推定に失敗しました');
      if (action === 'keep_conflict' && _isProductionFolderNotePath(originalPath)) {
        throw new Error('制作管理の列定義へ競合コピーを適用できません');
      }
      if (action === 'keep_conflict' && _productionReservedEntryProperties(originalPath).length) {
        _rejectProductionLegacyEntryContent(originalPath, await provider.readText(conflictPath));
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

      if (originalEntry?.kind !== 'file') {
        const error = new Error('元ファイルがない競合コピーの安全な適用はデスクトップ版で行ってください');
        error.status = 409;
        error.code = 'missing_original_requires_desktop';
        throw error;
      }
      backups.conflict = await _backupConflictSide(
        provider,
        'applied-conflict',
        conflictPath,
        backupStamp,
        conflictSnapshot,
      );
      backups.original = await _backupConflictSide(
        provider,
        'replaced-original',
        originalPath,
        backupStamp,
        originalSnapshot,
      );
      const applied = await provider.uploadBytesConditional(originalPath, conflictSnapshot.bytes, originalSnapshot.revision);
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
      const folders = [];
      const files = [];
      let preview = typeof onBrowsePreview === 'function' ? onBrowsePreview : null;
      const buildItem = (entry, basicOnly = false) => _buildBrowseItem(provider, entry.path || _joinPath(browsePath, entry.name),
        entry.handle, { allFiles, detail, signal, classifyDirectories: allFiles || detail, basicOnly });
      const publishPreview = items => {
        if (!preview || signal?.aborted) return;
        const ready = items.filter(item => item && (!foldersOnly || _isBrowseContainerItem(item))
          && (!formHierarchy || !['form-app', 'database'].includes(item.type)));
        if (!ready.length) return;
        const publish = preview;
        preview = null;
        try { publish(ready.map(item => ({ ...item }))); }
        catch (error) { console.warn('フォルダの先行表示に失敗しました', error); }
      };
      let entries;
      try {
        entries = await _listDirectoryEntries(provider, browsePath, preview ? (page, isCurrent) => {
          void (async () => {
            const basic = [];
            for (const entry of page.slice(0, 24)) {
              const item = await buildItem(entry, true);
              if (item) basic.push(item);
              if (basic.length >= 6) break;
            }
            if (isCurrent()) publishPreview(basic);
            if (!preview || !isCurrent()) return;
            const verified = await Promise.all(page.slice(0, 6).map(entry => buildItem(entry)));
            if (isCurrent()) publishPreview(verified);
          })().catch(() => { /* The complete listing can still succeed. */ });
        } : undefined);
      } catch (error) {
        preview = null;
        throw error;
      }
      // Bound remote reads while avoiding one network round trip per item in
      // series. Keep input order so sorting and folder/file grouping are stable.
      for (let offset = 0; offset < entries.length; offset += 6) {
        signal?.throwIfAborted();
        const batch = await Promise.all(entries.slice(offset, offset + 6).map(entry => buildItem(entry)));
        signal?.throwIfAborted();
        for (const item of batch) {
          if (!item) continue;
          if (_isBrowseContainerItem(item)) folders.push(item);
          else if (!foldersOnly) files.push(item);
        }
        if (offset + 6 < entries.length) publishPreview([...folders, ...files]);
      }
      preview = null;
      const items = _sortBrowseItems(folders, sort, order).concat(_sortBrowseItems(files, sort, order));
      const existing = new Set(items.map((item) => item.path));
      for (const linked of await _cloudFolderLinksInFolder(provider, browsePath)) {
        signal?.throwIfAborted();
        if (!linked.resolved || existing.has(linked.path)) continue;
        const entry = await _resolveEntryHandle(provider, linked.path);
        if (!entry) continue;
        const item = await _buildBrowseItem(provider, linked.path, entry.handle, { allFiles, detail, signal, classifyDirectories: allFiles || detail });
        if (!item) continue;
        if (_isBrowseContainerItem(item)) {
          items.push({ ...item, linked: true, exists: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
          continue;
        }
        if (foldersOnly) continue;
        if (item) items.push({ ...item, linked: true, file_id: linked.file_id, link_folder_path: linked.folder_path || browsePath });
      }
      if (formHierarchy) {
        const nested = new Set();
        for (const item of items) {
          if (item.type !== 'form-app') continue;
          try {
            const doc = JSON.parse(await provider.readText(item.path));
            if (doc.meldex?.topic_attachment === true) continue;
            if (doc.fileType !== 'meldex-form' || doc.schema_version !== 1 || !doc.sheet?.path) continue;
            const sheetPath = _normalizeFolderPath(doc.sheet.path);
            const handle = await _resolveEntryHandle(provider, sheetPath);
            if (!handle) continue;
            const child = await _buildBrowseItem(provider, sheetPath, handle, { allFiles, detail, signal, classifyDirectories: true });
            if (child?.type !== 'database') continue;
            item.children = [{ ...child, _form_parent_path: item.path }]; nested.add(sheetPath);
          } catch (_) { /* A broken form reference never hides its sheet. */ }
        }
        return items.filter(item => item.type !== 'database' || !nested.has(_normalizeFolderPath(item.path)));
      }
      return items;
    }
    if (pathname === '/check-type' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const entry = await _resolveEntryHandle(provider, targetPath);
      if (!entry) return { type: 'unknown', exists: false };
      if (entry.kind === 'directory') {
        return { type: await _classifyDirectoryType(provider, targetPath, { signal }), exists: true };
      }
      return { type: (await _classifyFileType(provider, targetPath, {})) || 'unknown', exists: true };
    }
    if (pathname === '/images-in-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      // include_videos=1 はビューワーのフォルダ内前後移動用（サーバー版 /api/images-in-folder と同じ拡張子集合）
      const includeVideos = url.searchParams.get('include_videos') === '1';
      const videoExts = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v', '.ogv']);
      const includeAudio = url.searchParams.get('include_audio') === '1';
      const audioExts = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']);
      const entries = await _listDirectoryEntries(provider, targetPath);
      const items = [];
      for (const entry of entries) {
        if (entry.handle.kind !== 'file') continue;
        const ext = _splitNameAndExt(entry.name).ext.toLowerCase();
        if (!IMAGE_EXTS.has(ext) && !(includeVideos && videoExts.has(ext)) && !(includeAudio && audioExts.has(ext))) continue;
        const itemPath = entry.path || _joinPath(targetPath, entry.name);
        // M-028: Dropboxでは一覧で分かった大きさ・更新日時を使う。以前は寸法も要らないのに
        // フォルダ内の全画像・動画の原寸を順にダウンロードしていた（ビューワーを開くたび）。
        const stats = entry.handle.listedStats || await _fileStats(entry.handle);
        items.push({ name: entry.name, path: itemPath, size: stats.size, modified: stats.modified });
      }
      return items;
    }

    if (pathname === '/file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (!_isTextLikePath(filePath)) throw new Error('Binary file cannot be read as text');
      const metadataOnly = _boolParam(url.searchParams.get('metadata_only'));
      const expectedProviderId = String(url.searchParams.get('expected_provider_id') || '');
      const identityRead = !!expectedProviderId && !metadataOnly && typeof provider.readBytesSnapshot === 'function';
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      // A fresh identity-bound download is authoritative even when the prior
      // contents of its parent directory still show this path as missing.
      const entry = identityRead ? null : await resolveFile(provider, filePath);
      if (!identityRead && (!entry || entry.kind !== 'file')) {
        throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
          status: 404, code: 'file_missing', meldexCode: 'file_missing',
        });
      }
      if (metadataOnly) {
        const etag = await _fileEtag(provider, filePath, entry);
        const stats = await _fileStats(entry.handle).catch(() => ({ size: 0 }));
        return {
          path: filePath,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag),
          size: Number(stats.size || 0),
        };
      }
      const snapshot = await _readFileSnapshot(provider, filePath, entry, {
        revisit: _boolParam(url.searchParams.get('note_revisit')),
        includeIdentity: true,
        skipMissingGuard: identityRead,
      });
      if (expectedProviderId && snapshot.providerId !== expectedProviderId) {
        throw Object.assign(new Error('読み込んだファイルの実体が変わりました'), {
          status: 409, code: 'cloud_file_identity_mismatch',
        });
      }
      const identityMeta = snapshot.providerId ? { id: snapshot.providerId } : null;
      _recordReferenceRead?.(provider, filePath, snapshot);
      const rememberRevContent = (etagVal, rawTextVal) => {
        if (!etagVal || typeof rawTextVal !== 'string' || rawTextVal.length > 2 * 1024 * 1024 || !provider || typeof provider !== 'object') return;
        const rootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
        let providerMap = rootMap.get(provider);
        if (!providerMap) { providerMap = new Map(); rootMap.set(provider, providerMap); }
        const cacheKey = `${filePath}\n${etagVal}`;
        providerMap.delete(cacheKey);
        providerMap.set(cacheKey, rawTextVal);
        while (providerMap.size > 256) providerMap.delete(providerMap.keys().next().value);
      };
      if (_boolParam(url.searchParams.get('raw_text'))) {
        const content = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(snapshot.bytes);
        rememberRevContent(snapshot.etag, new TextDecoder('utf-8', { ignoreBOM: /\.md$/i.test(filePath) }).decode(snapshot.bytes));
        return {path:filePath,content,...await _fileIdentityAndRevision(provider,filePath,entry,snapshot.etag,identityMeta,content)};
      }
      if (/\.csv$/i.test(filePath)) {
        const bytes = snapshot.bytes;
        const view = new Uint8Array(bytes);
        const bom = view.length >= 3 && view[0] === 0xEF && view[1] === 0xBB && view[2] === 0xBF;
        let content;
        let encoding = bom ? 'utf-8-bom' : 'utf-8';
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          content = new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
          encoding = 'cp932';
        }
        const dialect = window.MeldexCsv?.detectDialect?.(content, { encoding, bom }) || {};
        const etag = snapshot.etag;
        if (encoding !== 'cp932') rememberRevContent(etag, new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes));
        return {
          path: filePath,
          content,
          ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
          encoding,
          bom,
          delimiter: dialect.delimiter || ',',
          newline: dialect.newline || '\n',
        };
      }
      const etag = snapshot.etag;
      const isNote = /\.md$/i.test(filePath);
      const raw = new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes);
      rememberRevContent(etag, raw);
      const content = isNote ? raw.replace(/\r\n?/g, '\n') : raw;
      return {
        path: filePath,
        content,
        display_title: window.GBPathUtils?.displayTitle?.read(content, filePath) || "",
        ...await _fileIdentityAndRevision(provider, filePath, entry, etag, identityMeta, content),
      };
    }

    if (pathname === '/file' && (method === 'PUT' || method === 'POST')) {
      const provider = await _requirePwaProvider('readwrite');
      if (body?._file_icon_write && !window.MeldexFileIcons?.matchesScope(body._file_icon_scope,provider)) {
        throw new Error('保存先が変わりました。アイコンを開き直してください');
      }
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (!filePath) throw new Error('path は必須です');
      if (_isProductionFolderNotePath(filePath)) {
        throw new Error('制作管理の列定義ファイルは汎用ファイル保存から変更できません');
      }
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(filePath, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${filePath}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const knownDropboxLock = typeof window.getItemDropboxLockInfo === 'function'
        ? window.getItemDropboxLockInfo(filePath, provider) : null;
      if (knownDropboxLock?.dropbox_locked) {
        const holder = knownDropboxLock.dropbox_lockholder ? `（ロック中: ${knownDropboxLock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${filePath}`), {
          status: 423, httpStatus: 423, code: 'dropbox_file_locked', meldexCode: 'dropbox_file_locked',
          lockholder: knownDropboxLock.dropbox_lockholder,
        });
      }
      const rawInputContent = String(body?.content ?? '');
      let content = rawInputContent;
      _rejectProductionLegacyEntryContent(filePath, content);
      const skipIfMissing = !!(body?.skip_if_missing || body?.skipIfMissing);
      const forceOverwrite = !!(body?.force_overwrite || body?.forceOverwrite);
      const createOnly = !!(body?.create_only || body?.createOnly);
      const explicitEtag = String(body?.if_match_etag || body?.ifMatchEtag || '').trim();
      const transportEtag = _dropboxTransportRevisionToken(body);
      if (explicitEtag && transportEtag && explicitEtag !== transportEtag) {
        const error = new Error('if_match_etagとtransport_revisionが一致しません');
        error.status = 400; error.code = 'revision_field_mismatch'; error.meldexCode = 'revision_field_mismatch';
        throw error;
      }
      const expectedEtag = explicitEtag || transportEtag;
      const isNote = /\.md$/i.test(filePath);
      const canonical = value => isNote ? String(value).replace(/\r\n?/g, '\n') : String(value).replace(/\r\n/g, '\n');
      const revRootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
      const getProviderRevMap = () => {
        if (!provider || typeof provider !== 'object') return null;
        let map = revRootMap.get(provider);
        if (!map) { map = new Map(); revRootMap.set(provider, map); }
        return map;
      };
      const evictFileRevContent = () => {
        const map = getProviderRevMap();
        if (!map) return;
        const prefix = `${filePath}\n`;
        for (const k of [...map.keys()]) {
          if (k.startsWith(prefix)) map.delete(k);
        }
      };
      const rememberSavedRevContent = (etagVal, savedText) => {
        const map = getProviderRevMap();
        if (!map || !etagVal || typeof savedText !== 'string' || savedText.length > 2 * 1024 * 1024) return;
        evictFileRevContent();
        const key = `${filePath}\n${etagVal}`;
        map.set(key, savedText);
        while (map.size > 256) map.delete(map.keys().next().value);
      };
      const supportsFastRevSave = typeof provider?.getVaultPath === 'function'
        && typeof provider?.uploadBytesConditional === 'function'
        && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional');
      const providerRevMap = supportsFastRevSave ? getProviderRevMap() : null;
      const cachedBaseRaw = expectedEtag && providerRevMap ? providerRevMap.get(`${filePath}\n${expectedEtag}`) : undefined;
      const hasFastBase = supportsFastRevSave && (cachedBaseRaw !== undefined || typeof body?.base_content === 'string');
      // M-034: expectedEtag と基準本文(revキャッシュまたは base_content)が揃っている場合は、
      // 事前の getDirectoryHandle / get_metadata / files/download を一切発行せず直接条件付き保存する。
      if (expectedEtag && !createOnly && !forceOverwrite && hasFastBase) {
        const fastCurrent = cachedBaseRaw !== undefined ? cachedBaseRaw : body.base_content;
        const fastView = isNote ? fastCurrent.replace(/\r\n?/g, '\n') : fastCurrent;
        let fastCandidate = rawInputContent;
        if (/\.mel-map$/i.test(filePath)) {
          const map = window.MeldexMapDocument;
          if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
          try {
            map.parse(fastCandidate);
            if (fastCurrent) map.parse(fastCurrent);
          } catch (error) {
            error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
            throw error;
          }
        }
        if (!body?._file_icon_write && window.MeldexFileIcons) {
          fastCandidate = window.MeldexFileIcons.preserve(fastCandidate, fastView, filePath);
        }
        const titleHelper = window.GBPathUtils?.displayTitle;
        const storedTitle = titleHelper?.read(fastView, filePath);
        if (titleHelper && (body?.display_title || storedTitle)) {
          fastCandidate = titleHelper.write(fastCandidate, body?.display_title || storedTitle, filePath);
        }
        await _assertNoBoardTypeDowngrade(provider, filePath, fastCandidate, fastView);
        const fastIncomingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastCandidate);
        if (fastIncomingFmt) {
          const existingFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, fastView);
          const fmt = existingFmt === fastIncomingFmt ? fastIncomingFmt : null;
          if (fmt) {
            const existingDocId = String(window.MeldexDocumentIdentity?.readDocumentId?.(fastView, fmt) || '');
            fastCandidate = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(fastCandidate, fmt, existingDocId).text;
          }
        }
        if (isNote) fastCandidate = _preserveNoteTextFormat(fastCandidate, fastCurrent);
        if (canonical(fastCandidate) !== canonical(fastCurrent)) {
          const fastHistory = await _prepareCloudFileEdit(
            provider, filePath, fastCurrent, fastCandidate, _versionActor(url, body), expectedEtag, true,
          );
          evictFileRevContent();
          let fastWriteMeta = null;
          let fallbackToSnapshot = false;
          try {
            fastWriteMeta = await provider.uploadBytesConditional(
              filePath, new TextEncoder().encode(fastCandidate), expectedEtag,
            );
          } catch (fastError) {
            const isConflictOrMissing = fastError?.status === 409 || fastError?.code === 'etag_conflict'
              || /conflict|not_found|path_lookup/i.test(fastError?.message || '');
            if (isConflictOrMissing) {
              await _abortCloudFileEdit(fastHistory);
              fallbackToSnapshot = true;
            } else {
              const uncertain = fastError?.isTimeout || fastError?.name === 'AbortError' || Number(fastError?.status) >= 500
                || (fastError?.name === 'TypeError' && /fetch|network|load/i.test(fastError.message || ''));
              if (!uncertain) await _abortCloudFileEdit(fastHistory);
              throw fastError;
            }
          }
          if (!fallbackToSnapshot) {
            const etag = await _fileEtag(provider, filePath, null, fastWriteMeta);
            rememberSavedRevContent(etag, fastCandidate);
            const historySyncPending = await _commitCloudFileEdit(fastHistory, etag);
            return {
              ok: true,
              ...await _fileIdentityAndRevision(provider, filePath, null, etag, fastWriteMeta, fastCandidate),
              ..._savedNoteMetadata(filePath, fastCandidate),
              ...(body?.include_saved_content ? { saved_content: fastCandidate } : {}),
              history_recorded: !historySyncPending,
              history_sync_pending: historySyncPending,
            };
          }
        }
      }
      const resolveFile = typeof _resolveFileEntryHandle === 'function' ? _resolveFileEntryHandle : _resolveEntryHandle;
      const entry = await resolveFile(provider, filePath);
      if (!entry && skipIfMissing) return { ok: true, skipped: true, missing: true, etag: '' };
      if (entry?.kind === 'directory') throw new Error(`フォルダはファイルとして保存できません: ${filePath}`);
      if ((createOnly && entry) || (expectedEtag && !entry)) {
        _throwEtagConflict(filePath, expectedEtag, entry ? await _fileEtag(provider, filePath, entry) : '');
      }
      if (entry && !expectedEtag && !forceOverwrite && !createOnly) {
        _throwPreconditionRequired(filePath, await _fileEtag(provider, filePath, entry));
      }
      const snapshot = entry ? await _readFileSnapshot(provider, filePath, entry) : null;
      let commitEtag = expectedEtag;
      if (forceOverwrite && entry && !commitEtag) {
        if (typeof provider.refreshMetadata !== 'function') {
          const error = new Error('厳密な競合検出に必要な最新revisionを取得できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        const freshMeta = await provider.refreshMetadata(filePath);
        commitEtag = await _fileEtag(provider, filePath, entry, freshMeta);
        if (!commitEtag) {
          const error = new Error('厳密な競合検出に必要な最新revisionを確認できません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
      }
      const currentContent = snapshot ? new TextDecoder('utf-8', { ignoreBOM: isNote }).decode(snapshot.bytes) : '';
      if (snapshot?.etag) rememberSavedRevContent(snapshot.etag, currentContent);
      const currentViewContent = isNote ? currentContent.replace(/\r\n?/g, '\n') : currentContent;
      if (/\.mel-map$/i.test(filePath)) {
        // Validate both sides before preparing history or uploading. Unknown future
        // formats must never be silently overwritten by an older Cloud client.
        const map = window.MeldexMapDocument;
        if (!map?.parse) throw new Error('マップの保存検査を読み込めませんでした');
        try {
          map.parse(content);
          if (currentContent) map.parse(currentContent);
        } catch (error) {
          error.status = 422; error.code = 'invalid_map_document'; error.meldexCode = 'invalid_map_document';
          throw error;
        }
      }
      if (!body?._file_icon_write && window.MeldexFileIcons) {
        content = window.MeldexFileIcons.preserve(content, currentViewContent, filePath);
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const storedTitle = titleHelper?.read(currentViewContent, filePath);
      if (titleHelper && (body?.display_title || storedTitle)) {
        content = titleHelper.write(content, body?.display_title || storedTitle, filePath);
      }
      await _assertNoBoardTypeDowngrade(provider, filePath, content, entry ? currentViewContent : '');
      const incomingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, content);
      let docIdentityFmt = incomingIdentityFmt;
      if (incomingIdentityFmt) {
        let existingDocumentId = '';
        if (entry) {
          const existingIdentityFmt = window.MeldexDocumentIdentity?.formatForPath?.(filePath, currentViewContent);
          docIdentityFmt = existingIdentityFmt === incomingIdentityFmt ? incomingIdentityFmt : null;
          existingDocumentId = String(
            docIdentityFmt && window.MeldexDocumentIdentity?.readDocumentId?.(currentViewContent, docIdentityFmt)
            || '',
          );
        }
        if (docIdentityFmt) {
          content = window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(
            content,
            docIdentityFmt,
            existingDocumentId,
          ).text;
        }
      }
      if (entry && isNote) content = _preserveNoteTextFormat(content, currentContent);
      if (entry && canonical(content) === canonical(currentContent)) {
        // A committed write may have lost its response. Acknowledge the exact
        // current snapshot without another upload or another history version.
        await _prepareCloudFileEdit(provider, filePath, currentContent, currentContent, _versionActor(url, body), snapshot.etag, true);
        return {
          ok: true, unchanged: true,
          ...await _fileIdentityAndRevision(provider, filePath, entry, snapshot.etag, null, currentContent),
          ..._savedNoteMetadata(filePath, currentContent),
          ...(body?.include_saved_content?{saved_content:currentContent}:{}),
        };
      }
      if (entry && expectedEtag && expectedEtag !== snapshot.etag) {
        let baselineMatches = false;
        if (docIdentityFmt === 'note' && typeof body?.base_content === 'string') {
          const id = window.MeldexDocumentIdentity.readDocumentId(currentContent, 'note');
          const baseline = id ? window.MeldexDocumentIdentity.ensureDocumentIdForOverwrite(body.base_content, 'note', id).text : body.base_content;
          baselineMatches = canonical(baseline) === canonical(currentContent);
        }
        if (!baselineMatches) _throwEtagConflict(filePath, expectedEtag, snapshot.etag);
        commitEtag = snapshot.etag;
      }
      const history = await _prepareCloudFileEdit(
        provider, filePath, currentContent, content, _versionActor(url, body), commitEtag, !!entry,
      );
      let writeMeta;
      try {
        if (typeof provider.uploadBytesConditional !== 'function') {
          const error = new Error('この保存先は厳密なrevision条件付き保存に対応していません');
          error.status = 503; error.code = 'strict_cas_unavailable'; error.meldexCode = 'strict_cas_unavailable';
          throw error;
        }
        writeMeta = await provider.uploadBytesConditional(
          filePath,
          new TextEncoder().encode(content),
          entry ? commitEtag : null,
        );
      } catch (error) {
        const uncertain = error?.isTimeout || error?.name === 'AbortError' || Number(error?.status) >= 500
          || (error?.name === 'TypeError' && /fetch|network|load/i.test(error.message || ''));
        // A lost upload ACK is not proof of an aborted write. Keep its durable
        // intent so the next identical-content confirmation can reconcile it.
        if (!uncertain) await _abortCloudFileEdit(history);
        throw error;
      }
      const etag = await _fileEtag(provider, filePath, null, writeMeta);
      rememberSavedRevContent(etag, content);
      const historySyncPending = await _commitCloudFileEdit(history, etag);
      return {
        ok: true,
        ...await _fileIdentityAndRevision(provider, filePath, null, etag, writeMeta, content),
        ..._savedNoteMetadata(filePath, content),
        ...(body?.include_saved_content?{saved_content:content}:{}),
        history_recorded: !historySyncPending,
        history_sync_pending: historySyncPending,
      };
    }

    if (pathname === '/upload-file' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      // 調査用の記録（取り込み中だけ）。段階ごとの時間を処理パネルの詳しい結果へ載せる。
      const stages = window.MeldexIntakeTrace?.fileStages?.(String(body?.filename || body?.name || 'ファイル').split(/[\\/]/).pop());
      stages?.mark('受け付けと保存前の確認');
      const binaryUpload = typeof Blob !== 'undefined' && body?.binary instanceof Blob;
      const uploadBytes = binaryUpload
        ? new Uint8Array(await body.binary.arrayBuffer()) : _decodeUploadData(body?.data || '');
      const embeddedSources = new Set([
        'note-drop', 'note-paste', 'note-standalone-drop',
        'board-drop', 'board-background', 'board-image-link', 'callout-icon',
      ]);
      const requestedDir = _normalizeFolderPath(url.searchParams.get('path') || body?.dir || '');
      const targetDir = embeddedSources.has(String(body?.source || '')) ? 'Meldexファイル' : requestedDir;
      const [drainedIdentity] = await Promise.all([
        /\.(?:apng|jpe?g|png|webp)$/i.test(String(body?.filename || body?.name || ''))
          ? imageAftercare.drainPrepared(provider, null, '', { waitMs: binaryUpload ? 0 : 3000, bytes: uploadBytes })
          : {},
        targetDir === 'Meldexファイル' ? _directoryHandle(provider, targetDir, true) : null,
      ]);
      stages?.mark('前の取り込みの後片付け',
        `溜まっていた${drainedIdentity.scanned || 0}件・進めた${drainedIdentity.completed || 0}件・進められなかった${drainedIdentity.blocked || 0}件`
        + (drainedIdentity.deferred ? '・残りは裏で続行' : ''));
      const rawName = String(body?.filename || body?.name || 'file').split(/[\\/]/).pop();
      const fileName = _validateItemName(rawName || 'file', 'filename');
      const reservations = uploadNameReservations.get(provider) || new Set();
      uploadNameReservations.set(provider, reservations);
      const targetName = await _uniqueUploadName(provider, targetDir, fileName, reservations);
      const targetPath = _joinPath(targetDir, targetName);
      try {
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'upload' });
      const createOnlyUpload = binaryUpload && typeof provider.uploadBytesConditional === 'function';
      const write = () => createOnlyUpload
        ? provider.uploadBytesConditional(targetPath, uploadBytes, null) : _writeBytes(provider, targetPath, uploadBytes);
      stages?.mark('保存先と名前の確認', targetName !== fileName ? `同名があるため ${targetName}` : '');
      if (_isProductionFolderNotePath(targetPath)) {
        throw new Error('制作管理の列定義ファイルは汎用アップロードから変更できません');
      }
      if (_productionReservedEntryProperties(targetPath).length && /\.md$/i.test(targetPath)) {
        _rejectProductionLegacyEntryContent(targetPath, new TextDecoder().decode(uploadBytes));
      }
      let identity = null;
      if (/\.(?:apng|jpe?g|png|webp)$/i.test(targetPath)) {
        const prepared = await imageAftercare.prepare(provider, targetPath, uploadBytes, {
