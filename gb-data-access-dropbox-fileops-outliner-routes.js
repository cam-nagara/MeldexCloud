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
      const titleHelper = window.GBPathUtils?.displayTitle;
      const source = await _resolveEntryHandle(provider, oldPath);
      if (!source) throw new Error(`見つかりません: ${oldPath}`);
      // タイトル＝ファイル名（デスクトップ版の /api/outliner/rename と同じ規則）。
      // 使えない文字は置き換えたファイル名にし、元の表記は表示タイトルに残す。
      let titleOnly = false;
      let newName = '';
      let displayName = '';
      let keepDisplayTitle = false;
      if (titleHelper && ['page','board','database','calendar','scenario','scriptnote','timer','form-app'].includes(body?.type)) {
        displayName = titleHelper.validate(body?.new_name);
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath)).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          const existingTitlePath = source.kind === 'directory' ? _joinPath(oldPath,_basename(oldPath)+'.md') : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory' || await _pathExists(provider,existingTitlePath)) {
            hadDisplayTitle = !!titleHelper.read(await provider.readText(existingTitlePath),existingTitlePath);
          }
          keepDisplayTitle = hadDisplayTitle || displayName !== fileName;
        }
      } else {
        newName = _validateItemName(body?.new_name || '', 'new_name');
      }
      if (titleOnly) {
        const titlePath = source.kind === 'directory' ? _joinPath(oldPath,_basename(oldPath)+'.md') : oldPath;
        const loaded = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{method:'GET'});
        const content = titleHelper.write(loaded.content,newName,titlePath,body?.type);
        const saved = await window.MeldexDataAccess.requestJson('/file?path='+encodeURIComponent(titlePath),{
          method:'PUT',headers,body:{content,display_title:newName,if_match_etag:loaded.etag,transport_revision:loaded.transport_revision},
        });
        return {...saved,ok:true,new_path:oldPath,new_name:newName,title_only:true,file_id:_fnvFileId(oldPath)};
      }
      const parentPath = _dirname(oldPath);
      const sourceName = _basename(oldPath);
      if (source.kind === 'directory') {
        const newPath = _joinPath(parentPath, newName);
        if (newPath !== oldPath && await _pathExists(provider, newPath)) throw new Error(`既に存在: ${newName}`);
        const annotationPlan = newPath !== oldPath
          ? await _prepareAnnotationsForPathMutation(provider, {
            action: 'rename', oldPath, newPath, isFolder: true,
          }) : [];
        const warnings = [];
        if (newPath !== oldPath) {
          await _moveEntry(provider, oldPath, newPath);
          await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, newPath, true));
          await _runPostMutationStep(warnings, 'csv-sidecars', () => (
            _relocateCsvSidecars(provider, oldPath, newPath, true, false)
          ));
        }
        await _runPostMutationStep(warnings, 'folder-note', async () => {
          const oldNotePath = _joinPath(newPath, sourceName + '.md');
          const newNotePath = _joinPath(newPath, newName + '.md');
          if (await _pathExists(provider, oldNotePath) && !await _pathExists(provider, newNotePath)) {
            await _moveEntry(provider, oldNotePath, newNotePath);
            await _runPostMutationStep(warnings, 'folder-note-version-history', () => _relocateVersionHistory(provider, _joinPath(oldPath, sourceName + '.md'), newNotePath, false));
          }
          if (keepDisplayTitle && await _pathExists(provider, newNotePath)) {
            await provider.writeText(newNotePath, titleHelper.write(await provider.readText(newNotePath), displayName, newNotePath, body?.type));
          }
        });
        await _runPostMutationStep(warnings, 'stored-paths', () => (
          typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, true)
            : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, true))
        ));
        await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: true }, warnings);
        await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
          action: 'rename', oldPath, newPath, isFolder: true, annotationPlan,
        }));
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, oldPath, newPath, true, { sameParentAliases: body?.type === 'database' });
        });
        return { ok: true, new_path: newPath, file_id: _fnvFileId(newPath), relocate, ..._resultWarnings(warnings) };
      }
      const split = _splitNameAndExt(sourceName);
      const nextPath = _joinPath(parentPath, newName + split.ext);
      if (nextPath !== oldPath && await _pathExists(provider, nextPath)) throw new Error(`既に存在: ${newName + split.ext}`);
      const annotationPlan = nextPath !== oldPath
        ? await _prepareAnnotationsForPathMutation(provider, {
          action: 'rename', oldPath, newPath: nextPath, isFolder: false,
        }) : [];
      // Forms also store their name inside JSON. Use the same conditional write
      // and rollback as scenarios, preserving the document ID and all other fields.
      const scenarioRename = ['scenario', 'scriptnote', 'form-app'].includes(body?.type);
      let scenarioSnapshot = null;
      let scenarioContent = '';
      if (scenarioRename) {
        scenarioSnapshot = await _readFileSnapshot(provider, oldPath, source);
        const original = new TextDecoder('utf-8', { ignoreBOM: true }).decode(scenarioSnapshot.bytes);
        const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
        const doc = JSON.parse(original.replace(/^\uFEFF/, ''));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(body?.type === 'form-app' ? 'フォーム文書の形式が不正です' : 'シナリオ文書の形式が不正です');
        const hasDisplayTitle = !!titleHelper?.read(original.replace(/^\uFEFF/, ''), oldPath);
        const desiredTitle = displayName || newName;
        if (doc.title === desiredTitle && (!hasDisplayTitle || doc.display_title === desiredTitle)) {
          scenarioContent = original;
        } else {
          doc.title = desiredTitle;
          if (hasDisplayTitle || keepDisplayTitle) doc.display_title = desiredTitle;
          scenarioContent = bom + JSON.stringify(doc, null, 2);
        }
      }
      if (split.ext === '.md' && String(body?.type || '') === 'page') {
        const original = await provider.readText(oldPath);
        const heading = displayName || newName;
        // デスクトップ版（meldex_api_outliner の re.sub(r"^# .+", count=1)）と同じく、
        // ファイル先頭が見出しの時だけ書き換える。以前は m フラグで本文中の最初の
        // 「# 見出し」を探していたため、frontmatter付きノートの本文見出しを名前で
        // 上書きしていた（実データ388件が該当）。
        await provider.writeText(oldPath, original.replace(/^# .+/, () => '# ' + heading));
      }
      if (keepDisplayTitle && !scenarioRename) {
        await provider.writeText(oldPath, titleHelper.write(await provider.readText(oldPath), displayName, oldPath, body?.type));
      }
      let renamedProviderId = '';
      if (scenarioRename) {
        await _commitScenarioRenameTitle(provider, oldPath, nextPath, scenarioSnapshot, scenarioContent,
          path => _readFileSnapshot(provider, path));
        renamedProviderId = scenarioSnapshot?.providerId || '';
      } else if (nextPath !== oldPath) {
        const receipt = await _moveEntry(provider, oldPath, nextPath, { returnReceipt: true });
        renamedProviderId = String(receipt?.metadata?.id || '');
      }
      const warnings = [];
      await _runPostMutationStep(warnings, 'version-history', () =>
        _relocateVersionHistory(provider, oldPath, nextPath, false, { providerId: renamedProviderId }));
      await _runPostMutationStep(warnings, 'csv-sidecar', () => (
        _relocateCsvSidecars(provider, oldPath, nextPath, false, false)
      ));
      await _runPostMutationStep(warnings, 'stored-paths', () => (
        typeof _rewriteStoredPathsForProvider === 'function'
          ? _rewriteStoredPathsForProvider(provider, oldPath, nextPath, false)
          : Promise.resolve(_rewriteStoredPaths(oldPath, nextPath, false))
      ));
      await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath: nextPath, isFolder: false }, warnings);
      await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
        action: 'rename', oldPath, newPath: nextPath, isFolder: false, annotationPlan,
      }));
      let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      await _runPostMutationStep(warnings, 'references', async () => {
        relocate = await _relocateReferences(provider, oldPath, nextPath, false, { sameParentAliases: body?.type === 'form-app' });
      });
      return { ok: true, new_path: nextPath, file_id: _fnvFileId(nextPath), relocate,
        ...(scenarioRename ? { etag: await _fileEtag(provider, nextPath) } : {}), ..._resultWarnings(warnings) };
    }
