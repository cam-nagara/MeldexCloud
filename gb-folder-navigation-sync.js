/* Personal Dropbox synchronization for folder-tree favorites and recent files. */
(function (global) {
  'use strict';
  const ENDPOINT = '/personal-preferences/folder-navigation';
  const STATE = 'meldex-folder-navigation-sync-v1';
  const FAVORITES = 'meldex-favorites';
  const RECENT = 'meldex-recent';
  const namespaces = ['home', 'team_root'];
  const EMPTY = { favorites: [], recent: [] };
  const REMOTE_POLL_INTERVAL_MS = 300000;
  const FOCUS_CHECK_MIN_INTERVAL_MS = 60000;
  let timer;
  let pending;
  let sessionGeneration = 0;
  let lastRemoteCheckAt = 0;
  let lastSyncedLocalSnapshot = null;

  const rawLocalSnapshot = () => {
    try {
      return (localStorage.getItem(FAVORITES) || '') + '\n' + (localStorage.getItem(RECENT) || '');
    } catch {
      return '';
    }
  };

  const serialize = value => JSON.stringify(value);
  const same = (a, b) => serialize(a) === serialize(b);
  const normalize = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const safePath = path => typeof path === 'string' && path.startsWith('/')
    && !path.includes('//') && !/[\\:\x00-\x1f]/.test(path)
    && !path.split('/').some(part => part === '.' || part === '..');
  const safeLocation = location => namespaces.includes(location?.namespaceKind) && safePath(location.path);
  const fileKey = ({ namespaceKind, path }) => namespaceKind + ':' + path.toLowerCase();
  const folderKey = id => 'folder:' + id;
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  };
  const list = value => Array.isArray(value) ? value : [];

  function pathMapping(response) {
    if (global.MeldexRuntimeAdapter?.isDropboxMode?.()) {
      const registry = global.MeldexSourceFolderRegistry;
      const vault = global.MeldexStorageAdapter?.getProvider?.()?.getVaultPath?.();
      if (!registry || !vault) return null;
      const canonical = location => global.MeldexDropboxAuth?.resolveFileLocation?.(location.path, location.namespaceKind) || location;
      const encode = value => {
        const path = normalize(value);
        if (!path || path.startsWith('/') || /^[a-z]:/i.test(path)
          || (path !== '.' && !safePath('/' + path))) return null;
        try {
          const named = registry.resolveDropboxLocation(path === '.' ? '' : path, vault);
          const location = canonical(named);
          return safeLocation(location) ? location : null;
        } catch { return null; }
      };
      return {
        context: vault + ':' + (global.MeldexDropboxAuth?.getVaultNamespaceKind?.() || 'home'),
        canonical,
        encode,
        decode(location) {
          const virtual = registry.virtualPathFromDropboxPath(location.path, undefined, location.namespaceKind);
          if (registry.parseSourcePath(virtual) && fileKey(encode(virtual) || { path: '' }) === fileKey(location)) return virtual;
          const vaultLocation = encode('.');
          if (!vaultLocation || vaultLocation.namespaceKind !== location.namespaceKind) return '';
          const prefix = normalize(vaultLocation.path);
          const absolute = location.path.toLowerCase();
          const base = prefix.toLowerCase();
          const relative = absolute === base ? '.' : absolute.startsWith(base + '/')
            ? location.path.slice(prefix.length + 1) : '';
          return relative && fileKey(encode(relative) || { path: '' }) === fileKey(location) ? relative : '';
        },
      };
    }
    const roots = namespaces.map(kind => [kind, normalize(response.pathRoots?.[kind])]).filter(([, root]) => root);
    if (!roots.length) return null;
    const bySpecificity = [...roots].sort((left, right) => right[1].length - left[1].length);
    const vault = normalize(typeof state !== 'undefined' ? state.vaultPath : '');
    return {
      context: roots.map(([, root]) => root).join('|'),
      encode(value) {
        let path = normalize(value);
        if (!path) return null;
        if (!/^(?:[a-z]:\/|\/)/i.test(path) && vault) path = path === '.' ? vault : vault + '/' + path;
        for (const [namespaceKind, root] of bySpecificity) {
          if (path.toLowerCase() !== root.toLowerCase() && !path.toLowerCase().startsWith(root.toLowerCase() + '/')) continue;
          const relative = path.slice(root.length) || '/';
          if (safePath(relative)) return { namespaceKind, path: relative };
        }
        return null;
      },
      decode(location) {
        const root = roots.find(([namespaceKind]) => namespaceKind === location.namespaceKind)?.[1];
        return root ? root + (location.path === '/' ? '' : location.path) : '';
      },
    };
  }

  function capture(mapping, previousPaths = {}) {
    const model = { favorites: [], recent: [] };
    const raw = new Map();
    const localOnly = [];
    const visit = (nodes, parent = null) => {
      for (const node of list(nodes)) {
        if (!node || typeof node.path !== 'string') continue;
        if (node.type === 'fav-folder' && /^_fav_[\w-]+$/.test(node.path)) {
          const key = folderKey(node.path);
          model.favorites.push({ key, parent, id: node.path, name: String(node.name || '') });
          raw.set(key, node);
          visit(node.children, key);
          continue;
        }
        const location = mapping.encode(node.path);
        if (!location) {
          if (!previousPaths.favorites?.includes(node.path)) localOnly.push({ parent, node });
          continue;
        }
        const key = fileKey(location);
        model.favorites.push({ key, parent, location, name: String(node.name || ''), type: node.type || 'page' });
        raw.set(key, node);
      }
    };
    visit(read(FAVORITES, []));
    const localRecent = [];
    for (const node of list(read(RECENT, []))) {
      if (!node || typeof node.path !== 'string') continue;
      const location = mapping.encode(node.path);
      if (!location) {
        if (!previousPaths.recent?.includes(node.path)) localRecent.push(node);
        continue;
      }
      const key = fileKey(location);
      model.recent.push({ key, location, name: String(node.label || ''), type: node.type || 'page', time: Number(node.time) || 0 });
      raw.set('recent:' + key, node);
    }
    return { model: { favorites: validateRows(model.favorites, true), recent: validateRows(model.recent, false) },
      raw, localOnly, localRecent };
  }

  function validateRows(rows, favorites, canonical) {
    const byKey = new Map();
    for (const row of list(rows)) {
      if (!row || typeof row.name !== 'string') continue;
      const parent = favorites && typeof row.parent === 'string' ? row.parent : null;
      if (favorites && typeof row.id === 'string' && /^_fav_[\w-]+$/.test(row.id)) {
        const key = folderKey(row.id);
        byKey.set(key, { key, parent, id: row.id, name: row.name });
      } else if (safeLocation(row.location) && /^[a-z][a-z0-9-]{0,31}$/.test(row.type)) {
        const stored = { namespaceKind: row.location.namespaceKind, path: row.location.path };
        const location = canonical?.(stored) || stored;
        if (!safeLocation(location)) continue;
        const key = fileKey(location);
        const entry = { key, location, name: row.name, type: row.type };
        byKey.set(key, favorites ? { ...entry, parent } : { ...entry, time: Number(row.time) || 0 });
      }
    }
    return [...byKey.values()];
  }

  function merge(base, local, remote, recent = false) {
    const before = new Map(base.map(row => [row.key, row]));
    const current = new Map(local.map(row => [row.key, row]));
    const result = new Map(remote.map(row => [row.key, row]));
    for (const key of before.keys()) if (!current.has(key)) result.delete(key);
    for (const [key, row] of current) {
      if (same(row, before.get(key))) continue;
      if (!recent || (result.get(key)?.time || 0) <= row.time) result.set(key, row);
    }
    if (recent) return [...result.values()].sort((a, b) => b.time - a.time).slice(0, 40);
    const localOrder = local.filter(row => before.has(row.key)).map(row => row.key);
    const oldOrder = base.filter(row => current.has(row.key)).map(row => row.key);
    const order = same(localOrder, oldOrder) ? [...result.keys()] : [...current.keys(), ...result.keys()];
    return [...new Set(order)].filter(key => result.has(key)).map(key => result.get(key));
  }

  function apply(model, local, mapping) {
    const rows = new Map(model.favorites.map(row => [row.key, row]));
    const nodes = new Map();
    for (const row of rows.values()) {
      if (row.id) nodes.set(row.key, { name: row.name, path: row.id, type: 'fav-folder', children: [] });
      else {
        const old = local.raw.get(row.key);
        const path = old?.path || mapping.decode(row.location);
        if (path) nodes.set(row.key, { ...old, name: row.name, path, type: row.type });
      }
    }
    const top = [];
    for (const [key, node] of nodes) {
      const parent = rows.get(key).parent;
      const seen = new Set([key]);
      let ancestor = parent;
      while (ancestor && !seen.has(ancestor)) {
        seen.add(ancestor);
        ancestor = rows.get(ancestor)?.parent;
      }
      (ancestor ? top : nodes.get(parent)?.children || top).push(node);
    }
    for (const { parent, node } of local.localOnly) (nodes.get(parent)?.children || top).push(node);
    const recent = model.recent.flatMap(row => {
      const old = local.raw.get('recent:' + row.key);
      const path = old?.path || mapping.decode(row.location);
      return path ? [{ ...old, label: row.name, path, type: row.type, time: row.time }] : [];
    }).concat(local.localRecent).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 8);
    for (const [key, value, render] of [[FAVORITES, top, global.renderFavorites], [RECENT, recent, global.updateRecentItems]]) {
      if (same(read(key, []), value)) continue;
      localStorage.setItem(key, serialize(value));
      render?.();
    }
    return capture(mapping);
  }

  const knownPaths = value => ({
    favorites: [...value.raw].filter(([key]) => !key.startsWith('recent:')).map(([, node]) => node.path),
    recent: [...value.raw].filter(([key]) => key.startsWith('recent:')).map(([, node]) => node.path),
  });
  const requestOptions = { silentError: true, cache: 'no-store', skipBrowseCache: true };

  async function reconcile() {
    if (typeof global.apiFetch !== 'function' || global._gbSingleWindow) return;
    const generation = sessionGeneration;
    for (let attempt = 0; attempt < 3; attempt++) {
      lastRemoteCheckAt = Date.now();
      const response = await global.apiFetch(ENDPOINT, requestOptions);
      if (generation !== sessionGeneration || !response?.available || !response.scopeId) return;
      const mapping = pathMapping(response);
      if (!mapping || (response.exists && (response.payload?.version !== 1
        || !Array.isArray(response.payload.favorites) || !Array.isArray(response.payload.recent)))) return;
      const readModel = (payload, canonical) => ({
        favorites: validateRows(payload?.favorites, true, canonical),
        recent: validateRows(payload?.recent, false, canonical),
      });
      const remote = readModel(response.payload, mapping.canonical);
      const saved = read(STATE, null);
      const scope = response.scopeId + '|' + mapping.context;
      const switched = saved?.scope && saved.scope !== scope;
      const local = capture(mapping, switched ? saved.paths : {});
      const current = switched ? { ...local, raw: new Map() } : local;
      const base = saved?.scope === scope && saved.model ? readModel(saved.model, mapping.canonical) : EMPTY;
      // A disconnected source does not imply deletion of its remote entries.
      const reachable = rows => list(rows).filter(row => row && (!row.location || mapping.decode(row.location)));
      const model = switched ? remote : {
        favorites: merge(reachable(base.favorites), local.model.favorites, remote.favorites),
        recent: merge(reachable(base.recent), local.model.recent, remote.recent, true),
      };
      if (!same(model, readModel(response.payload))) {
        try {
          const result = await global.apiFetch(ENDPOINT, {
            ...requestOptions, method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: serialize({ expectedScopeId: response.scopeId, expectedRevision: response.revision,
              payload: { version: 1, ...model } }),
          });
          if (!result?.ok) return;
        } catch (error) {
          if (error?.status === 409) continue;
          throw error;
        }
      }
      if (generation !== sessionGeneration) return;
      const latest = capture(mapping, switched ? saved.paths : {});
      if (!same(local.model, latest.model) || !same(local.localOnly, latest.localOnly)
        || !same(local.localRecent, latest.localRecent)) {
        // The last snapshot is the baseline for edits made during the request.
        if (!switched) localStorage.setItem(STATE, serialize({ scope, model: local.model, paths: knownPaths(local) }));
        schedule();
        return;
      }
      const applied = apply(model, current, mapping);
      localStorage.setItem(STATE, serialize({ scope, model: applied.model, paths: knownPaths(applied) }));
      lastSyncedLocalSnapshot = rawLocalSnapshot();
      lastRemoteCheckAt = Date.now();
      return;
    }
  }

  function hasLocalChangesSinceLastSync() {
    const currentRaw = rawLocalSnapshot();
    if (lastSyncedLocalSnapshot !== null && currentRaw === lastSyncedLocalSnapshot) return false;
    const saved = read(STATE, null);
    if (!saved || !saved.model) return true;
    if (global.MeldexRuntimeAdapter?.isDropboxMode?.()) {
      const mapping = pathMapping({});
      if (!mapping) return false;
      if (typeof saved.scope === 'string' && !saved.scope.endsWith('|' + mapping.context)) return true;
      const local = capture(mapping);
      const base = {
        favorites: validateRows(saved.model.favorites, true, mapping.canonical),
        recent: validateRows(saved.model.recent, false, mapping.canonical),
      };
      if (same(local.model, base)) {
        lastSyncedLocalSnapshot = currentRaw;
        return false;
      }
    }
    return true;
  }

  let publishedNavigation = null;
  async function publishDesktopNavigation() {
    if (global.MeldexRuntimeAdapter?.isBrowserDataMode?.() !== false || global._gbSingleWindow
        || typeof global.apiFetch !== 'function') return;
    const raw = rawLocalSnapshot();
    if (raw === publishedNavigation) return;
    const favorites = [];
    const pendingRows = list(read(FAVORITES, [])).slice().reverse();
    while (pendingRows.length && favorites.length < 100) {
      const item = pendingRows.pop();
      if (item?.type === 'fav-folder') pendingRows.push(...list(item.children).slice().reverse());
      else if (item?.path) favorites.push(item.path);
    }
    const recent = list(read(RECENT, [])).slice(0, 8).map(item => item?.path).filter(Boolean);
    const result = await global.apiFetch('/folder-navigation/desktop', {
      method: 'POST', silentError: true, headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({favorites, recent}),
    });
    if (result?.ok) {
      publishedNavigation = raw;
      if (raw !== rawLocalSnapshot()) schedule();
    }
  }

  function syncNow() {
    if (!pending) pending = reconcile().catch(() => {}).finally(() => { pending = null; });
    return pending;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { void syncNow().then(publishDesktopNavigation).catch(() => {}); }, 800);
  }

  function scheduleIfLocalChanged() {
    if (hasLocalChangesSinceLastSync()) schedule();
  }

  function scheduleOnFocusOrVisibility() {
    if (hasLocalChangesSinceLastSync()) {
      schedule();
      return;
    }
    const minInterval = global.MeldexRuntimeAdapter?.isDropboxMode?.() === false ? 0 : FOCUS_CHECK_MIN_INTERVAL_MS;
    if (Date.now() - lastRemoteCheckAt >= minInterval) {
      schedule();
    }
  }

  global.MeldexFolderNavigationSync = { syncNow, schedule };
  global.addEventListener('focus', scheduleOnFocusOrVisibility);
  document.addEventListener('DOMContentLoaded', schedule, { once: true });
  global.addEventListener('online', scheduleOnFocusOrVisibility);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleOnFocusOrVisibility(); });
  global.addEventListener('meldex:outliner-rendered', scheduleIfLocalChanged);
  global.addEventListener('meldex:dropbox-auth-session-changed', () => {
    sessionGeneration++;
    lastSyncedLocalSnapshot = null;
    lastRemoteCheckAt = 0;
    schedule();
  });
  setInterval(() => {
    if (!document.hidden && (hasLocalChangesSinceLastSync() || Date.now() - lastRemoteCheckAt >= REMOTE_POLL_INTERVAL_MS)) {
      void syncNow();
    }
  }, REMOTE_POLL_INTERVAL_MS);
})(window);
