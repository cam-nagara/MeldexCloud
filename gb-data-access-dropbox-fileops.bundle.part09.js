          destinationReady = Promise.all([lockScope, directory]);
        }
        // Wait for the name reservation even on preflight error so finally can release it.
        const [nameResult, pendingResult, destinationResult] = await Promise.allSettled([
          _uniqueUploadName(provider, targetDir, fileName, reservations, { createOnly: strictDropboxCreate, priority }),
          isImage ? imageAftercare.drainPrepared(provider, null, '', {
            waitMs: binaryUpload ? 0 : 3000, bytes: uploadBytes, priority,
            scheduleUnrelated: createOnlyUpload ? resume => { resumeUnrelated = resume; } : null,
          }) : {},
          destinationReady,
        ]);
        if (nameResult.status === 'rejected') throw nameResult.reason;
        let targetName = nameResult.value;
        reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
        if (pendingResult.status === 'rejected') throw pendingResult.reason;
        if (destinationResult.status === 'rejected') throw destinationResult.reason;
        const drainedIdentity = pendingResult.value;
        stages?.mark('前の取り込みの後片付けと同名確認（並行）',
          `保留 ${drainedIdentity.scanned || 0}件・完了 ${drainedIdentity.completed || 0}件・失敗 ${drainedIdentity.blocked || 0}件`
          + (drainedIdentity.deferred ? '・残りは裏で続行' : ''));
        for (let attempt = 0; ; attempt += 1) {
          const targetPath = _joinPath(targetDir, targetName);
          try {
            await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'upload' });
            const write = () => {
              if (!createOnlyUpload) return _writeBytes(provider, targetPath, uploadBytes);
              if (!foregroundImage) return provider.uploadBytesConditional(targetPath, uploadBytes, null);
              return provider.uploadBytesConditional(targetPath, uploadBytes, null, { priority });
            };
            stages?.mark('保存先と名前の確認', targetName !== fileName ? `同名があるため ${targetName}` : '');
            if (_isProductionFolderNotePath(targetPath)) {
              throw new Error('制作管理の列定義ファイルは汎用アップロードから変更できません');
            }
            if (_productionReservedEntryProperties(targetPath).length && /\.md$/i.test(targetPath)) {
              _rejectProductionLegacyEntryContent(targetPath, new TextDecoder().decode(uploadBytes));
            }
            let identity = null;
            if (isImage) {
              const prepared = await imageAftercare.prepare(provider, targetPath, uploadBytes, {
                source: 'upload-file', filename: targetName, foreground: foregroundImage, priority,
              });
              stages?.mark('画像の記録の準備');
              let uploadMeta = null;
              if (prepared.publish_required) {
                try {
                  uploadMeta = await write();
                } catch (error) {
                  stages?.mark('ファイルの書き込み', `失敗: ${error?.status || ''} ${error?.message || error}`.trim());
                  const cancellation = imageAftercare.cancel(provider, prepared, error?.message);
                  if (nameCollision(error)) await cancellation;
                  else await cancellation.catch(console.warn);
                  throw error;
                }
              }
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
              identity = await imageAftercare.record(
                provider, targetPath, uploadBytes, {
                  source: 'upload-file', prepared, uploadMeta, createOnlyUpload, backgroundAfterMs: createOnlyUpload ? 0 : 300,
                },
              );
              stages?.mark('画像の記録', identity?.aftercare_pending ? `後片付けを保留: ${identity.pending_reason || ''}` : '');
            } else {
              await write();
              stages?.mark('ファイルの書き込み', `${Math.round(uploadBytes.length / 1024)}KB`);
            }
            stages?.done?.();
            return {
              ok: true, path: targetPath, name: targetName,
              aftercare_pending: !!identity?.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
            };
          } catch (error) {
            if (attempt || !nameCollision(error)) throw error;
            // Keep the collided name reserved until the retry selects a different path.
            targetName = await _uniqueUploadName(provider, targetDir, fileName, reservations, { priority });
            reservedPaths.push(_joinPath(targetDir, targetName).toLowerCase());
          }
        }
      } finally {
        for (const path of reservedPaths) reservations.delete(path);
        finishUpload?.();
        resumeUnrelated?.();
      }
    }

    if (pathname === '/file-meta' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('path') || '');
      if (typeof _readCloudFileMetaResponse === 'function') return _readCloudFileMetaResponse(provider, targetPath);
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      if (entry.kind === 'directory') return { created: '', modified: '', kind: 'folder', read_only: false, file_lock_info: null, dropbox_locked: false, dropbox_lockholder: '' };
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      return { created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file', read_only: false, file_lock_info: null, dropbox_locked: false, dropbox_lockholder: '' };
    }
    if (pathname === '/file-meta' && method === 'POST') return _updateCloudFileMetaResponse(await _requirePwaProvider('readwrite'), body);

    if (pathname === '/folder-links' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const folderPath = _normalizeFolderPath(url.searchParams.get('folder') || '');
      const folderId = String(url.searchParams.get('folder_id') || '').trim();
      const result = [];
      for (const link of await _cloudFolderLinksInFolder(provider, folderPath, folderId)) {
        result.push({
          file_id: link.file_id,
          path: link.path,
          name: _displayLabelForPath(link.path, ''),
          exists: link.resolved && !!(await _resolveEntryHandle(provider, link.path)),
          linked: true,
          link_folder_path: link.folder_path || folderPath,
        });
      }
      return result;
    }

    const folderLinkRoute = internals._handleFolderLinkBatchRoute;
    const folderLinkBatchResult = typeof folderLinkRoute === 'function'
      ? await folderLinkRoute(pathname, method, body) : undefined;
    if (folderLinkBatchResult !== undefined) return folderLinkBatchResult;

    if (pathname === '/folder-links/add' && method === 'POST') {
      const filePath = _normalizeFolderPath(body?.file_path || '');
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/add', 'POST', {
        ...body,
        items: [{ file_path: filePath }],
        request_id: String(body?.request_id || `single-add-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク登録に失敗しました');
      return { ok: true, file_id: row.file_id, folder_path: row.folder_path, folder_id: row.folder_id, created: row.status === 'created' };
    }

    if (pathname === '/folder-links/remove' && method === 'POST') {
      const fileId = String(body?.file_id || '').trim();
      if (typeof folderLinkRoute !== 'function') throw new Error('フォルダリンク一括処理を利用できません');
      const batch = await folderLinkRoute('/folder-links/batch/remove', 'POST', {
        ...body,
        items: [{ file_id: fileId, file_path: _normalizeFolderPath(body?.file_path || '') }],
        request_id: String(body?.request_id || `single-remove-${Date.now()}-${Math.random()}`),
      });
      const row = batch.results[0];
      if (row?.status === 'failed') throw new Error(row.error || 'リンク解除に失敗しました');
      return { ok: true, removed: row.status === 'removed' };
    }

    if (pathname === '/file-folders' && method === 'GET') {
      const filePath = _normalizeFolderPath(url.searchParams.get('path') || '');
      const result = [];
      const physical = _dirname(filePath);
      if (physical) result.push({ folder: physical, type: 'physical' });
      const fileId = filePath ? _fnvFileId(filePath) : '';
      const provider = await _requirePwaProvider('read');
      const links = await _folderLinksForProvider(provider);
      const providerFileId = filePath && links.some(link => link.provider_file_id)
        ? await _dropboxFolderLinkId(provider, filePath).catch(() => '') : '';
      for (const link of links) {
        if (link.provider_file_id ? link.provider_file_id !== providerFileId : link.file_id !== fileId) continue;
        const folder = await _cloudFolderLinkLocation(provider, link.folder_path, link.provider_folder_id);
        if (folder !== null) result.push({ folder, type: 'link', file_id: link.file_id, added_at: link.added_at || '' });
      }
      return result;
    }

    if (pathname === '/backlinks' && method === 'GET' && url.searchParams.get('target')) {
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, url.searchParams.get('target') || '');
    }

    if (pathname === '/backlinks/query' && method === 'POST') {
      if (!Array.isArray(body?.targets)) throw Object.assign(new Error('参照先の一覧が必要です'), { status: 400 });
      const provider = await _requirePwaProvider('read');
      return _queryBacklinks(provider, '', body, onBacklinkProgress);
    }

    if (pathname === '/backlinks/rebuild' && method === 'POST') return { ok: true, mode: 'live-scan' };
    if (pathname === '/backlinks/update' && method === 'POST') {
      const normalizedPath = _normalizeFolderPath(body?.path || '');
      if (!normalizedPath) return { ok: false, error: 'path required' };
      return { ok: true, path: normalizedPath };
    }

    if (pathname === '/references/delete-impact' && method === 'POST') {
      // ファイル参照整合性・削除警告・全ファイルバックリンク実装計画 Phase 4:
      // 削除確認ダイアログの被参照警告(gb-delete-impact-warning.js)向け。
      // Desktop側 /api/references/delete-impact の Cloud（Dropbox直結）等価。
      const provider = await _requirePwaProvider('read');
      const items = Array.isArray(body?.items) ? body.items : [];
      const gate = window.MeldexCloudDeleteConfirmation;
      if (!gate?.prepareProviderDelete) {
        const error = new Error('削除確認の永続ストレージを利用できません');
        error.status = 503;
        throw error;
      }
      return gate.prepareProviderDelete({
        provider, items, operation: body?.operation,
        queryImpact: (currentProvider, currentItems) => _queryDeleteImpact(currentProvider, currentItems),
      });
    }

    if (pathname === '/annotations' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const targetPath = _normalizeFolderPath(url.searchParams.get('target') || '');
      const targetId = String(url.searchParams.get('target_id') || '').trim();
      const providerId = String(url.searchParams.get('provider_id') || url.searchParams.get('target_provider_id') || '').trim();
      const annId = String(url.searchParams.get('ann_id') || '').trim();
      const user = String(url.searchParams.get('user') || '').trim();
      const annType = String(url.searchParams.get('ann_type') || '').trim();
      const limitValue = Number(url.searchParams.get('limit') || 200);
      const limit = Number.isFinite(limitValue) ? Math.floor(limitValue) : 200;
      if (providerId && (!targetPath || targetId || annId)) {
        const error = new Error('provider_id検索には対象パスだけを指定してください');
        error.status = 400; error.code = 'annotation_provider_query_requires_target_path'; throw error;
      }
      if (providerId) {
        const verified = await _annotationTargetResolver().freshProviderIdentity(provider, targetPath);
        if (verified.id !== providerId) {
          const error = new Error('アノテート対象のprovider identityが現在のファイルと一致しません');
          error.status = 409; error.code = 'annotation_target_provider_mismatch'; throw error;
        }
      }
      let scopeDescriptor = null;
      if (providerId) {
        const targetScope = await window.MeldexDropboxManagementRootResolver.resolveManagementScopeForPath(provider, targetPath);
        scopeDescriptor = await targetScope?.adapter?.describe?.();
        if (!scopeDescriptor?.boundary) {
          const error = new Error('アノテート対象の管理スコープを確認できません');
          error.status = 409; error.code = 'annotation_scope_unverified'; throw error;
        }
      }
      let rows = (await _listAnnotationRecords(provider, {
        annId, targetId, targetPath, providerId,
        includeLegacyPath: url.searchParams.get('include_legacy_path') === '1', scopeDescriptor,
        user, annType, limit, bulk: true,
      })).map(_annotationRow);
      if (annId) rows = rows.filter(row => String(row.id || '') === annId);
      else if (providerId) rows = rows.filter(row => {
        const stableMatch = String(row.target_provider_id || row.target_canonical?.provider_id || '') === providerId;
        const legacyMatch = url.searchParams.get('include_legacy_path') === '1'
          && !row.target_provider_id && !row.target_canonical?.provider_id
          && _normalizeFolderPath(row.target_path || '') === targetPath;
        if (!stableMatch && !legacyMatch) return false;
        const page = targetPath.match(/#page=([1-9]\d*)$/i);
        return !page || new RegExp(`#page=${page[1]}$`, 'i').test(_normalizeFolderPath(row.target_path || ''));
      });
      else if (targetId) rows = rows.filter(row => String(row.target_id || '') === targetId);
      else if (targetPath) rows = rows.filter(row => _normalizeFolderPath(row.target_path || '') === targetPath);
      if (user) rows = rows.filter(row => String(row.user || '') === user);
      if (annType) rows = rows.filter(row => String(row.type || '') === annType);
      rows.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
      return limit > 0 ? rows.slice(0, limit) : rows;
    }
    if (pathname === '/annotations' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const record = _mergeAnnotationRecord(null, body || {}, { id: _randomId('ann'), now });
      const saved = await _writeAnnotationRecord(provider, record, {
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(body || {}, 'provider_id')
          || Object.prototype.hasOwnProperty.call(body || {}, 'target_provider_id'),
      });
      return { ok: true, id: record.id, created: record.created, modified: record.modified,
        ...(body?.return_saved_row === true ? { saved_annotation: _annotationRow(saved) } : {}) };
    }
    if (pathname === '/annotations/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const id = body?.id ? _safeId(body.id, 'annotation id') : _randomId('ann');
      return _restoreAnnotationRecord(provider, { ...(body || {}), id });
    }
    if (pathname === '/annotations/orphan-by-target' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const now = _nowIso();
      const targetFileName = _basename(body?.target_file || '');
      const cascade = !!body?.cascade_container;
      let directCount = 0;
      let cascadeCount = 0;
      const records = await _listAnnotationRecords(provider);
      for (const record of records) {
        const matchedWithoutCascade = _annotationMatchesOrphan(record, body || {}, false);
        const matchedWithCascade = !matchedWithoutCascade && _annotationMatchesOrphan(record, body || {}, cascade);
        if (!matchedWithoutCascade && !matchedWithCascade) continue;
        record.orphan = 1;
        record.orphaned_at = now;
        record.target_file_name = targetFileName;
        if (body?.target_snapshot && !record.target_snapshot) record.target_snapshot = body.target_snapshot;
        record.modified = now;
        record.modified_at = now;
        if (matchedWithoutCascade) directCount += 1;
        else cascadeCount += 1;
        await _writeAnnotationRecord(provider, record);
      }
      return { ok: true, orphaned: directCount, cascade_orphaned: cascadeCount };
    }
    if (pathname === '/annotation/screenshot-source' && method === 'GET') {
      const provider=await _requirePwaProvider('read');
      const path=url.searchParams.get('path')||'';
      if(!/\.png$/i.test(path))return {source_link:null};
      const file=await provider.downloadAsFile(path);
      return {source_link:window.GBScreenshotPng.read(new Uint8Array(await file.arrayBuffer()))};
    }
    if (pathname === '/annotation/screenshot' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!imageAftercare?.prepare || !imageAftercare?.record
          || !imageAftercare?.cancel || !imageAftercare?.drainPrepared) {
        throw new Error('Cloud画像identity aftercareが読み込まれていません');
      }
      const drainedIdentity = await imageAftercare.drainPrepared(provider, null, '', { waitMs: 3000 });
      const dataUrl = String(body?.data || '');
      if (!dataUrl) throw new Error('data は必須です');
      const ts = _versionTimestamp();
      const configuredFolder = String(body?.target_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const targetPath = _joinPath(configuredFolder || 'スクリーンショット', `screenshot_${ts}.png`);
      let screenshotBytes = _decodeUploadData(dataUrl);
      const sourceTarget = String(body?.source_target || body?.sourceTarget || '').trim();
      const sourceLink=window.GBScreenshotPng.validate(body?.source_link,sourceTarget);
      if(sourceLink)screenshotBytes=window.GBScreenshotPng.embed(screenshotBytes,sourceLink);
      const annotationTarget = sourceTarget || targetPath;
      // アノテートrecordはbytes publish前に確定させ、identity claimと同じ
      // prepare済みintentへ連動書込みとして持たせる(固有形式付随物廃止・
      // 管理データ一元化計画 §10.1)。これによりアノテート書込みの失敗も
      // aftercare_pending化され、identity claimと同じdrain/復帰対象になる。
      const annRecord = _mergeAnnotationRecord(null, {
        type: 'screenshot',
        target_path: annotationTarget,
        user: _currentUserName(body),
        data: {
          path: targetPath,
          mode: String(body?.mode || ''),
          width: body?.width || null,
          height: body?.height || null,
          source_file: sourceTarget ? _basename(sourceTarget) : null,
          ...(sourceLink?{source_link:sourceLink}:{}),
        },
      }, { id: _randomId('ann'), now: _nowIso() });
      const prepared = await imageAftercare.prepare(provider, targetPath, screenshotBytes, {
        source: 'annotation-screenshot', filename: _basename(targetPath),
        linkedWrite: { kind: 'annotation-record', payload: annRecord },
      });
      let uploadMeta = null;
      if (prepared.publish_required) {
        try {
          uploadMeta = await _writeBytes(provider, targetPath, screenshotBytes);
        } catch (error) {
          await imageAftercare.cancel(provider, prepared, error?.message).catch(console.warn);
          throw error;
        }
      }
      const identity = await imageAftercare.record(
        provider, targetPath, screenshotBytes, { source: 'annotation-screenshot', prepared, uploadMeta, backgroundAfterMs: 1500 },
      );
      return {
        ok: true, path: targetPath,
        id: annRecord.id, annotation_id: annRecord.id,
        aftercare_pending: !!identity.aftercare_pending || drainedIdentity.blocked > 0 || !!drainedIdentity.deferred,
      };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      const existing = await _readAnnotationRecord(provider, id);
      if (!existing) throw new Error('アノテートが見つかりません');
      const modified = existing.modified || existing.modified_at || existing.created || existing.created_at || '';
      if (body?.expected_modified && modified !== body.expected_modified) {
        const error = new Error('他の画面で更新されたためアノテートを変更できません');
        error.status = 409; throw error;
      }
      const updateBody = {};
      ANNOTATION_UPDATE_KEYS.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(body || {}, key)) updateBody[key] = body[key];
      });
      const record = _mergeAnnotationRecord(existing, updateBody, { id, now: _nowIso() });
      await _writeAnnotationRecord(provider, record, {
        expectedModified: modified,
        verifyProviderIdentity: Object.prototype.hasOwnProperty.call(updateBody, 'provider_id')
          || Object.prototype.hasOwnProperty.call(updateBody, 'target_provider_id'),
      });
      return { ok: true, modified: record.modified };
    }
    if (/^\/annotations\/[^/]+$/.test(pathname) && method === 'DELETE') {
      const provider = await _requirePwaProvider('readwrite');
      const id = _safeId(pathname.split('/').pop(), 'annotation id');
      await _deleteAnnotationRecordFully(provider, id, { expectedModified: url.searchParams.get('expected_modified') || '' });
      return { ok: true };
    }

    if (pathname === '/view-lock' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const viewKey = String(url.searchParams.get('view_key') || '').trim();
      if (!viewKey) throw new Error('view_key required');
      return _readViewLockRecord(provider, viewKey);
    }
    if (pathname === '/view-lock' && method === 'PUT') {
      const provider = await _requirePwaProvider('readwrite');
      const viewKey = String(body?.view_key || '').trim();
      if (!viewKey) throw new Error('view_key required');
      const locked = _annotationFlag(body?.locked);
      const entry = {
        view_key: viewKey,
        target_path: _normalizeFolderPath(body?.target_path || ''),
        pane_id: String(body?.pane_id || ''),
        target_kind: String(body?.target_kind || ''),
        locked,
        state: body?.state && typeof body.state === 'object' ? body.state : {},
        locked_at: locked ? _nowIso() : '',
        locked_by: String(body?.locked_by || ''),
      };
      await _writeViewLockRecord(provider, viewKey, entry);
      return { ok: true, view_key: viewKey, locked };
    }

    if (/^\/version\/(list-db|read-db|save-db|restore-db)/.test(pathname)) return _phaseUnsupported('シート履歴', 'Phase 4');
    if (pathname === '/version/list-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFolderVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read-folder' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', true);
    }
    if (pathname === '/version/read-folder-file' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFolderVersionFile(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '', url.searchParams.get('file') || '');
    }
    if (pathname === '/version/save-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFolderVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto,
        include_annotations: !!body?.include_annotations,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version/restore-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFolderVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFolderVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete-folder' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFolderVersion(provider, body?.path || '', body?.token || '');
    }
    if (pathname === '/version/list' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _listFileVersions(provider, url.searchParams.get('path') || '');
    }
    if (pathname === '/version/read' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _readFileVersion(provider, url.searchParams.get('path') || '', url.searchParams.get('version') || '');
    }
    if (pathname === '/version/save' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const actor = _versionActor(url, body);
      return _saveFileVersion(provider, body?.path || '', {
        label: body?.label || '', auto: !!body?.auto, max_auto: body?.max_auto,
        metadata: _snapshotActorMetadata(actor, actor, body?.auto ? 'periodic_auto' : 'manual', '', null, ''),
      });
    }
    if (pathname === '/version-panel/timeline' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      return _buildCloudVersionTimeline(provider, url);
    }

