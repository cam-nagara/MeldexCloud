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
            const detail = error?.code === 'RESTORE_CONFLICT'
              ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
              : error?.detail || error?.message || String(error);
            results[r.idx] = { ok: false, status: Number(error?.status) || 500, detail };
          }
        } else if (batchRestores.length >= 2) {
          const parents = [...new Set(batchRestores.map(r => _dirname(r.originalPath)).filter(Boolean))];
          await Promise.all(parents.map(p => _directoryHandle(provider, p, true)));
          const moveRows = await provider.movePathsBatch(
            batchRestores.map(r => ({ from_path: r.trashPath, to_path: r.originalPath })),
            { autorename: false, createParent: false, perEntryAccessErrors: true },
          );
          await Promise.all(batchRestores.map(async (r, i) => {
            const row = moveRows[i];
            if (!row?.ok) {
              const err = row?.error;
              results[r.idx] = { ok: false, status: Number(err?.status) || 500, detail: err?.message || '復元に失敗しました' };
              return;
            }
            const warnings = [];
            await _runPathMutationHooksSafe({
              action: 'restore', oldPath: r.trashPath, newPath: r.originalPath,
              isFolder: r.source.kind === 'directory',
            }, warnings);
            await _runPostMutationStep(warnings, 'trash-metadata', async () => {
              await provider.deletePath(r.metaPath).catch(() => {});
            });
            results[r.idx] = {
              ok: true,
              value: { ok: true, restored_path: r.originalPath, trash_root: r.trashRoot.path, ..._resultWarnings(warnings) },
              skipped: false,
            };
          }));
        }
        return { ok: results.every(result => result?.ok), results };
      }
      const results = [];
      for (const item of items) {
        try {
          const value = await restoreOutlinerItem(provider, item);
          results.push({ ok: true, value, skipped: !!value.skipped });
        } catch (error) {
          const detail = error?.code === 'RESTORE_CONFLICT'
            ? { code: error.code, message: error.message, choices: ['skip', 'keep_both'] }
            : error?.detail || error?.message || String(error);
          results.push({ ok: false, status: Number(error?.status) || 500, detail });
        }
      }
      return { ok: results.every(result => result.ok), results };
    }

    if (pathname === '/trash' && method === 'GET') {
      const provider = await _requirePwaProvider('read');
      const items = [];
      const warnings = [];
      let allowedRoots;
      try {
        allowedRoots = await _allowedTrashRoots();
      } catch (error) {
        allowedRoots = [{ path: _normalizeFolderPath(PWA_TRASH_DIR), name: 'Meldex', physicalPath: '' }];
        warnings.push({
          trash_root: '', trash_root_name: '', stage: 'trash-roots',
          message: error?.message || String(error), code: error?.code || '',
        });
      }
      const rootsByPath = new Map(allowedRoots.map((root) => [root.path, root]));
      const sourceRootsByPhysical = new Map(allowedRoots.filter((root) => (
        window.MeldexSourceFolderRegistry?.parseSourcePath?.(root.path)
      )).map((root) => [String(root.physicalPath || root.path).toLowerCase(), root]));
      const listedPhysicalRoots = new Set();
      for (const trashRoot of allowedRoots) {
        const physicalKey = String(trashRoot.physicalPath || trashRoot.path).toLowerCase();
        if (listedPhysicalRoots.has(physicalKey)) continue;
        try {
          const trashEntry = await _resolveEntryHandle(provider, trashRoot.path);
          if (!trashEntry || trashEntry.kind !== 'directory') {
            listedPhysicalRoots.add(physicalKey);
            continue;
          }
          const entries = await _listDirectoryEntries(provider, trashRoot.path);
          listedPhysicalRoots.add(physicalKey);
          const isDropboxTrash = Boolean(provider && typeof provider._dropboxLocation === 'function');
          const visibleTrashEntries = entries.filter(entry => !entry.name.endsWith('._trash_meta.json') && !entry.name.endsWith('._csv_meta.json'));
          const loadedRows = new Array(visibleTrashEntries.length);
          let nextTrashIdx = 0;
          await Promise.all(Array.from({ length: Math.min(4, visibleTrashEntries.length) }, async () => {
            while (nextTrashIdx < visibleTrashEntries.length) {
              const idx = nextTrashIdx++;
              const entry = visibleTrashEntries[idx];
              const entryPath = _joinPath(trashRoot.path, entry.name);
              const meta = await _readJsonSafe(provider, entryPath + '._trash_meta.json', {});
              let size = 1;
              if (entry.handle.kind === 'directory') {
                if (meta?.itemCount !== undefined && Number.isFinite(Number(meta.itemCount))) {
                  size = Math.max(0, Number(meta.itemCount));
                } else if (!isDropboxTrash) {
                  size = await _countFolderEntriesIncludingTrash(provider, entryPath).catch(() => 0);
                } else {
                  size = Number.isFinite(Number(meta?.file_count)) ? Number(meta.file_count) : 0;
                }
              }
              loadedRows[idx] = { entry, entryPath, meta, size };
            }
          }));
          for (const { entry, entryPath, meta, size } of loadedRows) {
            const metaHasVirtualSource = window.MeldexSourceFolderRegistry?.parseSourcePath?.(
              meta?.trash_root || meta?.original_path || '',
            );
            const declaredTrashRoot = rootsByPath.get(_normalizeFolderPath(meta?.trash_root || ''));
            const declaredPhysicalKey = String(declaredTrashRoot?.physicalPath || declaredTrashRoot?.path || '').toLowerCase();
            const itemTrashRoot = (declaredTrashRoot && declaredPhysicalKey === physicalKey ? declaredTrashRoot : null)
              || (metaHasVirtualSource ? sourceRootsByPhysical.get(physicalKey) : null)
              || trashRoot;
            items.push({
              name: entry.name,
              type: entry.handle.kind === 'directory' ? 'folder' : 'file',
              size,
              original_path: String(meta?.original_path || ''),
              deleted_at: String(meta?.deleted_at || ''),
              trash_root: itemTrashRoot.path,
              trash_root_name: itemTrashRoot.name,
              trash_path: entryPath,
            });
          }
        } catch (error) {
          warnings.push({
            trash_root: trashRoot.path, trash_root_name: trashRoot.name, stage: 'trash-list',
            message: error?.message || String(error), code: error?.code || '',
          });
        }
      }
      return warnings.length
        ? { items, warnings, partial: true, failed: warnings.length }
        : { items };
    }

    if (pathname === '/trash/restore' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const name = _validateItemName(body?.name || '', 'name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, name);
      const metaPath = trashPath + '._trash_meta.json';
      const source = await _resolveEntryHandle(provider, trashPath);
      const meta = await _readJsonSafe(provider, metaPath, {});
      const baseDest = await _resolveValidatedTrashRestorePath(trashRoot, meta?.original_path || '', name);
      if (meta.sheet_row_backup || meta.sheet_row_restored) {
        const receipt = await internals._restoreTrashedSheetStoreEntry(provider, baseDest, meta);
        await internals._completeSheetRowTrashRestore(provider, metaPath, meta, receipt);
        const warnings = [];
        if (source) await _runPostMutationStep(warnings, 'trash-copy', () => _removeEntry(provider, trashPath));
        return { ok: true, restored_to: baseDest, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
      }
      if (!source) throw new Error('ゴミ箱に見つかりません');
      let destPath = baseDest;
      if (await trashRestoreDestinationExists(provider, destPath)) {
        // 同じ名前がある時は、黙って別名にしない。利用者が選んだ扱い（スキップ／両方残す）だけを行う。
        const policy = String(body?.conflict_policy || '');
        if (policy === 'skip') return { ok: true, skipped: true, conflict: true };
        if (policy !== 'keep_both') {
          const conflict = new Error(`復元先に同じ名前の項目があります: ${baseDest}`);
          conflict.status = 409; conflict.code = 'RESTORE_CONFLICT';
          throw conflict;
        }
        const split = _splitNameAndExt(_basename(baseDest));
        const baseDir = _dirname(baseDest);
        for (let counter = 2; await trashRestoreDestinationExists(provider, destPath); counter += 1) {
          destPath = _joinPath(baseDir, source.kind === 'directory'
            ? `${_basename(baseDest)} (${counter})` : `${split.stem} (${counter})${split.ext}`);
        }
      }
      await _moveEntry(provider, trashPath, destPath);
      const warnings = [];
      await _runPathMutationHooksSafe({
        action: 'restore', oldPath: trashPath, newPath: destPath,
        isFolder: source.kind === 'directory',
      }, warnings);
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ok: true, restored_to: destPath, trash_root: trashRoot.path, ..._resultWarnings(warnings) };
    }

    if (pathname === '/trash/delete' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const name = _validateItemName(body?.name || '', 'name');
      const trashRoot = await _resolveAllowedTrashRoot(body?.trash_root);
      const trashPath = _joinPath(trashRoot.path, name);
      const metaPath = trashPath + '._trash_meta.json';
      const durable = window.MeldexCloudIdentityClaimAftercare?.durableDelete;
      if (!durable) throw Object.assign(new Error('完全削除journalを利用できません'), { status: 503 });
      const result = await durable(provider, {
        operationId: body?.confirmationToken || body?.confirmation_token,
        operation: 'permanent-delete', payload: { name, trash_root: trashRoot.path },
        prepare: async () => {
          const entry = await _resolveEntryHandle(provider, trashPath);
          const meta = await _readJsonSafe(provider, metaPath, null);
          const originalPath = _normalizeFolderPath(meta?.original_path || '');
          if (!entry || !originalPath) throw new Error('削除元情報を確認できないため完全削除できません');
          const confirmationItems = [{
            path: originalPath, kind: entry.kind === 'directory' ? 'folder' : 'file',
            physicalPath: trashPath,
          }];
          const consumed = await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'permanent');
          const collected = await _collectCloudIdentityCandidates(
            provider, trashPath, entry.kind, originalPath,
            { includeCompletedImageClaims: true },
          );
          return { trash_path: trashPath, meta_path: metaPath, original_path: originalPath,
            source_kind: entry.kind, confirmation_items: confirmationItems,
            receipt: consumed.receipt, identity_claims: {
              boundary: collected.boundary, target_path: collected.target_path, items: collected.items,
            } };
        },
        steps: intent => [{ name: 'physical-delete', run: async () => {
          const current = await _resolveEntryHandle(provider, intent.trash_path);
          if (!current) return { ok: true, already_missing: true };
          await window.MeldexCloudDeleteConfirmation.revalidateProviderDelete({
            provider, receipt: intent.receipt, items: intent.confirmation_items,
          });
          await _removeEntry(provider, intent.trash_path);
          return { ok: true };
        } }, { name: 'identity-claims', run: () => (
          _tombstoneCollectedCloudIdentities(intent.identity_claims, provider)
        ) }],
        result: () => ({ ok: true, trash_root: trashRoot.path }),
      });
      const warnings = [];
      await _runPostMutationStep(warnings, 'trash-metadata', async () => {
        if (await _pathExists(provider, metaPath)) await _removeEntry(provider, metaPath);
      });
      return { ...result, ..._resultWarnings(warnings) };
    }

    if (pathname === '/trash/empty' && method === 'POST') {
      const provider = await _requirePwaProvider('readwrite');
      const requestedRoots = body?.trash_root
        ? [await _resolveAllowedTrashRoot(body.trash_root)]
        : await _allowedTrashRoots();
      const seenPhysicalRoots = new Set();
      const roots = requestedRoots.filter((root) => {
        const key = String(root.physicalPath || root.path).toLowerCase();
        if (seenPhysicalRoots.has(key)) return false;
        seenPhysicalRoots.add(key);
        return true;
      });
      const durable = window.MeldexCloudIdentityClaimAftercare?.durableDelete;
      if (!durable) throw Object.assign(new Error('完全削除journalを利用できません'), { status: 503 });
      try { return await durable(provider, {
        operationId: body?.confirmationToken || body?.confirmation_token,
        operation: 'empty-trash', payload: { trash_roots: roots.map(root => root.path) },
        prepare: async () => {
          const confirmationItems = [];
          const entries = [];
          for (const trashRoot of roots) {
            const trash = await _resolveEntryHandle(provider, trashRoot.path);
            if (!trash || trash.kind !== 'directory') continue;
            for (const entry of await _listDirectoryEntries(provider, trashRoot.path)) {
              if (entry.name.endsWith('._trash_meta.json')) continue;
              const itemPath = _joinPath(trashRoot.path, entry.name);
              const metaPath = itemPath + '._trash_meta.json';
              const meta = await _readJsonSafe(provider, metaPath, null);
              const originalPath = _normalizeFolderPath(meta?.original_path || '');
              if (!originalPath) throw new Error('削除元情報を確認できない項目があるためゴミ箱を空にできません');
              confirmationItems.push({ path: originalPath,
                kind: entry.handle.kind === 'directory' ? 'folder' : 'file', physicalPath: itemPath });
              const collected = await _collectCloudIdentityCandidates(
                provider, itemPath, entry.handle.kind, originalPath,
                { includeCompletedImageClaims: true },
              );
              entries.push({ trash_path: itemPath, meta_path: metaPath,
                identity_claims: { boundary: collected.boundary,
                  target_path: collected.target_path, items: collected.items } });
            }
          }
          const consumed = confirmationItems.length
            ? await _consumeCloudDeleteConfirmation(provider, body, confirmationItems, 'permanent') : null;
          return { confirmation_items: confirmationItems, receipt: consumed?.receipt || null, entries };
        },
        steps: intent => intent.entries.flatMap((entry, index) => [{
          name: `${index}:physical-delete`, run: async () => {
            if (!(await _pathExists(provider, entry.trash_path))) return { ok: true, already_missing: true };
            if (!intent.receipt) throw new Error('削除直前の確認情報がありません');
            await window.MeldexCloudDeleteConfirmation.revalidateProviderDelete({
              provider, receipt: intent.receipt,
              items: intent.confirmation_items.filter(item => item.physicalPath === entry.trash_path),
            });
            await _removeEntry(provider, entry.trash_path);
            return { ok: true };
          },
        }, { name: `${index}:identity-claims`, run: () => (
          _tombstoneCollectedCloudIdentities(entry.identity_claims, provider)
        ) }, { name: `${index}:trash-metadata`, run: async () => {
          if (await _pathExists(provider, entry.meta_path)) await _removeEntry(provider, entry.meta_path);
          return { ok: true };
        } }]),
        result: intent => ({ ok: true, removed: intent.entries.length,
          trash_roots: roots.map(root => root.path) }),
      }); } catch (cause) {
        const error = new Error('ゴミ箱を完全に空にできませんでした（1件）');
        error.code = 'trash_empty_partial_failure';
        error.failures = [{ trash_root: '', name: '', error: cause?.message || String(cause) }];
        throw error;
      }
    }

    if (pathname === '/server-info' && method === 'GET') return { local_ip: 'ブラウザ版ではローカルIPは利用しません' };
    if (pathname === '/autostart' && method === 'GET') return { supported: false, enabled: false };
    if (pathname === '/autostart' && method === 'POST') return { ok: false, supported: false };
    if (pathname === '/chat/config' && method === 'GET') return _llmConfigShape();
    if (pathname === '/chat/config' && (method === 'PUT' || method === 'POST')) return { ok: false, unsupported: true };
    if (pathname === '/extensions/status' && method === 'GET') return { pillow: false, clip: false, caldav: false };
    if (pathname === '/extensions/install' && method === 'POST') return { ok: false, error: 'ブラウザ版では拡張インストールに対応していません' };
    if (pathname === '/caldav/info' && method === 'GET') return { url: '', instructions: { iphone: '', thunderbird: '', google: '' } };
    if (pathname === '/caldav/sync-to-ics' && method === 'POST') return { ok: false, synced: 0 };
    if (pathname === '/caldav/sync-from-ics' && method === 'POST') return { ok: false, imported: 0, updated: 0 };
    if (pathname === '/auth/users' && method === 'GET') return [];
    if (pathname === '/auth/me' && method === 'GET') {
      const username = url.searchParams.get('username') || 'anonymous';
      const state = window.MeldexRuntimeAdapter?.getWorkspaceState?.() || {};
      return { user: username, username, role: state.isOwner ? 'owner' : state.access === 'viewer' ? 'viewer' : 'editor' };
    }
    if (pathname === '/pick-folder' && method === 'GET') return { ok: false, needManualInput: true };

    return NOT_HANDLED;
  });
  window.MeldexCloudIdentityCopyTransaction = Object.freeze({
    copyPath: _copyPathWithIdentityTransaction,
  });
})();
