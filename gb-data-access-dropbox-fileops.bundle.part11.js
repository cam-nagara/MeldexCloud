      if (!group && !combinedSingles) {
        const entry = moveCompletion(plans[0], relocate);
        return journal.complete(provider, entry.operationId, 'cloud-file-move', entry.payload, entry.result);
      }
      const entries = plans.map((plan, index) => moveCompletion(plan, index ? undefined : relocate));
      const completed = await journal.completeBatch(provider, 'cloud-file-move', entries);
      const requested = completed.get(selected.operation_id);
      return { ok: false, ...requested, completed_operation_ids: [...completed.keys()] };
    }

    if (method === 'POST' && pathname === '/outliner/move-aftercare') {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const operationId = String(body?.operation_id || '').trim();
      if (!/^[a-f0-9]{32}$/.test(operationId)) throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal?.find || !journal?.load || !journal?.updateIntent || !journal?.complete) {
        throw Object.assign(new Error('Cloud移動の復旧契約を利用できません'), { status: 503 });
      }
      const recoveryLockScope = await journal.scope(provider, 'cloud-file-move');
      const pending = await journal.find(provider, operationId, 'cloud-file-move');
      if (pending?.state === 'completed') return pending.result;
      const scheduleReferenceRecovery = () => {
        const runReferences = async () => {
          const selected = await journal.find(provider, operationId, 'cloud-file-move');
          if (!selected || selected.intent.reference_rewrite_pending !== true) {
            throw Object.assign(new Error('参照更新の復旧記録が見つかりません'), { status: 409 });
          }
          let related = [];
          if (selected.intent.aftercare_deferred === true && !selected.intent.reference_batch_id
              && Array.isArray(body?.related_operation_ids) && journal.snapshot) {
            const ids = new Set(body.related_operation_ids.slice(0, 5).filter(id => /^[a-f0-9]{32}$/.test(id)));
            const snapshot = ids.size ? await journal.snapshot(provider, 'cloud-file-move') : null;
            related = (snapshot?.prepared || []).filter(record => ids.has(record.operation_id));
          }
          return finishDeferredMoveReferences(provider, journal, selected, related);
        };
        // Reference documents are compared and saved by revision. Keep long
        // reference work outside the physical move lock so Undo can move again.
        const referenceLock = `meldex:cloud-move-reference:${recoveryLockScope}`;
        return globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(referenceLock, { mode: 'exclusive' }, runReferences)
          : runReferences();
      };
      if (pending?.intent?.reference_rewrite_pending === true) return scheduleReferenceRecovery();
      let hasDeferredReferenceWork = false;
      let finishReferencesOutsideMoveLock = null;
      const runRecovery = async () => {
      const selected = globalThis.navigator?.locks?.request
        ? await journal.find(provider, operationId, 'cloud-file-move') : pending;
      if (selected?.state === 'completed') return selected.result;
      if (selected?.intent?.reference_rewrite_pending === true) {
        hasDeferredReferenceWork = true;
        return null;
      }
      if (!['prepared', 'awaiting_proof'].includes(selected?.state)
          || !selected?.intent?.source || !selected.intent.destination || !selected.intent.provider_id) {
        throw Object.assign(new Error('移動の永続意図が不完全です'), { status: 409 });
      }
      const sourcePath = _normalizeFolderPath(selected.intent.source);
      const destPath = _normalizeFolderPath(selected.intent.destination);
      const kind = selected.intent.kind === 'directory' ? 'directory' : 'file';
      const payload = { path: sourcePath, destination: destPath, kind,
        provider_id: String(selected.intent.provider_id), provider_rev: String(selected.intent.provider_rev || ''), aftercare_completed: [] };
      const record = await journal.load(provider, operationId, 'cloud-file-move', payload);
      if (record?.state === 'completed') return record.result;
      if (!record?.intent) throw Object.assign(new Error('移動の復旧記録が見つかりません'), { status: 409 });
      const sourceNow = await statMovePath(provider, sourcePath);
      const destinationNow = await statMovePath(provider, destPath);
      const destinationId = String(destinationNow?.meta?.id || destinationNow?.meta?.provider_id || '');
      if (sourceNow || !destinationNow || destinationNow.kind !== kind || destinationId !== String(selected.intent.provider_id)) {
        throw Object.assign(new Error('移動済みファイルのprovider identityを確認できません'), { status: 409, meldexCode: 'move_identity_unproven' });
      }
      const mapping = { oldPath: sourcePath, newPath: destPath, isFolder: kind === 'directory' };
      if (typeof window.MeldexCloudPathAlias?.record !== 'function') {
        throw Object.assign(new Error('Cloud移動の旧パス互換台帳を利用できません'), { status: 503 });
      }
      await window.MeldexCloudPathAlias.record(provider, {
        oldPath: sourcePath, newPath: destPath, providerId: destinationId, isFolder: kind === 'directory',
      });
      let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      const fastAftercare = [
        { name: 'csv-sidecars', run: () => _relocateCsvSidecars(provider, sourcePath, destPath, kind === 'directory', false, { recovering: true }) },
        { name: 'stored-paths', run: () => (typeof _rewriteStoredPathsForProvider === 'function'
          ? _rewriteStoredPathsForProvider(provider, sourcePath, destPath, kind === 'directory')
          : Promise.resolve(_rewriteStoredPaths(sourcePath, destPath, kind === 'directory'))) },
        { name: 'path-mutation-hooks', run: async () => {
          const warnings = [];
          await _runPathMutationHooksSafe({ action: 'move', ...mapping, providerId: destinationId, operationId }, warnings);
          if (warnings.length) throw new Error('移動後の関連データを更新できませんでした');
        } },
      ];
      const allStepNames = [...fastAftercare.map(step => step.name), 'references'];
      const completed = new Set(record.intent.aftercare_completed || []);
      const previouslyCompleted = completed.size;
      const saveCheckpoint = async () => {
        if (completed.size <= previouslyCompleted) return;
        const intent = { ...record.intent, aftercare_required: allStepNames,
          aftercare_completed: [...completed] };
        delete intent.aftercare_in_progress;
        try { await journal.updateIntent(provider, operationId, 'cloud-file-move', payload, intent); }
        catch (checkpointError) { console.warn('[cloud-move-aftercare] checkpoint failed', checkpointError); }
      };
      try {
        for (const step of fastAftercare) {
          if (completed.has(step.name)) continue;
          await step.run();
          completed.add(step.name);
        }
      } catch (error) {
        await saveCheckpoint();
        throw error;
      }
      if (completed.has('references')) {
        return journal.complete(provider, operationId, 'cloud-file-move', payload, {
          ok: true, operation_id: operationId, new_path: destPath, provider_id: destinationId, relocate,
          recovered: true, aftercare_completed: [...completed],
        });
      }
      finishReferencesOutsideMoveLock = async () => {
        try {
          const destCheck = await statMovePath(provider, destPath);
          const destCheckId = String(destCheck?.meta?.id || destCheck?.meta?.provider_id || '');
          if (!destCheck || destCheckId !== destinationId) {
            throw Object.assign(new Error('参照更新中に移動先が変更されました'), { status: 409, meldexCode: 'move_reference_location_changed' });
          }
          relocate = await _relocateReferences(provider, sourcePath, destPath, kind === 'directory', { pathAliases: true });
          if (relocate.failed_count) throw Object.assign(new Error('移動後の参照更新が残っています'), { status: 409 });
          completed.add('references');
          return journal.complete(provider, operationId, 'cloud-file-move', payload, {
            ok: true, operation_id: operationId, new_path: destPath, provider_id: destinationId, relocate,
            recovered: true, aftercare_completed: [...completed],
          });
        } catch (refError) {
          await saveCheckpoint();
          throw refError;
        }
      };
      return null;
      };
      const lockName = `meldex:cloud-file-move:${recoveryLockScope || 'recovery'}`;
      const recovered = globalThis.navigator?.locks?.request
        ? await globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, runRecovery)
        : await runRecovery();
      if (hasDeferredReferenceWork) return scheduleReferenceRecovery();
      if (finishReferencesOutsideMoveLock) {
        const referenceLock = `meldex:cloud-move-reference:${recoveryLockScope || 'recovery'}`;
        return globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(referenceLock, { mode: 'exclusive' }, finishReferencesOutsideMoveLock)
          : finishReferencesOutsideMoveLock();
      }
      return recovered;
    }
    if (method === 'POST' && ['/outliner/move', '/outliner/move-batch'].includes(pathname)) {
      signal?.throwIfAborted();
      const provider = await _requirePwaProvider('readwrite');
      const destFolder = _normalizeFolderPath(body?.dest_folder || '');
      if (pathname === '/outliner/move') {
        // Protected production paths are rejected before the destination or
        // move journal is consulted (batch items keep per-item results below).
        const guardedPath = _normalizeFolderPath(body?.path || '');
        _rejectProductionStructureMutation(guardedPath, '移動');
        if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(guardedPath)) {
          throw new Error('制作管理の管理リストトピックの配置は変更できません');
        }
      }
      const rejectConflict = body?.conflict_policy === 'error';
      const isDropboxFastMove = Boolean(provider && typeof provider._dropboxLocation === 'function');
      if (isDropboxFastMove) {
        const FAST_DOC_RE = /\.(?:md|mel-[a-z0-9-]+|scriptnote\.json|scenario\.json)$/i;
        const FAST_CSV_RE = /\.csv$/i;
        const zeroRelocate = () => ({ rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false });
        const requestedOperationId = String(body?.operation_id || '').trim();
        if (requestedOperationId && !/^[a-f0-9]{32}$/.test(requestedOperationId)) {
          throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
        }
        const newFastOperationId = () => {
          if (requestedOperationId && pathname === '/outliner/move') return requestedOperationId;
          if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID().replaceAll('-', '');
          return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32);
        };
        const sourceChanged = '選択した項目が同じ場所の別の項目に置き換わりました。一覧を読み直してください';
        const requireExpectedSource = (expected, current) => {
          if (expected && expected !== current) {
            throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
          }
        };
        const dropboxCanonicalKey = (rawPath) => {
          try {
            const loc = provider._dropboxLocation(rawPath);
            return `${loc?.namespaceKind || 'home'}|${String(loc?.path || '').toLowerCase()}`;
          } catch (_) {
            return '';
          }
        };
        const findCachedDropboxMeta = (itemPath) => {
          if (!(provider._metaCache instanceof Map)) return undefined;
          if (provider._metaCache.has(itemPath)) return provider._metaCache.get(itemPath);
          const targetKey = dropboxCanonicalKey(itemPath);
          if (!targetKey) return undefined;
          for (const [k, v] of provider._metaCache.entries()) {
            if (dropboxCanonicalKey(k) === targetKey) return v;
          }
          return undefined;
        };
        const findCachedListRows = (folderPath) => {
          if (typeof provider._cachedListEntries === 'function') {
            try {
              const rows = provider._cachedListEntries(folderPath);
              if (Array.isArray(rows)) return rows;
            } catch (_) {}
          }
          if (provider._listCache instanceof Map) {
            if (provider._listCache.has(folderPath)) {
              const cached = provider._listCache.get(folderPath);
              const rows = Array.isArray(cached) ? cached : cached?.entries;
              if (Array.isArray(rows)) return rows;
            }
            const targetKey = dropboxCanonicalKey(folderPath);
            if (targetKey) {
              for (const [k, cached] of provider._listCache.entries()) {
                if (dropboxCanonicalKey(k) !== targetKey) continue;
                const rows = Array.isArray(cached) ? cached : cached?.entries;
                if (Array.isArray(rows)) return rows;
              }
            }
          }
          return null;
        };
        const cachedDropboxSource = (itemPath, expectedId) => {
          const meta = findCachedDropboxMeta(itemPath);
          if (!meta || !meta.id || (meta['.tag'] !== 'folder' && !meta.rev)) return undefined;
          if (expectedId && String(meta.id) !== expectedId) return undefined;
          return {
            kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
            path: itemPath,
            meta,
          };
        };
        const hasCachedDestConflict = (folderPath, childName) => {
          const needle = String(childName || '').toLowerCase();
          if (!needle) return false;
          if (typeof provider._hasListedChild === 'function') {
            try { if (provider._hasListedChild(folderPath, childName) === true) return true; } catch (_) {}
          }
          const rows = findCachedListRows(folderPath);
          return Array.isArray(rows) && rows.some(row => String(row?.name || '').toLowerCase() === needle);
        };
        const resolveFastDestinationFolder = async () => {
          if (!destFolder) return { kind: 'directory', path: '' };
          const cachedMeta = findCachedDropboxMeta(destFolder);
          if (cachedMeta?.['.tag'] === 'folder') {
            return { kind: 'directory', path: destFolder, meta: cachedMeta };
          }
          if (Array.isArray(findCachedListRows(destFolder))) {
            return { kind: 'directory', path: destFolder };
          }
          return typeof provider.statPathFresh === 'function'
            ? await statMovePath(provider, destFolder)
            : await _resolveEntryHandle(provider, destFolder);
        };
        const folderLinksTouchMovedPaths = (mappings) => {
          let raw = '';
          try { raw = String(globalThis.localStorage?.getItem?.('meldex-cloud-folder-links') || ''); } catch (_) { return false; }
          if (!raw || raw === '[]') return false;
          let parsed;
          try { parsed = JSON.parse(raw); } catch (_) { return false; }
          if (!Array.isArray(parsed) || !parsed.length) return false;
          const matches = (candidate, oldPath, isFolder) => {
            const norm = _normalizeFolderPath(candidate || '');
            if (!norm) return false;
            return norm === oldPath || (isFolder && norm.startsWith(oldPath + '/'));
          };
          return parsed.some(link => mappings.some(({ oldPath, isFolder }) =>
            matches(link?.path, oldPath, isFolder) || matches(link?.folder_path, oldPath, isFolder)));
        };
        const fastLockScope = String(provider.getVaultPath?.() || destFolder || 'dropbox');
        const fastMoveLockName = 'meldex:cloud-file-move:' + fastLockScope;
        const fastTailLockName = 'meldex:cloud-move-tail:' + fastLockScope;
        const withFastMoveLock = fn => globalThis.navigator?.locks?.request
          ? globalThis.navigator.locks.request(fastMoveLockName, { mode: 'exclusive' }, fn)
          : fn();
        const enqueueFastBackgroundTail = (job) => {
          const run = () => Promise.resolve().then(job).catch(err => {
            console.warn('[cloud-move] 移動後の付随メタデータ更新に失敗しました', err);
          });
          const task = globalThis.navigator?.locks?.request
            ? globalThis.navigator.locks.request(fastTailLockName, { mode: 'exclusive' }, run)
            : run();
          const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
          tracked.add(task);
          task.finally(() => tracked.delete(task));
        };
        const alias = window.MeldexCloudPathAlias;

        if (pathname === '/outliner/move') {
          return withFastMoveLock(async () => {
            signal?.throwIfAborted();
            const destEntry = await resolveFastDestinationFolder();
            if (!destEntry || destEntry.kind !== 'directory') {
              throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
            }
            const sourcePath = _normalizeFolderPath(body?.path || '');
            const expectedProviderId = String(body?.expected_provider_id || '').trim();
            let source = cachedDropboxSource(sourcePath, expectedProviderId);
            if (!source) {
              source = typeof provider.statPathFresh === 'function'
                ? await statMovePath(provider, sourcePath)
                : await _resolveEntryHandle(provider, sourcePath);
            }
            if (!source) throw new Error('見つかりません');
            const sourceProviderId = String(source?.meta?.id || source?.meta?.provider_id || '');
            const sourceProviderRev = String(source?.meta?.rev || source?.meta?.revision || '');
            requireExpectedSource(expectedProviderId, sourceProviderId);
            if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
              throw new Error('フォルダ自身の中には移動できません');
            }
            if (destFolder) {
              await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
            }
            if (destFolder === _dirname(sourcePath)) {
              if (expectedProviderId && !source?.meta?.id && typeof provider.statPathFresh === 'function') {
                const unchangedFresh = await statMovePath(provider, sourcePath);
                requireExpectedSource(expectedProviderId, String(unchangedFresh?.meta?.id || unchangedFresh?.meta?.provider_id || ''));
              }
              return {
                ok: true,
                unchanged: true,
                new_path: sourcePath,
                new_name: movedEntryName(sourcePath, source.kind),
                file_id: _fnvFileId(sourcePath),
                relocate: zeroRelocate(),
              };
            }
            const entryName = _basename(sourcePath);
            let destPath;
            if (rejectConflict) {
              if (hasCachedDestConflict(destFolder, entryName)) {
                throw Object.assign(new Error('path/conflict/file/'), { status: 409, httpStatus: 409 });
              }
              destPath = _joinPath(destFolder, entryName);
            } else {
              const cachedRows = findCachedListRows(destFolder);
              if (Array.isArray(cachedRows) && !cachedRows.some(r => String(r?.name || '').toLowerCase() === entryName.toLowerCase())) {
                destPath = _joinPath(destFolder, entryName);
              } else {
                destPath = (await _moveConflictName(provider, destFolder, entryName, source.kind === 'file')).path;
              }
            }
            signal?.throwIfAborted();
            const operationId = newFastOperationId();
            const receipt = await _moveEntry(provider, sourcePath, destPath, {
              returnReceipt: true,
              createParent: false,
              preparedSource: sourceProviderId ? { id: sourceProviderId, rev: sourceProviderRev, path: sourcePath } : null,
            });
            const effectiveDestPath = destPath;
            const providerId = String(receipt?.metadata?.id || sourceProviderId || '');
            const isFolder = source.kind === 'directory';
            const mapping = { oldPath: sourcePath, newPath: effectiveDestPath, isFolder };
            if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(providerId)) {
              provider._idPathIndex.set(providerId, effectiveDestPath);
            }
            alias?.rememberInMemory?.(provider, { ...mapping, providerId });
            const needsProviderFolderLinks = typeof _rewriteStoredPathsForProvider === 'function'
              && folderLinksTouchMovedPaths([mapping]);
            if (typeof _rewriteStoredPaths === 'function') {
              _rewriteStoredPaths(sourcePath, effectiveDestPath, isFolder);
            }
            const warnings = [];
            const pathEvent = {
              action: 'move', ...mapping, operationId,
              ...(providerId ? { providerId } : {}),
              deferAssetTracking: true,
            };
            await runPathHooksTogether(pathEvent, warnings);
            const isCsvFile = !isFolder && FAST_CSV_RE.test(sourcePath);
            const needsTail = isFolder || isCsvFile || needsProviderFolderLinks;
            if (needsTail) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                const tasks = [];
                if (isFolder || isCsvFile) {
                  tasks.push(_runPostMutationStep(tailWarnings, 'csv-sidecars', () =>
                    _relocateCsvSidecars(provider, sourcePath, effectiveDestPath, isFolder, false)));
                }
                if (needsProviderFolderLinks) {
                  tasks.push(_runPostMutationStep(tailWarnings, 'stored-paths', () =>
                    _rewriteStoredPathsForProvider(provider, sourcePath, effectiveDestPath, isFolder)));
                }
                await Promise.all(tasks);
              });
            }
            return {
              ok: true,
              new_path: effectiveDestPath,
              new_name: movedEntryName(effectiveDestPath, source.kind),
              file_id: _fnvFileId(effectiveDestPath),
              ...(providerId ? { provider_id: providerId } : {}),
              operation_id: operationId,
              ...(needsTail ? { aftercare_pending: ['background'] } : {}),
              relocate: zeroRelocate(),
              ..._resultWarnings(warnings),
            };
          });
        }

        // POST /outliner/move-batch (isDropboxFastMove === true)
        const items = body?.items;
        if (!Array.isArray(items) || !items.length || items.length > 100) {
          throw Object.assign(new Error('移動する項目は1〜100件まで指定できます'), { status: 400 });
        }
        return withFastMoveLock(async () => {
          signal?.throwIfAborted();
          const destEntry = await resolveFastDestinationFolder();
          if (!destEntry || destEntry.kind !== 'directory') {
            throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
          }
          const preStats = new Array(items.length);
          const missingByParent = new Map();
          for (let idx = 0; idx < items.length; idx += 1) {
            const rawPath = items[idx]?.path;
            if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
            const itemPath = _normalizeFolderPath(rawPath);
            if (!itemPath) continue;
            const expectedId = String(items[idx]?.expected_provider_id || '').trim();
            const hit = cachedDropboxSource(itemPath, expectedId);
            if (hit) {
              preStats[idx] = hit;
            } else {
              const parentDir = _dirname(itemPath);
              if (!missingByParent.has(parentDir)) missingByParent.set(parentDir, []);
              missingByParent.get(parentDir).push(idx);
            }
          }
          if (typeof provider.listEntries === 'function') {
            const bulkParents = [...missingByParent.entries()].filter(([, idxs]) => idxs.length >= 2);
            await Promise.all(bulkParents.map(async ([parentDir, idxs]) => {
              try {
                await provider.listEntries(parentDir);
                for (const idx of idxs) {
                  const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                  const expectedId = String(items[idx]?.expected_provider_id || '').trim();
                  const hit = cachedDropboxSource(itemPath, expectedId);
                  if (hit) preStats[idx] = hit;
                }
              } catch (_) {}
            }));
          }
          const remaining = [];
          for (let idx = 0; idx < items.length; idx += 1) {
            const rawPath = items[idx]?.path;
            const itemPath = typeof rawPath === 'string' && rawPath.trim() ? _normalizeFolderPath(rawPath) : '';
            if (itemPath && preStats[idx] === undefined) remaining.push(idx);
          }
          if (remaining.length) {
            let cursor = 0;
            const worker = async () => {
              while (cursor < remaining.length) {
                const idx = remaining[cursor++];
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                preStats[idx] = typeof provider.statPathFresh === 'function'
                  ? await statMovePath(provider, itemPath).then(v => v || null, () => null)
                  : await _resolveEntryHandle(provider, itemPath).then(v => v || null, () => null);
              }
            };
            await Promise.all(Array.from({ length: Math.min(4, remaining.length) }, worker));
          }
          let destTakenNames = null;
          if (!rejectConflict) {
            const cachedRows = findCachedListRows(destFolder);
            if (Array.isArray(cachedRows)) {
              destTakenNames = new Set(cachedRows.map(r => String(r?.name || '').toLowerCase()));
            } else if (typeof provider.listEntries === 'function') {
              destTakenNames = await provider.listEntries(destFolder).then(
                rows => new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase())),
                () => null,
              );
            }
          }
          const allocateFastConflictDest = async (entryName, isFile) => {
            if (!destTakenNames) return (await _moveConflictName(provider, destFolder, entryName, isFile)).path;
            const split = _splitNameAndExt(entryName);
            const baseName = isFile ? split.stem : entryName;
            const ext = isFile ? split.ext : '';
            let candidateName = isFile ? (baseName + ext) : baseName;
            if (!destTakenNames.has(candidateName.toLowerCase())) {
              destTakenNames.add(candidateName.toLowerCase());
              return _joinPath(destFolder, candidateName);
            }
            for (let counter = 1; counter < 10000; counter += 1) {
              candidateName = `${baseName}_${String(counter).padStart(4, '0')}${ext}`;
              if (!destTakenNames.has(candidateName.toLowerCase())) {
                destTakenNames.add(candidateName.toLowerCase());
                return _joinPath(destFolder, candidateName);
              }
            }
            candidateName = `${baseName}_${Date.now()}${ext}`;
            destTakenNames.add(candidateName.toLowerCase());
            return _joinPath(destFolder, candidateName);
          };

          let destinationKind;
          const readDestinationKind = typeof _databaseKind === 'function'
            ? () => destinationKind ??= _databaseKind(provider, destFolder)
            : undefined;
          const results = new Array(items.length);
          const validMoves = [];
          const claimedTargets = new Set();

          for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
            const item = items[itemIndex];
            const rawPath = item?.path;
            try {
              signal?.throwIfAborted();
              if (typeof rawPath !== 'string' || !rawPath.trim()) {
                throw Object.assign(new Error('移動元が指定されていません'), { status: 400 });
              }
              const explicitOperationId = String(item?.operation_id || '').trim();
              if (explicitOperationId && !/^[a-f0-9]{32}$/.test(explicitOperationId)) {
                throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
              }
              const sourcePath = _normalizeFolderPath(rawPath);
              _rejectProductionStructureMutation(sourcePath, '移動');
              if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(sourcePath)) {
                throw new Error('制作管理の管理リストトピックの配置は変更できません');
              }
              const source = preStats[itemIndex];
              if (!source) throw new Error('見つかりません');
              const sourceProviderId = String(source?.meta?.id || source?.meta?.provider_id || '');
              const sourceProviderRev = String(source?.meta?.rev || source?.meta?.revision || '');
              const expectedProviderId = String(item?.expected_provider_id || '').trim();
              requireExpectedSource(expectedProviderId, sourceProviderId);
              if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) {
                throw new Error('フォルダ自身の中には移動できません');
              }
              if (destFolder) {
                await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory', readDestinationKind);
              }
              if (destFolder === _dirname(sourcePath)) {
                results[itemIndex] = {
                  ok: true,
                  path: rawPath,
                  value: {
                    ok: true,
                    unchanged: true,
                    new_path: sourcePath,
                    new_name: movedEntryName(sourcePath, source.kind),
                    file_id: _fnvFileId(sourcePath),
                    relocate: zeroRelocate(),
                  },
                };
                continue;
              }
              const entryName = _basename(sourcePath);
              let destPath;
              if (rejectConflict) {
                const targetKey = _joinPath(destFolder, entryName).toLowerCase();
                if (hasCachedDestConflict(destFolder, entryName) || claimedTargets.has(targetKey)) {
                  throw Object.assign(new Error('path/conflict/file/'), { status: 409, httpStatus: 409 });
                }
                claimedTargets.add(targetKey);
                destPath = _joinPath(destFolder, entryName);
              } else {
                destPath = await allocateFastConflictDest(entryName, source.kind === 'file');
              }
              validMoves.push({
                itemIndex,
                rawPath,
                sourcePath,
                destPath,
                kind: source.kind,
                providerId: sourceProviderId,
                providerRev: sourceProviderRev,
                operationId: explicitOperationId || newFastOperationId(),
              });
            } catch (error) {
              const cancelled = error?.name === 'AbortError';
              results[itemIndex] = {
                ok: false,
                path: rawPath,
                status: cancelled ? 499 : Number(error?.status) || 500,
                detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
              };
            }
          }

          const committed = [];
          if (validMoves.length >= 2 && typeof provider.movePathsBatch === 'function') {
            const batchRows = await provider.movePathsBatch(validMoves.map(m => ({
              operationId: m.operationId,
              from_path: m.sourcePath,
              to_path: m.destPath,
              preparedSource: m.providerId ? { id: m.providerId, rev: m.providerRev, path: m.sourcePath } : null,
            })), {
              autorename: !rejectConflict,
              createParent: false,
              perEntryAccessErrors: true,
            });
            for (let idx = 0; idx < validMoves.length; idx += 1) {
              const m = validMoves[idx];
              const row = batchRows[idx];
              if (!row?.ok) {
                const err = row?.error || Object.assign(new Error('一括移動に失敗しました'), { status: row?.status || 500 });
                results[m.itemIndex] = {
                  ok: false,
                  path: m.rawPath,
                  status: Number(err?.status) || 500,
                  detail: err?.message || '移動できませんでした',
                };
                continue;
              }
              const effectiveDestPath = row.to_path ? _normalizeFolderPath(row.to_path) : m.destPath;
              const providerId = String(row.metadata?.id || m.providerId || '');
              committed.push({ ...m, effectiveDestPath, providerId });
            }
          } else {
            for (const m of validMoves) {
              try {
                signal?.throwIfAborted();
                const receipt = await _moveEntry(provider, m.sourcePath, m.destPath, {
                  returnReceipt: true,
                  createParent: false,
                  preparedSource: m.providerId ? { id: m.providerId, rev: m.providerRev, path: m.sourcePath } : null,
                });
                const providerId = String(receipt?.metadata?.id || m.providerId || '');
                committed.push({ ...m, effectiveDestPath: m.destPath, providerId });
              } catch (error) {
                const cancelled = error?.name === 'AbortError';
                results[m.itemIndex] = {
                  ok: false,
                  path: m.rawPath,
                  status: cancelled ? 499 : Number(error?.status) || 500,
                  detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
                };
              }
            }
          }

          if (committed.length) {
            const committedMappings = committed.map(m => ({
              oldPath: m.sourcePath,
              newPath: m.effectiveDestPath,
              isFolder: m.kind === 'directory',
            }));
            for (const m of committed) {
              if (provider._idPathIndex instanceof Map && /^id:[A-Za-z0-9_-]+$/.test(m.providerId)) {
                provider._idPathIndex.set(m.providerId, m.effectiveDestPath);
              }
            }
            alias?.rememberBatchInMemory?.(provider, committed.map(m => ({
              oldPath: m.sourcePath,
              newPath: m.effectiveDestPath,
              providerId: m.providerId,
              isFolder: m.kind === 'directory',
            })));
            const needsProviderFolderLinks = typeof _rewriteStoredPathsBatchForProvider === 'function'
              && folderLinksTouchMovedPaths(committedMappings);
            if (typeof _rewriteStoredPaths === 'function') {
              for (const mapping of committedMappings) {
                _rewriteStoredPaths(mapping.oldPath, mapping.newPath, mapping.isFolder);
              }
            }
            const csvOrFolderMoves = [];
            for (let idx = 0; idx < committed.length; idx += 1) {
              const m = committed[idx];
              const mapping = committedMappings[idx];
              const warnings = [];
              await runPathHooksTogether({
                action: 'move', ...mapping, operationId: m.operationId,
                ...(m.providerId ? { providerId: m.providerId } : {}),
                deferAssetTracking: true,
              }, warnings);
              const isCsvFile = !mapping.isFolder && FAST_CSV_RE.test(m.sourcePath);
              const itemNeedsTail = mapping.isFolder || isCsvFile || needsProviderFolderLinks;
              const value = {
                ok: true,
                new_path: m.effectiveDestPath,
                new_name: movedEntryName(m.effectiveDestPath, m.kind),
                file_id: _fnvFileId(m.effectiveDestPath),
                ...(m.providerId ? { provider_id: m.providerId } : {}),
                operation_id: m.operationId,
                ...(itemNeedsTail ? { aftercare_pending: ['background'] } : {}),
                relocate: zeroRelocate(),
                ..._resultWarnings(warnings),
              };
              if (mapping.isFolder || isCsvFile) {
                csvOrFolderMoves.push(mapping);
              }
              results[m.itemIndex] = { ok: true, path: m.rawPath, value };
            }
            if (csvOrFolderMoves.length || needsProviderFolderLinks) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                if (csvOrFolderMoves.length) {
                  await Promise.all(csvOrFolderMoves.map(mapping =>
                    _runPostMutationStep(tailWarnings, 'csv-sidecars', () =>
                      _relocateCsvSidecars(provider, mapping.oldPath, mapping.newPath, mapping.isFolder, false))));
                }
                if (needsProviderFolderLinks) {
                  await _runPostMutationStep(tailWarnings, 'stored-paths', () =>
                    _rewriteStoredPathsBatchForProvider(provider, committedMappings));
                }
              });
            }
          }
          const failed = results.filter(row => !row?.ok);
          return { ok: !failed.length, results, failed };
        });
      }
      const assetRecovery = window.MeldexDropboxAssetRecovery;
      const assetMoves = pathname === '/outliner/move-batch' && typeof assetRecovery?.handleMutations === 'function' ? [] : null;
      const moveJournal = window.MeldexCloudCopyOperationJournal;
      const moveLockScope = await moveJournal?.scope?.(provider, 'cloud-file-move') || '';
      const alias = window.MeldexCloudPathAlias;
      const referenceWorker = window.MeldexCloudMoveAftercare;
      const supportsDeferredReferences = typeof provider.resolveFileIdentity === 'function'
        && typeof provider.uploadBytesConditional === 'function' && referenceWorker?.enqueue;
      const supportsDeferredAlias = supportsDeferredReferences && typeof alias?.recordBatch === 'function'
        && typeof alias?.resolveTarget === 'function' && typeof alias?.scopeForMove === 'function';
      const supportsDeferredBatch = supportsDeferredAlias && moveJournal?.updateIntentsBatch
        && moveJournal?.listMoveReferenceBatch && moveJournal?.completeBatch;
      const requestedOperationId = String(body?.operation_id || '').trim();
      if (requestedOperationId && !/^[a-f0-9]{32}$/.test(requestedOperationId)) {
        throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
      }
      const newMoveOperationId = () => {
        if (requestedOperationId && pathname === '/outliner/move') return requestedOperationId;
        if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID().replaceAll('-', '');
        return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0').slice(0, 32);
      };
      const assertMoveReplay = (record, sourcePath) => {
        const previousPath = _normalizeFolderPath(record.intent?.source || '');
        const previousDestination = _normalizeFolderPath(record.intent?.destination || '');
        if (previousPath !== sourcePath || !previousDestination || _dirname(previousDestination) !== destFolder
            || (rejectConflict && _basename(previousDestination) !== _basename(sourcePath))) {
          throw Object.assign(new Error('同じ操作IDを異なる移動元や移動先に使用できません'), {
            status: 409, meldexCode: 'operation_id_conflict',
          });
        }
      };
      const flushAssetMoves = async () => {
        if (!assetMoves?.length) return;
        const batch = assetMoves.splice(0);
        const warnings = [];
        await _runPostMutationStep(warnings, 'path-mutation-hooks',
          () => assetRecovery.handleMutations(batch.map(row => row.event), provider));
        if (warnings.length) {
          for (const { value } of batch) value.warnings = [...(value.warnings || []), ...warnings];
        }
      };
      const listedDestination = await _resolveEntryHandle(provider, destFolder);
      const destEntry = listedDestination || await statMovePath(provider, destFolder);
      if (!destEntry || destEntry.kind !== 'directory') {
        throw Object.assign(new Error(`移動先フォルダが見つかりません: ${destFolder}`), { status: 404 });
      }
      const sourceChanged = '選択した項目が同じ場所の別の項目に置き換わりました。一覧を読み直してください';
      const requireExpectedSource = (expected, current) => {
        if (expected && expected !== current) {
          throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
        }
      };
      // After Dropbox confirms a journaled physical move, the response (the
      // screen and its Undo) does not wait for the related path updates. They
      // continue while this scope's move lock is held, so the next move (an
      // Undo or Redo) and the recovery worker start only after they finish.
      // The journal record written before the physical move lets the worker
      // finish them after a reload. Without Web Locks the order cannot be
      // guaranteed and the response keeps waiting as before.
      const earlyResponse = !!globalThis.navigator?.locks?.request && typeof referenceWorker?.enqueue === 'function'
        && typeof moveJournal?.prepare === 'function';
      const moveLockName = 'meldex:cloud-file-move:' + (moveLockScope || destFolder);
      const moveRefLockName = 'meldex:cloud-move-reference:' + (moveLockScope || destFolder);
      const runWithTail = work => new Promise((resolve, reject) => {
        const tails = [];
        tails.referenceTails = [];
        let answered = false;
        const body = async () => {
          try { resolve(await work(tails)); }
          catch (error) { reject(error); }
          finally { answered = true; }
          for (const tail of tails.splice(0)) {
            try { await tail(); }
            catch (error) {
              console.warn('[cloud-move] 移動後の関連データの更新を後で再試行します。', error);
              try { referenceWorker.enqueue(); } catch (_) { /* the worker also starts on reload */ }
            }
          }
        };
        const runRefTails = async () => {
          const refJobs = tails.referenceTails.splice(0);
          if (!refJobs.length) return;
          const execRefs = async () => {
            for (const refJob of refJobs) {
              try { await refJob(); }
              catch (error) {
                console.warn('[cloud-move] 移動後の参照更新を後で再試行します。', error);
                try { referenceWorker.enqueue(); } catch (_) {}
              }
            }
          };
          await globalThis.navigator.locks.request(moveRefLockName, { mode: 'exclusive' }, execRefs);
        };
        const running = globalThis.navigator.locks.request(moveLockName, { mode: 'exclusive' }, body)
          .then(runRefTails);
        const tracked = window.__MeldexCloudMoveTails || (window.__MeldexCloudMoveTails = new Set());
        tracked.add(running);
        running.catch(error => { if (!answered) reject(error); }).finally(() => tracked.delete(running));
      });
      const finishedTail = (value, warnings) => {
        if (value?.relocate?.rewritten_count > 0 && typeof window.handleRelocateResponse === 'function') {
          try { window.handleRelocateResponse(value); } catch (error) { console.warn('[cloud-move] 参照更新後の再読込に失敗しました', error); }
        }
        const remaining = [...(warnings || []), ...(value?.warnings || [])];
        if (remaining.length) {
          console.warn('[cloud-move] 移動後の関連データの更新が残っています。自動で再試行します。', remaining);
          try { referenceWorker.enqueue(); } catch (_) { /* reload resumes it */ }
        }
      };
      const moveOneUnlocked = async (path, mappings, versionMoves, operationIdOverride = '', batchJournalContext = null, expectedProviderIdOverride = '', tailSink = null) => {
        signal?.throwIfAborted();
        if (operationIdOverride && !/^[a-f0-9]{32}$/.test(String(operationIdOverride))) {
          throw Object.assign(new Error('移動操作IDが不正です'), { status: 400 });
        }
        const sourcePath = _normalizeFolderPath(path || '');
        const expectedProviderId = String(expectedProviderIdOverride || '').trim();
        _rejectProductionStructureMutation(sourcePath, '移動');
        if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(sourcePath)) {
          throw new Error('制作管理の管理リストトピックの配置は変更できません');
        }
        let recoveredIntent = null;
        let completedRetry = null;
        const retryOperationId = String(operationIdOverride || requestedOperationId || '');
        if (retryOperationId && batchJournalContext) {
          const prepared = batchJournalContext.prepared.get(retryOperationId);
          const completed = batchJournalContext.completed.get(retryOperationId);
          recoveredIntent = prepared?.intent || null;
          completedRetry = completed || null;
        } else if (retryOperationId && moveJournal?.find) {
          const previous = await moveJournal.find(provider, retryOperationId, 'cloud-file-move');
          if (previous) {
            assertMoveReplay(previous, sourcePath);
            if (previous.state === 'completed') completedRetry = previous.result;
            else if (previous.state === 'prepared' || previous.state === 'awaiting_proof') recoveredIntent = previous.intent;
            else throw Object.assign(new Error('この移動操作は終了しています'), { status: 409 });
          }
        }
        if (completedRetry) {
          requireExpectedSource(expectedProviderId, String(completedRetry.provider_id || ''));
          return completedRetry;
        }
        // A batch stats every new item once during its preflight; reuse that
        // fresh stat instead of reading the same metadata twice more.
        const preflightStat = batchJournalContext?.freshStats?.has(retryOperationId)
          ? batchJournalContext.freshStats.get(retryOperationId) : undefined;
        let source = preflightStat !== undefined ? preflightStat
          : recoveredIntent && typeof provider.statPathFresh === 'function'
            ? await statMovePath(provider, sourcePath)
            : await _resolveEntryHandle(provider, sourcePath) || await statMovePath(provider, sourcePath);
        const sourceMissing = !source;
        if (sourceMissing && recoveredIntent?.source === sourcePath && recoveredIntent?.destination) {
          source = { kind: recoveredIntent.kind === 'directory' ? 'directory' : 'file', path: sourcePath };
        }
        if (!source) throw new Error('見つかりません');
        if (source.kind === 'directory' && (destFolder === sourcePath || destFolder.startsWith(sourcePath + '/'))) throw new Error('フォルダ自身の中には移動できません');
        if (!batchJournalContext?.batchReceipts?.get(retryOperationId)?.ok) {
          await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
        }
        if (destFolder === _dirname(sourcePath)) {
          if (expectedProviderId) {
            const unchangedFresh = await statMovePath(provider, sourcePath);
            requireExpectedSource(expectedProviderId, String(unchangedFresh?.meta?.id || unchangedFresh?.meta?.provider_id || ''));
          }
          return {
            ok: true,
            unchanged: true,
            new_path: sourcePath,
            new_name: source.kind === 'file' ? _splitNameAndExt(_basename(sourcePath)).stem : _basename(sourcePath),
            file_id: _fnvFileId(sourcePath),
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          };
        }
        if (source.kind === 'directory') await flushAssetMoves();
        const entryName = _basename(sourcePath);
        // Dropbox's move_v2 with autorename:false performs the conflict check
        // at commit. A separate existence probe cannot eliminate a race.
        let physicalAlreadyApplied = false;
        const batchEntry = batchJournalContext?.entries?.find(entry => entry.operationId === retryOperationId);
        const destPath = batchEntry?.payload?.destination
          || (recoveredIntent?.source === sourcePath && recoveredIntent?.destination
          ? _normalizeFolderPath(recoveredIntent.destination)
          : (rejectConflict ? _joinPath(destFolder, entryName)
            : (await _moveConflictName(provider, destFolder, entryName, source.kind === 'file')).path));
        if (recoveredIntent?.source === sourcePath && recoveredIntent?.destination && sourceMissing) {
          const destinationNow = await statMovePath(provider, destPath);
          const destinationId = String(destinationNow?.meta?.id || destinationNow?.meta?.provider_id || '');
          if (!destinationNow || destinationNow.kind !== source.kind || destinationId !== String(recoveredIntent.provider_id || '')) {
            throw Object.assign(new Error('再送された移動のprovider identityを確認できません'), { status: 409, meldexCode: 'move_identity_unproven' });
          }
          physicalAlreadyApplied = true;
