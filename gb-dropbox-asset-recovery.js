/* Dropbox file-operation hooks for asset identity, tag following and recovery. */
(function () {
  'use strict';

  const internals = window.__MeldexPwaDataAccessInternals;
  const hooks = window.__MeldexPwaPathMutationHooks;
  const identity = window.MeldexDropboxAssetIdentity;
  const managedJson = window.MeldexDropboxManagedJson;
  if (!internals || !Array.isArray(hooks) || !identity || !managedJson) return;

  const {
    _normalizeFolderPath,
    _requirePwaProvider,
  } = internals;
  const ASSIGNMENTS_FILE = '.meldex/global-tags.json';
  const RECOVERY_ROOT = '.meldex/asset-recovery';
  const APPLIED_OPERATION_LIMIT = 256;

  function randomId() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    return `${Date.now().toString(36)}${Math.random().toString(16).slice(2)}`;
  }

  function matchesPath(path, root, isFolder) {
    const value = identity.normalizePath(path);
    const base = identity.normalizePath(root);
    return value === base || (isFolder && value.startsWith(base + '/'));
  }

  function mappedPath(path, oldPath, newPath) {
    const value = identity.normalizePath(path);
    const oldRoot = identity.normalizePath(oldPath);
    const nextRoot = identity.normalizePath(newPath);
    return nextRoot + value.slice(oldRoot.length);
  }

  function assignmentPaths(store, oldPath, isFolder) {
    const paths = new Set();
    Object.values(store.asset_locators || {}).forEach(path => {
      if (matchesPath(path, oldPath, isFolder)) paths.add(identity.normalizePath(path));
    });
    Object.keys(store.assignments || {}).forEach(path => {
      if (matchesPath(path, oldPath, isFolder)) paths.add(identity.normalizePath(path));
    });
    if (!paths.size && oldPath) paths.add(identity.normalizePath(oldPath));
    return [...paths];
  }

  function assetAtPath(store, path) {
    const normalized = identity.normalizePath(path);
    return Object.entries(store.asset_locators || {})
      .find(([, value]) => identity.normalizePath(value) === normalized)?.[0] || '';
  }

  function removeProjection(store, path) {
    const normalized = identity.normalizePath(path);
    delete store.assignments[normalized];
    delete store.auto_assignments[normalized];
    delete store.legacy_migrations[normalized];
  }

  async function resolveMovedAsset(provider, store, newPath, sourceAssetId, providerId) {
    const resolved = providerId ? identity.resolveFromStore(store, newPath, providerId)
      : await identity.resolveAsset(provider, store, newPath);
    if (!sourceAssetId || sourceAssetId === resolved.asset.asset_id) return resolved;
    const resolvedProviderId = String(resolved.asset.provider_id || '');
    delete resolved.store.asset_assignments[resolved.asset.asset_id];
    delete resolved.store.asset_auto_assignments[resolved.asset.asset_id];
    delete resolved.store.asset_locators[resolved.asset.asset_id];
    if (resolvedProviderId) resolved.store.asset_provider_ids[resolvedProviderId] = sourceAssetId;
    resolved.store.asset_locators[sourceAssetId] = identity.normalizePath(newPath);
    return {
      store: resolved.store,
      asset: {
        ...resolved.asset,
        asset_id: sourceAssetId,
        path: identity.normalizePath(newPath),
      },
    };
  }

  async function applyMove(provider, rawStore, event) {
    let store = identity.normalizeStore(rawStore);
    store.asset_tombstones = store.asset_tombstones
      && typeof store.asset_tombstones === 'object' ? store.asset_tombstones : {};
    const oldPath = identity.normalizePath(event.oldPath || event.path);
    const newPath = identity.normalizePath(event.newPath || event.trashPath);
    const changes = [];
    for (const sourcePath of assignmentPaths(store, oldPath, !!event.isFolder)) {
      const destinationPath = mappedPath(sourcePath, oldPath, newPath);
      const assetAtOriginalPath = assetAtPath(store, sourcePath);
      const providerId = !event.isFolder ? String(event.providerId || '') : '';
      const provenAssetId = providerId ? store.asset_provider_ids[providerId] : '';
      const belongsToOtherAsset = !!providerId && !!assetAtOriginalPath && assetAtOriginalPath !== provenAssetId
        && Object.entries(store.asset_provider_ids).some(([id, assetId]) => id !== providerId && assetId === assetAtOriginalPath);
      const sourceAssetId = provenAssetId || (belongsToOtherAsset ? '' : assetAtOriginalPath);
      if (!sourceAssetId && belongsToOtherAsset) continue;
      const assignmentPath = belongsToOtherAsset ? (store.asset_locators[provenAssetId] || destinationPath) : sourcePath;
      const assigned = identity.assignmentFor(store, assignmentPath, sourceAssetId);
      const resolved = await resolveMovedAsset(provider, store, destinationPath, sourceAssetId, providerId);
      store = identity.projectAssignment(
        resolved.store,
        destinationPath,
        resolved.asset,
        assigned.ids,
        assigned.autoIds,
      );
      if (sourcePath !== destinationPath && !belongsToOtherAsset) removeProjection(store, sourcePath);
      const assetId = String(resolved.asset.asset_id || '');
      if (event.action === 'delete' && assetId) {
        store.asset_tombstones[assetId] = {
          status: 'deleted',
          last_path: sourcePath,
          trash_path: destinationPath,
          deleted_at: new Date().toISOString(),
        };
      } else if (event.action === 'restore' && assetId) {
        delete store.asset_tombstones[assetId];
      }
      changes.push({
        asset_id: assetId,
        before: { path: sourcePath },
        after: { path: destinationPath },
        tag_uids: assigned.ids,
        auto_tag_uids: assigned.autoIds,
      });
    }
    return { store, changes };
  }

  async function applyCopy(provider, rawStore, event) {
    let store = identity.normalizeStore(rawStore);
    store.asset_lineages = store.asset_lineages
      && typeof store.asset_lineages === 'object' ? store.asset_lineages : {};
    const oldPath = identity.normalizePath(event.oldPath);
    const newPath = identity.normalizePath(event.newPath);
    const changes = [];
    for (const sourcePath of assignmentPaths(store, oldPath, !!event.isFolder)) {
      const destinationPath = mappedPath(sourcePath, oldPath, newPath);
      const sourceAssetId = assetAtPath(store, sourcePath);
      const assigned = identity.assignmentFor(store, sourcePath, sourceAssetId);
      const resolved = await identity.resolveAsset(provider, store, destinationPath);
      store = identity.projectAssignment(
        resolved.store,
        destinationPath,
        resolved.asset,
        assigned.ids,
        assigned.autoIds,
      );
      const copiedAssetId = String(resolved.asset.asset_id || '');
      const lineageId = String(store.asset_lineages[sourceAssetId] || sourceAssetId);
      if (copiedAssetId && lineageId) store.asset_lineages[copiedAssetId] = lineageId;
      changes.push({
        asset_id: copiedAssetId,
        before: { path: sourcePath, source_asset_id: sourceAssetId },
        after: { path: destinationPath, lineage_id: lineageId },
        tag_uids: assigned.ids,
        auto_tag_uids: assigned.autoIds,
      });
    }
    return { store, changes };
  }

  async function writeMerged(provider, path, updater, fallbackValue, options) {
    return managedJson.writeMerged(provider, path, updater, fallbackValue, options);
  }

  async function persistEvents(provider, outcomes) {
    const month = new Date().toISOString().slice(0, 7);
    const path = `${RECOVERY_ROOT}/events/${month}.json`;
    await writeMerged(provider, path, current => {
      const source = current && typeof current === 'object' ? current : {};
      const events = source.events && typeof source.events === 'object'
        ? { ...source.events } : {};
      for (const { event, changes } of outcomes) {
        changes.forEach((change, index) => {
          const eventId = `${event.operationId}:${index}`;
          events[eventId] = {
            event_id: eventId, operation: event.action, ...change, recorded_at: new Date().toISOString(),
          };
        });
      }
      return { version: 1, events };
    }, { version: 1, events: {} });
  }

  async function enqueueRetry(provider, event, error) {
    const retryId = String(event.operationId || randomId());
    await managedJson.write(provider, `${RECOVERY_ROOT}/retry/${retryId}.json`, {
      version: 1,
      retry_id: retryId,
      status: 'pending',
      event,
      error: String(error?.message || error || '').slice(0, 1000),
      created_at: new Date().toISOString(),
    });
  }

  function rememberAppliedOperation(store, operationId, changes) {
    const applied = store.asset_recovery_operations
      && typeof store.asset_recovery_operations === 'object'
      ? { ...store.asset_recovery_operations } : {};
    applied[operationId] = {
      applied_at: new Date().toISOString(),
      changes,
    };
    const entries = Object.entries(applied)
      .sort((left, right) => String(left[1]?.applied_at || '')
        .localeCompare(String(right[1]?.applied_at || '')));
    store.asset_recovery_operations = Object.fromEntries(
      entries.slice(Math.max(0, entries.length - APPLIED_OPERATION_LIMIT)),
    );
    return store;
  }

  async function applyTrackedMutation(provider, current, event, locatedPaths) {
    const oldPath = identity.normalizePath(event.oldPath || event.path);
    const newPath = identity.normalizePath(event.newPath || event.trashPath);
    if (event.action !== 'copy' && oldPath === newPath) return { store: current, changes: [], noop: true };
    const previous = current?.asset_recovery_operations?.[event.operationId];
    if (previous && Object.hasOwn(current.asset_recovery_operations, event.operationId)) {
      return { store: current, changes: Array.isArray(previous.changes) ? previous.changes : [], deduplicated: true };
    }
    if (['move', 'rename'].includes(event.action) && !event.isFolder
        && /^id:[A-Za-z0-9_-]+$/.test(String(event.providerId || ''))
        && !current?.asset_provider_ids?.[event.providerId]
        && !Object.hasOwn(current?.assignments || {}, oldPath)
        && !Object.hasOwn(current?.auto_assignments || {}, oldPath)
        && !Object.hasOwn(current?.legacy_migrations || {}, oldPath)
        && !locatedPaths().has(oldPath)) {
      return { store: current, changes: [], noop: true };
    }
    const result = event.action === 'copy' ? await applyCopy(provider, current, event) : await applyMove(provider, current, event);
    if (['move', 'rename'].includes(event.action) && !result.changes.length) return { store: current, changes: [], noop: true };
    return { ...result, store: rememberAppliedOperation(result.store, event.operationId, result.changes) };
  }

  async function handleMutations(events, providerOverride) {
    const provider = providerOverride || await _requirePwaProvider('readwrite');
    const normalizedEvents = events.map(event => ({ ...event, operationId: event.operationId || randomId() }));
    try {
      let outcomes;
      const update = async current => {
        outcomes = [];
        let store = current;
        let locators;
        const locatedPaths = () => locators ||= new Set(Object.values(store?.asset_locators || {}).map(identity.normalizePath));
        for (const event of normalizedEvents) {
          const result = await applyTrackedMutation(provider, store, event, locatedPaths);
          if (store !== result.store) locators = null;
          store = result.store;
          outcomes.push({ event, changes: result.changes, noop: result.noop, deduplicated: result.deduplicated });
        }
        if (store === current) return current;
        return {
          ...store,
          version: Math.max(5, Number(store.version || 0)),
          updated_at: new Date().toISOString(),
          assignment_revision: randomId(),
        };
      };
      const fallbackStore = { version: 5, assignments: {}, auto_assignments: {} };
      if (typeof managedJson.writeMovedAssignmentsOrMerged === 'function') {
        // 割り当て索引の確認を1回にまとめた書き込み（索引を2回読まない）
        await managedJson.writeMovedAssignmentsOrMerged(provider, normalizedEvents, update, fallbackStore, { skipUnchanged: true });
      } else if (!await managedJson.writeMovedAssignments?.(provider, normalizedEvents, update)) {
        await writeMerged(provider, ASSIGNMENTS_FILE, update, fallbackStore, { skipUnchanged: true });
      }
      const recorded = outcomes.filter(item => !item.noop);
      if (recorded.length) await persistEvents(provider, recorded);
      return outcomes.map(item => item.noop ? { ok: true, tracked: 0, noop: true }
        : { ok: true, tracked: item.changes.length, deduplicated: !!item.deduplicated });
    } catch (error) {
      let retryQueued = true;
      for (const event of normalizedEvents) {
        try { await enqueueRetry(provider, event, error); }
        catch (retryError) {
          retryQueued = false;
          console.warn('[asset-recovery] 保守キューへの登録にも失敗しました', retryError);
        }
      }
      const wrapped = new Error(retryQueued
        ? 'タグ追従を保守キューへ登録しました'
        : 'タグ追従を記録できませんでした。「タグのメンテナンス」で差分照合してください');
      wrapped.code = 'asset_recovery_deferred';
      wrapped.retryQueued = retryQueued;
      wrapped.cause = error;
      throw wrapped;
    }
  }

  async function handleMutation(event, provider) {
    if (event.action !== 'copy'
        && identity.normalizePath(event.oldPath || event.path) === identity.normalizePath(event.newPath || event.trashPath)) {
      return { ok: true, tracked: 0, noop: true };
    }
    return (await handleMutations([event], provider))[0];
  }

  hooks.push(event => event.deferAssetTracking ? undefined : handleMutation(event));
  window.MeldexDropboxAssetRecovery = { handleMutation, handleMutations };
})();
