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

/* === gb-data-access-dropbox-fileops-outliner-routes.js === */
/* Dropbox Cloud fileops continuation: /outliner/add・/outliner/rename 以降のルート（part02.js の1000行上限のため 2026-12-01 に分割。同じ関数スコープ・処理の続き）。 */
    if (pathname === '/outliner/add' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      let parent = _normalizeFolderPath(body?.parent || '');
      const type = String(body?.type || '');
      if (type === 'form-app') {
        const home = await window.MeldexDataAccess.requestJson('/home-folder', { method: 'GET' });
        const personal = _normalizeFolderPath(home?.path || '');
        if (!personal || home.exists === false || personal.split('/').some(part => part === '..' || part === '.'))
          throw new Error('個人のホームを設定してください');
        if (parent.split('/').some(part => part === '..' || part === '.')
          || parent !== personal && !parent.startsWith(personal + '/')) parent = personal;
      }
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
        return provider.uploadBytesConditional(path, new TextEncoder().encode(content), null);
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
        const labelName = await _uniqueName(provider, parent, label, '.md');
        const targetPath = _joinPath(parent, labelName + '.md');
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
        const labelName = await _uniqueName(provider, parent, label, '.mel-scenario');
        const targetPath = _joinPath(parent, labelName + '.mel-scenario');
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
        const labelName = await _uniqueName(provider, parent, label, '.mel-form');
        const targetPath = _joinPath(parent, labelName + '.mel-form');
        const createdSheet = await window.MeldexDataAccess.requestJson('/outliner/add', {
          method: 'POST', headers, body: { type: 'database', parent, label: labelName + 'のシート' },
        });
        const sheetPath = createdSheet?.node?.path;
        if (!sheetPath) throw new Error('シートを作成できませんでした');
        let content = JSON.stringify({fileType:'meldex-form',schema_version:1,title:shown(labelName),sheet:{path:sheetPath},layout:null,formConfig:{mode:'entry'}},null,2);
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
        const labelName = await _uniqueName(provider, parent, label, '.mel-map');
        const targetPath = _joinPath(parent, labelName + '.mel-map');
        if (typeof internals._requireUnlockedPath !== 'function') throw new Error('編集ロックを確認できません');
        await internals._requireUnlockedPath(provider, parent, { action: 'outliner-add-parent' });
        await internals._requireUnlockedPath(provider, targetPath, { action: 'outliner-add-map' });
        const doc = window.MeldexMapDocument.create(shown(labelName));
        await createText(targetPath, titled(JSON.stringify(doc, null, 2), targetPath));
        return { ok: true, node: { type: 'map', label: shown(labelName), path: targetPath } };
      }
      if (type === 'board') {
        const labelName = await _uniqueName(provider, parent, label, '.mel-board');
        const targetPath = _joinPath(parent, labelName + '.mel-board');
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
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath)).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          existingDirMetaPath = source.kind === 'directory' ? await resolveDirectoryMetaPath(oldPath) : '';
          const existingTitlePath = source.kind === 'directory' ? existingDirMetaPath : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory') {
            titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
            cachedTitleSourceText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(titleSnapshot.bytes);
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
        if (newPath !== oldPath && await _pathExists(provider, newPath)) throw new Error(`既に存在: ${newName}`);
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
      const split = _splitNameAndExt(sourceName);
      const nextPath = _joinPath(parentPath, newName + split.ext);
      if (nextPath !== oldPath && await _pathExists(provider, nextPath)) throw new Error(`既に存在: ${newName + split.ext}`);
      // Forms also store their name inside JSON. Use the same conditional write
      // and rollback as scenarios, preserving the document ID and all other fields.
      let renamedContent = null;
      if (scenarioRename) {
        if (!titleSnapshot) titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
        const original = cachedTitleSourceText !== null
          ? cachedTitleSourceText
          : new TextDecoder('utf-8', { ignoreBOM: true }).decode(titleSnapshot.bytes);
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
        const original = cachedTitleSourceText ?? new TextDecoder('utf-8', { ignoreBOM: true }).decode(titleSnapshot.bytes);
        let updatedContent = original;
        if (needsPageHeadingCheck) {
          const heading = displayName || newName;
          // デスクトップ版（meldex_api_outliner の re.sub(r"^# .+", count=1)）と同じく、
          // ファイル先頭が見出しの時だけ書き換える。以前は m フラグで本文中の最初の
          // 「# 見出し」を探していたため、frontmatter付きノートの本文見出しを名前で
          // 上書きしていた（実データ388件が該当）。
          updatedContent = original.replace(/^# .+/, () => '# ' + heading);
        }
        if (needsDisplayTitleWrite) {
          updatedContent = titleHelper.write(updatedContent, displayName, oldPath, body?.type);
        }
        if (updatedContent !== original) {
          renamedContent = updatedContent;
        }
      }
      let renamedProviderId = '';
      let confirmedProviderId = '';
      let renameMeta = null;
      if (renamedContent !== null) {
        renameMeta = await _commitScenarioRenameTitle(provider, oldPath, nextPath, titleSnapshot, renamedContent,
          path => _readFileSnapshot(provider, path, null, { includeIdentity: true }));
        confirmedProviderId = String(renameMeta?.id || '');
        renamedProviderId = confirmedProviderId || String(titleSnapshot?.providerId || source.handle?.providerId || '');
      } else if (nextPath !== oldPath) {
        const receipt = await _moveEntry(provider, oldPath, nextPath, { returnReceipt: true, createParent: false });
        confirmedProviderId = String(receipt?.metadata?.id || '');
        renamedProviderId = confirmedProviderId || String(source.handle?.providerId || '');
      }
      const warnings = [];
      const renameEvent = { action: 'rename', oldPath, newPath: nextPath, isFolder: false };
      const isCsvRename = /\.csv$/i.test(oldPath);
      const [aliasRecorded] = await Promise.all([
        recordRenameAlias(oldPath, nextPath, false, renamedProviderId),
        (!isDropboxRename || isCsvRename)
          ? _runPostMutationStep(warnings, 'csv-sidecar', () => _relocateCsvSidecars(provider, oldPath, nextPath, false, false))
          : Promise.resolve(),
        (isDropboxRename && !folderLinksTouchRename(oldPath, false))
          ? Promise.resolve(typeof _rewriteStoredPaths === 'function' ? _rewriteStoredPaths(oldPath, nextPath, false) : undefined)
          : _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, oldPath, nextPath, false)
              : Promise.resolve(_rewriteStoredPaths(oldPath, nextPath, false))
          )),
        (!isDropboxRename && nextPath !== oldPath)
          ? _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, nextPath, false, { providerId: renamedProviderId }))
          : Promise.resolve(),
        _runPathMutationHooksSafe({
          ...renameEvent,
          ...(confirmedProviderId ? { providerId: confirmedProviderId } : (renamedProviderId ? { providerId: renamedProviderId } : {})),
          ...(isDropboxRename ? { deferAssetTracking: true } : {}),
        }, warnings),
      ]);
      if (isDropboxRename) {
        return {
          ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath),
          relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath, null, renameMeta) } : {}),
          ..._resultWarnings(warnings),
        };
      }
      const deferredRelocate = !warnings.length
        ? await scheduleDeferredRenameReferences(oldPath, nextPath, false, aliasRecorded, { sameParentAliases: body?.type === 'form-app' })
        : null;
      let relocate = deferredRelocate || { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      if (!deferredRelocate) {
        await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, oldPath, nextPath, false, { sameParentAliases: body?.type === 'form-app' });
        });
      }
      return {
        ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath), relocate,
        ...(deferredRelocate ? { aftercare_pending: ['references'] } : {}),
        ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath, null, renameMeta) } : {}),
        ..._resultWarnings(warnings),
      };
    }

