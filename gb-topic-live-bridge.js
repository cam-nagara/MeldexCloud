/* Thin, non-blocking bridge from legacy Sheet paths to the unified Topic store. */
(function initMeldexTopicLiveBridge(global) {
  'use strict';

  if (global.GbTopicLiveBridge) return;

  const DEFAULT_DEBOUNCE_MS = 450;
  const ROOT_CACHE_MS = 10000;
  const inflight = new Map();
  const requestOwners = new WeakMap();
  const saveTimers = new Map();
  const ownerStates = new WeakMap();
  let rootsCache = null;
  let rootsLoadedAt = 0;
  let rootsCurrent;
  let generation = 0;

  function normalizePath(value) {
    return String(value || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  }

  function safeRelative(value) {
    const relative = normalizePath(value).replace(/^\/+/, '');
    const parts = relative.split('/').filter(Boolean);
    if (!parts.length || parts.some((part) => part === '.' || part === '..' || part.includes('\0'))) return '';
    return parts.join('/');
  }

  function rootItems(value) {
    if (Array.isArray(value)) return value;
    return Array.isArray(value?.roots) ? value.roots : [];
  }

  // パスが同じでも保存先や接続モードを切り替えたら以前の応答を使わない。
  function storageGuard() {
    const started = generation;
    const vault = () => normalizePath((typeof state !== 'undefined' ? state : global.state)?.vaultPath);
    const mode = () => global.MeldexRuntimeAdapter?.getMode?.();
    const path = vault(), currentMode = mode();
    return () => started === generation && path === vault() && currentMode === mode();
  }

  async function registeredRoots(force) {
    const now = Date.now();
    if (!force && rootsCache && rootsCurrent() && now - rootsLoadedAt < ROOT_CACHE_MS) return rootsCache;
    if (typeof global.apiFetch !== 'function') return [];
    const current = storageGuard();
    const loaded = rootItems(await global.apiFetch('/outliner-roots', { silentError: true }));
    if (!current()) return [];
    rootsCache = loaded.filter((root) => root && root.visible !== false && root.deleted !== true);
    rootsCurrent = current;
    rootsLoadedAt = now;
    return rootsCache;
  }

  function sourceIdOf(root) {
    return String(root?.sourceId || root?.id || '').trim();
  }

  function rootLocalPath(root) {
    const candidates = [root?.localPath, root?.path];
    for (const value of candidates) {
      const normalized = normalizePath(value);
      if (/^[a-z]:\//i.test(normalized) || normalized.startsWith('//') || normalized.startsWith('/')) return normalized;
    }
    return '';
  }

  function isBelow(path, root) {
    const foldedPath = path.toLocaleLowerCase();
    const foldedRoot = root.toLocaleLowerCase();
    return foldedPath === foldedRoot || foldedPath.startsWith(foldedRoot + '/');
  }

  async function resolveDefaultRootRelativePath(rawPath, roots) {
    const relativePath = safeRelative(rawPath);
    if (!relativePath || typeof global.apiFetch !== 'function') return null;
    let vault;
    try {
      vault = await global.apiFetch('/vault', { silentError: true });
    } catch (_) {
      // 既定ソースの補完解決だけを諦め、明示的な登録パスの処理は継続させる。
      return null;
    }
    const vaultPath = normalizePath(vault?.path);
    if (!vaultPath) return null;
    const matches = roots.map((root) => ({
      sourceId: sourceIdOf(root), path: rootLocalPath(root),
    })).filter((entry) => entry.sourceId && entry.path
      && entry.path.toLocaleLowerCase() === vaultPath.toLocaleLowerCase());
    if (matches.length !== 1) return null;
    return { sourceId: matches[0].sourceId, relativePath, dbPath: rawPath };
  }

  async function resolveRegisteredPath(dbPath, options) {
    const rawPath = normalizePath(dbPath);
    if (!rawPath) return null;
    let roots;
    try {
      roots = await registeredRoots(options?.refreshRoots === true);
    } catch (_) {
      return null;
    }
    // IDs added for local portable archives must not opt existing folder/SQLite
    // sheets into automatic legacy migration. Dropbox's established IDs keep
    // their existing migration behavior.
    // 新形式のボード（.mbrd）は .mel-board の後継の1ファイル形式なので、同じく対象に含める。
    roots = roots.filter((root) => {
      const id = sourceIdOf(root);
      const generatedLocal = !root.provider && (id === 'source' || /^local:[0-9a-f]{64}$/.test(id));
      return !generatedLocal || /\.(mel-(sheet|board)|mbrd)$/i.test(rawPath);
    });
    const registry = global.MeldexSourceFolderRegistry;
    const parsed = registry?.parseSourcePath?.(rawPath);
    if (parsed?.sourceId) {
      const sourceId = String(parsed.sourceId).trim();
      const registered = roots.some((root) => sourceIdOf(root) === sourceId);
      const relativePath = safeRelative(parsed.relativePath);
      return registered && relativePath ? { sourceId, relativePath, dbPath: rawPath } : null;
    }
    if (!/^[a-z]:\//i.test(rawPath) && !rawPath.startsWith('//') && !rawPath.startsWith('/')) {
      return resolveDefaultRootRelativePath(rawPath, roots);
    }
    const matches = roots.map((root) => ({ root, sourceId: sourceIdOf(root), path: rootLocalPath(root) }))
      .filter((entry) => entry.sourceId && entry.path && isBelow(rawPath, entry.path))
      .sort((left, right) => right.path.length - left.path.length);
    if (!matches.length) return null;
    const match = matches[0];
    const relativePath = safeRelative(rawPath.slice(match.path.length));
    return relativePath ? { sourceId: match.sourceId, relativePath, dbPath: rawPath } : null;
  }

  function ownerActive(owner, expectedPath) {
    if (!owner || typeof owner !== 'object') return true;
    const state = ownerStates.get(owner);
    if (state?.destroyed || owner.destroyed) return false;
    return !owner.dbPath || normalizePath(owner.dbPath) === normalizePath(expectedPath);
  }

  function statusOf(error) {
    return Number(error?.status || error?.response?.status || error?.payload?.status || 0);
  }

  async function requestMigration(target, previewOnly, options, current) {
    if (!current()) throw new Error('保存先または表示が変わりました');
    const key = `${target.sourceId}\n${target.relativePath}\n${previewOnly ? 'preview' : 'commit'}`;
    const owner = options?.owner;
    const stamp = `${Number(owner?._topicMutationVersion || 0)}:${Number(owner?._openSeq || 0)}:${Number(owner?._topicSaveVersion || 0)}`;
    if (inflight.has(key)) {
      const pending = inflight.get(key);
      const started = requestOwners.get(pending);
      if (!owner || (started?.owner === owner && started?.stamp === stamp)) return pending;
      // 同じファイルでも、編集や開き直しを挟んだ要求は古い読込結果を共有しない。
      await pending.catch(() => {});
      return requestMigration(target, previewOnly, options, current);
    }
    const request = global.apiPost('/topic-migrations/open', {
      sourceId: target.sourceId,
      relativePath: target.relativePath,
      ...(previewOnly ? { migrationPreview: true } : {}),
    }, { silentError: true }).finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
    inflight.set(key, request);
    requestOwners.set(request, { owner, stamp });
    return request;
  }

  async function migrateTarget(target, options, current) {
    if (typeof global.apiPost !== 'function') return { ok: false, status: 'offline', target };
    const previewOnly = options?.readOnly === true || options?.previewOnly === true;
    try {
      const response = await requestMigration(target, previewOnly, options, current);
      let archive = null;
      const archiveRelativePath = response?.migration?.archiveRelativePath;
      if (current() && !previewOnly && archiveRelativePath) {
        archive = await global.apiPost('/topic-views/migration/open', {
          sourceId: target.sourceId,
          relativePath: archiveRelativePath,
          legacyPath: target.relativePath,
        }, { silentError: true });
        if (current() && archive?.documentId && typeof global.apiFetch === 'function') {
          archive = await global.apiFetch(
            `/topic-views/${encodeURIComponent(archive.documentId)}/snapshot`,
            { silentError: true },
          );
        }
      }
      return { ok: true, mode: previewOnly ? 'preview' : 'commit', response, archive, target };
    } catch (error) {
      if (!previewOnly && [403, 409].includes(statusOf(error))) {
        try {
          const response = await requestMigration(target, true, options, current);
          return { ok: true, mode: 'preview', response, target, error };
        } catch (previewError) {
          return { ok: false, status: 'fallback', error: previewError, target };
        }
      }
      return { ok: false, status: statusOf(error) === 0 ? 'offline' : 'fallback', error, target };
    }
  }

  function recordsFrom(result) {
    const response = result?.response || {};
    if (Array.isArray(result?.archive?.topics)) {
      return result.archive.topics.map(item => item?.record && ({
        ...item.record, topicRef: item.topicRef,
      })).filter(Boolean);
    }
    if (Array.isArray(response?.preview?.topicRecords)) return response.preview.topicRecords;
    const states = response?.migration?.topicStates;
    return states && typeof states === 'object'
      ? Object.values(states).map((state) => state?.record).filter(Boolean)
      : [];
  }

  function viewDocumentFrom(result) {
    return result?.archive?.viewDocument || result?.response?.preview?.viewDocument
      || result?.response?.migration?.viewDocument || null;
  }

  function publish(result, reason, structural = true) {
    const records = recordsFrom(result);
    const legacyNodeTopicIds = {};
    records.forEach((record) => {
      const legacyNodeId = String(record?.legacyNodeId || '').trim();
      if (legacyNodeId && record?.topicId) legacyNodeTopicIds[legacyNodeId] = String(record.topicId);
    });
    const detail = {
      sourceId: result.target.sourceId,
      relativePath: result.target.relativePath,
      dbPath: result.target.dbPath,
      mode: result.mode,
      readOnly: result.mode === 'preview' || result?.archive?.readOnly === true,
      reason: reason || 'open',
      structural: structural !== false,
      topicRecords: records,
      viewDocument: viewDocumentFrom(result),
      checkpoint: result?.archive?.checkpoint || null,
      archiveRelativePath: result?.response?.migration?.archiveRelativePath || '',
      legacyNodeTopicIds,
    };
    if (typeof global.dispatchEvent === 'function') {
      const event = typeof global.CustomEvent === 'function'
        ? new global.CustomEvent('meldex:topic-records-updated', { detail })
        : { type: 'meldex:topic-records-updated', detail };
      global.dispatchEvent(event);
    }
    return detail;
  }

  async function runMigration(dbPath, options, flush) {
    const owner = options?.owner;
    const mutationVersion = Number(owner?._topicMutationVersion || 0);
    const openVersion = Number(owner?._openSeq || 0);
    const saveVersion = Number(owner?._topicSaveVersion || 0);
    const sameStorage = storageGuard();
    const active = () => sameStorage() && ownerActive(owner, dbPath);
    const current = () => active() && owner?.dirty !== true
      && mutationVersion === Number(owner?._topicMutationVersion || 0)
      && openVersion === Number(owner?._openSeq || 0)
      && saveVersion === Number(owner?._topicSaveVersion || 0);
    const stale = target => ({ ok: false, status: active() ? 'superseded' : 'destroyed', target });
    if (!current()) return stale();
    const target = await resolveRegisteredPath(dbPath, options);
    if (!current()) return stale(target);
    if (!target) return { ok: false, status: 'unregistered' };
    if (flush) {
      if (options?.expectedSourceId && target.sourceId !== options.expectedSourceId) return stale(target);
      // 同じ呼出し内で解決した対象だけを使う。別名の照合や先行保存を待った場合は再確認する。
      const matched = [];
      let waited = false;
      for (const [path, pending] of saveTimers) {
        let queued = target;
        if (path !== target.dbPath) {
          waited = true;
          queued = await resolveRegisteredPath(path);
          if (!current()) return stale(target);
        }
        if (queued?.sourceId !== target.sourceId || queued?.relativePath !== target.relativePath
            || saveTimers.get(path) !== pending) continue;
        matched.push([path, pending]);
      }
      const pending = inflight.get(`${target.sourceId}\n${target.relativePath}\ncommit`);
      if (pending) {
        waited = true;
        await pending.catch(() => {});
        if (!current()) return stale(target);
      }
      if (waited) {
        const checked = await resolveRegisteredPath(dbPath, { refreshRoots: true });
        if (!current() || checked?.sourceId !== target.sourceId
            || checked.relativePath !== target.relativePath) return stale(target);
      }
      for (const [path, entry] of matched) {
        if (saveTimers.get(path) !== entry) continue;
        clearTimeout(entry.timer);
        saveTimers.delete(path);
      }
    }
    const result = await migrateTarget(target, options, current);
    if (!current()) return stale(target);
    if (result.ok) result.detail = publish(result, options?.reason, options?.structural !== false);
    else if (result.status === 'fallback' && typeof global.dispatchEvent === 'function'
      && typeof global.CustomEvent === 'function') {
      global.dispatchEvent(new global.CustomEvent('meldex:topic-migration-failed', {
        detail: { dbPath: target.dbPath, status: result.status, message: String(result.error?.message || '') },
      }));
    }
    return result;
  }

  function migrateOpenedSheet(dbPath, options) {
    return runMigration(dbPath, options, false);
  }

  function flushOpenedSheet(dbPath, options) {
    return runMigration(dbPath, { ...options, reason: options?.reason || 'before-transfer' }, true);
  }

  function scheduleAfterSave(dbPath, options) {
    const key = normalizePath(dbPath);
    if (!key) return null;
    const previous = saveTimers.get(key);
    if (previous) clearTimeout(previous.timer);
    const owner = options?.owner;
    const delay = Number.isFinite(options?.debounceMs) ? Math.max(0, options.debounceMs) : DEFAULT_DEBOUNCE_MS;
    // まとめた保存のどれか1つでも名前・構造を変えたら、通知は構造変更として扱う。
    const structural = options?.structural !== false || previous?.structural === true;
    const current = storageGuard();
    const timer = setTimeout(() => {
      saveTimers.delete(key);
      if (!current() || !ownerActive(owner, dbPath)) return;
      void flushOpenedSheet(dbPath, { ...options, structural, reason: 'save', refreshRoots: false });
    }, delay);
    saveTimers.set(key, { timer, owner, structural });
    return timer;
  }

  function destroyOwner(owner) {
    if (!owner || typeof owner !== 'object') return;
    ownerStates.set(owner, { destroyed: true });
    for (const [key, pending] of saveTimers.entries()) {
      if (pending.owner !== owner) continue;
      clearTimeout(pending.timer);
      saveTimers.delete(key);
    }
  }

  function destroy() {
    generation += 1;
    for (const pending of saveTimers.values()) clearTimeout(pending.timer);
    saveTimers.clear();
    inflight.clear();
    rootsCache = null;
    rootsLoadedAt = 0;
  }

  // 一覧の再取得でも load が届く。同じ保存先の再通知で進行中の配置・履歴を中断しない。
  function workspaceKey(activeId, workspaces) {
    return JSON.stringify([activeId || '', (workspaces || []).map(workspace => [
      workspace.id, workspace.dropboxPath, workspace.localPath, workspace.path,
      (Array.isArray(workspace.roots) ? workspace.roots : []).map(root =>
        [root?.id, root?.sourceId, root?.relPath, root?.localPath, root?.path, root?.deleted]),
    ])]);
  }

  let workspace = workspaceKey(global.MeldexWorkspaces?.getActiveId?.(), global.MeldexWorkspaces?.getCached?.());
  global.addEventListener?.('meldex:workspaces-changed', ({ detail }) => {
    const next = workspaceKey(detail?.activeId ?? global.MeldexWorkspaces?.getActiveId?.(),
      detail?.workspaces || global.MeldexWorkspaces?.getCached?.());
    if (detail?.reason !== 'load' || workspace !== next) destroy();
    workspace = next;
  });

  for (const event of ['meldex:mode-changed',
    'meldex:dropbox-auth-session-changed', 'meldex:dropbox-registry-migrated']) {
    global.addEventListener?.(event, destroy);
  }

  global.GbTopicLiveBridge = Object.freeze({
    storageGuard,
    resolveRegisteredPath,
    migrateOpenedSheet,
    flushOpenedSheet,
    scheduleAfterSave,
    destroyOwner,
    clearRootsCache() { generation += 1; rootsCache = null; rootsLoadedAt = 0; inflight.clear(); },
    destroy,
  });
})(window);
