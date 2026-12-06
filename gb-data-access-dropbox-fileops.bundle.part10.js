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

    const _completedDirectCopyOps = new Map();

    async function runDirectDropboxCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      const memKey = `${provider?.getVaultPath?.() || ''}|${operation}|${operationId}`;
      const memoized = _completedDirectCopyOps.get(memKey);
      if (memoized && JSON.stringify(memoized.payload) === JSON.stringify(payload)) {
        return JSON.parse(JSON.stringify(memoized.response));
      }
      const { destPath, destName } = await chooseDestination();
      await window.MeldexFileLockStore?.requireUnlocked?.(provider, destPath, {
        action: 'copy-destination',
        includeDescendants: source.kind === 'directory',
      });
      const transaction = await _copyPathWithIdentityTransaction(
        provider,
        payload.path,
        destPath,
        source.kind,
        { includeFormContent: options.includeFormContent === true },
      );
      const ownership = transaction.ownership;
      const formContent = transaction.form_content || null;
      if (!ownership?.id || (source.kind !== 'directory' && !ownership?.rev)) {
        throw new Error('Cloud複製先のprovider identityを確認できません');
      }
      try {
        window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
          operation_id: operationId, source_path: payload.path, new_path: destPath,
          new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
          ...(formContent ? { form_content: formContent } : {}),
        } }));
      } catch (error) { console.warn('[copy] 公開済みの表示通知に失敗', error); }
      if (source.kind === 'directory' || /\.csv$/i.test(payload.path)) {
        await _relocateCsvSidecars(
          provider, payload.path, destPath, source.kind === 'directory', true,
          { destinationProviderId: source.kind === 'file' ? String(ownership.id || '') : '' },
        );
      }
      await _runPathMutationHooks({
        action: 'copy', oldPath: payload.path, newPath: destPath,
        isFolder: source.kind === 'directory', operationId,
      });
      await _claimPublishedCloudIdentities(provider, destPath, source.kind, {
        publishedSnapshots: transaction.publishedSnapshots || null,
        publishedImageMeta: transaction.publishedImageMeta || null,
        manifestEntries: transaction.manifestEntries || null,
      });
      const result = {
        ok: true,
        operation_id: operationId,
        new_path: destPath,
        new_name: source.kind === 'file' ? _splitNameAndExt(destName).stem : destName,
        provider_id: ownership.id,
        provider_rev: ownership.rev,
        manifest_digest: transaction.manifest_digest || '',
      };
      const response = formContent ? { ...result, form_content: formContent } : result;
      if (_completedDirectCopyOps.size >= 256) {
        _completedDirectCopyOps.delete(_completedDirectCopyOps.keys().next().value);
      }
      _completedDirectCopyOps.set(memKey, { payload: JSON.parse(JSON.stringify(payload)), response: JSON.parse(JSON.stringify(response)) });
      return response;
    }

    async function runCloudIdentityCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options = {}) {
      if (!operationId) throw Object.assign(new Error('operation_id は必須です'), { status: 400 });
      const BrowserStorageProvider = window.MeldexStorageAdapter?.BrowserStorageProvider;
      if (BrowserStorageProvider && provider instanceof BrowserStorageProvider) {
        const journal = window.MeldexCloudCopyOperationJournal;
        if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
        return runBrowserCopyOperation(journal, provider, operation, operationId, payload, source, chooseDestination, options);
      }
      if (Boolean(provider && typeof provider._dropboxLocation === 'function')) {
        return runDirectDropboxCopyOperation(provider, operation, operationId, payload, source, chooseDestination, options);
      }
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!journal) throw Object.assign(new Error('Cloudファイル操作履歴を利用できません'), { status: 503 });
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
      const isDropboxDirectCopy = Boolean(provider && typeof provider._dropboxLocation === 'function');
      const journal = window.MeldexCloudCopyOperationJournal;
      if (!isDropboxDirectCopy && (!journal?.prepareBatch || !journal?.completeBatch)) {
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
          };
        }
      }
      if (!resolvedItems.length) {
        const failed = results.filter(row => !row?.ok);
        return { ok: false, results, failed };
      }
      const batchWriteSession = {};
      const preparedBatch = isDropboxDirectCopy
        ? { completed: new Map(), prepared: new Map() }
        : await journal.prepareBatch(provider, 'copy-batch', batchJournalEntries, batchWriteSession);
      const pendingItems = [];
      const storeReads = new Map();
      for (const item of resolvedItems) {
        if (preparedBatch.completed.has(item.operationId)) {
          results[item.index] = { ok: true, path: item.sourcePath, value: preparedBatch.completed.get(item.operationId) };
          continue;
        }
        const stored = preparedBatch.prepared.get(item.operationId);
        if (stored?.intent?.destination) {
          item.destPath = String(stored.intent.destination);
          item.destName = _basename(item.destPath);
          item.intent = stored.intent;
        }
        try {
          await window.MeldexFileLockStore?.requireUnlocked?.(provider, item.destPath, {
            action: 'copy-destination', includeDescendants: item.kind === 'directory', storeReads,
          });
        } catch (error) {
          results[item.index] = { ok: false, path: item.sourcePath, status: Number(error?.status) || 500,
            detail: error?.message || '複製先の編集ロックを確認できません' };
          continue;
        }
        pendingItems.push(item);
      }
      // Classify items into server-side batch copyable (binaries & plain folders) vs identity text/mixed folders.
      const directBatchCalls = [];
      const transactionItems = [];
      const canBatchServerSide = _supportsDirectContentHashCopy(provider) && typeof provider.copyPathsBatch === 'function';
      if (canBatchServerSide) {
        await Promise.all(pendingItems.map(async item => {
          if (item.kind === 'file') {
            if (_isIdentityTextPath(item.destPath)) transactionItems.push(item);
            else directBatchCalls.push(item);
            return;
          }
          try {
            const manifest = await _boundedCloudFolderManifest(provider, item.sourcePath);
            if (manifest.some(row => row.kind !== 'directory' && _isIdentityTextPath(row.path))) {
              transactionItems.push(item);
            } else {
              directBatchCalls.push(item);
            }
          } catch (manifestErr) {
            item.earlyError = manifestErr;
            transactionItems.push(item);
          }
        }));
      } else {
        transactionItems.push(...pendingItems);
      }
      const executed = new Map();
      if (directBatchCalls.length === 1) {
        transactionItems.push(directBatchCalls[0]);
      } else if (directBatchCalls.length >= 2) {
        const batchRows = await provider.copyPathsBatch(
          directBatchCalls.map(item => ({ from_path: item.sourcePath, to_path: item.destPath })),
          { autorename: false, createParent: false, perEntryAccessErrors: true },
        );
        await Promise.all(directBatchCalls.map(async (item, idx) => {
          const row = batchRows[idx];
          if (!row?.ok) {
            executed.set(item.operationId, { ok: false, error: row?.error || new Error('一括コピーに失敗しました') });
            return;
          }
          const ownership = _providerObjectRevision(row.metadata || null);
          if (item.kind === 'directory') {
            const proof = await _cloudFolderIdentityProof(provider, item.destPath, null, ownership);
            const publishedImageMeta = new Map();
            for (const entry of proof.manifest || []) {
              if (entry.kind !== 'directory' && entry.meta && /\.(?:apng|jpe?g|png|webp)$/i.test(entry.path)) {
                publishedImageMeta.set(entry.path, entry.meta);
              }
            }
            executed.set(item.operationId, {
              ok: true, ownership, manifest_digest: proof.manifest_digest,
              publishedImageMeta, manifestEntries: proof.manifest,
            });
          } else {
            executed.set(item.operationId, {
              ok: true, ownership, manifest_digest: '',
              publishedImageMeta: row.metadata ? new Map([[item.destPath, row.metadata]]) : null,
            });
          }
        }));
      }
      let nextTx = 0;
      const txWorker = async () => {
        while (nextTx < transactionItems.length) {
          const item = transactionItems[nextTx++];
          if (item.earlyError) {
            executed.set(item.operationId, { ok: false, error: item.earlyError });
            continue;
          }
          try {
            const tx = await _copyPathWithIdentityTransaction(provider, item.sourcePath, item.destPath, item.kind, {});
            executed.set(item.operationId, {
              ok: true,
              ownership: tx.ownership,
              manifest_digest: tx.manifest_digest || '',
              publishedSnapshots: tx.publishedSnapshots || null,
              publishedImageMeta: tx.publishedImageMeta || null,
              manifestEntries: tx.manifestEntries || null,
            });
          } catch (txErr) {
            executed.set(item.operationId, { ok: false, error: txErr });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, transactionItems.length) }, txWorker));
      const completionEntries = [];
      let nextAftercare = 0;
      const aftercareWorker = async () => {
        while (nextAftercare < pendingItems.length) {
          const item = pendingItems[nextAftercare++];
          const outcome = executed.get(item.operationId);
          if (!outcome?.ok) {
            const err = outcome?.error;
            results[item.index] = {
              ok: false, path: item.sourcePath, status: Number(err?.status) || 500,
              detail: err?.message || '複製に失敗しました',
            };
            continue;
          }
          window.dispatchEvent?.(new CustomEvent('meldex:copy-published', { detail: {
            operation_id: item.operationId, source_path: item.sourcePath, new_path: item.destPath,
            new_name: item.kind === 'file' ? _splitNameAndExt(item.destName).stem : item.destName,
          } }));
          try {
            if (item.kind === 'directory' || /\.csv$/i.test(item.sourcePath)) {
              await _relocateCsvSidecars(provider, item.sourcePath, item.destPath, item.kind === 'directory', true, {
                destinationProviderId: item.kind === 'file' ? String(outcome.ownership?.id || '') : '',
              });
            }
            await _runPathMutationHooks({
              action: 'copy', oldPath: item.sourcePath, newPath: item.destPath,
              isFolder: item.kind === 'directory', operationId: item.operationId,
            });
            await _claimPublishedCloudIdentities(provider, item.destPath, item.kind, {
              publishedSnapshots: outcome.publishedSnapshots,
              publishedImageMeta: outcome.publishedImageMeta,
              manifestEntries: outcome.manifestEntries,
            });
            const value = {
              ok: true,
              operation_id: item.operationId,
              new_path: item.destPath,
              new_name: item.kind === 'file' ? _splitNameAndExt(item.destName).stem : item.destName,
              provider_id: outcome.ownership.id,
              provider_rev: outcome.ownership.rev,
              manifest_digest: outcome.manifest_digest || '',
            };
            const finalIntent = {
              ...item.intent,
              provider_id: outcome.ownership.id,
              provider_rev: outcome.ownership.rev,
              manifest_digest: outcome.manifest_digest || '',
              publish_proof: {
                provider_id: outcome.ownership.id,
                provider_rev: outcome.ownership.rev || '',
                manifest_digest: outcome.manifest_digest || '',
                direct_publish: true,
              },
              aftercare_required: ['csv-sidecars', 'path-mutation-hooks', 'identity-claims'],
              aftercare_completed: ['csv-sidecars', 'path-mutation-hooks', 'identity-claims'],
            };
            completionEntries.push({ operationId: item.operationId, payload: item.payload, intent: finalIntent, result: value });
            results[item.index] = { ok: true, path: item.sourcePath, value };
          } catch (afterErr) {
            results[item.index] = {
              ok: false, path: item.sourcePath, status: Number(afterErr?.status) || 500,
              detail: afterErr?.message || '複製後の関連データ更新に失敗しました',
            };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, pendingItems.length) }, aftercareWorker));
      if (!isDropboxDirectCopy && completionEntries.length) {
        await journal.completeBatch(provider, 'copy-batch', completionEntries);
      }
      const failed = results.filter(row => !row?.ok);
      return { ok: !failed.length, results, failed };
    }

