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
        }
        if (recoveredIntent?.reference_rewrite_pending === true) {
          requireExpectedSource(expectedProviderId, recoveredIntent.provider_id);
          if (!physicalAlreadyApplied) {
            throw Object.assign(new Error('再送した移動の後にファイルが別の場所へ変更されました'), {
              status: 409, meldexCode: 'move_reference_location_changed',
            });
          }
          window.MeldexCloudMoveAftercare?.enqueue?.();
          return { ok: true, new_path: destPath, new_name: movedEntryName(destPath, source.kind),
            file_id: _fnvFileId(destPath), provider_id: recoveredIntent.provider_id,
            operation_id: retryOperationId, aftercare_pending: pendingMoveFollowUp(recoveredIntent) };
        }
        signal?.throwIfAborted();
        const operationId = operationIdOverride || newMoveOperationId();
        // Pre-move and post-move journal writes share one CAS base, so the
        // durable marker after the physical move is a single conditional write.
        const journalWriteSession = {};
        // The journal read and the alias scope are independent of the source
        // stat; start them together instead of one round trip after another.
        const journalPrefetch = !batchJournalContext && !recoveredIntent && typeof moveJournal?.prefetch === 'function'
          ? Promise.resolve().then(() => moveJournal.prefetch(provider, 'cloud-file-move', journalWriteSession)).catch(() => null)
          : null;
        const aliasScopeRead = !mappings && canDeferMoveReferences(sourcePath, source.kind) && !recoveredIntent
          && window.MeldexCloudPathAlias?.scopeForMove
          ? Promise.resolve().then(() => window.MeldexCloudPathAlias.scopeForMove(provider, sourcePath, destPath)).catch(() => '')
          : null;
        const sourceFresh = physicalAlreadyApplied ? null
          : preflightStat !== undefined ? preflightStat : await statMovePath(provider, sourcePath);
        const sourceProviderId = String(sourceFresh?.meta?.id || sourceFresh?.meta?.provider_id || recoveredIntent?.provider_id || '');
        const sourceProviderRev = String(sourceFresh?.meta?.rev || sourceFresh?.meta?.revision || recoveredIntent?.provider_rev || '');
        const preparedSource = batchEntry?.payload || recoveredIntent;
        requireExpectedSource(expectedProviderId, sourceProviderId);
        if (!physicalAlreadyApplied && sourceFresh && sourceFresh.kind !== source.kind) {
          throw Object.assign(new Error(sourceChanged), { status: 409, meldexCode: 'move_expected_provider_mismatch' });
        }
        if (preparedSource && !physicalAlreadyApplied
            && (!sourceFresh || sourceFresh.kind !== preparedSource.kind
              || sourceProviderId !== preparedSource.provider_id || sourceProviderRev !== preparedSource.provider_rev)) {
          throw Object.assign(new Error('移動を準備した後に移動元の実体または版が変わりました'), {
            status: 409, meldexCode: 'move_identity_unproven',
          });
        }
        const canRecordMove = !!moveJournal?.prepare && !!sourceProviderId;
        const journalPayload = { path: sourcePath, destination: destPath, kind: source.kind,
          provider_id: sourceProviderId, provider_rev: sourceProviderRev, aftercare_completed: [] };
        let journalRecord = null;
        if (canRecordMove) {
          const preparedBatchRecord = batchJournalContext?.prepared?.get(operationId);
          const aliasScope = aliasScopeRead ? await aliasScopeRead : '';
          await journalPrefetch;
          journalRecord = preparedBatchRecord || (recoveredIntent
            ? await moveJournal.load(provider, operationId, 'cloud-file-move', journalPayload)
            : await moveJournal.prepare(provider, operationId, 'cloud-file-move', journalPayload, {
              source: sourcePath, destination: destPath, kind: source.kind, provider_id: sourceProviderId,
              provider_rev: sourceProviderRev, aftercare_completed: [],
              ...(aliasScope ? { alias_scope: aliasScope } : {}),
            }, null, journalWriteSession));
        }
        // Known before the physical move: whether every non-protection path
        // update for this item can wait for the durable recovery queue.
        let deferAftercare = !mappings && source.kind === 'file' && !recoveredIntent && !!journalRecord?.intent?.alias_scope
          && (/\.(?:md|txt)$/i.test(sourcePath) || (!!tailSink && DEFERRED_REFERENCE_FILE.test(sourcePath)))
          && supportsDeferredAlias && typeof moveJournal?.updateIntent === 'function';
        const answersEarly = !!tailSink && !!journalRecord;
        signal?.throwIfAborted();
        let effectiveDestPath = destPath;
        let receipt;
        const markDefinitiveMoveFailure = async moveError => {
          const code = Number(moveError?.status || moveError?.httpStatus);
          if (!journalRecord || recoveredIntent || typeof moveJournal?.fail !== 'function') return;
          if (!Number.isFinite(code) || code < 400 || code >= 500 || [408, 429, 499].includes(code)) return;
          await moveJournal.fail(provider, operationId, 'cloud-file-move', journalPayload, moveError?.message || 'move-rejected').catch(() => {});
        };
        const preBatchReceipt = batchJournalContext?.batchReceipts?.get(operationId);
        if (preBatchReceipt !== undefined) {
          batchJournalContext.batchReceipts.delete(operationId);
          if (!preBatchReceipt.ok) {
            const batchErr = preBatchReceipt.error || Object.assign(new Error('一括移動に失敗しました'), { status: preBatchReceipt.status || 500 });
            await markDefinitiveMoveFailure(batchErr);
            throw batchErr;
          }
          if (preBatchReceipt.to_path && preBatchReceipt.to_path !== effectiveDestPath) {
            effectiveDestPath = _normalizeFolderPath(preBatchReceipt.to_path);
            journalPayload.destination = effectiveDestPath;
            if (journalRecord?.intent) journalRecord.intent.destination = effectiveDestPath;
          }
          receipt = { metadata: preBatchReceipt.metadata || null };
        } else if (physicalAlreadyApplied) {
          receipt = { metadata: { id: String(recoveredIntent.provider_id || '') } };
        } else {
          try {
            receipt = await _moveEntry(provider, sourcePath, destPath, {
              returnReceipt: true, createParent: false,
              preparedSource: sourceProviderId ? { id: sourceProviderId, rev: sourceProviderRev, path: sourcePath } : null,
            });
          } catch (moveError) {
            // Dropbox may have committed before the transport failed. One
            // read-back can safely adopt that result; all other failures are
            // rethrown without speculative retries.
            if (!canRecordMove || typeof provider.statPathFresh !== 'function') throw moveError;
            const sourceAfterError = await statMovePath(provider, sourcePath);
            const destinationAfterError = await statMovePath(provider, destPath);
            const destinationIdAfterError = String(destinationAfterError?.meta?.id || destinationAfterError?.meta?.provider_id || '');
            if (sourceAfterError || !destinationAfterError || destinationIdAfterError !== sourceProviderId) {
              if (sourceAfterError && String(sourceAfterError?.meta?.id || sourceAfterError?.meta?.provider_id || '') === sourceProviderId) {
                await markDefinitiveMoveFailure(moveError);
              }
              throw moveError;
            }
            physicalAlreadyApplied = true;
            receipt = { metadata: { id: destinationIdAfterError } };
          }
        }
        const providerId = String(receipt?.metadata?.id || '');
        const identityMatches = !!sourceProviderId && !!providerId && providerId === sourceProviderId;
        const mapping = { oldPath: sourcePath, newPath: effectiveDestPath, isFolder: source.kind === 'directory' };
        const warnings = [];
        if (journalRecord && !identityMatches) {
          throw Object.assign(new Error('移動後のCloud provider identityを確認できません'), {
            status: 409, meldexCode: 'move_identity_unproven',
          });
        }
        const pathEvent = { action: 'move', ...mapping, operationId, ...(providerId ? { providerId } : {}) };
        const finishMove = async () => {
        if (deferAftercare && identityMatches) {
          const intent = { ...journalRecord.intent, destination: effectiveDestPath, reference_rewrite_pending: true,
            alias_publication_pending: true, aftercare_deferred: true };
          // Edit/file lock records move with the file before the response.
          // Tags, history, links, annotations and references are replayed by
          // the recovery worker against the provider identity's location.
          const [marker] = await Promise.allSettled([
            moveJournal.updateIntent(provider, operationId, 'cloud-file-move', journalPayload, intent, journalWriteSession),
            runPathHooksTogether({ ...pathEvent, deferAssetTracking: true }, warnings),
          ]);
          if (marker.status === 'fulfilled') {
            try { referenceWorker.enqueue(); }
            catch (error) { console.warn('[cloud-move] 起動時に移動の後処理を再開します。', error); }
            return {
              ok: true, new_path: effectiveDestPath, new_name: _splitNameAndExt(_basename(effectiveDestPath)).stem,
              file_id: _fnvFileId(effectiveDestPath), provider_id: providerId, operation_id: operationId,
              aftercare_pending: ['path-alias', 'references'],
              relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
              ..._resultWarnings(warnings),
            };
          }
          console.warn('[cloud-move] 後処理を予約できないため、移動の応答前に更新します。', marker.reason);
          // The annotation update reads its own plan when none was prepared.
          deferAftercare = false;
        }
        const canDeferReferences = !mappings && identityMatches && journalRecord?.intent?.alias_scope
          && canDeferMoveReferences(sourcePath, source.kind) && supportsDeferredReferences && moveJournal?.updateIntent
          && (source.kind !== 'directory' || await folderAllowsDeferredReferences(provider, effectiveDestPath));
        // A folder alias is one ledger row and is published before success;
        // the pre-move journal only resolves exact file paths.
        const deferAliasPublication = canDeferReferences && source.kind === 'file' && typeof alias?.recordBatch === 'function'
          && typeof alias?.resolveTarget === 'function';
        const publishAlias = () => _runPostMutationStep(warnings, 'path-alias', async () => {
          if (typeof alias?.record !== 'function') throw new Error('Cloud移動の旧パス互換台帳を利用できません');
          await alias.record(provider, { ...mapping, providerId: providerId || sourceProviderId });
        });
        // The pre-move journal already gives current clients an identity-bound
        // old path. Materialize the separate compatibility record later.
        if (!mappings && !deferAliasPublication) await publishAlias();
        await _runPostMutationStep(warnings, 'csv-sidecars', () => (
          _relocateCsvSidecars(provider, sourcePath, effectiveDestPath, source.kind === 'directory', false, { recovering: physicalAlreadyApplied && identityMatches })
        ));
        if (!mappings && window.MeldexRuntimeAdapter?.isBrowserMode?.()) {
          await _runPostMutationStep(warnings, 'version-history', () => (
            _relocateVersionHistory(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { providerId })
          ));
        }
        if (!mappings || typeof _rewriteStoredPathsBatchForProvider !== 'function') {
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, sourcePath, effectiveDestPath, source.kind === 'directory')
              : Promise.resolve(_rewriteStoredPaths(sourcePath, effectiveDestPath, source.kind === 'directory'))
          ));
        }
        const deferAssetTracking = !!assetMoves && !mapping.isFolder && /^id:[A-Za-z0-9_-]+$/.test(providerId);
        // A folder or an unverified move keeps its ordering against file moves
        // whose tag updates are still waiting for the shared write.
        if (!deferAssetTracking) await flushAssetMoves();
        await _runPathMutationHooksSafe(deferAssetTracking ? { ...pathEvent, deferAssetTracking } : pathEvent, warnings);
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        let pendingFollowUp = null;
        if (canDeferReferences && !warnings.length) {
          try {
            const intent = {
              ...journalRecord.intent, destination: effectiveDestPath, reference_rewrite_pending: true,
              ...(deferAliasPublication ? { alias_publication_pending: true } : {}),
            };
            await moveJournal.updateIntent(provider, operationId, 'cloud-file-move', journalPayload, intent);
            pendingFollowUp = pendingMoveFollowUp(intent);
            referenceWorker.enqueue();
          } catch (error) {
            console.warn('[cloud-move] 参照更新の予約を保存できません。移動の応答前に更新します。', error);
          }
        }
        if (deferAliasPublication && !pendingFollowUp) await publishAlias();
        const deferReferenceToRefLock = !mappings && !pendingFollowUp && Array.isArray(tailSink?.referenceTails);
        if (mappings) mappings.push(mapping);
        else if (!pendingFollowUp && !deferReferenceToRefLock) {
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = await _relocateReferences(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { pathAliases: true });
          });
        }
        const value = {
          ok: true,
          new_path: effectiveDestPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(_basename(effectiveDestPath)).stem : _basename(effectiveDestPath),
          file_id: _fnvFileId(effectiveDestPath),
          ...(providerId ? { provider_id: providerId } : {}),
          ...(journalRecord ? { operation_id: operationId } : {}),
          ...(pendingFollowUp ? { aftercare_pending: pendingFollowUp } : {}),
          relocate,
          ..._resultWarnings(warnings),
        };
        if (deferAssetTracking) assetMoves.push({ event: pathEvent, value });
        if (deferReferenceToRefLock) {
          tailSink.referenceTails.push(async () => {
            const refWarnings = [];
            await _runPostMutationStep(refWarnings, 'references', async () => {
              const refRelocate = await _relocateReferences(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { pathAliases: true });
              value.relocate = refRelocate;
            });
            if (journalRecord && identityMatches && !warnings.length && !refWarnings.length && !value.relocate?.failed_count && moveJournal?.complete) {
              await _runPostMutationStep(refWarnings, 'move-journal-complete', () => moveJournal.complete(
                provider, operationId, 'cloud-file-move', journalPayload, value,
              ));
            }
            if (refWarnings.length) Object.assign(value, _resultWarnings([...warnings, ...refWarnings]));
            finishedTail(value, [...warnings, ...refWarnings]);
          });
        } else if (!mappings && !pendingFollowUp && journalRecord && identityMatches && !warnings.length && !relocate.failed_count && moveJournal?.complete) {
          await _runPostMutationStep(warnings, 'move-journal-complete', () => moveJournal.complete(
            provider, operationId, 'cloud-file-move', journalPayload, value,
          ));
          Object.assign(value, _resultWarnings(warnings));
        }
        versionMoves?.push({ mapping, warnings, value, journalRecord, operationId, journalPayload });
        return value;
        };
        if (answersEarly && identityMatches) {
          // Readers of history and of old folder paths see this move as
          // pending until its records are relocated.
          moveJournal.notePendingMove?.(operationId, moveLockScope, journalRecord.intent);
          tailSink.push(async () => {
            const committed = await finishMove();
            if (!tailSink.referenceTails?.length) finishedTail(committed, []);
          });
          return {
            ok: true, new_path: effectiveDestPath, new_name: movedEntryName(effectiveDestPath, source.kind),
            file_id: _fnvFileId(effectiveDestPath), provider_id: providerId, operation_id: operationId,
            aftercare_pending: ['background'],
            relocate: { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false },
          };
        }
        return finishMove();
      };
      const moveOne = async (path, mappings, versionMoves, operationIdOverride = '', batchJournalContext = null, expectedProviderIdOverride = '') => {
        const lockName = `meldex:cloud-file-move:${moveLockScope || destFolder}`;
        const run = () => moveOneUnlocked(path, mappings, versionMoves, operationIdOverride, batchJournalContext, expectedProviderIdOverride);
        if (!globalThis.navigator?.locks?.request) return run();
        return globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, run);
      };
      if (pathname === '/outliner/move') {
        return earlyResponse
          ? runWithTail(tails => moveOneUnlocked(body?.path, null, null, '', null, body?.expected_provider_id, tails))
          : moveOne(body?.path, null, null, '', null, body?.expected_provider_id);
      }
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('移動する項目は1〜100件まで指定できます'), { status: 400 });
      }
      // Folders cannot be recognized from the path, so every well-formed batch
      // is staged; the final checkpoint decides whether references defer.
      const stageBatchTogether = supportsDeferredBatch && items.every(item => typeof item?.path === 'string' && item.path.trim());
      const runBatch = async (tails = null) => {
        const results = [];
        const mappings = [];
        const versionMoves = [];
        const batchResult = () => {
          const failed = results.filter(row => !row.ok);
          return { ok: !failed.length, results, failed };
        };
        let batchJournalContext = null;
        const preflightFailures = new Map();
        const cachedStatForMoveItem = (itemPath, expectedId) => {
          if (!(provider._metaCache instanceof Map)) return undefined;
          let meta = provider._metaCache.get(itemPath);
          if (meta === undefined && typeof provider._dropboxLocation === 'function') {
            try {
              const targetLoc = provider._dropboxLocation(itemPath);
              const targetKey = `${targetLoc?.namespaceKind || 'home'}|${String(targetLoc?.path || '').toLowerCase()}`;
              for (const [k, v] of provider._metaCache.entries()) {
                const loc = provider._dropboxLocation(k);
                if (`${loc?.namespaceKind || 'home'}|${String(loc?.path || '').toLowerCase()}` === targetKey) {
                  meta = v;
                  break;
                }
              }
            } catch (_) {}
          }
          if (!meta || !meta.id || (meta['.tag'] !== 'folder' && !meta.rev)) return undefined;
          if (expectedId && String(meta.id) !== expectedId) return undefined;
          return {
            kind: meta['.tag'] === 'folder' ? 'directory' : 'file',
            path: itemPath,
            meta,
          };
        };
        if (moveJournal?.prepareBatch && moveJournal?.snapshot) {
          try {
            // One CAS session: the snapshot read is the base of prepareBatch.
            const batchWriteSession = { prepareMoveJournal: stageBatchTogether };
            const statAll = (async () => {
              const stats = new Array(items.length);
              const missingByParent = new Map();
              for (let idx = 0; idx < items.length; idx += 1) {
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                if (!itemPath) continue;
                const expectedId = String(items[idx]?.expected_provider_id || '').trim();
                const hit = cachedStatForMoveItem(itemPath, expectedId);
                if (hit) {
                  stats[idx] = hit;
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
                      const hit = cachedStatForMoveItem(itemPath, expectedId);
                      if (hit) stats[idx] = hit;
                    }
                  } catch (_) {}
                }));
              }
              const remaining = [];
              for (let idx = 0; idx < items.length; idx += 1) {
                const itemPath = _normalizeFolderPath(items[idx]?.path || '');
                if (itemPath && stats[idx] === undefined) remaining.push(idx);
              }
              let next = 0;
              const worker = async () => {
                while (next < remaining.length) {
                  const index = remaining[next++];
                  const itemPath = _normalizeFolderPath(items[index]?.path || '');
                  stats[index] = await statMovePath(provider, itemPath).then(value => value || null, () => undefined);
                }
              };
              await Promise.all(Array.from({ length: Math.min(6, remaining.length) }, worker));
              return stats;
            })();
            const destNamesPromise = !rejectConflict && typeof provider.listEntries === 'function'
              ? provider.listEntries(destFolder).then(
                rows => new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase())),
                () => null,
              )
              : Promise.resolve(null);
            // Validate the target during journal staging. Every non-entry in
            // this batch has the same destination and uses the same type read.
            let destinationKind;
            const readDestinationKind = typeof _databaseKind === 'function'
              ? () => destinationKind ??= _databaseKind(provider, destFolder) : undefined;
            const destinationChecks = statAll.then(stats => Promise.all(stats.map((stat, index) => {
              if (!stat) return false;
              return _rejectNonEntryIntoSheet(provider, destFolder, _normalizeFolderPath(items[index].path),
                stat.kind === 'directory', readDestinationKind).then(() => true, () => false);
            })), () => []);
            const [snapshot, preStats, destTakenNames] = await Promise.all([
              moveJournal.snapshot(provider, 'cloud-file-move', 512, batchWriteSession), statAll, destNamesPromise,
            ]);
            const allocateBatchConflictDest = async (entryName, isFile) => {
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
            const previousById = new Map([...snapshot.prepared, ...snapshot.completed].map(row => [row.operation_id, row]));
            const entries = [];
            const itemOperationIds = [];
            const freshStats = new Map();
            for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
              const item = items[itemIndex];
              const sourcePath = _normalizeFolderPath(item?.path || '');
              if (!sourcePath) throw new Error('移動元が指定されていません');
              const explicitOperationId = String(item?.operation_id || '');
              const previous = previousById.get(explicitOperationId);
              if (previous) assertMoveReplay(previous, sourcePath);
              const operationId = explicitOperationId || newMoveOperationId();
              if (!/^[a-f0-9]{32}$/.test(operationId)) throw new Error('移動操作IDが不正です');
              itemOperationIds[itemIndex] = operationId;
              const fresh = previous ? null : preStats[itemIndex] !== undefined ? preStats[itemIndex]
                : await statMovePath(provider, sourcePath);
              if (!previous) freshStats.set(operationId, fresh);
              const source = previous ? null : fresh || await _resolveEntryHandle(provider, sourcePath);
              const kind = previous?.intent?.kind || source?.kind;
              if (!kind) throw new Error('一括記録を作成する移動ではありません');
              if (destFolder === _dirname(sourcePath)) continue;
              const destination = previous?.intent?.destination
                || (rejectConflict ? _joinPath(destFolder, _basename(sourcePath))
                  : await allocateBatchConflictDest(_basename(sourcePath), kind === 'file'));
              const providerId = String(fresh?.meta?.id || fresh?.meta?.provider_id || previous?.intent?.provider_id || '');
              const providerRev = String(fresh?.meta?.rev || fresh?.meta?.revision || previous?.intent?.provider_rev || '');
              if (!providerId) throw new Error('移動元のprovider identityを確認できません');
              const expectedProviderId = String(item?.expected_provider_id || '').trim();
              if (expectedProviderId && providerId !== expectedProviderId) {
                preflightFailures.set(itemIndex, { status: 409, detail: sourceChanged });
                continue;
              }
              const payload = { path: sourcePath, destination, kind, provider_id: providerId, provider_rev: providerRev, aftercare_completed: [] };
              const aliasScope = previous?.intent?.alias_scope || (!previous && stageBatchTogether && canDeferMoveReferences(sourcePath, kind)
                ? await alias.scopeForMove(provider, sourcePath, destination).catch(() => '') : '');
              entries.push({ operationId, payload, itemIndex, intent: {
                source: sourcePath, destination, kind, provider_id: providerId, provider_rev: providerRev,
                aftercare_completed: [], ...(aliasScope ? { alias_scope: aliasScope } : {}),
              } });
            }
            const preparedResult = entries.length
              ? await moveJournal.prepareBatch(provider, 'cloud-file-move', entries, batchWriteSession)
              : { prepared: new Map(), completed: new Map() };
            batchJournalContext = {
              entries, itemOperationIds, prepared: preparedResult.prepared, completed: preparedResult.completed,
              freshStats, batchReceipts: new Map(),
            };
            if (typeof provider.movePathsBatch === 'function' && entries.length >= 2) {
              const allowedInDestination = await destinationChecks;
              const batchMoveCalls = [];
              for (const entry of entries) {
                if (preparedResult.completed.has(entry.operationId)) continue;
                const { path: srcPath, destination: dstPath, kind: entryKind, provider_id: pid, provider_rev: prev } = entry.payload;
                const fStat = freshStats.get(entry.operationId);
                if (!fStat && !freshStats.has(entry.operationId)) continue;
                if (!fStat) continue;
                let eligible = allowedInDestination[entry.itemIndex] === true;
                try {
                  _rejectProductionStructureMutation(srcPath, '移動');
                  if (window.MeldexProductionSchemaMigration?.isManagedEntryPath?.(srcPath)) eligible = false;
                  if (entryKind === 'directory' && (destFolder === srcPath || destFolder.startsWith(srcPath + '/'))) eligible = false;
                } catch (_) {
                  eligible = false;
                }
                if (!eligible) continue;
                batchMoveCalls.push({
                  operationId: entry.operationId,
                  from_path: srcPath,
                  to_path: dstPath,
                  preparedSource: pid ? { id: pid, rev: prev, path: srcPath } : null,
                });
              }
              if (batchMoveCalls.length >= 2) {
                const batchRows = await provider.movePathsBatch(batchMoveCalls, {
                  autorename: !rejectConflict,
                  createParent: false,
                  perEntryAccessErrors: true,
                });
                for (let idx = 0; idx < batchMoveCalls.length; idx += 1) {
                  batchJournalContext.batchReceipts.set(batchMoveCalls[idx].operationId, batchRows[idx]);
                }
              }
            }
          } catch (error) {
            // Preflight is an optimization. A failed preflight leaves the
            // existing per-item journal path as the safe fallback.
            batchJournalContext = null;
          }
        }
        for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
          const item = items[itemIndex];
          const path = item?.path;
          try {
            if (typeof path !== 'string' || !path.trim()) {
              throw Object.assign(new Error('移動元が指定されていません'), { status: 400 });
            }
            const preflightFailure = preflightFailures.get(itemIndex);
            if (preflightFailure) {
              results.push({ ok: false, path, status: preflightFailure.status, detail: preflightFailure.detail });
              continue;
            }
            const executeItem = stageBatchTogether ? moveOneUnlocked : moveOne;
            const value = await executeItem(path, mappings, versionMoves,
              item?.operation_id || batchJournalContext?.itemOperationIds?.[itemIndex], batchJournalContext, item?.expected_provider_id,
              stageBatchTogether && batchJournalContext ? tails : null);
            results.push({ ok: true, path, value });
          } catch (error) {
            const cancelled = error?.name === 'AbortError';
            results.push({
              ok: false, path, status: cancelled ? 499 : Number(error?.status) || 500,
              detail: cancelled ? '時間内に移動を開始できませんでした' : error?.message || '移動できませんでした',
            });
          }
        }
        const finishBatch = async () => {
        if (mappings.length) {
          let batchAftercareFailed = false;
          await flushAssetMoves();
          if (window.MeldexRuntimeAdapter?.isBrowserMode?.()) {
            await _relocateMovedVersionHistory(provider, versionMoves);
          }
          for (const { value, warnings } of versionMoves) {
            if (warnings.length) {
              value.warnings = [...(value.warnings || []), ...new Set(warnings)];
            }
          }
          if (typeof _rewriteStoredPathsBatchForProvider === 'function') {
            const warnings = [];
            await _runPostMutationStep(warnings, 'stored-paths', () => _rewriteStoredPathsBatchForProvider(provider, mappings));
            batchAftercareFailed ||= warnings.length > 0;
            if (warnings.length) {
              for (const row of results) {
                if (row.ok && !row.value.unchanged) row.value.warnings = [...(row.value.warnings || []), ...warnings];
              }
            }
          }
          if (batchJournalContext && stageBatchTogether && !batchAftercareFailed
              && versionMoves.every(row => !row.value.warnings?.length && row.journalRecord?.state === 'prepared'
                && row.journalRecord.intent?.alias_scope
                && canDeferMoveReferences(row.mapping.oldPath, row.mapping.isFolder ? 'directory' : 'file'))
              && await (async () => {
                for (const row of versionMoves) {
                  if (row.mapping.isFolder && !await folderAllowsDeferredReferences(provider, row.mapping.newPath)) return false;
                }
                return true;
              })()) {
            const group = newMoveOperationId();
            const entries = versionMoves.map(({ operationId, journalPayload, journalRecord, mapping }) => ({
              operationId, payload: journalPayload, intent: { ...journalRecord.intent, reference_rewrite_pending: true,
                ...(mapping.isFolder ? {} : { alias_publication_pending: true }), reference_batch_id: group },
            }));
            let deferred = false;
            try {
              const folderAliases = versionMoves.filter(row => row.mapping.isFolder).map(({ mapping, value }) => ({
                oldPath: mapping.oldPath, newPath: mapping.newPath, providerId: value.provider_id || '', isFolder: true,
              }));
              // Children of moved folders resolve only through a published
              // folder alias; publish it before references are deferred.
              if (folderAliases.length) {
                const published = await alias.recordBatch(provider, folderAliases);
                if (published?.count !== folderAliases.length) throw new Error('フォルダの旧パス互換を記録できません');
              }
              await moveJournal.updateIntentsBatch(provider, 'cloud-file-move', entries);
              deferred = true;
            } catch (error) {
              console.warn('[cloud-move] 一括移動の参照更新を予約できないため、移動の応答前に更新します。', error);
            }
            if (deferred) {
              for (let index = 0; index < versionMoves.length; index += 1) {
                versionMoves[index].value.aftercare_pending = pendingMoveFollowUp(entries[index].intent);
              }
              try { referenceWorker.enqueue(); }
              catch (error) { console.warn('[cloud-move] 起動時に一括移動の参照更新を再開します。', error); }
              return batchResult();
            }
          }
          const aliasWarnings = [];
          await _runPostMutationStep(aliasWarnings, 'path-alias', async () => {
            const alias = window.MeldexCloudPathAlias;
            if (typeof alias?.recordBatch !== 'function') throw new Error('Cloud移動の旧パス互換台帳を利用できません');
            await alias.recordBatch(provider, versionMoves.map(({ mapping, value }) => ({
              oldPath: mapping.oldPath, newPath: mapping.newPath, providerId: value.provider_id || '',
              isFolder: mapping.isFolder,
            })));
          });
          batchAftercareFailed ||= aliasWarnings.length > 0;
          if (aliasWarnings.length) {
            const { value } = versionMoves[0];
            value.warnings = [...(value.warnings || []), ...aliasWarnings];
          }
          const finalizeBatchReferencesAndJournal = async () => {
            const warnings = [];
            await _runPostMutationStep(warnings, 'references', async () => {
              const relocate = await _relocateReferencesBatch(provider, mappings, { pathAliases: true });
              versionMoves[0].value.relocate = relocate;
              batchAftercareFailed ||= !!relocate.failed_count;
            });
            batchAftercareFailed ||= warnings.length > 0;
            if (warnings.length) {
              const { value } = versionMoves[0];
              value.warnings = [...(value.warnings || []), ...warnings];
            }
            if (!batchAftercareFailed && moveJournal?.complete) {
              const completionEntries = versionMoves.filter(row => row.journalRecord && !row.value.warnings?.length).map(row => ({
                operationId: row.operationId, payload: row.journalPayload,
                result: { ...row.value, operation_id: row.operationId },
              }));
              const journalWarnings = [];
              await _runPostMutationStep(journalWarnings, 'move-journal-complete', async () => {
                if (batchJournalContext && moveJournal.completeBatch) {
                  await moveJournal.completeBatch(provider, 'cloud-file-move', completionEntries);
                } else {
                  await Promise.all(completionEntries.map(entry => moveJournal.complete(
                    provider, entry.operationId, 'cloud-file-move', entry.payload, entry.result,
                  )));
                }
              });
              if (journalWarnings.length) {
                for (const { value } of versionMoves) {
                  if (value.operation_id) value.warnings = [...(value.warnings || []), ...journalWarnings];
                }
              }
            }
            return warnings;
          };
          if (Array.isArray(tails?.referenceTails)) {
            tails.referenceTails.push(async () => {
              await finalizeBatchReferencesAndJournal();
              finishedTail(versionMoves[0]?.value, versionMoves.flatMap(row => row.value.warnings || []));
            });
          } else {
            await finalizeBatchReferencesAndJournal();
          }
        }
        };
        if (tails?.length) {
          // Every committed item answers now; the batch updates follow the
          // item updates inside the same move lock.
          tails.push(async () => {
            await finishBatch();
            if (!tails.referenceTails?.length) {
              finishedTail(versionMoves[0]?.value, versionMoves.flatMap(row => row.value.warnings || []));
            }
          });
          return batchResult();
        }
        await finishBatch();
        return batchResult();
      };
      // Keep the prepared batch intact until its final checkpoint. A worker
      // in another tab must not recover an individual move mid-batch.
      if (stageBatchTogether && earlyResponse) return runWithTail(tails => runBatch(tails));
      const lockName = `meldex:cloud-file-move:${moveLockScope || destFolder}`;
      return stageBatchTogether && globalThis.navigator?.locks?.request
        ? globalThis.navigator.locks.request(lockName, { mode: 'exclusive' }, () => runBatch()) : runBatch();
    }

    // 一括改名の物理移動はproviderがまとめて行い、副作用はこの同一操作IDの
    // aftercareへ集約する。単件/outliner/moveをファイル数分呼ばない。
    if (!window.MeldexCloudBatchRenameAftercare) {
      window.MeldexCloudBatchRenameAftercare = {
        async prepare() {
          return new Map();
        },
        async apply({ provider, entries, operationId, direction }) {
          const warnings = [];
          const mappings = (entries || []).map(entry => ({
            oldPath: direction === 'reverse' ? entry.destination : entry.source,
            newPath: direction === 'reverse' ? entry.source : entry.destination,
            isFolder: false,
          }));
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsBatchForProvider === 'function'
              ? _rewriteStoredPathsBatchForProvider(provider, mappings)
              : Promise.all(mappings.map(row => _rewriteStoredPathsForProvider(provider, row.oldPath, row.newPath, false)))
          ));
          for (const entry of entries || []) {
            const oldPath = direction === 'reverse' ? entry.destination : entry.source;
            const newPath = direction === 'reverse' ? entry.source : entry.destination;
            await _runPostMutationStep(warnings, 'csv-sidecars', () => _relocateCsvSidecars(provider, oldPath, newPath, false, false));
            await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: false, operationId }, warnings);
          }
          let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
          await _runPostMutationStep(warnings, 'references', async () => {
            relocate = typeof _relocateReferencesBatch === 'function'
              ? await _relocateReferencesBatch(provider, mappings)
              : await _relocateReferences(provider, mappings[0]?.oldPath, mappings[0]?.newPath, false);
          });
          for (const mapping of mappings) {
            window.MeldexDocumentSaveCoordinator?.rebindDocumentPathPrefix?.(mapping.oldPath, mapping.newPath);
          }
          window.dispatchEvent(new CustomEvent('meldex:batch-paths-renamed', {
            detail: { operationId, direction, entries: (entries || []).map(entry => ({ source: entry.source, destination: entry.destination })) },
          }));
          return { ok: warnings.length === 0, warnings, relocate };
        },
      };
    }
    if (pathname === '/outliner/batch-rename-aftercare' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const entries = Array.isArray(body?.entries) ? body.entries : [];
      if (!entries.length || entries.length > 10000) throw new Error('一括変更mapが不正です');
      const operationId = String(body?.operation_id || '');
      if (!/^[a-f0-9]{32}$/.test(operationId)) throw new Error('一括変更の操作IDが不正です');
      const direction = body?.direction === 'reverse' ? 'reverse' : 'forward';
      if (body?.phase === 'prepare') {
        const token = await window.MeldexCloudBatchRenameAftercare.prepare({ provider, entries, operationId, direction });
        // 同一タブ内だけで物理移動直後まで保持する。永続化すべき計画・状態は
        // typed journal側が正本で、アノテートのCAS読取結果は短命である。
        window.__MeldexBatchRenameAftercareTokens ||= new Map();
        window.__MeldexBatchRenameAftercareTokens.set(operationId + ':' + direction, token);
        return { ok: true, token: operationId + ':' + direction };
      }
      if (body?.phase === 'apply') {
        const key = operationId + ':' + direction;
        const prepared = window.__MeldexBatchRenameAftercareTokens?.get?.(key) || null;
        window.__MeldexBatchRenameAftercareTokens?.delete?.(key);
        return window.MeldexCloudBatchRenameAftercare.apply({ provider, entries, operationId, direction, prepared });
      }
      throw new Error('一括変更aftercareの段階が不正です');
    }

