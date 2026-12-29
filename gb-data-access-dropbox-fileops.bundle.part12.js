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
          typeof _resumeBoundAnnotationMove !== 'function' ? null : _runPostMutationStep(failures, 'annotations', () =>
            _resumeBoundAnnotationMove(provider, { ...event, providerId, providerRev: plan.selected.intent.provider_rev,
              checkWorkspace: plan.checkWorkspace })),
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
        ...(kind === 'file' && typeof _resumeBoundAnnotationMove === 'function' ? [{
          name: 'annotations', run: () => _resumeBoundAnnotationMove(provider, {
            ...mapping, providerId: destinationId, providerRev: selected.intent.provider_rev,
          }),
        }] : []),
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