/* === gb-data-access-dropbox-fileops-move-route.js === */
/* gb-data-access-dropbox-fileops move-route continuation. */
    const statMovePath = (provider, path) => provider.statPathFresh?.(path, { skipMissingGuard: true });
    // Old paths of these objects are read through the identity-bound alias:
    // notes, media opened by file URL, and folders whose children resolve
    // through the folder ID. Other types keep synchronous reference updates.
    const DEFERRED_REFERENCE_FILE = /\.(txt|png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac)$/i;
    const canDeferMoveReferences = (path, kind) => kind === 'directory'
      || (kind === 'file' && (/\.md$/i.test(String(path || '')) || DEFERRED_REFERENCE_FILE.test(String(path || ''))));
    // A folder defers only when one recursive Dropbox page proves that every
    // descendant file is a deferrable type. More pages, a failed listing or
    // an unsupported provider keep the synchronous update.
    async function folderAllowsDeferredReferences(provider, folderPath) {
      if (typeof provider?.listFolderTreeOnce !== 'function') return false;
      try {
        const listed = await provider.listFolderTreeOnce(folderPath);
        return listed?.complete === true && Array.isArray(listed.entries)
          && listed.entries.every(entry => entry?.kind === 'directory'
            || (entry?.kind === 'file' && DEFERRED_REFERENCE_FILE.test(String(entry.path || ''))));
      } catch {
        return false;
      }
    }
    const movedEntryName = (path, kind) => (kind === 'directory' ? _basename(path) : _splitNameAndExt(_basename(path)).stem);

    function pendingMoveFollowUp(intent) {
      const pending = ['references'];
      if (intent.alias_publication_pending === true) pending.unshift('path-alias');
      return pending;
    }

    const changedMoveLocation = () => Object.assign(new Error('参照更新中に移動先が変更されました'), {
      status: 409, meldexCode: 'move_reference_location_changed',
    });

    async function mapMoveChunks(rows, mapper) {
      const results = [];
      for (let index = 0; index < rows.length; index += 4) {
        results.push(...await Promise.allSettled(rows.slice(index, index + 4).map(mapper)));
      }
      return results;
    }

    async function verifyMovePlans(plans) {
      const checks = await mapMoveChunks(plans, plan => plan.verify());
      const failure = checks.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }

    async function deferredMovePlan(provider, selected) {
      const { source, destination, provider_id: providerId, alias_scope: scope } = selected.intent;
      const kind = selected.intent.kind === 'directory' ? 'directory' : 'file';
      const alias = window.MeldexCloudPathAlias;
      const workspaceGeneration = provider._folderSnapshotGeneration;
      const locate = () => provider.resolveFileIdentity(providerId, destination, { kind });
      // 移動元が空いたかの確認は、今の場所の確認と互いの結果を使わない。待ち合わせず同時に問い合わせる。
      const sourceNow = statMovePath(provider, source);
      sourceNow?.catch?.(() => {});
      const currentPath = _normalizeFolderPath(await locate());
      if (!currentPath || await alias.scopeForMove(provider, source, currentPath) !== scope) throw changedMoveLocation();
      const mappings = [];
      for (const path of new Set([source, destination])) {
        if (path === currentPath || await (path === source ? sourceNow : statMovePath(provider, path))) continue;
        if (await alias.hasDifferentIdentity(provider, path, providerId)) continue;
        mappings.push({ oldPath: path, newPath: currentPath, isFolder: kind === 'directory' });
      }
      // 保存先の切り替えだけは通信なしで確かめられる。直前に場所を確かめた直後で、間に書き換えが無い時に使う。
      const checkWorkspace = () => {
        if (workspaceGeneration !== provider._folderSnapshotGeneration) throw changedMoveLocation();
      };
      // 今の場所と旧パスが空いていることは、どちらも同じ時点の確認で足りる。1つずつ待たず同時に問い合わせる。
      const verifyMoveLocation = async () => {
        checkWorkspace();
        const [located, ...occupied] = await Promise.all([
          locate(), ...mappings.map(({ oldPath }) => statMovePath(provider, oldPath)),
        ]);
        if (_normalizeFolderPath(located) !== currentPath || occupied.some(Boolean)) throw changedMoveLocation();
        checkWorkspace();
      };
      return { selected, mappings, verify: verifyMoveLocation, checkWorkspace };
    }

    // A single same-scope file move can return as soon as Dropbox confirms the
    // physical move. Its remaining path updates run here, bound to the file's
    // current location: an immediate Undo/Redo maps every endpoint of this
    // operation to wherever the provider identity is now, so retries converge.
    async function runDeferredMoveAftercare(provider, plan, { verified = false, aliasesVerifyAfter = false, deferStoredPaths = false } = {}) {
      const providerId = String(plan.selected.intent.provider_id || '');
      const operationId = plan.selected.operation_id;
      // 計画を作った時に場所を確かめたばかりで、まだ何も書き換えていなければ、同じ確認を繰り返さない
      // （以前は1回の後処理で同じファイルの場所を最大5回確かめ、Dropboxでは1回ごとに約1秒待っていた）。
      if (verified) plan.checkWorkspace();
      else await plan.verify();
      for (const { oldPath, newPath } of plan.mappings) {
        const failures = [];
        const event = { action: 'move', oldPath, newPath, isFolder: false };
        await Promise.all([
          _runPostMutationStep(failures, 'csv-sidecars', () =>
            _relocateCsvSidecars(provider, oldPath, newPath, false, false, { recovering: true })),
          deferStoredPaths ? null : _runPostMutationStep(failures, 'stored-paths', () => (typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, false)
            : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, false)))),
          _runPathMutationHooksSafe({ ...event, providerId, operationId }, failures),
        ]);
        if (failures.length) {
          throw Object.assign(new Error('移動後の関連データを更新できませんでした'), {
            status: 409, meldexCode: 'move_aftercare_incomplete', warnings: failures,
          });
        }
      }
      // 続けて旧パスの対応表を書く時は、その記録の直前に新しい場所の中身と旧パスが空いていることを
      // 改めて確かめる。同じ確認をここで重ねない（保存先の切り替えだけは通信なしで確かめる）。
      if (aliasesVerifyAfter) plan.checkWorkspace();
      else await plan.verify();
    }

    // Lock and protection hooks write independent management documents. On
    // the response path of a deferred move they run side by side instead of
    // one Dropbox round trip after another.
    async function runPathHooksTogether(event, warnings) {
      const hooks = window.__MeldexPwaPathMutationHooks;
      if (!Array.isArray(hooks)) return _runPathMutationHooksSafe(event, warnings);
      const settled = await Promise.allSettled([...hooks].map(hook => Promise.resolve().then(() => hook(event))));
      const errors = settled.filter(row => row.status === 'rejected').map(row => row.reason);
      if (errors.length) {
        console.warn('[cloud-move] パス変更後の保護メタデータ更新に失敗しました', errors);
        warnings.push({ stage: 'path-mutation-hooks', message: 'パス変更後の保護メタデータ更新に失敗しました', code: '' });
      }
    }

    function moveCompletion(plan, relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false }) {
      const { source, destination, provider_id: providerId, provider_rev: revision } = plan.selected.intent;
      const kind = plan.selected.intent.kind === 'directory' ? 'directory' : 'file';
      const operationId = plan.selected.operation_id;
      return {
        operationId,
        payload: { path: source, destination, kind, provider_id: providerId,
          provider_rev: revision, aftercare_completed: [] },
        result: { ok: true, operation_id: operationId, new_path: destination, provider_id: providerId,
          new_name: movedEntryName(destination, kind), file_id: _fnvFileId(destination), relocate },
      };
    }

    async function finishDeferredMoveReferences(provider, journal, selected, related = []) {
      const group = selected.intent.reference_batch_id;
      const candidates = group ? await journal.listMoveReferenceBatch(provider, group) : [selected];
      if (!group && selected.intent.aftercare_deferred && selected.intent.kind === 'file'
          && typeof _rewriteStoredPathsBatchForProvider === 'function' && typeof journal.completeBatch === 'function') {
        const occupied = new Set([selected.intent.source, selected.intent.destination].map(path => path.toLowerCase()));
        const identities = new Set([selected.intent.provider_id]);
        for (const record of related) {
          const intent = record.intent;
          if (record.operation_id === selected.operation_id || record.state !== 'prepared'
              || intent.kind !== 'file' || intent.reference_batch_id
              || intent.reference_rewrite_pending !== true || intent.aftercare_deferred !== true
              || intent.alias_scope !== selected.intent.alias_scope || identities.has(intent.provider_id)) continue;
          const paths = [intent.source, intent.destination].map(path => path.toLowerCase());
          if (paths.some(path => occupied.has(path))) continue;
          paths.forEach(path => occupied.add(path));
          identities.add(intent.provider_id);
          candidates.push(record);
        }
      }
      const checks = await mapMoveChunks(candidates, record => deferredMovePlan(provider, record));
      const plans = checks.filter(result => result.status === 'fulfilled').map(result => result.value);
      if (!plans.length || (!group && !plans.some(plan => plan.selected.operation_id === selected.operation_id))) {
        throw checks[0]?.reason || changedMoveLocation();
      }
      const plansByPath = new Map();
      const mappings = [];
      const aliases = new Map();
      for (const plan of plans) {
        const providerId = plan.selected.intent.provider_id;
        for (const mapping of plan.mappings) {
          const key = mapping.oldPath.toLowerCase();
          const previous = plansByPath.get(key);
          if (previous && (previous.selected.intent.provider_id !== providerId
              || !previous.mappings.some(edge => edge.oldPath === mapping.oldPath && edge.newPath === mapping.newPath))) {
            throw changedMoveLocation();
          }
          if (!previous) {
            plansByPath.set(key, plan);
            mappings.push(mapping);
          }
          if (plan.selected.intent.alias_publication_pending === true) aliases.set(key, { ...mapping, providerId });
        }
      }
      // 計画を作る時に、全件の今の場所と旧パスが空いていることを確かめたばかり（まだ何も書き換えていない）。
      let verifiedSinceWrite = true;
      // 旧パスの対応表は、記録する直前に旧パスが空いていて新しい場所に同じファイルがあることを1件ずつ確かめる。
      // 1件の移動で全ての旧パスを記録する時は、それが後処理の後の場所確認を兼ねる。
      const combinedSingles = !group && plans.length > 1;
      if (combinedSingles) {
        // Distinct files can share one folder-link update, alias publication
        // and scan of referring documents.
        for (const plan of plans) {
          await runDeferredMoveAftercare(provider, plan, { deferStoredPaths: true });
        }
        await verifyMovePlans(plans);
        await _rewriteStoredPathsBatchForProvider(provider, mappings);
        verifiedSinceWrite = false;
      }
      const aliasesCoverPlan = plans.length === 1 && plans[0].mappings.length > 0
        && plans[0].mappings.every(mapping => aliases.has(mapping.oldPath.toLowerCase()));
      let aliasesVerifyLocation = false;
      if (!group && !combinedSingles && plans[0].selected.intent.aftercare_deferred === true) {
        await runDeferredMoveAftercare(provider, plans[0], { verified: plans.length === 1, aliasesVerifyAfter: aliasesCoverPlan });
        // 後処理は書き換えの後に場所を確かめ直してから戻る（対応表の記録が確かめる時を除く）
        verifiedSinceWrite = plans.length === 1 && !aliasesCoverPlan;
        aliasesVerifyLocation = aliasesCoverPlan;
      }
      if (aliases.size) {
        if (verifiedSinceWrite || aliasesVerifyLocation) plans.forEach(plan => plan.checkWorkspace());
        else await verifyMovePlans(plans);
        let published;
        try {
          published = await window.MeldexCloudPathAlias.recordBatch(provider, [...aliases.values()]);
        } catch (error) {
          // 後処理の間にファイルが別の場所へ動いた時は、以前と同じ「移動先が変更された」として扱う
          if (aliasesVerifyLocation && error?.meldexCode === 'alias_identity_unproven') throw changedMoveLocation();
          throw error;
        }
        if (published?.count !== aliases.size) throw changedMoveLocation();
      }
      const verifyMoveLocation = paths => {
        if ((!group && !combinedSingles) || !paths?.length) return verifyMovePlans(plans);
        const affected = new Set(paths.map(path => plansByPath.get(path.toLowerCase())));
        if (affected.has(undefined)) throw changedMoveLocation();
        return verifyMovePlans([...affected]);
      };
      const relocate = await _relocateReferencesBatch(provider, mappings, { pathAliases: true, verifyMoveLocation });
      if (relocate.failed_count) throw Object.assign(new Error('移動後の参照更新が残っています'), {
        status: 409, meldexCode: 'move_reference_update_incomplete',
      });
      await verifyMovePlans(plans);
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
