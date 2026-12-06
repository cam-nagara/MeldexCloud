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
        // 版の履歴・CSVの付随ファイル・保存したパス・ロック等の保護情報とタグ・アノテートは、それぞれ別の
        // 管理データを書き換え、互いの結果を使わない。順番に1つずつ待たず同時に行う（Dropboxの往復を重ねない）。
        await Promise.all([
          _runPostMutationStep(failures, 'version-history', () =>
            _relocateVersionHistory(provider, oldPath, newPath, false, { providerId })),
          _runPostMutationStep(failures, 'csv-sidecars', () =>
            _relocateCsvSidecars(provider, oldPath, newPath, false, false, { recovering: true })),
          deferStoredPaths ? null : _runPostMutationStep(failures, 'stored-paths', () => (typeof _rewriteStoredPathsForProvider === 'function'
            ? _rewriteStoredPathsForProvider(provider, oldPath, newPath, false)
            : Promise.resolve(_rewriteStoredPaths(oldPath, newPath, false)))),
          _runPathMutationHooksSafe({ ...event, providerId, operationId }, failures),
          _runPostMutationStep(failures, 'annotations', () =>
            _updateAnnotationsForPathMutation(provider, event)),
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
      const annotationPlan = await _prepareAnnotationsForPathMutation(provider, {
        action: 'move', oldPath: sourcePath, newPath: destPath, isFolder: kind === 'directory',
      });
      let relocate = { rewritten_count: 0, failed_count: 0, rewritten_paths: [], truncated: false };
      const fastAftercare = [
        { name: 'version-history', run: () => _relocateVersionHistory(provider, sourcePath, destPath, kind === 'directory', { providerId: destinationId }) },
        { name: 'csv-sidecars', run: () => _relocateCsvSidecars(provider, sourcePath, destPath, kind === 'directory', false, { recovering: true }) },
        { name: 'stored-paths', run: () => (typeof _rewriteStoredPathsForProvider === 'function'
          ? _rewriteStoredPathsForProvider(provider, sourcePath, destPath, kind === 'directory')
          : Promise.resolve(_rewriteStoredPaths(sourcePath, destPath, kind === 'directory'))) },
        { name: 'path-mutation-hooks', run: async () => {
          const warnings = [];
          await _runPathMutationHooksSafe({ action: 'move', ...mapping, providerId: destinationId, operationId }, warnings);
          if (warnings.length) throw new Error('移動後の関連データを更新できませんでした');
        } },
        { name: 'annotations', run: () => _updateAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: destPath, isFolder: kind === 'directory',
          annotationPlan,
        }) },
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
        const cachedDropboxSource = (itemPath, expectedId) => {
          if (!(provider._metaCache instanceof Map) || !provider._metaCache.has(itemPath)) return undefined;
          const meta = provider._metaCache.get(itemPath);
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
          if (typeof provider._cachedListEntries === 'function') {
            try {
              const rows = provider._cachedListEntries(folderPath);
              if (Array.isArray(rows)) return rows.some(row => String(row?.name || '').toLowerCase() === needle);
            } catch (_) {}
          }
          if (provider._listCache instanceof Map) {
            const cached = provider._listCache.get(folderPath);
            const rows = Array.isArray(cached) ? cached : cached?.entries;
            if (Array.isArray(rows)) return rows.some(row => String(row?.name || '').toLowerCase() === needle);
          }
          return false;
        };
        const resolveFastDestinationFolder = async () => {
          if (!destFolder) return { kind: 'directory', path: '' };
          const cachedMeta = provider._metaCache instanceof Map ? provider._metaCache.get(destFolder) : null;
          if (cachedMeta?.['.tag'] === 'folder') {
            return { kind: 'directory', path: destFolder, meta: cachedMeta };
          }
          if (typeof provider._cachedListEntries === 'function') {
            try {
              if (Array.isArray(provider._cachedListEntries(destFolder))) {
                return { kind: 'directory', path: destFolder };
              }
            } catch (_) {}
          }
          if (provider._listCache instanceof Map && provider._listCache.has(destFolder)) {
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
              const cachedRows = typeof provider._cachedListEntries === 'function' ? provider._cachedListEntries(destFolder) : null;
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
            const isManagedDoc = !isFolder && FAST_DOC_RE.test(sourcePath);
            const isCsvFile = !isFolder && FAST_CSV_RE.test(sourcePath);
            const needsTail = isFolder || isManagedDoc || isCsvFile || needsProviderFolderLinks;
            if (needsTail) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                const tasks = [];
                if (isFolder || isManagedDoc) {
                  tasks.push(_runPostMutationStep(tailWarnings, 'version-history', () =>
                    _relocateVersionHistory(provider, sourcePath, effectiveDestPath, isFolder, { providerId })));
                  tasks.push(_runPostMutationStep(tailWarnings, 'annotations', () =>
                    _updateAnnotationsForPathMutation(provider, {
                      action: 'move', oldPath: sourcePath, newPath: effectiveDestPath, isFolder, annotationPlan: null,
                    })));
                }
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
            const cachedRows = typeof provider._cachedListEntries === 'function' ? provider._cachedListEntries(destFolder) : null;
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
            const docOrFolderVersionMoves = [];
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
              const isManagedDoc = !mapping.isFolder && FAST_DOC_RE.test(m.sourcePath);
              const isCsvFile = !mapping.isFolder && FAST_CSV_RE.test(m.sourcePath);
              const itemNeedsTail = mapping.isFolder || isManagedDoc || isCsvFile || needsProviderFolderLinks;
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
              if (mapping.isFolder || isManagedDoc) {
                docOrFolderVersionMoves.push({ mapping, warnings: [], value, operationId: m.operationId });
              }
              if (mapping.isFolder || isCsvFile) {
                csvOrFolderMoves.push(mapping);
              }
              results[m.itemIndex] = { ok: true, path: m.rawPath, value };
            }
            if (docOrFolderVersionMoves.length || csvOrFolderMoves.length || needsProviderFolderLinks) {
              enqueueFastBackgroundTail(async () => {
                const tailWarnings = [];
                if (docOrFolderVersionMoves.length) {
                  await _runPostMutationStep(tailWarnings, 'version-history', () =>
                    _relocateMovedVersionHistory(provider, docOrFolderVersionMoves));
                  await Promise.all(docOrFolderVersionMoves.map(({ mapping }) =>
                    _runPostMutationStep(tailWarnings, 'annotations', () =>
                      _updateAnnotationsForPathMutation(provider, {
                        action: 'move', oldPath: mapping.oldPath, newPath: mapping.newPath,
                        isFolder: mapping.isFolder, annotationPlan: null,
                      }))));
                }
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
        // Post-move annotation updates read their own plan (as the recovery
        // worker does), so a move that answers early skips this pre-move read.
        const answersEarly = !!tailSink && !!journalRecord;
        const annotationPlan = deferAftercare || answersEarly ? null : await _prepareAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: destPath,
          isFolder: source.kind === 'directory',
        });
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
        if (!versionMoves) {
        // Existing path-only records cannot be safely selected by the new
        // path until they are rewritten. Keep this synchronous for the
        // forward path; aliases remain the compatibility route for old-path
        // reads during recovery and for provider-ID records.
        await _runPostMutationStep(warnings, 'version-history', () =>
          _relocateVersionHistory(provider, sourcePath, effectiveDestPath, source.kind === 'directory', { providerId }));
        }
        await _runPostMutationStep(warnings, 'csv-sidecars', () => (
          _relocateCsvSidecars(provider, sourcePath, effectiveDestPath, source.kind === 'directory', false, { recovering: physicalAlreadyApplied && identityMatches })
        ));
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
        await _runPostMutationStep(warnings, 'annotations', () => _updateAnnotationsForPathMutation(provider, {
          action: 'move', oldPath: sourcePath, newPath: effectiveDestPath,
          isFolder: source.kind === 'directory', annotationPlan,
        }));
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
          if (!(provider._metaCache instanceof Map) || !provider._metaCache.has(itemPath)) return undefined;
          const meta = provider._metaCache.get(itemPath);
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
