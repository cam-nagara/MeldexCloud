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