/* === gb-data-access-dropbox-fileops-file-revision.js === */
/* Dropbox Cloud file identity/revision helpers continuation (hoisted declarations used by the /file routes in part02). */
    function _preserveNoteTextFormat(text, original) {
      const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
      original = original.replace(/^\uFEFF/, '');
      text = String(text).replace(/^\uFEFF/, '');
      const endings = original.match(/\r\n|\r|\n/g) || [];
      if (!endings.length) return bom + text;
      const counts = new Map();
      for (const ending of endings) counts.set(ending, (counts.get(ending) || 0) + 1);
      const majority = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      const normalized = text.replace(/\r\n?/g, '\n');
      if (counts.size === 1) return bom + normalized.replace(/\n/g, majority);
      const split = value => (value.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || []).filter(Boolean)
        .map(line => { const end = /(?:\r\n|\r|\n)$/.exec(line)?.[0] || ''; return [line.slice(0, line.length - end.length), end]; });
      const old = split(original), next = split(normalized);
      const result = next.map(line => line[1] ? majority : '');
      const keep = (a, b) => { if (result[b]) result[b] = old[a][1] || majority; };
      // Match unchanged edges and unique lines (patience anchors). Repeated-line
      // gaps of equal size keep their positional endings; new lines use majority.
      // Uniform files, including large notes, take the linear fast path above.
      const segments = [[0, old.length, 0, next.length]];
      while (segments.length) {
        let [a, b, c, d] = segments.pop();
        while (a < b && c < d && old[a][0] === next[c][0]) keep(a++, c++);
        while (a < b && c < d && old[b-1][0] === next[d-1][0]) keep(--b, --d);
        if (a === b || c === d) continue;
        const indices = (rows, start, end) => {
          const map = new Map();
          for (let i = start; i < end; i++) map.set(rows[i][0], map.has(rows[i][0]) ? -1 : i);
          return map;
        };
        const left = indices(old, a, b), right = indices(next, c, d), pairs = [];
        for (const [line, i] of left) if (i >= 0 && right.get(line) >= 0) pairs.push([i, right.get(line)]);
        const tails = [], previous = [];
        for (let i = 0; i < pairs.length; i++) {
          let lo = 0, hi = tails.length;
          while (lo < hi) { const mid = (lo + hi) >>> 1; if (pairs[tails[mid]][1] < pairs[i][1]) lo = mid + 1; else hi = mid; }
          previous[i] = lo ? tails[lo-1] : -1; tails[lo] = i;
        }
        if (!tails.length) { if (b-a === d-c) for (let i = 0; i < b-a; i++) keep(a+i, c+i); continue; }
        const anchors = [];
        for (let i = tails[tails.length-1]; i >= 0; i = previous[i]) anchors.push(pairs[i]);
        for (const [i, j] of anchors.reverse()) { segments.push([a, i, c, j]); keep(i, j); a = i+1; c = j+1; }
        segments.push([a, b, c, d]);
      }
      return bom + next.map((line, i) => line[0] + result[i]).join('');
    }

    function _pwaFileTransport() {
      return window.MeldexRuntimeAdapter?.isBrowserMode?.() ? 'browser-local' : 'dropbox-rev';
    }

    async function _fileIdentityAndRevision(provider, filePath, entry, etag, writeMeta, fileContent) {
      let meta = writeMeta?.meta || writeMeta || null;
      if (!meta?.id && typeof provider?.getMetadata === 'function') {
        meta = await provider.getMetadata(filePath).catch(() => meta);
      }
      if (!meta?.id) {
        const stat = typeof provider?.statPath === 'function'
          ? await provider.statPath(filePath).catch(() => null)
          : null;
        meta = stat?.meta || meta;
      }
      const token = String(etag || '');
      const providerId = String(meta?.id || '');
      const identity = window.MeldexDocumentIdentity;
      let content = fileContent;
      if (content == null && identity?.formatForPath?.(filePath) && typeof provider?.readText === 'function') {
        content = await provider.readText(filePath).catch(() => '');
      }
      const identityContent = /\.md$/i.test(filePath) ? String(content || '').replace(/\r\n?/g, '\n') : content;
      const identityFormat = identity?.formatForPath?.(filePath, identityContent);
      const documentId = identityFormat
        ? String(identity?.readDocumentId?.(String(identityContent || ''), identityFormat) || '')
        : '';
      return {
        etag: token,
        transport_revision: { transport: _pwaFileTransport(), token },
        ...(documentId ? {
          document_id: documentId,
          document_key: `document:${documentId}`,
        } : {}),
        ...(providerId ? {
          provider_id: providerId,
          ...(!documentId ? { document_key: `dropbox-item:${providerId}` } : {}),
        } : {}),
      };
    }

    function _throwPreconditionRequired(filePath, currentEtag) {
      const error = new Error('既存ファイルを更新するには読込時のrevisionが必要です');
      error.status = 428;
      error.code = 'precondition_required';
      error.meldexCode = 'precondition_required';
      error.detail = {
        code: 'precondition_required',
        path: _normalizeFolderPath(filePath),
        current_etag: String(currentEtag || ''),
      };
      throw error;
    }

    function _dropboxTransportRevisionToken(bodyValue) {
      const expectedTransport = _pwaFileTransport();
      const revision = bodyValue?.transport_revision || bodyValue?.transportRevision || '';
      let transport = '';
      let token = '';
      if (revision && typeof revision === 'object') {
        transport = String(revision.transport || revision.kind || expectedTransport);
        token = String(revision.token || revision.revision || revision.etag || '').trim();
      } else {
        const raw = String(revision || '').trim();
        if (raw.startsWith('local-etag:')) transport = 'local-etag';
        else if (raw.startsWith('browser-local:')) {
          transport = 'browser-local';
          token = raw.slice('browser-local:'.length);
        }
        else if (raw.startsWith('dropbox-rev:')) {
          transport = 'dropbox-rev';
          token = raw.slice('dropbox-rev:'.length);
        } else {
          transport = expectedTransport;
          token = raw;
        }
      }
      if (transport && transport !== expectedTransport) {
        const error = new Error('異なる保存経路のrevisionは使用できません');
        error.status = 400; error.code = 'transport_mismatch'; error.meldexCode = 'transport_mismatch';
        error.detail = { code: 'transport_mismatch', expected_transport: expectedTransport, actual_transport: transport };
        throw error;
      }
      return token;
    }

    async function _readFileSnapshot(provider, filePath, entry, options) {
      try {
        if (typeof provider.readBytesSnapshot === 'function') {
          const snapshot = await provider.readBytesSnapshot(filePath, options);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || ''), providerId: snapshot.providerId };
        }
        if (typeof provider.readBytesFresh === 'function') {
          const snapshot = await provider.readBytesFresh(filePath);
          return { bytes: snapshot.bytes, etag: String(snapshot.revision || '') };
        }
        const before = await _fileEtag(provider, filePath, entry);
        const bytes = new TextEncoder().encode(await provider.readText(filePath));
        const after = await _fileEtag(provider, filePath, entry);
        if (!before || before !== after) _throwEtagConflict(filePath, before, after);
        return { bytes, etag: after };
      } catch (error) {
        // 古い一覧に項目が残っていても、実際の読み取りで無ければ同じ404契約へそろえる。
        if (error?.status === 404 || error?.code === 'path_not_found'
          || ((error?.status ?? error?.httpStatus) === 409
            && /^path\/not_found(?:\/|$)/i.test(String(error?.message || '')))) {
          throw Object.assign(new Error(`ファイルが見つかりません: ${filePath}`), {
            status: 404, httpStatus: 404, code: 'file_missing', meldexCode: 'file_missing', cause: error,
          });
        }
        throw error;
      }
    }

    function _savedNoteMetadata(filePath, content) {
      content = String(content || '').replace(/\r\n?/g, '\n');
      if (window.MeldexDocumentIdentity?.formatForPath?.(filePath, content) !== 'note') return {};
      return { saved_frontmatter: /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0] || '' };
    }

    function _cloudFileRevMap(provider) {
      if (!provider || typeof provider !== 'object') return null;
      const rootMap = (globalThis.__MeldexCloudFileRevContentCache ||= new WeakMap());
      let map = rootMap.get(provider);
      if (!map) {
        map = new Map();
        rootMap.set(provider, map);
      }
      return map;
    }

    function _evictCloudFileRevContent(provider, filePath) {
      const map = _cloudFileRevMap(provider);
      if (!map) return;
      const prefix = `${filePath}\n`;
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix)) map.delete(k);
      }
    }

    function _rememberCloudFileRevContent(provider, filePath, etagVal, rawTextVal) {
      const map = _cloudFileRevMap(provider);
      if (!map || !etagVal || typeof rawTextVal !== 'string' || rawTextVal.length > 2 * 1024 * 1024) return;
      _evictCloudFileRevContent(provider, filePath);
      map.set(`${filePath}\n${etagVal}`, rawTextVal);
      while (map.size > 256) map.delete(map.keys().next().value);
    }

    async function _tryFastRevCloudFileSave({
      provider, filePath, rawInputContent, body, url, expectedEtag, createOnly, forceOverwrite, isNote, canonical,
    }) {
      if (!expectedEtag || createOnly || forceOverwrite) return null;
      const supportsFastRevSave = typeof provider?.getVaultPath === 'function'
        && typeof provider?.uploadBytesConditional === 'function'
        && !Object.prototype.hasOwnProperty.call(provider, 'uploadBytesConditional');
      if (!supportsFastRevSave) return null;
      const providerRevMap = _cloudFileRevMap(provider);
      const cachedBaseRaw = providerRevMap ? providerRevMap.get(`${filePath}\n${expectedEtag}`) : undefined;
      if (cachedBaseRaw === undefined && typeof body?.base_content !== 'string') return null;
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
      if (canonical(fastCandidate) === canonical(fastCurrent)) return null;
      const fastHistory = await _prepareCloudFileEdit(
        provider, filePath, fastCurrent, fastCandidate, _versionActor(url, body), expectedEtag, true,
      );
      _evictCloudFileRevContent(provider, filePath);
      let fastWriteMeta = null;
      try {
        fastWriteMeta = await provider.uploadBytesConditional(
          filePath, new TextEncoder().encode(fastCandidate), expectedEtag,
        );
      } catch (fastError) {
        const isConflictOrMissing = fastError?.status === 409 || fastError?.code === 'etag_conflict'
          || /conflict|not_found|path_lookup/i.test(fastError?.message || '');
        if (isConflictOrMissing) {
          await _abortCloudFileEdit(fastHistory);
          return null;
        }
        const uncertain = fastError?.isTimeout || fastError?.name === 'AbortError' || Number(fastError?.status) >= 500
          || (fastError?.name === 'TypeError' && /fetch|network|load/i.test(fastError.message || ''));
        if (!uncertain) await _abortCloudFileEdit(fastHistory);
        throw fastError;
      }
      const etag = await _fileEtag(provider, filePath, null, fastWriteMeta);
      _rememberCloudFileRevContent(provider, filePath, etag, fastCandidate);
      internals._recordSavedFileBrowseMeta?.(provider, filePath, fastCandidate, fastWriteMeta, etag);
      await internals._flushBrowseMetaWrites?.();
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

    async function _readCloudFileMetaResponse(provider, targetPath) {
      const resolveAccess = rawObj => {
        const readOnly = Boolean(
          rawObj?.read_only
          || (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(targetPath, provider))
        );
        const lockInfo = rawObj?.file_lock_info !== undefined
          ? rawObj.file_lock_info
          : (typeof window.getItemDropboxLockInfo === 'function' ? window.getItemDropboxLockInfo(targetPath, provider) : null);
        const dropboxLocked = Boolean(rawObj?.dropbox_locked || (lockInfo?.is_locked && lockInfo?.is_lockholder === false));
        const dropboxLockholder = String(rawObj?.dropbox_lockholder || lockInfo?.lockholder_name || '');
        return { readOnly, lockInfo, dropboxLocked, dropboxLockholder };
      };
      if (typeof provider.statPath === 'function') {
        const stat = await provider.statPath(targetPath);
        if (!stat) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
        const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(stat);
        const isDir = stat.kind === 'directory' || stat.kind === 'folder' || stat.isDir;
        return {
          created: stat.created || stat.modified || '',
          modified: stat.modified || '',
          ...(isDir ? {} : { size: Number(stat.size || 0) }),
          kind: isDir ? 'folder' : 'file',
          read_only: readOnly,
          file_lock_info: isDir ? (lockInfo ?? null) : (lockInfo || null),
          dropbox_locked: dropboxLocked,
          dropbox_lockholder: dropboxLockholder,
        };
      }
      const entry = await _resolveEntryHandle(provider, targetPath, { preferFile: true });
      if (!entry) throw new Error(`ファイルまたはフォルダが見つかりません: ${targetPath}`);
      const { readOnly, lockInfo, dropboxLocked, dropboxLockholder } = resolveAccess(entry.handle);
      if (entry.kind === 'directory') {
        return {
          created: '', modified: '', kind: 'folder',
          read_only: readOnly, file_lock_info: lockInfo ?? null,
          dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
        };
      }
      const stats = entry.handle?.listedStats || await _fileStats(entry.handle);
      return {
        created: stats.modified, modified: stats.modified, size: stats.size, kind: 'file',
        read_only: readOnly, file_lock_info: lockInfo || null,
        dropbox_locked: dropboxLocked, dropbox_lockholder: dropboxLockholder,
      };
    }

/* === gb-data-access-dropbox-fileops-copy-routes.js === */
/* Dropbox Cloud duplicate/save-as route orchestration continuation. */
    async function runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options) {
      const result = await journal.withFlight(provider, operationId, operation, payload, async identity => {
        let record = await journal.load(provider, operationId, operation, payload, identity);
        if (!record) {
          const { destPath } = await chooseDestination();
          record = await journal.prepare(provider, operationId, operation, payload, {
            source: payload.path, destination: destPath, kind: source.kind, aftercare_completed: [],
          }, identity);
        }
        if (record.state === 'completed') return record.result;
        const destPath = String(record.intent?.destination || '');
        if (!destPath) throw new Error('コピー先を確認できません');
        if (!record.intent.browser_published) {
          // copyPath checks for a pre-existing destination under the OPFS write lock.
          // An interrupted copy that already reached disk must never overwrite it on retry.
          await provider.copyPath(payload.path, destPath);
          record = { ...record, intent: { ...record.intent, browser_published: true } };
          await journal.updateIntent(provider, operationId, operation, payload, record.intent);
        } else if ((await provider.statPathFresh(destPath))?.kind !== source.kind) {
          throw Object.assign(new Error('保存済みのコピー先を確認できません'), { status: 409 });
        }
        const destName = _basename(destPath);
        await journal.runAftercare(provider, operationId, operation, payload, record, [
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: async () => {
            const destination = source.kind === 'file' ? await provider.statPathFresh?.(destPath) : null;
            return _relocateCsvSidecars(provider, payload.path, destPath, source.kind === 'directory', true, {
              destinationProviderId: String(destination?.meta?.id || destination?.meta?.provider_id || ''),
            });
          } },
          { name: 'path-mutation-hooks', run: () => _runPathMutationHooks({
            action: 'copy', oldPath: payload.path, newPath: destPath, isFolder: source.kind === 'directory', operationId,
          }) },
        ]);
        return journal.complete(provider, operationId, operation, payload, {
          ok: true, operation_id: operationId, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
        });
      });
      if (options.includeFormContent === true && source.kind === 'file' && /\.mel-form$/i.test(result.new_path)) {
        const file = await provider.downloadAsFile(result.new_path);
        if (file.size <= 2 * 1024 * 1024) return { ...result, form_content: { path: result.new_path, content: await file.text() } };
      }
      return result;
    }

    async function _allocateUniqueCopyDest(provider, destFolder, baseStem, ext, isFile, { alwaysSuffixCopy = false, takenSet = null, rejectConflict = false } = {}) {
      const folder = _normalizeFolderPath(destFolder);
      let taken = takenSet;
      if (!taken && typeof provider?.listEntries === 'function' && _supportsDirectContentHashCopy(provider)) {
        try {
          const rows = await provider.listEntries(folder);
          taken = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