/* === gb-data-access-dropbox-fileops-outliner-routes.js === */
/* Dropbox Cloud fileops continuation: /outliner/add・/outliner/rename 以降のルート（part02.js の1000行上限のため 2026-12-01 に分割。同じ関数スコープ・処理の続き）。 */
/* 2026-12-22: 同じ上限のため、版の復元・削除・復元取り消しと、カレンダー・チャットの未対応応答のルートも part02.js の末尾からここへ移した（順序と内容は同じ）。 */
    if (pathname === '/version/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _restoreFileVersion(provider, body?.path || '', body?.version || '', body || {});
    }
    if (pathname === '/version/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _deleteFileVersion(provider, body?.path || '', body?.version || '');
    }
    if (pathname === '/version/undelete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      return _undeleteFileVersion(provider, body?.path || '', body?.token || '');
    }
    if (/^\/cal(\/|$)/.test(pathname)) {
      if (method === 'GET') {
        if (pathname === '/cal/sync/status') return { enabled: false, configured: false, unsupported: true };
        return [];
      }
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/calendar-db(\/|$)/.test(pathname)) {
      if (method === 'GET') return [];
      return _phaseUnsupported('カレンダー', 'Phase 3');
    }
    if (/^\/chat\/(list|search)/.test(pathname) && method === 'GET') return [];
    if (pathname === '/chat/load' && method === 'GET') return { messages: [], title: '', unsupported: true };
    if (pathname === '/chat/save' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (pathname === '/chat/stream' && method === 'POST') return _phaseUnsupported('チャット', 'Phase 3');
    if (/^\/collab\/(rooms|messages)/.test(pathname) && method === 'GET') return [];
    if (/^\/collab\//.test(pathname)) return _phaseUnsupported('チャット', 'Phase 3');
    if (pathname === '/outliner/add' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      let parent = _normalizeFolderPath(body?.parent || '');
      const type = String(body?.type || '');
      if (type === 'form-app') {
        const home = await window.MeldexDataAccess.requestJson('/home-folder', { method: 'GET' });
        const personal = _normalizeFolderPath(home?.path || '');
        if (!personal || home.exists === false || personal.split('/').some(part => part === '..' || part === '.'))
          throw new Error('個人のホームを設定してください');
        // フォルダパネルは同じ場所をルート別名つきの表記で送る。表記ではなく保存先の実際の位置で
        // ホーム配下かを判定する（別表記というだけでホーム直下へ作り替えない）。
        const located = path => {
          try {
            if (typeof provider?._dropboxLocation !== 'function') return null;
            const location = provider._dropboxLocation(path);
            return [String(location.namespaceKind || 'home'), String(location.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()];
          } catch (_) { return null; }
        };
        const personalAt = located(personal), parentAt = located(parent);
        const underHome = personalAt && parentAt
          ? personalAt[0] === parentAt[0] && (parentAt[1] === personalAt[1] || parentAt[1].startsWith(personalAt[1] + '/'))
          : parent === personal || parent.startsWith(personal + '/');
        if (parent.split('/').some(part => part === '..' || part === '.') || !underHome) parent = personal;
      }
      await _rejectCreateIntoSheet(provider, parent);
      const titleHelper = window.GBPathUtils?.displayTitle;
      const managed = ['page','board','database','calendar','scriptnote','form-app','map'].includes(type);
      const title = managed && titleHelper ? titleHelper.validate(body?.label || '無題') : null;
      const label = title !== null ? titleHelper.storageName(title) : _validateItemName(body?.label || '無題', 'label');
      const shown = name => title !== null && title !== label ? title : name;
      const titled = (text, path) => title !== null && title !== label ? titleHelper.write(text,title,path,type) : text;
      const createText = async (path, text) => {
        if (typeof provider.uploadBytesConditional !== 'function') {
          throw Object.assign(new Error('新規ファイルの安全な作成を利用できません'), { status: 503, code: 'strict_cas_unavailable' });
        }
        const identity = window.MeldexDocumentIdentity;
        const format = identity?.formatForPath?.(path, text);
        const content = format ? identity.ensureDocumentId(text, format).text : text;
        const codec = window.MeldexDocumentPackage;
        const bytes = codec?.formatForPath(path) ? await codec.encode(path, content) : new TextEncoder().encode(content);
        return provider.uploadBytesConditional(path, bytes, null);
      };
      const blockedCreate = {
        database: ['シート', 'Phase 4'],
        calendar: ['カレンダー', 'Phase 3'],
      }[type];
      if (blockedCreate) throw new Error(_phaseUnsupported(blockedCreate[0], blockedCreate[1]).error);
      if (type === 'folder') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        return { ok: true, node: { type: 'folder', label: shown(labelName), path: targetPath, children: [] } };
      }
      if (type === 'page') {
        const extension = window.MeldexDocumentPackage ? '.mnot' : '.md';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'outliner-add-note' });
        await createText(targetPath, titled(`# ${shown(labelName)}\n\n`, targetPath));
        return { ok: true, node: { type: 'page', label: shown(labelName), path: targetPath } };
      }
      if (type === 'database') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        await provider.writeText(_joinPath(targetPath, labelName + '.md'), `# ${labelName}\n\n`);
        return { ok: true, node: { type: _phase1SurfaceType('database', 'directory'), label: shown(labelName), path: targetPath } };
      }
      if (type === 'scriptnote') {
        const extension = window.MeldexDocumentPackage ? '.mscn' : '.mel-scenario';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        await createText(targetPath, JSON.stringify({
          fileType: 'meldex-scriptnote',
          schema_version: 4,
          version: 1,
          title: shown(labelName),
          ...(title !== null && title !== label ? {display_title:title} : {}),
          layoutMode: 'manga',
          editor: { viewMode: 'horizontal', wrapMode: true, textWidth: 20, lineHeight: 1.5, letterSpacing: 0.02, fontH: '', fontV: '', colors: null },
          scenarioTypes: [],
          characters: [],
          characterDb: [],
          notes: [],
          rows: [],
          source: { importedFrom: '', modeName: 'マンガ縦書き' },
        }, null, 2));
        return { ok: true, node: { type: 'scriptnote', label: shown(labelName), path: targetPath } };
      }
      if (type === 'form-app') {
        const extension = window.MeldexDocumentPackage ? '.mfrm' : '.mel-form';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        const createdSheet = await window.MeldexDataAccess.requestJson('/outliner/add', {
          method: 'POST', headers, body: { type: 'database', parent, label: labelName + 'のシート' },
        });
        const sheetPath = createdSheet?.node?.path;
        if (!sheetPath) throw new Error('シートを作成できませんでした');
        const sheet = { path: sheetPath };
        // Retain the same stable sheet identity on first open and on reload.
        const sheetId = window.MeldexReferenceIds?.knownIdForPath?.(provider, sheetPath);
        if (sheetId) sheet.cloud_id = sheetId;
        let content = JSON.stringify({fileType:'meldex-form',schema_version:1,title:shown(labelName),sheet,layout:null,formConfig:{mode:'entry'}},null,2);
        content = titled(content,targetPath);
        if (window.MeldexDocumentIdentity) content = window.MeldexDocumentIdentity.ensureDocumentId(content,'form').text;
        let formContent = null;
        try {
          await window.MeldexDataAccess.requestJson('/db-metadata?path=' + encodeURIComponent(sheetPath), {
            method: 'PUT', headers, body: { default_form_path: targetPath },
          });
          const saved = await window.MeldexDataAccess.requestJson('/file?path=' + encodeURIComponent(targetPath), {
            method: 'PUT', headers, body: { content, create_only: true, ...(body?.include_form_content === true ? { include_saved_content: true } : {}) },
          });
          if (body?.include_form_content === true && saved?.etag && typeof saved.saved_content === 'string') {
            formContent = { path: targetPath, content: saved.saved_content, etag: saved.etag };
          }
        } catch (error) {
          // A remote write may have committed before its response was lost.
          // Retain the sheet rather than risk deleting a form's answer data.
          error.userMessage = 'フォームの作成を確認できませんでした。シートは「' + sheetPath + '」に残っています。';
          throw error;
        }
        return {ok:true,node:{type:'form-app',label:shown(labelName),path:targetPath,companion_paths:[sheetPath]},
          ...(formContent ? {form_content:formContent} : {})};
      }
      if (type === 'map') {
        const extension = window.MeldexDocumentPackage ? '.mmap' : '.mel-map';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        if (typeof internals._requireUnlockedPath !== 'function') throw new Error('編集ロックを確認できません');
        await internals._requireUnlockedPath(provider, parent, { action: 'outliner-add-parent' });
        await internals._requireUnlockedPath(provider, targetPath, { action: 'outliner-add-map' });
        const doc = window.MeldexMapDocument.create(shown(labelName));
        await createText(targetPath, titled(JSON.stringify(doc, null, 2), targetPath));
        return { ok: true, node: { type: 'map', label: shown(labelName), path: targetPath } };
      }
      if (type === 'board') {
        const extension = window.MeldexDocumentPackage ? '.mbrd' : '.mel-board';
        const labelName = await _uniqueName(provider, parent, label, extension);
        const targetPath = _joinPath(parent, labelName + extension);
        await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, { action: 'outliner-add-board' });
        let boardContent = '---\ntype: board\nschema_version: 1\n---\n';
        boardContent = titled(boardContent, targetPath);
        if (window.MeldexDocumentIdentity) boardContent = window.MeldexDocumentIdentity.ensureDocumentId(boardContent, 'board').text;
        await createText(targetPath, boardContent);
        return { ok: true, node: { type: _phase1SurfaceType('board', 'file'), label: shown(labelName), path: targetPath } };
      }
      if (type === 'calendar') {
        const labelName = await _uniqueName(provider, parent, label, '');
        const targetPath = _joinPath(parent, labelName);
        await _directoryHandle(provider, targetPath, true);
        await provider.writeText(_joinPath(targetPath, labelName + '.md'), `---\ntype: calendar-db\n---\n# ${labelName}\n\n`);
        return { ok: true, node: { type: _phase1SurfaceType('calendar', 'directory'), label: shown(labelName), path: targetPath } };
      }
      throw new Error(`不正なタイプ: ${type}`);
    }
    if (pathname === '/outliner/rename' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const oldPath = _normalizeFolderPath(body?.old_path || '');
      _rejectProductionStructureMutation(oldPath, '名前変更');
      if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(oldPath)) {
        throw new Error('制作管理の管理リスト名はシート上のトピック名から変更してください');
      }
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(oldPath, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため変更できません: ${oldPath}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const renameDropboxLock = typeof window.getItemDropboxLockInfo === 'function'
        ? window.getItemDropboxLockInfo(oldPath, provider) : null;
      if (renameDropboxLock?.dropbox_locked) {
        const holder = renameDropboxLock.dropbox_lockholder ? `（ロック中: ${renameDropboxLock.dropbox_lockholder}）` : '';
        throw Object.assign(new Error(`Dropbox上で他のユーザーがファイルをロックしているため変更できません${holder}: ${oldPath}`), {
          status: 423, httpStatus: 423, code: 'dropbox_file_locked', meldexCode: 'dropbox_file_locked',
          lockholder: renameDropboxLock.dropbox_lockholder,
        });
      }
      const titleHelper = window.GBPathUtils?.displayTitle;
      const codec = window.MeldexDocumentPackage;
      const packageFormat = codec?.formatForPath(oldPath);
      const readTitleBody = async bytes => packageFormat
        ? (await codec.decode(oldPath, bytes, { includeAttachments: false })).content
        : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      const source = await _resolveEntryHandle(provider, oldPath);
      if (!source) throw new Error(`見つかりません: ${oldPath}`);
      const scenarioRename = source.kind !== 'directory' && ['scenario', 'scriptnote', 'form-app'].includes(body?.type);
      let titleSnapshot = null;
      let cachedTitleSourceText = null;
      // タイトル＝ファイル名（デスクトップ版の /api/outliner/rename と同じ規則）。
      // 使えない文字は置き換えたファイル名にし、元の表記は表示タイトルに残す。
      let titleOnly = false;
      let newName = '';
      let displayName = '';
      let keepDisplayTitle = false;
      const resolveDirectoryMetaPath = async dirPath => {
        for (const candidate of ['_meldex_sheet.json', '_meldex_calendar.json', '_meldex_folder.json']) {
          const p = _joinPath(dirPath, candidate);
          if (await _pathExists(provider, p)) return p;
        }
        const defaultName = body?.type === 'calendar' ? '_meldex_calendar.json' : body?.type === 'database' ? '_meldex_sheet.json' : '_meldex_folder.json';
        return _joinPath(dirPath, defaultName);
      };
      let existingDirMetaPath = '';
      if (titleHelper && ['page','board','database','calendar','scenario','scriptnote','form-app','map','chat'].includes(body?.type)) {
        displayName = titleHelper.validate(body?.new_name);
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath), body?.type).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          existingDirMetaPath = source.kind === 'directory' ? await resolveDirectoryMetaPath(oldPath) : '';
          const existingTitlePath = source.kind === 'directory' ? existingDirMetaPath : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory') {
            titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
            cachedTitleSourceText = await readTitleBody(titleSnapshot.bytes);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText.replace(/^\uFEFF/, ''), existingTitlePath);
          } else if (await _pathExists(provider, existingTitlePath)) {
            cachedTitleSourceText = await provider.readText(existingTitlePath);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText, existingTitlePath);
          }
          keepDisplayTitle = hadDisplayTitle || displayName !== fileName;
        }
      } else {
        newName = _validateItemName(body?.new_name || '', 'new_name');
      }
      if (titleOnly) {
        const titlePath = source.kind === 'directory' ? await resolveDirectoryMetaPath(oldPath) : oldPath;
        const exists = source.kind !== 'directory' || await _pathExists(provider, titlePath);
        const loaded = exists
          ? await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{method:'GET'})
          : { content: JSON.stringify(body?.type === 'calendar' ? { fileType: 'meldex-calendar-schema', type: 'calendar-db', schema_version: 1 } : body?.type === 'database' ? { fileType: 'meldex-sheet-schema', type: 'settings-db', schema_version: 1 } : { fileType: 'meldex-folder', schema_version: 1 }), etag: '' };
        const content = titleHelper.write(loaded.content,newName,titlePath,body?.type);
        const saved = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{
          method:'PUT',headers,body:{content,base_content:loaded.content,display_title:newName,if_match_etag:loaded.etag,create_only:!exists,transport_revision:loaded.transport_revision},
        });
        return {...saved,ok:true,new_path:oldPath,new_name:newName,title_only:true,file_id:_fnvFileId(oldPath)};
      }
      const isDropboxRename = Boolean(provider && typeof provider._dropboxLocation === 'function');
      const folderLinksTouchRename = (fromPath, isFolder) => {
        let raw = '';
        try { raw = String(globalThis.localStorage?.getItem?.('meldex-cloud-folder-links') || ''); } catch (_) { return false; }
        if (!raw || raw === '[]') return false;
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { return false; }
        if (!Array.isArray(parsed) || !parsed.length) return false;
        const matches = (candidate) => {
          const norm = _normalizeFolderPath(candidate || '');
          return !!norm && (norm === fromPath || (isFolder && norm.startsWith(fromPath + '/')));
        };
        return parsed.some(link => matches(link?.path) || matches(link?.folder_path));
      };
      const recordRenameAlias = async (fromPath, toPath, isFolder, providerIdVal) => {
        const alias = window.MeldexCloudPathAlias;
        if (fromPath === toPath || !providerIdVal) return false;
        if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(providerIdVal)) {
          provider._idPathIndex.set(providerIdVal, toPath);
        }
        alias?.rememberInMemory?.(provider, { oldPath: fromPath, newPath: toPath, providerId: providerIdVal, isFolder });
        if (isDropboxRename) return true;
        if (typeof alias?.record !== 'function') return false;
        try {
          const result = await alias.record(provider, { oldPath: fromPath, newPath: toPath, providerId: providerIdVal, isFolder });
          return result?.ok === true && result.unchanged !== true;
        } catch (err) {
          console.warn('[cloud-rename] 旧パス互換の記録に失敗しました', err);
          return false;
        }
      };
      const scheduleDeferredRenameReferences = async (fromPath, toPath, isFolder, aliasRecorded, relocateOpts) => {
        const canDefer = fromPath !== toPath && aliasRecorded && !!globalThis.navigator?.locks?.request
          && (isFolder || /\.(?:md|txt|mel-board|mel-scenario|mel-sheet|mel-form|mel-map|mel-timer|pdf|csv|png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac)$/i.test(fromPath));
        if (!canDefer) return null;
        const scope = await window.MeldexCloudCopyOperationJournal?.scope?.(provider, 'cloud-file-move').catch(() => '') || _dirname(toPath);
        const refLockName = `meldex:cloud-move-reference:${scope}`;
        const running = globalThis.navigator.locks.request(refLockName, { mode: 'exclusive' }, async () => {
          try {
            const tailRelocate = await _relocateReferences(provider, fromPath, toPath, isFolder, { ...relocateOpts, pathAliases: true });
            if (tailRelocate?.rewritten_count > 0 && typeof window.handleRelocateResponse === 'function') {
              try { window.handleRelocateResponse({ relocate: tailRelocate }); } catch (_) {}
            }
          } catch (err) {
            console.warn('[cloud-rename] 名前変更後の参照更新に失敗しました', err);
          }
        });
        const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
        tracked.add(running);
        running.finally(() => tracked.delete(running));
        return { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      };
      const parentPath = _dirname(oldPath);
      const sourceName = _basename(oldPath);
      if (source.kind === 'directory') {
        const newPath = _joinPath(parentPath, newName);
        // Undo may restore the response sheet before the folder listing catches up.
        // 取り消しの直後のやり直しでは、一覧の控えに改名後の名前がまだ残っていることがある。
        // 控えが「ある」と答えた時だけ最新の一覧で確かめ直し、古い控えだけを理由に断らない。
        const destinationExists = !isDropboxRename ? _pathExists
          : body?.type === 'database' ? _freshPathExists
            : async (p, target) => await _pathExists(p, target) && await _freshPathExists(p, target);
        if (newPath !== oldPath && await destinationExists(provider, newPath)) throw new Error(`既に存在: ${newName}`);
        const warnings = [];
        let folderProviderId = '';
        if (newPath !== oldPath) {
          const receipt = await _moveEntry(provider, oldPath, newPath, { returnReceipt: true });
          folderProviderId = String(receipt?.metadata?.id || source.handle?.providerId || '');
          await _runPostMutationStep(warnings, 'csv-sidecars', () => (
            _relocateCsvSidecars(provider, oldPath, newPath, true, false)
          ));
        }
        if (keepDisplayTitle) {
          await _runPostMutationStep(warnings, 'folder-note', async () => {
            const newMetaPath = await resolveDirectoryMetaPath(newPath);
            if (await _pathExists(provider, newMetaPath)) {
              const snapshot = await _readFileSnapshot(provider, newMetaPath);
              const baseNoteText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes);
              const nextNoteText = titleHelper.write(baseNoteText, displayName, newMetaPath, body?.type);
              if (nextNoteText !== baseNoteText) {
                if (!snapshot.etag) throw new Error('題名の保存に必要な版の確認ができません');
                await provider.uploadBytesConditional(newMetaPath, new TextEncoder().encode(nextNoteText), snapshot.etag);
              }
            } else {
              const seed = body?.type === 'calendar'
                ? { fileType: 'meldex-calendar-schema', type: 'calendar-db', schema_version: 1, display_title: displayName }
                : body?.type === 'database'
                  ? { fileType: 'meldex-sheet-schema', type: 'settings-db', schema_version: 1, display_title: displayName }
                  : { fileType: 'meldex-folder', schema_version: 1, display_title: displayName };
              await provider.uploadBytesConditional(newMetaPath, new TextEncoder().encode(JSON.stringify(seed, null, 2) + '\n'), null);
            }
          });
        }
        if (!isDropboxRename && newPath !== oldPath) {
          await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, newPath, true));
        }
        if (isDropboxRename && !folderLinksTouchRename(oldPath, true)) {
          if (typeof _rewriteStoredPaths === 'function') _rewriteStoredPaths(oldPath, newPath, true);
        } else {
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, true)
              : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, true))
          ));
        }
        await _runPathMutationHooksSafe({
          action: 'rename', oldPath, newPath, isFolder: true,
          ...(folderProviderId ? { providerId: folderProviderId } : {}),
          ...(isDropboxRename ? { deferAssetTracking: true } : {}),
        }, warnings);
        const aliasRecorded = await recordRenameAlias(oldPath, newPath, true, folderProviderId);
        if (isDropboxRename) {
          return {
            ok: true, new_path: newPath, file_id: _fnvFileId(newPath),
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
            ..._resultWarnings(warnings),
          };
        }
        const deferredRelocate = !warnings.length
          ? await scheduleDeferredRenameReferences(oldPath, newPath, true,
            aliasRecorded, { sameParentAliases: body?.type === 'database' })
          : null;
        let relocate = deferredRelocate || { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        if (!deferredRelocate) {
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = await _relocateReferences(provider, oldPath, newPath, true, { sameParentAliases: body?.type === 'database' });
          });
        }
        return {
          ok: true, new_path: newPath, file_id: _fnvFileId(newPath), relocate,
          ...(deferredRelocate ? { aftercare_pending: ['references'] } : {}),
          ..._resultWarnings(warnings),
        };
      }
      const split = _splitNameAndExt(sourceName, body?.type);
      const nextPath = _joinPath(parentPath, newName + split.ext);
      // Undo can immediately reuse the former name before the folder cache catches up.
      const checkDestination = !isDropboxRename ? _pathExists
        : body?.type === 'form-app' ? _freshPathExists
          : async (p, target) => await _pathExists(p, target) && await _freshPathExists(p, target);
      if (nextPath !== oldPath && await checkDestination(provider, nextPath)) throw new Error(`既に存在: ${newName + split.ext}`);
      // Forms also store their name inside JSON. Use the same conditional write
      // and rollback as scenarios, preserving the document ID and all other fields.
      let renamedContent = null;
      if (scenarioRename) {
        if (!titleSnapshot) titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
        const original = cachedTitleSourceText !== null
          ? cachedTitleSourceText
          : await readTitleBody(titleSnapshot.bytes);
        const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
        const doc = JSON.parse(original.replace(/^\uFEFF/, ''));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(body?.type === 'form-app' ? 'フォーム文書の形式が不正です' : 'シナリオ文書の形式が不正です');
        const hasDisplayTitle = !!titleHelper?.read(original.replace(/^\uFEFF/, ''), oldPath);
        const desiredTitle = displayName || newName;
        if (doc.title === desiredTitle && (!hasDisplayTitle || doc.display_title === desiredTitle)) {
          renamedContent = original;
        } else {
          doc.title = desiredTitle;
          if (hasDisplayTitle || keepDisplayTitle) doc.display_title = desiredTitle;
          renamedContent = bom + JSON.stringify(doc, null, 2);
        }
      }
      const needsPageHeadingCheck = split.ext === '.md' && String(body?.type || '') === 'page';
      const needsDisplayTitleWrite = keepDisplayTitle && !scenarioRename && !!titleHelper;
      if (needsPageHeadingCheck || needsDisplayTitleWrite) {
        if (!titleSnapshot) titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
