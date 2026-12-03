        await _rejectNonEntryIntoSheet(provider, destFolder, sourcePath, source.kind === 'directory');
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
          && /\.txt$/i.test(sourcePath) && supportsDeferredAlias && typeof moveJournal?.updateIntent === 'function';
        // Post-move annotation updates read their own plan (as the recovery
        // worker does), so a move that answers early skips this pre-move read.
        const answersEarly = !!tailSink && !!journalRecord;
        const annotationPlan = deferAftercare || answersEarly ? null : await _prepareAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: destPath,
          isFolder: source.kind === 'directory',
        });
        signal?.throwIfAborted();
        let receipt;
        if (physicalAlreadyApplied) receipt = { metadata: { id: String(recoveredIntent.provider_id || '') } };
        else {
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
            if (sourceAfterError || !destinationAfterError || destinationIdAfterError !== sourceProviderId) throw moveError;
            physicalAlreadyApplied = true;
            receipt = { metadata: { id: destinationIdAfterError } };
          }
        }
        const providerId = String(receipt?.metadata?.id || '');
        const identityMatches = !!sourceProviderId && !!providerId && providerId === sourceProviderId;
        const mapping = { oldPath: sourcePath, newPath: destPath, isFolder: source.kind === 'directory' };
        const warnings = [];
        if (journalRecord && !identityMatches) {
          throw Object.assign(new Error('移動後のCloud provider identityを確認できません'), {
            status: 409, meldexCode: 'move_identity_unproven',
          });
        }
        const pathEvent = { action: 'move', ...mapping, operationId, ...(providerId ? { providerId } : {}) };
        const finishMove = async () => {
        if (deferAftercare && identityMatches) {
          const intent = { ...journalRecord.intent, reference_rewrite_pending: true,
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
              ok: true, new_path: destPath, new_name: _splitNameAndExt(_basename(destPath)).stem,
              file_id: _fnvFileId(destPath), provider_id: providerId, operation_id: operationId,
              aftercare_pending: ['path-alias', 'version-history', 'references'],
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
          && (source.kind !== 'directory' || await folderAllowsDeferredReferences(provider, destPath));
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
        if (!versionMoves) {
        // Existing path-only records cannot be safely selected by the new
        // path until they are rewritten. Keep this synchronous for the
        // forward path; aliases remain the compatibility route for old-path
        // reads during recovery and for provider-ID records.
        await _runPostMutationStep(warnings, 'version-history', () =>
          _relocateVersionHistory(provider, sourcePath, destPath, source.kind === 'directory', { providerId }));
        }
        await _runPostMutationStep(warnings, 'csv-sidecars', () => (
          _relocateCsvSidecars(provider, sourcePath, destPath, source.kind === 'directory', false, { recovering: physicalAlreadyApplied && identityMatches })
        ));
        if (!mappings || typeof _rewriteStoredPathsBatchForProvider !== 'function') {
          await _runPostMutationStep(warnings, 'stored-paths', () => (
            typeof _rewriteStoredPathsForProvider === 'function'
              ? _rewriteStoredPathsForProvider(provider, sourcePath, destPath, source.kind === 'directory')
              : Promise.resolve(_rewriteStoredPaths(sourcePath, destPath, source.kind === 'directory'))
          ));
        }
        const deferAssetTracking = !!assetMoves && !mapping.isFolder && /^id:[A-Za-z0-9_-]+$/.test(providerId);
        // A folder or an unverified move keeps its ordering against file moves
        // whose tag updates are still waiting for the shared write.
        if (!deferAssetTracking) await flushAssetMoves();
        await _runPathMutationHooksSafe(deferAssetTracking ? { ...pathEvent, deferAssetTracking } : pathEvent, warnings);
        await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: destPath,
          isFolder: source.kind === 'directory', annotationPlan,
        }));
        let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
        let pendingFollowUp = null;
        if (canDeferReferences && !warnings.length) {
          try {
            const intent = {
              ...journalRecord.intent, reference_rewrite_pending: true,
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
        if (mappings) mappings.push(mapping);
        else if (!pendingFollowUp) await _runPostMutationStep(warnings, 'references', async () => {
          relocate = await _relocateReferences(provider, sourcePath, destPath, source.kind === 'directory', { pathAliases: true });
        });
        const value = {
          ok: true,
          new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(_basename(destPath)).stem : _basename(destPath),
          file_id: _fnvFileId(destPath),
          ...(providerId ? { provider_id: providerId } : {}),
          ...(journalRecord ? { operation_id: operationId } : {}),
          ...(pendingFollowUp ? { aftercare_pending: pendingFollowUp } : {}),
          relocate,
          ..._resultWarnings(warnings),
        };
        if (deferAssetTracking) assetMoves.push({ event: pathEvent, value });
        if (!mappings && !pendingFollowUp && journalRecord && identityMatches && !warnings.length && !relocate.failed_count && moveJournal?.complete) {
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
          tailSink.push(async () => finishedTail(await finishMove(), []));
          return {
            ok: true, new_path: destPath, new_name: movedEntryName(destPath, source.kind),
            file_id: _fnvFileId(destPath), provider_id: providerId, operation_id: operationId,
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
        if (moveJournal?.prepareBatch && moveJournal?.snapshot) {
          try {
            // One CAS session: the snapshot read is the base of prepareBatch.
            const batchWriteSession = {};
            // New items are stated together while the journal is read; each
            // stat is reused by the item's move below.
            // At most six metadata reads are in flight at once.
            const statAll = (async () => {
              const stats = new Array(items.length);
              let next = 0;
              const worker = async () => {
                while (next < items.length) {
                  const index = next++;
                  const itemPath = _normalizeFolderPath(items[index]?.path || '');
                  stats[index] = itemPath
                    ? await statMovePath(provider, itemPath).then(value => value || null, () => undefined) : undefined;
                }
              };
              await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
              return stats;
            })();
            const [snapshot, preStats] = await Promise.all([
              moveJournal.snapshot(provider, 'cloud-file-move', 512, batchWriteSession), statAll,
            ]);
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
              if (!kind || destFolder === _dirname(sourcePath)) throw new Error('一括記録を作成する移動ではありません');
              const destination = previous?.intent?.destination
                || (rejectConflict ? _joinPath(destFolder, _basename(sourcePath))
                  : (await _moveConflictName(provider, destFolder, _basename(sourcePath), kind === 'file')).path);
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
              entries.push({ operationId, payload, intent: {
                source: sourcePath, destination, kind, provider_id: providerId, provider_rev: providerRev,
                aftercare_completed: [], ...(aliasScope ? { alias_scope: aliasScope } : {}),
              } });
            }
            const preparedResult = await moveJournal.prepareBatch(provider, 'cloud-file-move', entries, batchWriteSession);
            batchJournalContext = {
              entries, itemOperationIds, prepared: preparedResult.prepared, completed: preparedResult.completed,
              freshStats,
            };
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
          const versionWarnings = [];
          await _runPostMutationStep(versionWarnings, 'version-history', () => _relocateMovedVersionHistory(provider, versionMoves));
          batchAftercareFailed ||= versionWarnings.length > 0;
          for (const { value, warnings } of versionMoves) {
            if (warnings.length || versionWarnings.length) {
              value.warnings = [...(value.warnings || []), ...new Set([...warnings, ...versionWarnings])];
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
        }
        };
        if (tails?.length) {
          // Every committed item answers now; the batch updates follow the
          // item updates inside the same move lock.
          tails.push(async () => {
            await finishBatch();
            finishedTail(versionMoves[0]?.value, versionMoves.flatMap(row => row.value.warnings || []));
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
        async prepare({ provider, entries, direction }) {
          const plans = new Map();
          for (const entry of entries || []) {
            const oldPath = direction === 'reverse' ? entry.destination : entry.source;
            const newPath = direction === 'reverse' ? entry.source : entry.destination;
            const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
              action: 'rename', oldPath, newPath, isFolder: false,
            });
            plans.set(oldPath, annotationPlan);
          }
          return plans;
        },
        async apply({ provider, entries, operationId, direction, prepared }) {
          const warnings = [];
          const mappings = (entries || []).map(entry => ({
            oldPath: direction === 'reverse' ? entry.destination : entry.source,
            newPath: direction === 'reverse' ? entry.source : entry.destination,
            isFolder: false,
          }));
          await _runPostMutationStep(warnings, 'version-history', async () => {
            if (!mappings.length) return;
            await _awaitPendingEditFinalizations({ provider, moves: mappings });
            const kind = window.MeldexSystemStorage.SystemStorageKind.VERSIONS;
            const adapter = await _managementAdapterForProvider(provider, kind, mappings[0].oldPath);
            const accountId = String((await window.MeldexDropboxAuth?.getCurrentAccount?.(false))?.account_id || '');
            const scopeKey = _relocationVersionScopeKey(await adapter.describe?.(), accountId);
            const byOldPath = new Map(mappings.map((mapping, index) => {
              const stableId = String(entries[index]?.stable_id || '');
              return [mapping.oldPath, { ...mapping, providerId: /^id:[A-Za-z0-9_-]+$/.test(stableId) ? stableId : '' }];
            }));
            const picked = await _relocationVersionCandidates(adapter, kind, scopeKey, accountId, path => byOldPath.has(path));
            const records = picked || await adapter.listDocuments(kind);
            const legacyIdentityChecks = new Map();
            for (const record of records) {
              const current = _normalizeFolderPath(record?.payload?.original_relative_path || '');
              const mapping = byOldPath.get(current);
              if (!mapping || !await _canRelocateFileVersion(
                provider, record.payload, mapping.oldPath, mapping.providerId, legacyIdentityChecks,
              )) continue;
              _relocationPathProjection.delete(scopeKey + '\0' + record.documentId);
              await adapter.save(kind, record.documentId, { ...record.payload, original_relative_path: mapping.newPath },
                { expectedRevision: record.revision, ...(accountId ? { expectedAccountId: accountId } : {}) });
            }
          });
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
            await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
              action: 'rename', oldPath, newPath, isFolder: false,
              annotationPlan: prepared?.get?.(oldPath),
            }));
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
      const stack = [{ path, kind: sourceKind }];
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
          imageCopies.push({ path: item.path, source_locator: sourceLocator });
          continue;
        }
        if (!/\.(?:md|mel-board|mel-scenario|mel-timer|mel-sheet|mel-form)$/i.test(sourceLocator)) {
          continue;
        }
        const verifiedRead = typeof provider.readBytesIdentityFresh === 'function';
        if (!verifiedRead && typeof provider.readBytesFresh !== 'function') throw new Error('Dropbox bytes fresh read契約を利用できません');
        const read = verifiedRead ? await provider.readBytesIdentityFresh(item.path) : await provider.readBytesFresh(item.path);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
        const entryId = /\.md$/i.test(sourceLocator) ? _settingsEntryIdForClaim(text) : '';
        let kind = entryId ? 'entry' : '';
        let uid = entryId;
        if (!uid) {
          const identity = window.MeldexDocumentIdentity;
          const format = identity?.formatForPath?.(sourceLocator, text);
          uid = format ? String(identity.readDocumentId(text, format) || '') : '';
          kind = uid ? 'document' : '';
        }
        if (!uid) continue;
        // The strict snapshot binds bytes to the downloaded object and checks
        // its current identity. Older providers retain their readback checks.
        const meta = verifiedRead ? { id: read.provider_id, rev: read.revision }
          : read.metadata?.id && read.metadata?.rev === read.revision
            ? read.metadata : await _providerObjectIdentity(provider, item.path, null);
        if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
          throw Object.assign(new Error('Dropbox bytes readback後にprovider identityが変更されました'), { status: 409 });
        }
        items.push({ kind, uid, provider_revision: meta.rev, canonical: {
          provider: 'dropbox', provider_id: meta.id, source_locator: sourceLocator,
        } });
      }
      if (!items.length) return { adapter: null, boundary: '', target_path: path, items, image_copies: imageCopies };
      const claims = window.MeldexIdentityClaims;
      const contract = window.MeldexSystemStorage;
      if (!claims || !contract) throw new Error('identity claim契約を利用できません');
      const adapter = await _managementAdapterForProvider(provider, contract.SystemStorageKind.IDENTITY_CLAIMS, path);
      const boundary = adapter.describe().boundary;
      if (items.some(item => item.boundary && item.boundary !== boundary)) {
        throw Object.assign(new Error('Cloud画像claimの保存境界が一致しません'), { status: 409 });
      }
      return { adapter, boundary, target_path: path, items,
        image_copies: imageCopies };
    }

    async function _claimPublishedCloudImageCopy(provider, item) {
      const aftercare = window.MeldexCreatedImageIdentityAftercare;
      if (!aftercare?.prepare || !aftercare?.record) {
        throw Object.assign(new Error('Cloud画像identity aftercareを利用できません'), { status: 503 });
      }
      if (typeof provider.readBytesFresh !== 'function') {
        throw new Error('Dropbox bytes fresh read契約を利用できません');
      }
      const read = await provider.readBytesFresh(item.path);
      const meta = await _providerObjectIdentity(provider, item.path, null);
      if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
        throw Object.assign(new Error('Dropbox画像readback後にprovider identityが変更されました'), { status: 409 });
      }
      const encodedBytes = new Uint8Array(read.bytes);
      const prepared = await aftercare.prepare(provider, item.path, encodedBytes, {
        filename: _basename(item.source_locator), source: 'cloud-copy',
        stableIntent: `cloud-copy-derivative:${meta.id}`,
      });
      const result = await aftercare.record(provider, item.path, encodedBytes, { prepared });
      if (result?.aftercare_pending) {
        throw Object.assign(new Error('Cloud画像identity claimが再試行待ちです'), {
          status: 503, meldexCode: 'cloud_image_copy_claim_pending',
        });
      }
      return result;
    }

    async function _claimPublishedCloudIdentities(provider, path, sourceKind) {
      const collected = await _collectCloudIdentityCandidates(provider, path, sourceKind);
      for (const item of collected.items) {
        await window.MeldexIdentityClaims.claimIdentity(
          collected.adapter, collected.boundary, item.kind, item.uid, item.canonical,
        );
      }
      for (const item of collected.image_copies) {
        await _claimPublishedCloudImageCopy(provider, item);
      }
      return { ok: true, claimed: collected.items.length + collected.image_copies.length };
    }

    async function _tombstoneCollectedCloudIdentities(collected, provider = null) {
      let adapter = collected.adapter;
      if (!adapter && collected.items.length) {
        adapter = await _managementAdapterForProvider(
          provider,
          window.MeldexSystemStorage.SystemStorageKind.IDENTITY_CLAIMS,
          collected.target_path,
        );
        if (adapter.describe().boundary !== collected.boundary) {
          throw Object.assign(new Error('削除claimの保存境界が変更されています'), { status: 409 });
        }
      }
      for (const item of collected.items) {
        await window.MeldexIdentityClaims.tombstoneIdentity(
          adapter, collected.boundary, item.kind, item.uid, item.canonical,
        );
        if (item.provider_locator) {
          if (!window.MeldexIdentityClaims.tombstoneProviderLocator) {
            throw new Error('Cloud画像provider locator tombstone契約を利用できません');
          }
          await window.MeldexIdentityClaims.tombstoneProviderLocator(
            adapter, collected.boundary, item.kind, item.uid, item.canonical,
            item.provider_locator,
          );
        }
      }
      return { ok: true, tombstoned: collected.items.length };
    }

    window.MeldexCloudIdentityClaimAftercare = Object.freeze({
      collect: _collectCloudIdentityCandidates,
      claimPublished: _claimPublishedCloudIdentities,
      tombstoneCollected: _tombstoneCollectedCloudIdentities,
      durableDelete: async (provider, options) => {
        const operationId = String(options?.operationId || '').trim();
        if (!operationId) throw Object.assign(new Error('confirmationToken は必須です'), { status: 409 });
        const operation = String(options.operation || 'permanent-delete');
        const payload = options.payload || {};
        const journal = window.MeldexCloudCopyOperationJournal;
        return journal.withFlight(provider, operationId, operation, payload, async identity => {
          let record = await journal.load(provider, operationId, operation, payload, identity);
          if (record?.state === 'completed') return record.result;
          if (!record) {
            const intent = await options.prepare();
            record = await journal.prepare(provider, operationId, operation, payload,
              { ...intent, aftercare_completed: [] }, identity);
          }
          record = await journal.runAftercare(
            provider, operationId, operation, payload, record, options.steps(record.intent),
          );
          return journal.complete(
            provider, operationId, operation, payload,
            { ...options.result(record.intent), operation_id: operationId },
          );
        });
      },
    });

