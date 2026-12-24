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
            await _runPathMutationHooksSafe({ action: 'rename', oldPath, newPath, isFolder: false, operationId,
              ...(/^id:[A-Za-z0-9_-]+$/.test(entry.stable_id) && provider._idPathIndex?.get?.(entry.stable_id) === newPath
                ? { providerId: entry.stable_id } : {}) }, warnings);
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
          return { ok: warnings.length === 0 && !relocate.failed_count, warnings, relocate };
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
        // 新形式（.mfrm など1ファイルにまとめた文書）も、旧形式と同じく複製後の識別番号を登録する。
        const packageFormat = window.MeldexDocumentPackage?.formatForPath?.(sourceLocator) || null;
        if (!packageFormat && !/\.(?:md|mel-board|mel-scenario|mel-sheet|mel-form|mel-map|mel-chat)$/i.test(sourceLocator)) {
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
          text = packageFormat
            ? String((await window.MeldexDocumentPackage.decode(sourceLocator, read.bytes, { includeAttachments: false, hydrateImages: false })).content || '')
            : new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
          // The strict snapshot binds bytes to the downloaded object and checks
          // its current identity. Older providers retain their readback checks.
          meta = verifiedRead ? { id: read.provider_id, rev: read.revision }
            : read.metadata?.id && read.metadata?.rev === read.revision
              ? read.metadata : await _providerObjectIdentity(provider, item.path, null);
          if (!meta?.id || !meta?.rev || String(read.revision || '') !== String(meta.rev)) {
            throw Object.assign(new Error('Dropbox bytes readback後にprovider identityが変更されました'), { status: 409 });
          }
        }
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
      const preMeta = item.meta
        || (provider?._metaCache instanceof Map ? provider._metaCache.get(_normalizeFolderPath(item.path)) : null);
      if (preMeta?.id && preMeta?.rev && /^[a-f0-9]{64}$/i.test(String(preMeta.content_hash || ''))) {
        const contentHash = String(preMeta.content_hash).toLowerCase();
        const prepared = await aftercare.prepare(provider, item.path, null, {
          filename: _basename(item.source_locator),
          source: 'cloud-copy',
          stableIntent: `cloud-copy-derivative:${preMeta.id}`,
          contentHash,
        });
        const result = await aftercare.record(provider, item.path, null, {
          prepared,
          contentHash,
          uploadMeta: preMeta,
        });
        if (result?.aftercare_pending) {
          throw Object.assign(new Error('Cloud画像identity claimが再試行待ちです'), {
            status: 503, meldexCode: 'cloud_image_copy_claim_pending',
          });
        }
        return result;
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

    async function _claimPublishedCloudIdentities(provider, path, sourceKind, options = {}) {
      const collected = await _collectCloudIdentityCandidates(provider, path, sourceKind, path, options);
      let nextDoc = 0;
      const docWorker = async () => {
        while (nextDoc < collected.items.length) {
          const item = collected.items[nextDoc++];
          await window.MeldexIdentityClaims.claimIdentity(
            collected.adapter, collected.boundary, item.kind, item.uid, item.canonical,
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, collected.items.length) }, docWorker));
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
        reuseRecentConfirmation: true,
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
      if (confirmationItems.length >= 2 && typeof provider.movePathsBatch === 'function') {
        const results = new Array(confirmationItems.length);
        const batchPlans = [];
        const trashTakenByDir = new Map();
        const getTrashTaken = async trashDir => {
          if (trashTakenByDir.has(trashDir)) return trashTakenByDir.get(trashDir);
          await _directoryHandle(provider, trashDir, true);
          let set = new Set();
          try {
            const rows = await _listDirectoryEntries(provider, trashDir);
            set = new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.name || '').toLowerCase()));
          } catch (_) {}
          trashTakenByDir.set(trashDir, set);
          return set;
        };
        const findDescendantCount = (targetPath) => {
          for (const grp of consumed?.receipt?.groups || []) {
            const idx = Array.isArray(grp.localTargets)
              ? grp.localTargets.findIndex(t => _normalizeFolderPath(t?.path || '') === targetPath)
              : -1;
            if (idx >= 0 && Number.isFinite(Number(grp.states?.[idx]?.descendantCount))) {
              return Number(grp.states[idx].descendantCount);
            }
          }
          return 0;
        };
        for (let idx = 0; idx < confirmationItems.length; idx += 1) {
          const item = confirmationItems[idx];
          const targetPath = _normalizeFolderPath(item.path);
          try {
            if (!targetPath) throw new Error('削除対象が指定されていません');
            await window.MeldexFileLockStore?.requireUnlocked?.(provider, targetPath, {
              action: 'delete', includeDescendants: item.kind === 'folder',
            });
            const source = await _resolveEntryHandle(provider, targetPath);
            if (!source || /\.csv$/i.test(targetPath)) {
              results[idx] = {
                ok: true,
                value: await _deleteOutlinerPathToTrash(provider, item.path, {
                  item, receipt: consumed.receipt, reuseRecentConfirmation: true,
                  queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
                }),
              };
              continue;
            }
            const parsedSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(targetPath);
            const trashDir = parsedSource && window.MeldexSourceFolderRegistry?.sourcePath
              ? window.MeldexSourceFolderRegistry.sourcePath(parsedSource.sourceId, '_trash')
              : PWA_TRASH_DIR;
            const taken = await getTrashTaken(trashDir);
            const originalName = _basename(targetPath);
            const split = _splitNameAndExt(originalName);
            let destName = originalName;
            for (let counter = 1; taken.has(destName.toLowerCase()) || taken.has((destName + '._trash_meta.json').toLowerCase()); counter += 1) {
              destName = source.kind !== 'directory'
                ? `${split.stem}_${String(counter).padStart(4, '0')}${split.ext}`
                : `${originalName}_${String(counter).padStart(4, '0')}`;
            }
            taken.add(destName.toLowerCase());
            taken.add((destName + '._trash_meta.json').toLowerCase());
            const destPath = _joinPath(trashDir, destName);
            const metaPath = destPath + '._trash_meta.json';
            const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
              action: 'delete', oldPath: targetPath, newPath: destPath, isFolder: source.kind === 'directory',
            });
            batchPlans.push({
              idx, item, targetPath, source, trashDir, destName, destPath, metaPath, annotationPlan,
              itemCount: source.kind === 'directory' ? findDescendantCount(targetPath) : 1,
            });
          } catch (error) {
            results[idx] = { ok: false, error: error?.message || String(error) };
          }
        }
        if (batchPlans.length === 1) {
          const p = batchPlans[0];
          try {
            results[p.idx] = {
              ok: true,
              value: await _deleteOutlinerPathToTrash(provider, p.item.path, {
                item: p.item, receipt: consumed.receipt, reuseRecentConfirmation: true,
                queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
              }),
            };
          } catch (error) {
            results[p.idx] = { ok: false, error: error?.message || String(error) };
          }
        } else if (batchPlans.length >= 2) {
          const gate = window.MeldexCloudDeleteConfirmation;
          await gate.revalidateProviderDelete({
            provider, receipt: consumed.receipt, items: batchPlans.map(p => p.item),
            reuseRecentConfirmation: true,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          });
          await Promise.all(batchPlans.map(p => provider.writeJson(p.metaPath, {
            original_path: p.targetPath,
            trash_root: p.trashDir,
            deleted_at: new Date().toISOString(),
            itemCount: p.itemCount,
            csv_sidecar_trash_path: '',
          })));
          const generation = provider._folderSnapshotGeneration;
          const moveRows = await provider.movePathsBatch(
            batchPlans.map(p => ({ from_path: p.targetPath, to_path: p.destPath })),
            { autorename: false, createParent: false, perEntryAccessErrors: true },
          );
          for (let i = 0; i < batchPlans.length; i += 1) {
            const p = batchPlans[i];
            const row = moveRows[i];
            if (!row?.ok) {
              await provider.deletePath(p.metaPath).catch(() => {});
              results[p.idx] = { ok: false, error: row?.error?.message || '削除に失敗しました' };
              continue;
            }
            const warnings = [];
            window.MeldexCloudPathAlias?.rememberBacklinkTrash?.(provider, p.targetPath, row.metadata, generation);
            if (typeof _removeStoredPathEntries === 'function') {
              _removeStoredPathEntries(p.targetPath, p.source.kind === 'directory');
            }
            await _runPathMutationHooksSafe({
              action: 'delete', path: p.targetPath, isFolder: p.source.kind === 'directory', trashPath: p.destPath,
            }, warnings);
            await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
              action: 'delete', oldPath: p.targetPath, isFolder: p.source.kind === 'directory',
              trashPath: p.destPath, annotationPlan: p.annotationPlan,
            }));
            results[p.idx] = { ok: true, value: { ok: true, trash_name: p.destName, trash_root: p.trashDir, ..._resultWarnings(warnings) } };
          }
        }
        return { ok: true, results };
      }
      const results = [];
      for (const item of confirmationItems) {
        try {
          results.push({ ok: true, value: await _deleteOutlinerPathToTrash(provider, item.path, {
            item, receipt: consumed.receipt,
            reuseRecentConfirmation: true,
            queryImpact: (_provider, targetItems) => _queryDeleteImpact(_provider, targetItems),
          }) });
        } catch (error) {
          results.push({ ok: false, error: error?.message || String(error) });
        }
      }
      return { ok: true, results };
    }

    async function trashRestoreDestinationExists(provider, path) {
      // Undo may have moved the file under an equivalent spelling of its
      // Dropbox path. Use fresh metadata for the restore conflict decision.
      if (typeof provider.statPathFresh === 'function') {
        return !!(await provider.statPathFresh(path, { skipMissingGuard: true }));
      }
      return _pathExists(provider, path);
    }

    async function restoreOutlinerItem(provider, body) {
      const trashName = _validateItemName(body?.trash_name || '', 'trash_name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, trashName);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
      const requireUnlocked = path => window.MeldexFileLockStore?.requireUnlocked?.(provider, path,
        { action: 'restore', includeDescendants: source?.kind === 'directory' });
      await requireUnlocked(originalPath);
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
      if (await trashRestoreDestinationExists(provider, originalPath)) {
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
        for (let counter = 2; await trashRestoreDestinationExists(provider, originalPath); counter += 1) {
          originalPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
        await requireUnlocked(originalPath);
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
        });
      }
      await _runPathMutationHooksSafe({
        action: 'restore', oldPath: trashPath, newPath: originalPath,
        isFolder: source.kind === 'directory',
      }, warnings);
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ok: true, restored_path: originalPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
    }

    if (pathname === '/outliner/restore' && method === 'POST') {
      return restoreOutlinerItem(await _requirePwaProvider('readwrite'), body);
    }

    if (pathname === '/outliner/restore-batch' && method === 'POST') {
      const items = body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) {
        throw Object.assign(new Error('復元対象は1件以上100件以下です'), { status: 400 });
      }
      const provider = await _requirePwaProvider('readwrite');
      if (items.length >= 2 && typeof provider.movePathsBatch === 'function') {
        const results = new Array(items.length);
        const batchRestores = [];
        const claimedRestoreTargets = new Set();
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx];
          try {
            const trashName = _validateItemName(item?.trash_name || '', 'trash_name');
            const trashRoot = await _resolveAllowedTrashRoot(item?.trash_root);
            const trashPath = _joinPath(trashRoot.path, trashName);
            const metaPath = trashPath + '._trash_meta.json';
            const source = await _resolveEntryHandle(provider, trashPath);
            const meta = await _readJsonSafe(provider, metaPath, {});
            if (meta.sheet_row_backup || meta.sheet_row_restored || meta?.csv_sidecar_trash_path) {
              const value = await restoreOutlinerItem(provider, item);
              results[idx] = { ok: true, value, skipped: !!value.skipped };
              continue;
            }
            if (!source) throw new Error(`ゴミ箱にありません: ${trashName}`);
            let originalPath = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '');
            const requireUnlocked = path => window.MeldexFileLockStore?.requireUnlocked?.(provider, path,
              { action: 'restore', includeDescendants: source?.kind === 'directory' });
            await requireUnlocked(originalPath);
            const existsOrClaimed = async p => claimedRestoreTargets.has(p.toLowerCase()) || await trashRestoreDestinationExists(provider, p);
            if (await existsOrClaimed(originalPath)) {
              const policy = String(item?.conflict_policy || '');
              if (policy === 'skip') {
                results[idx] = { ok: true, value: { ok: true, skipped: true, conflict: true, trash_name: trashName }, skipped: true };
                continue;
              }
              if (policy !== 'keep_both') {
                const conflict = new Error(`復元先に同じ名前の項目があります: ${originalPath}`);
                conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
                throw conflict;
              }
              const split = _splitNameAndExt(_basename(originalPath));
              const baseDir = _dirname(originalPath);
              const basePath = originalPath;
              for (let counter = 2; await existsOrClaimed(originalPath); counter += 1) {
                originalPath = _joinPath(baseDir, source.kind === 'directory'
                  ? `${_basename(basePath)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
              }
              await requireUnlocked(originalPath);
            }
            claimedRestoreTargets.add(originalPath.toLowerCase());
            batchRestores.push({ idx, item, trashName, trashRoot, trashPath, metaPath, source, originalPath });
          } catch (error) {
            const detail = error?.code === 'RESTORE_CONFLICT'
              ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
              : error?.detail || error?.message || String(error);
            results[idx] = { ok: false, status: Number(error?.status) || 500, detail };
          }
        }
        if (batchRestores.length === 1) {
          const r = batchRestores[0];
          try {
            const value = await restoreOutlinerItem(provider, r.item);
            results[r.idx] = { ok: true, value, skipped: !!value.skipped };
          } catch (error) {
