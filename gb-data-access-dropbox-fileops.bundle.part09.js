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
      if (titleHelper && ['page','board','database','calendar','scenario','scriptnote','timer','form-app'].includes(body?.type)) {
        displayName = titleHelper.validate(body?.new_name);
        const currentStem = source.kind === 'directory' ? _basename(oldPath) : _splitNameAndExt(_basename(oldPath)).stem;
        const fileName = titleHelper.storageName(displayName);
        titleOnly = body?.title_only === true || fileName === currentStem;
        newName = titleOnly ? displayName : fileName;
        if (!titleOnly) {
          const existingTitlePath = source.kind === 'directory' ? _joinPath(oldPath,_basename(oldPath)+'.md') : oldPath;
          let hadDisplayTitle = false;
          if (source.kind !== 'directory') {
            titleSnapshot = await _readFileSnapshot(provider, oldPath, source, { includeIdentity: true });
            cachedTitleSourceText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(titleSnapshot.bytes);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText.replace(/^\uFEFF/, ''), existingTitlePath);
          } else if (await _pathExists(provider,existingTitlePath)) {
            cachedTitleSourceText = await provider.readText(existingTitlePath);
            hadDisplayTitle = !!titleHelper.read(cachedTitleSourceText,existingTitlePath);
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
          method:'PUT',headers,body:{content,base_content:loaded.content,display_title:newName,if_match_etag:loaded.etag,transport_revision:loaded.transport_revision},
        });
        return {...saved,ok:true,new_path:oldPath,new_name:newName,title_only:true,file_id:_fnvFileId(oldPath)};
      }
      const recordRenameAlias = async (fromPath, toPath, isFolder, providerIdVal) => {
        const alias = window.MeldexCloudPathAlias;
        if (fromPath === toPath || !providerIdVal || typeof alias?.record !== 'function') return false;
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
        const canDeferPrePlan = newPath !== oldPath && !!globalThis.navigator?.locks?.request && typeof window.MeldexCloudPathAlias?.record === 'function';
        const annotationPlan = newPath !== oldPath && !canDeferPrePlan
          ? await _prepareAnnotationsForPathMutation(provider, {
            action: 'rename', oldPath, newPath, isFolder: true,
          }) : null;
        const warnings = [];
        let folderProviderId = '';
        if (newPath !== oldPath) {
          const receipt = await _moveEntry(provider, oldPath, newPath, { returnReceipt: true });
          folderProviderId = String(receipt?.metadata?.id || source.handle?.providerId || '');
          await _runPostMutationStep(warnings, 'version-history', () => _relocateVersionHistory(provider, oldPath, newPath, true, { providerId: folderProviderId }));
          await _runPostMutationStep(warnings, 'csv-sidecars', () => (
            _relocateCsvSidecars(provider, oldPath, newPath, true, false)
          ));
        }
        await _runPostMutationStep(warnings, 'folder-note', async () => {
          const oldNotePath = _joinPath(newPath, sourceName + '.md');
          const newNotePath = _joinPath(newPath, newName + '.md');
          let movedFolderNote = false;
          if (await _pathExists(provider, oldNotePath) && !await _pathExists(provider, newNotePath)) {
            await _moveEntry(provider, oldNotePath, newNotePath);
            movedFolderNote = true;
            await _runPostMutationStep(warnings, 'folder-note-version-history', () => _relocateVersionHistory(provider, _joinPath(oldPath, sourceName + '.md'), newNotePath, false));
          }
          if (keepDisplayTitle && (movedFolderNote || await _pathExists(provider, newNotePath))) {
            const snapshot = await _readFileSnapshot(provider, newNotePath);
            const baseNoteText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(snapshot.bytes);
            const nextNoteText = titleHelper.write(baseNoteText, displayName, newNotePath, body?.type);
            if (nextNoteText !== baseNoteText) {
              if (!snapshot.etag) throw new Error('題名の保存に必要な版の確認ができません');
              await provider.uploadBytesConditional(newNotePath, new TextEncoder().encode(nextNoteText), snapshot.etag);
            }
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
        const deferredRelocate = !warnings.length
          ? await scheduleDeferredRenameReferences(oldPath, newPath, true,
            await recordRenameAlias(oldPath, newPath, true, folderProviderId), { sameParentAliases: body?.type === 'database' })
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
      const canDeferPrePlan = nextPath !== oldPath && !!globalThis.navigator?.locks?.request && typeof window.MeldexCloudPathAlias?.record === 'function';
      const annotationPlan = nextPath !== oldPath && !canDeferPrePlan
        ? await _prepareAnnotationsForPathMutation(provider, {
          action: 'rename', oldPath, newPath: nextPath, isFolder: false,
        }) : null;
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
      // ファイルの改名は同じ親フォルダ内。各処理は別々の管理データを条件付きで更新する。
      const [aliasRecorded] = await Promise.all([
        recordRenameAlias(oldPath, nextPath, false, renamedProviderId),
        _runPostMutationStep(warnings, 'version-history', () =>
          _relocateVersionHistory(provider, oldPath, nextPath, false, { providerId: renamedProviderId })),
        _runPostMutationStep(warnings, 'csv-sidecar', () => _relocateCsvSidecars(provider, oldPath, nextPath, false, false)),
        _runPostMutationStep(warnings, 'stored-paths', () => (
          typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, nextPath, false)
            : Promise.resolve(_rewriteStoredPaths(oldPath, nextPath, false))
        )),
        _runPathMutationHooksSafe({ ...renameEvent, ...(confirmedProviderId ? { providerId: confirmedProviderId } : {}) }, warnings),
        _runPostMutationStep(warnings, 'annotations', () =>
          _updateAnnotationsForPathMutation(provider, { ...renameEvent, annotationPlan })),
      ]);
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
        } catch (_) {
          taken = null;
        }
      }
      const makeName = counter => {
        if (!alwaysSuffixCopy && counter === 1) return isFile ? `${baseStem}${ext}` : baseStem;
        const suffix = alwaysSuffixCopy
          ? (counter === 1 ? '_copy' : `_copy${counter}`)
          : `_${counter}`;
        return isFile ? `${baseStem}${suffix}${ext}` : `${baseStem}${suffix}`;
      };
      if (taken) {
        let destName = makeName(1);
        if (rejectConflict && taken.has(destName.toLowerCase())) {
          throw Object.assign(new Error(`既に存在します: ${destName}`), { status: 409 });
        }
        for (let counter = 2; taken.has(destName.toLowerCase()); counter += 1) {
          destName = makeName(counter);
        }
        taken.add(destName.toLowerCase());
        return { destName, destPath: _joinPath(folder, destName) };
      }
      let destName = makeName(1);
      let destPath = _joinPath(folder, destName);
      if (rejectConflict && await _freshPathExists(provider, destPath)) {
        throw Object.assign(new Error(`既に存在します: ${destName}`), { status: 409 });
      }
      for (let counter = 2; await _freshPathExists(provider, destPath); counter += 1) {
        destName = makeName(counter);
        destPath = _joinPath(folder, destName);
      }
      return { destName, destPath };
    }

    async function runCloudIdentityCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      if (!operationId) throw Object.assign(new Error('operation_id は必須です'), { status: 400 });
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
      const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
      if (BrowserStorageProvider && provider instanceof BrowserStorageProvider) {
        return runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options);
      }
      let formContent = null;
      const savedResult = await journal.withFlight(provider, operationId, operation, payload, async identity => {
        // Direct file copies only read the destination listing at this point.
        // A durable retry keeps its recorded path, even when this lookup fails.
        const destinationLookup = source.kind === 'file' && _supportsDirectContentHashCopy(provider)
          ? chooseDestination().then(destination => ({ destination }), error => ({ error })) : null;
        let record = await journal.load(provider, operationId, operation, payload, identity);
        if (record?.state === 'completed') return record.result;
        const resuming = !!record;
        let destPath = String(record?.intent?.destination || '');
        let destName = _basename(destPath);
        if (!record) {
          if (destinationLookup) {
            const lookup = await destinationLookup;
            if (!lookup.destination) throw lookup.error;
            ({ destPath, destName } = lookup.destination);
          } else {
            ({ destPath, destName } = await chooseDestination());
          }
          record = await journal.prepare(provider, operationId, operation, payload, {
            source: payload.path, destination: destPath, kind: source.kind,
            provider_id: '', provider_rev: '', manifest_digest: '', aftercare_completed: [],
          }, identity);
          // Another screen can prepare or complete the same operation between
          // load and prepare. Its durable destination/result owns the retry.
          if (record?.state === 'completed') return record.result;
          destPath = String(record?.intent?.destination || '');
          destName = _basename(destPath);
        }
        if (!destPath) throw new Error('prepared Cloudファイル操作の保存先が不正です');
        const proof = record.intent.publish_proof || null;
        const stagingPrefix = `.${_basename(destPath)}.meldex-copy-`;
        const stagingCandidates = proof?.staging_path ? (await _freshDirectEntries(provider, _dirname(destPath)))
          .map(entry => _joinPath(_dirname(destPath), entry.name))
          .filter(path => _basename(path).startsWith(stagingPrefix) && _basename(path).endsWith('.tmp')
            && path === proof.staging_path) : [];
        if (stagingCandidates.length > 1) {
          throw Object.assign(new Error('prepared Cloud複製の一時候補が複数あるため自動再開できません'), { status: 409 });
        }
        // A new destination was freshly checked by chooseDestination. Atomic
        // no-replace publication still rejects arrivals after that check. A
        // recovered record (including one returned by a racing prepare) keeps
        // the fresh ownership check before it can adopt any existing file.
        const needsRecoveryCheck = resuming || !!proof || !!record.intent.provider_id;
        const destinationExists = needsRecoveryCheck ? await _freshPathExists(provider, destPath) : false;
        if (destinationExists && stagingCandidates.length) {
          throw Object.assign(new Error('prepared Cloud複製のfinalとstagingが同時に存在します'), { status: 409 });
        }
        if (!destinationExists && stagingCandidates.length === 1) {
          const stagingPath = stagingCandidates[0];
          const stagingProof = source.kind === 'directory'
            ? await _cloudFolderIdentityProof(provider, stagingPath)
            : await _providerObjectIdentity(provider, stagingPath, null).then(value => ({
                provider_id: value.id, provider_rev: value.rev, manifest_digest: '',
              }));
          if (stagingPath !== proof.staging_path || stagingProof.provider_id !== proof.provider_id
              || stagingProof.provider_rev !== proof.provider_rev
              || stagingProof.manifest_digest !== proof.manifest_digest) {
            throw Object.assign(new Error('prepared Cloud複製のstagingがpublish proofと一致しません'), { status: 409 });
          }
          await provider.movePathNoReplace(stagingPath, destPath);
        }
        // A fresh negative result above needs no second identity lookup before
        // publication. Concurrent arrivals still fail at atomic no-replace.
        // Existing/recovered destinations retain the full ownership check.
        let ownership = destinationExists || stagingCandidates.length === 1
          ? await _providerObjectIdentity(provider, destPath, null).catch(() => null) : null;
        const ownershipComplete = ownership?.id && (source.kind === 'directory' || ownership?.rev);
        let claimPublishedSnapshots = null;
        let claimPublishedImageMeta = null;
        let claimManifestEntries = null;
        if (ownershipComplete && !record.intent.provider_id && proof) {
          const freshProof = source.kind === 'directory'
            ? await _cloudFolderIdentityProof(provider, destPath)
            : { provider_id: ownership.id, provider_rev: ownership.rev, manifest_digest: '' };
          if (freshProof.provider_id !== proof.provider_id
              || freshProof.provider_rev !== proof.provider_rev
              || freshProof.manifest_digest !== proof.manifest_digest) {
            throw Object.assign(new Error('prepared Cloud複製先がpublish proofと一致しません'), { status: 409 });
          }
          record.intent = { ...record.intent, provider_id: ownership.id,
            provider_rev: ownership.rev || '', manifest_digest: freshProof.manifest_digest || '' };
          await journal.updateIntent(provider, operationId, operation, payload, record.intent);
        } else if (!ownershipComplete) {
          const orphan = record.intent.orphan_staging;
          if (orphan?.path) {
            const currentOrphan = await _providerObjectIdentity(provider, orphan.path, null)
              .catch(() => null);
            if (currentOrphan?.id) {
              if (currentOrphan.id !== orphan.provider_id
                  || (orphan.provider_rev && currentOrphan.rev !== orphan.provider_rev)) {
                throw Object.assign(new Error('前回の孤立一時項目がforeign変更されています'), { status: 409 });
              }
              throw Object.assign(new Error('前回の孤立一時項目が保全されています'), {
                status: 503, meldexCode: 'copy_staging_orphan_retained',
              });
            }
            record.intent = { ...record.intent };
            delete record.intent.orphan_staging;
            await journal.updateIntent(provider, operationId, operation, payload, record.intent);
          }
          let transaction;
          try {
            transaction = await _copyPathWithIdentityTransaction(
              provider, payload.path, destPath, source.kind, {
                includeFormContent: options.includeFormContent === true,
                persistPublishProof: async publishProof => {
                  record.intent = {
                    ...record.intent,
                    publish_proof: publishProof,
                    ...(publishProof?.direct_publish ? {
                      provider_id: String(publishProof.provider_id || ''),
                      provider_rev: String(publishProof.provider_rev || ''),
                      manifest_digest: String(publishProof.manifest_digest || ''),
                    } : {}),
                  };
                  await journal.updateIntent(provider, operationId, operation, payload, record.intent);
                },
              },
            );
          } catch (error) {
            if (error?.meldexOrphanStaging) {
              record.intent = { ...record.intent,
                orphan_staging: error.meldexOrphanStaging };
              await journal.updateIntent(provider, operationId, operation, payload, record.intent);
            }
            throw error;
          }
          ownership = transaction.ownership;
          formContent = transaction.form_content || null;
          claimPublishedSnapshots = transaction.publishedSnapshots || null;
          claimPublishedImageMeta = transaction.publishedImageMeta || null;
          claimManifestEntries = transaction.manifestEntries || null;
          if (!ownership?.id || (source.kind !== 'directory' && !ownership?.rev)) {
            throw new Error('Cloud複製先のprovider identityを確認できません');
          }
          record.intent = {
            ...record.intent, provider_id: ownership.id, provider_rev: ownership.rev,
            manifest_digest: transaction.manifest_digest || '',
          };
          // publish前の証明は既に永続化済み。所有情報は直後のaftercare開始と一緒に、効果の実行前に確定する。
        } else if (ownership.id !== record.intent.provider_id
            || (source.kind !== 'directory' && ownership.rev !== record.intent.provider_rev)) {
          throw Object.assign(new Error('prepared Cloud複製先が後続更新と競合しています'), { status: 409 });
        }
        const folderCheckpoint = source.kind === 'directory'
          ? () => _cloudFolderIdentityProof(provider, destPath) : null;
        if (folderCheckpoint && record.intent.manifest_digest
            && !record.intent.aftercare_in_progress && !claimManifestEntries) {
          const current = await folderCheckpoint();
          const expected = record.intent.aftercare_manifest_digest || record.intent.manifest_digest;
          if (current.manifest_digest !== expected) {
            throw Object.assign(new Error('prepared Cloud folder manifestが後続更新と競合しています'), { status: 409 });
          }
        }
        if (resuming && options.includeFormContent === true && source.kind === 'file' && /\.mel-form$/i.test(destPath)) {
          const snapshot = await _readFileSnapshot(provider, destPath);
          if (!snapshot.etag || snapshot.etag !== ownership.rev) {
            throw Object.assign(new Error('再開するフォームの本文が保存時のrevisionと一致しません'), { status: 409 });
          }
          if (snapshot.bytes.byteLength <= 2 * 1024 * 1024) formContent = {
            path: destPath, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes), etag: snapshot.etag,
          };
        }
        // 実体と公開前の復旧証明を確認済み。後処理中の表示だけを先に通知する。
        try {
          window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
            operation_id: operationId, source_path: payload.path, new_path: destPath,
            new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
            ...(formContent ? { form_content: formContent } : {}),
          } }));
        } catch (error) { console.warn('[copy] 公開済みの表示通知に失敗', error); }
        const coalesceAftercare = !folderCheckpoint
          && typeof _supportsDirectContentHashCopy === 'function'
          && _supportsDirectContentHashCopy(provider);
        record = await journal.runAftercare(provider, operationId, operation, payload, record, [
          { name: 'csv-sidecars', noop: source.kind !== 'directory' && !/\.csv$/i.test(payload.path), run: async () => _relocateCsvSidecars(
            provider, payload.path, destPath, source.kind === 'directory', true,
            { destinationProviderId: source.kind === 'file' ? String(ownership?.id || '') : '' },
          ) },
          { name: 'path-mutation-hooks', run: () => _runPathMutationHooks({
            action: 'copy', oldPath: payload.path, newPath: destPath,
            isFolder: source.kind === 'directory', operationId,
          }) },
          { name: 'identity-claims', run: () => _claimPublishedCloudIdentities(
            provider, destPath, source.kind, {
              publishedSnapshots: claimPublishedSnapshots,
              publishedImageMeta: claimPublishedImageMeta,
              manifestEntries: claimManifestEntries,
            },
          ) },
        ], folderCheckpoint, coalesceAftercare ? { coalesceCompletion: true } : null);
        const result = { ok: true, operation_id: operationId, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
          provider_id: ownership.id, provider_rev: ownership.rev,
          manifest_digest: record.intent.manifest_digest || '' };
        return journal.complete(
          provider, operationId, operation, payload, result,
          ...(coalesceAftercare ? [record.intent] : []),
        );
      });
      // Keep document bytes out of the durable journal; this is a transient response.
      return formContent ? { ...savedResult, form_content: formContent } : savedResult;
    }
    if (pathname === '/outliner/duplicate' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const parentDir = _dirname(sourcePath);
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(parentDir, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため複製を作成できません: ${parentDir || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const source = await _resolveEntryHandle(provider, sourcePath);
      if (!source) throw new Error(`見つかりません: ${sourcePath}`);
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath };
      return runCloudIdentityCopyOperation(provider, 'duplicate', operationId, payload, source, async () => {
        const sourceName = _basename(sourcePath); const sourceSplit = _splitNameAndExt(sourceName);
        const allocated = await _allocateUniqueCopyDest(
          provider, parentDir, source.kind === 'file' ? sourceSplit.stem : sourceName,
          source.kind === 'file' ? sourceSplit.ext : '', source.kind === 'file',
          { alwaysSuffixCopy: true },
        );
        if (!_supportsDirectContentHashCopy(provider)) await _directoryHandle(provider, parentDir, true);
        return allocated;
      }, { includeFormContent: body?.include_form_content === true });
    }

    if (pathname === '/outliner/save-as' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const sourcePath = _normalizeFolderPath(body?.path || '');
      const source = await _resolveEntryHandle(provider, sourcePath);
      if (!source) throw new Error(`見つかりません: ${sourcePath}`);
      const sourceName = _basename(sourcePath); const sourceSplit = _splitNameAndExt(sourceName);
      const newName = _validateItemName(String(body?.new_name || (source.kind === 'file' ? sourceSplit.stem : sourceName)).replace(/[\\/]/g, '').replace(/\.\./g, '').trim(), 'new_name');
      const destFolder = _normalizeFolderPath(body?.dest_folder || _dirname(sourcePath));
      if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(destFolder, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため保存できません: ${destFolder || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const operationId = String(body?.operation_id || '').trim();
      const payload = { path: sourcePath, new_name: newName, dest_folder: destFolder };
      return runCloudIdentityCopyOperation(provider, 'save-as', operationId, payload, source, async () => {
        if (source.kind === 'directory' || !_supportsDirectContentHashCopy(provider)) {
          await _directoryHandle(provider, destFolder, true);
        }
        return _allocateUniqueCopyDest(
          provider, destFolder, newName, source.kind === 'file' ? sourceSplit.ext : '',
          source.kind === 'file', { alwaysSuffixCopy: false },
        );
      });
    }

    if (pathname === '/outliner/copy-batch' && method === 'POST') {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('複製する項目は1〜100件まで指定できます'), { status: 400 });
      }
      const hasExplicitDest = body?.dest_folder !== undefined && body?.dest_folder !== null;
      const defaultDestFolder = hasExplicitDest ? _normalizeFolderPath(body.dest_folder) : null;
      if (defaultDestFolder !== null && typeof window.isItemDropboxReadOnly === 'function'
          && window.isItemDropboxReadOnly(defaultDestFolder, provider)) {
        throw Object.assign(new Error(`Dropboxの閲覧専用フォルダのため複製できません: ${defaultDestFolder || '/'}`), {
          status: 403, httpStatus: 403, code: 'dropbox_read_only', meldexCode: 'dropbox_read_only',
        });
      }
      const rejectConflict = body?.conflict_policy === 'error';
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal?.prepareBatch || !journal?.completeBatch) {
        throw Object.assign(new Error('Cloud一括複製履歴を利用できません'), { status: 503 });
      }
      const newCopyOpId = () => (typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replaceAll('-', '')
        : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32));
      const results = new Array(items.length);
      const takenByDestFolder = new Map();
      const getTakenSet = async folder => {
        const key = _normalizeFolderPath(folder);
        if (takenByDestFolder.has(key)) return takenByDestFolder.get(key);
        await _directoryHandle(provider, key, true);
        let set = null;
        if (typeof provider.listEntries === 'function') {
          try {
            const rows = await provider.listEntries(key);
            set = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
          } catch (_) { set = null; }
        }
        takenByDestFolder.set(key, set);
        return set;
      };
      // Warm source parent listings when >=2 items come from the same parent folder.
      if (typeof provider.listEntries === 'function' && provider._metaCache instanceof Map) {
        const missingSourceParents = new Map();
        for (const item of items) {
          const src = _normalizeFolderPath(item?.path || '');
          if (src && !provider._metaCache.has(src)) {
            const parent = _dirname(src);
            missingSourceParents.set(parent, (missingSourceParents.get(parent) || 0) + 1);
          }
        }
        await Promise.all(
          [...missingSourceParents.entries()]
            .filter(([, count]) => count >= 2)
            .map(([parent]) => provider.listEntries(parent).catch(() => null)),
        );
      }
      const resolvedItems = [];
      const batchJournalEntries = [];
      for (let index = 0; index < items.length; index += 1) {
        const raw = items[index] || {};
        const sourcePath = _normalizeFolderPath(raw.path || '');
        if (!sourcePath) {
          results[index] = { ok: false, path: raw.path || '', status: 400, detail: '複製元が指定されていません' };
          continue;
        }
        const destFolder = raw.dest_folder !== undefined
          ? _normalizeFolderPath(raw.dest_folder)
          : (defaultDestFolder !== null ? defaultDestFolder : _dirname(sourcePath));
        if (typeof window.isItemDropboxReadOnly === 'function' && window.isItemDropboxReadOnly(destFolder, provider)) {
          results[index] = { ok: false, path: sourcePath, status: 403, detail: `Dropboxの閲覧専用フォルダのため複製できません: ${destFolder || '/'}` };
          continue;
        }
        try {
          const cachedMeta = provider._metaCache instanceof Map ? provider._metaCache.get(sourcePath) : null;
          const source = cachedMeta
            ? { kind: cachedMeta['.tag'] === 'folder' ? 'directory' : 'file', path: sourcePath }
            : await _resolveEntryHandle(provider, sourcePath);
          if (!source) throw Object.assign(new Error(`見つかりません: ${sourcePath}`), { status: 404 });
          if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
            throw Object.assign(new Error('フォルダ自身の中には複製できません'), { status: 400 });
          }
          const operationId = String(raw.operation_id || newCopyOpId()).trim();
          const sourceName = _basename(sourcePath);
          const sourceSplit = _splitNameAndExt(sourceName);
          const customStem = raw.new_name ? _validateItemName(String(raw.new_name).trim(), 'new_name') : '';
          const sameFolder = destFolder === _dirname(sourcePath) && !customStem;
          const takenSet = await getTakenSet(destFolder);
          const { destName, destPath } = await _allocateUniqueCopyDest(
            provider, destFolder,
            customStem || (source.kind === 'file' ? sourceSplit.stem : sourceName),
            source.kind === 'file' ? sourceSplit.ext : '',
            source.kind === 'file',
            { alwaysSuffixCopy: sameFolder, takenSet, rejectConflict },
          );
          const payload = { path: sourcePath, dest_folder: destFolder, ...(customStem ? { new_name: customStem } : {}) };
          const intent = {
            source: sourcePath, destination: destPath, kind: source.kind,
            provider_id: '', provider_rev: '', manifest_digest: '', aftercare_completed: [],
          };
          batchJournalEntries.push({ operationId, payload, intent });
          resolvedItems.push({ index, sourcePath, destFolder, destName, destPath, kind: source.kind, operationId, payload, intent });
        } catch (prepErr) {
          results[index] = {
            ok: false, path: sourcePath, status: Number(prepErr?.status) || 500,
            detail: prepErr?.message || '複製の準備に失敗しました',