/* === gb-data-access-dropbox-fileops-trash-routes.js === */
/* gb-data-access-dropbox-fileops-trash-routes.js
 * Dropbox static runtime: trash listing, restore, permanent delete, empty,
 * and the terminal capability fallbacks. Continues the shared fileops IIFE.
 */
    if (pathname === '/outliner/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      _rejectProductionStructureMutation(body?.path || '', '削除');
      const confirmationItem = {
        path: body?.path || '', kind: body?.kind === 'folder' ? 'folder' : 'file',
      };
      const consumed = await _consumeCloudDeleteConfirmation(provider, body, [confirmationItem], 'trash');
      return _deleteOutlinerPathToTrash(provider, body?.path || '', {
        item: confirmationItem, receipt: consumed.receipt,
        queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
      });
    }

    if (pathname === '/outliner/delete-batch' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const item of items) _rejectProductionStructureMutation(item?.path || '', '削除');
      const confirmationItems = items.map(item => ({
        path: item?.path || '', kind: item?.kind === 'folder' ? 'folder' : 'file',
      }));
      const consumed = await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'trash');
      const results = [];
      for (const item of confirmationItems) {
        try {
          results.push({ ok: true, value: await _deleteOutlinerPathToTrash(provider, item.path, {
            item, receipt: consumed.receipt,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          }) });
        } catch (error) {
          results.push({ ok: false, error: error?.message || String(error) });
        }
      }
      return { ok: true, results };
    }

    if (pathname === '/outliner/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const trashName = _validateItemName(body?.trash_name || '', 'trash_name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, trashName);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
      if (meta.sheet_row_backup || meta.sheet_row_restored) {
        const receipt = await internals._restoreTrashedSheetStoreEntry(provider, originalPath, meta);
        await internals._completeSheetRowTrashRestore(provider, metaPath, meta, receipt);
        const warnings = [];
        // The metadata is the durable retry receipt. Remove the visible trash
        // copy only after the row is safely restored; an uncertain write keeps it.
        if (source) await _runPostMutationStep(warnings, 'trash-copy', () => _removeEntry(provider, trashPath));
        return { ok: true, restored_path: originalPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
      }
      if (!source) throw new Error(`ゴミ箱にありません: ${trashName}`);
      if (await _pathExists(provider, originalPath)) {
        // 同じ名前を黙って上書きも別名にもしない。利用者が選んだ扱い（スキップ／両方残す）だけを行う。
        // 置き換えは、Dropbox では今ある方を回復できる形で退避できないので受け付けない。
        const policy = String(body?.conflict_policy || '');
        if (policy === 'skip') return { ok: true, skipped: true, conflict: true, trash_name: trashName };
        if (policy !== 'keep_both') {
          const conflict = new Error(`復元先に同じ名前の項目があります: ${originalPath}`);
          conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
          throw conflict;
        }
        const split = _splitNameAndExt(_basename(originalPath));
        const baseDir = _dirname(originalPath);
        const basePath = originalPath;
        for (let counter = 2; await _pathExists(provider, originalPath); counter += 1) {
          originalPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
      }
      await _moveEntry(provider, trashPath, originalPath);
      const warnings = [];
      const sidecarTrashPath = _normalizeFolderPath(meta?.csv_sidecar_trash_path || '');
      if (sidecarTrashPath && await _pathExists(provider, sidecarTrashPath)) {
        await _runPostMutationStep(warnings, 'csv-sidecar', async () => {
          const sidecarPath = _csvMetadataPath(originalPath);
          await _directoryHandle(provider, _dirname(sidecarPath), true);
          await _moveEntry(provider, sidecarTrashPath, sidecarPath);
          await _rewriteCsvSidecarSource(provider, sidecarPath, originalPath);
