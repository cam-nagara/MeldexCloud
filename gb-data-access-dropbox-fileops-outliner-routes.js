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
        const original = cachedTitleSourceText ?? await readTitleBody(titleSnapshot.bytes);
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