/* === gb-data-access-dropbox-fileops-identity-claims.js === */
/* gb-data-access-dropbox-fileops identity claim continuation. */
    function _settingsEntryIdForClaim(text) {
      const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/^\ufeff/, '');
      if (!normalized.startsWith('---\n')) return '';
      const end = normalized.indexOf('\n---', 4);
      if (end < 0) return '';
      const values = {};
      for (const line of normalized.slice(4, end).split('\n')) {
        if (!line || /^\s/.test(line) || !line.includes(':')) continue;
        const split = line.indexOf(':');
        const key = line.slice(0, split).trim();
        if (Object.prototype.hasOwnProperty.call(values, key)) return '';
        values[key] = line.slice(split + 1).trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, '$1$2');
      }
      return values.type === 'settings-entry' ? String(values.id || '').trim() : '';
    }

    async function _collectCloudIdentityCandidates(
      provider, path, sourceKind, sourceLocatorRoot = path, options = {},
    ) {
      const stack = Array.isArray(options.manifestEntries) && sourceKind === 'directory'
        ? options.manifestEntries
            .filter(entry => entry && entry.kind !== 'directory' && entry.path)
            .map(entry => ({ path: entry.path, kind: 'file' }))
        : [{ path, kind: sourceKind }];
      let visited = 0;
      const items = [];
      const imageCopies = [];
      while (stack.length) {
        const item = stack.pop();
        visited += 1;
        if (visited > 1000) throw new Error('identity claim対象が1000項目を超えました');
        if (item.kind === 'directory') {
          const children = await _freshDirectEntries(provider, item.path, 1000);
          children.forEach(child => stack.push({ path: _joinPath(item.path, child.name), kind: child.kind }));
          continue;
        }
        const suffix = item.path === path ? '' : item.path.slice(path.length).replace(/^\/+/, '');
        const sourceLocator = suffix ? _joinPath(sourceLocatorRoot, suffix) : sourceLocatorRoot;
        const isImageCopy = /\.(?:apng|jpe?g|png|webp)$/i.test(sourceLocator);
        const imageAftercare = window.MeldexCreatedImageIdentityAftercare;
        if (isImageCopy) {
          if (!imageAftercare?.imagePath?.(sourceLocator)) {
            throw Object.assign(new Error('Cloud画像identity aftercareを利用できません'), { status: 503 });
          }
          if (options.includeCompletedImageClaims) {
            if (!imageAftercare.lookupCompleted) {
              throw Object.assign(new Error('Cloud画像completed identityを参照できません'), { status: 503 });
            }
            const completed = await imageAftercare.lookupCompleted(
              provider, item.path, sourceLocator,
            );
            if (completed) {
              items.push(completed);
              continue;
            }
          }
          const publishedMeta = options.publishedImageMeta?.get?.(item.path) || null;
          imageCopies.push({
            path: item.path,
            source_locator: sourceLocator,
            ...(publishedMeta ? { meta: publishedMeta } : {}),
          });
          continue;
        }
        if (!/\.(?:md|mel-board|mel-scenario|mel-sheet|mel-form|mel-map|mel-chat)$/i.test(sourceLocator)) {
          continue;
        }
        const preverified = options.publishedSnapshots?.get?.(item.path) || null;
        let text;
        let meta;
        if (preverified && typeof preverified.text === 'string' && preverified.id && preverified.rev) {
          text = preverified.text;
          meta = { id: preverified.id, rev: preverified.rev };
        } else {
          const verifiedRead = typeof provider.readBytesIdentityFresh === 'function';
          if (!verifiedRead && typeof provider.readBytesFresh !== 'function') throw new Error('Dropbox bytes fresh read契約を利用できません');
          const read = verifiedRead ? await provider.readBytesIdentityFresh(item.path) : await provider.readBytesFresh(item.path);
          text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
          // The strict snapshot binds bytes to the downloaded object and checks
          // its current identity. Older providers retain their readback checks.
          meta = verifiedRead ? { id: read.provider_id, rev: read.revision }
