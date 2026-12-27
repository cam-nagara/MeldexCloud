(function(global) {
  'use strict';

  let _folderDropboxExternalPollTimer = 0;
  let _folderDropboxExternalPoll = null;
  let _folderDropboxNextPollAt = 0;
  let _folderDropboxPollBound = false;
  const desktopFolderWatches = new Map();
  const DESKTOP_WATCH_DELAY = 2000;
  let desktopFolderWatchTimer = 0;
  let desktopFolderWatchBusy = false;

  function desktopFolderWatchEnabled() {
    return document.visibilityState !== 'hidden' && !global.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  }

  function desktopFolderWatchCurrent(watch) {
    if (!desktopFolderWatchEnabled() || !watch.grid.isConnected || !watch.grid.getClientRects().length
        || watch.vault !== state.vaultPath) return false;
    return _folderOnSurface(watch.surface, () =>
      _folderToolbarCurrentPath() === watch.path && _folderGridEl() === watch.grid);
  }

  function scheduleDesktopFolderWatch() {
    if (desktopFolderWatchTimer || desktopFolderWatchBusy) return;
    if (![...desktopFolderWatches.values()].some(desktopFolderWatchCurrent)) return;
    desktopFolderWatchTimer = setTimeout(pollDesktopFolderWatches, DESKTOP_WATCH_DELAY);
  }

  function watchDesktopFolderChanges(path, token, grid, surface) {
    if (!grid || !path || typeof token !== 'string' || !token || global.MeldexRuntimeAdapter?.isBrowserDataMode?.()) return;
    const previous = desktopFolderWatches.get(grid);
    if (previous?.path !== path || previous.token !== token || previous.vault !== state.vaultPath) {
      desktopFolderWatches.set(grid, { path, token, grid, surface, vault: state.vaultPath });
    }
    scheduleDesktopFolderWatch();
  }

  // 一覧に出る項目の同一性（並び・名前・種類・大きさ・日時・ID）。一覧に出ないファイル（フォルダの設定用ノート等）の
  // 書き換えでフォルダの世代だけが変わった時に、カードを作り直さないための比較に使う。
  function desktopFolderListingFingerprint(items) {
    return JSON.stringify((Array.isArray(items) ? items : []).map(item => [
      item?.path, item?.name, item?.type, item?.size, item?.modified, item?.created, item?.file_id,
      item?.linked, item?.display_icon, item?.feature_labels, item?.desktop_entry_identity, item?.children?.length,
      item?.dropbox_sync_status,
    ]));
  }

  function hasInFlightDesktopFolderSelfChange() {
    return (typeof _outlinerPendingRenames !== 'undefined' && _outlinerPendingRenames?.size > 0)
      || (typeof _folderPendingMovePaths !== 'undefined' && _folderPendingMovePaths?.size > 0);
  }

  async function applyWatchedDesktopFolder(watch, { deny = false, token = '' } = {}) {
    const { grid, path, surface } = watch;
    const isCurrent = () => desktopFolderWatchCurrent(watch);
    if (!isCurrent() || desktopFolderWatches.get(grid) !== watch || grid.getAttribute('aria-busy') === 'true') return;
    if (!deny && hasInFlightDesktopFolderSelfChange()) return;
    const focused = document.activeElement;
    if (!deny && grid.contains(focused) && (focused.isContentEditable
        || focused.matches('textarea, input:not([type="checkbox"]):not([type="radio"])'))) return;
    const viaVisiblePage = !deny && _folderOnSurface(surface, () =>
      global.MeldexFolderLarge?.applyExternalDelta?.({ path, reconcileDesktopSelection: true }));
    if (!viaVisiblePage) {
      // 小さなフォルダは最新の一覧を先に取り、表示中の一覧と同じなら描き直さない。フォルダの設定用ノート
      // （表示形式の保存先）など一覧に出ないファイルだけが変わった時、自分の保存を外部変更として一覧全体を
      // 作り直していた（M-025: 表示形式を変えるたびにカードが作り直された）。違う時は取った一覧で描く。
      let fresh = null;
      if (!deny && typeof _folderFetchBrowseItems === 'function' && !(typeof isFolderSubfolderContentsEnabled === 'function' && isFolderSubfolderContentsEnabled())) {
        try {
          fresh = await _folderOnSurface(surface, () => _folderFetchBrowseItems(path, { forceRefresh: true, isCurrent }));
        } catch { fresh = null; }
        if (!isCurrent()) return;
        const shown = _folderOnSurface(surface, () => (typeof _folderItems !== 'undefined' ? _folderItems : null));
        if (Array.isArray(fresh) && !fresh._folderBrowseIncomplete
            && desktopFolderListingFingerprint(fresh) === desktopFolderListingFingerprint(shown)) {
          if (token) { watch.token = token; grid._folderWatchToken = token; }
          return;
        }
      }
      // 大きなフォルダの件数を超えた時は、件数確認から開き直して分割読み込みへ切り替える
      const largeLimit = Number(global.MeldexFolderLarge?.threshold?.());
      const useFresh = Array.isArray(fresh) && !fresh._folderBrowseIncomplete
        && !(Number.isFinite(largeLimit) && fresh.length > largeLimit);
      const [left, top] = [grid.scrollLeft, grid.scrollTop];
      const label = folderToolbarElement('folder-title', grid)?.textContent || path;
      if (deny) desktopFolderWatches.delete(grid);
      await _folderOnSurface(surface, () => openFolder(label, path, {
        containerEl: surface, keepInteractionSurface: true, silent: true, forceRefresh: true,
        ...(useFresh ? { items: fresh } : {}),
        skipShowView: true, skipSaveLastView: true, skipNavPush: true, skipHighlight: true, skipGlobalUi: true,
        isLegacyLoadCurrent: isCurrent, reconcileDesktopSelection: true,
      }));
      if (isCurrent()) {
        grid.scrollLeft = left; grid.scrollTop = top;
        // 取った一覧で描いた時は件数確認を通らないので、確認済みの世代へ進めておく（進めないと毎回変化ありになる）
        if (useFresh && token && desktopFolderWatches.get(grid) === watch) { watch.token = token; grid._folderWatchToken = token; }
      }
    }
    if (!deny && isCurrent()) void _folderToolbarSyncTree([path], () => false);
  }

  async function pollDesktopFolderWatches() {
    desktopFolderWatchTimer = 0;
    desktopFolderWatchBusy = true;
    const requests = new Map();
    try {
      if (hasInFlightDesktopFolderSelfChange()) return;
      for (const [grid, watch] of desktopFolderWatches) {
        if (!grid.isConnected || watch.vault !== state.vaultPath) {
          desktopFolderWatches.delete(grid);
          continue;
        }
        if (!desktopFolderWatchCurrent(watch)) continue;
        const query = new URLSearchParams({ path: watch.path, token: watch.token }).toString();
        try {
          if (!requests.has(query)) requests.set(query, apiFetch('/browse-state?' + query, { silentError: true, cache: 'no-store' }));
          const result = await requests.get(query);
          if (result?.changed) await applyWatchedDesktopFolder(watch, { token: typeof result.token === 'string' ? result.token : '' });
        } catch (error) {
          if ([401, 403, 404].includes(Number(error?.status))) await applyWatchedDesktopFolder(watch, { deny: true });
        }
      }
    } finally {
      desktopFolderWatchBusy = false;
      scheduleDesktopFolderWatch();
    }
  }

  document.addEventListener('visibilitychange', scheduleDesktopFolderWatch);

  // アプリ内の変更（移動・削除・コピー等）の要求に、表示中のフォルダと手元の世代を付け、本体が返した変更後の世代を
  // 監視へ渡す。自分の変更による世代の変化では読み直さず、外部の変更は今までどおり拾う（M-029 方針8。
  // 本体側は meldex_folder_watch_self_changes.py）。
  // 対象は、応答で画面が差分を全部反映できる移動・削除・名前変更。コピー・新規作成は、作った項目の大きさ・日時を
  // 監視の読み直しで埋めているので、今までどおり読み直す。
  const SELF_CHANGE_ROUTES = new Set(['/outliner/move', '/outliner/move-batch', '/outliner/delete', '/outliner/delete-batch', '/outliner/rename']);
  global.MeldexFolderWatchSelfChanges = Object.freeze({
    header(route) {
      if (!SELF_CHANGE_ROUTES.has(route)) return '';
      const rows = [...desktopFolderWatches.values()].filter(watch => watch.vault === state.vaultPath && watch.grid.isConnected)
        .slice(0, 8).map(watch => ({ path: watch.path, token: watch.token }));
      // ヘッダーの値はASCIIだけ（日本語のパスは \\uXXXX にする）
      return rows.length ? JSON.stringify(rows).replace(/[\u007f-￿]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) : '';
    },
    adopt(value) {
      let tokens;
      try { tokens = JSON.parse(String(value || '')); } catch { return; }
      if (!tokens || typeof tokens !== 'object') return;
      for (const watch of desktopFolderWatches.values()) {
        const token = tokens[watch.path];
        if (typeof token === 'string' && token && watch.vault === state.vaultPath) { watch.token = token; watch.grid._folderWatchToken = token; }
      }
    },
  });

  function _folderDropboxWatchable() {
    return document.visibilityState !== 'hidden' && global.navigator?.onLine !== false
      && global.MeldexRuntimeAdapter?.isDropboxMode?.()
      && typeof _folderGridEl === 'function' && !!_folderGridEl()?.getClientRects?.().length;
  }

  function _folderScheduleDropboxPoll(reset = false) {
    if (!_folderDropboxPollBound) return;
    const path = _folderDropboxWatchable() ? _folderToolbarCurrentPath() : '';
    const provider = path && global.MeldexStorageAdapter?.getProvider?.();
    if (_folderDropboxExternalPoll && (reset || provider !== _folderDropboxExternalPoll.provider
        || path !== _folderDropboxExternalPoll.path)) {
      _folderDropboxExternalPoll.controller.abort();
    }
    if (!path || !provider?.waitForEntriesChange || reset) {
      clearTimeout(_folderDropboxExternalPollTimer);
      _folderDropboxExternalPollTimer = 0;
    }
    if (!path || !provider?.waitForEntriesChange || _folderDropboxExternalPoll || _folderDropboxExternalPollTimer) return;
    _folderDropboxExternalPollTimer = setTimeout(_folderRunDropboxPoll, Math.max(0, _folderDropboxNextPollAt - Date.now()));
  }

  async function _folderRunDropboxPoll() {
    _folderDropboxExternalPollTimer = 0;
    if (!_folderDropboxWatchable()) return;
    const path = _folderToolbarCurrentPath();
    const provider = global.MeldexStorageAdapter?.getProvider?.();
    if (!path || !provider?.waitForEntriesChange) return;
    const controller = new AbortController();
    _folderDropboxExternalPoll = { path, provider, controller };
    const isCurrent = () => !controller.signal.aborted && _folderDropboxWatchable()
      && provider === global.MeldexStorageAdapter?.getProvider?.() && _folderToolbarCurrentPath() === path;
    let delay = 1000;
    try {
      const waited = await provider.waitForEntriesChange(path, { signal: controller.signal });
      delay = waited?.baselineAvailable ? Math.max(1000, (waited.backoff || 0) * 1000) : 10000;
      if (waited?.changes && isCurrent()) await global.refreshFolderAfterExternalChange({
        reason: 'external-dropbox', isCurrent,
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        delay = Math.max(30000, (error?.retryAfterSeconds || 0) * 1000);
        console.warn('[Meldex] Dropbox外部変更の自動確認に失敗しました', error);
      }
    } finally {
      _folderDropboxExternalPoll = null;
      _folderDropboxNextPollAt = Date.now() + (controller.signal.aborted ? 0 : delay);
      _folderScheduleDropboxPoll();
    }
  }

  function _folderStartDropboxExternalPoll() {
    if (_folderDropboxPollBound) return;
    _folderDropboxPollBound = true;
    const reset = () => _folderScheduleDropboxPoll(true);
    for (const event of ['online', 'offline', 'meldex:mode-changed', 'meldex:workspaces-changed',
      'meldex:dropbox-auth-session-changed']) global.addEventListener?.(event, reset);
    document.addEventListener?.('visibilitychange', reset);
    _folderScheduleDropboxPoll();
  }

  const CREATE_ITEMS = Object.freeze([
    ['ノート', 'page', 'page'],
    ['シナリオ', 'scriptnote', 'bookOpenText'],
    ['シート', 'database', 'db'],
    ['ボード', 'board', 'presentation'],
    ['フォーム', 'form-app', 'clipboardList'],
    ['マップ', 'map', 'map'],
    ['カレンダー', 'calendar', 'calendar'],
  ]);

  let _folderToolbarClipboard = null;
  let _folderToolbarMenuCleanup = null;
  let _folderToolbarCreateTrigger = null;
  const subpanelToolbars = new WeakMap();
  let toolbarTemplate;
  let _folderToolbarUpdateRaf = 0;
  let _folderToolbarWrappedBulkBar = false;
  let _folderToolbarSortCleanup = null;
  let _folderToolbarChoiceTrigger = null;

  function _folderToolbarIcon(name, size = 16) {
    return typeof lucide === 'function' ? lucide(name, size) : '';
  }

  function _folderToolbarCurrentPath() {
    return (typeof _folderPath !== 'undefined' && _folderPath) ? _folderPath : '';
  }

  function _folderToolbarIsLockedPath(path) {
    return !!(path && typeof isItemLocked === 'function' && isItemLocked(path));
  }

  function _folderToolbarIsLockedItem(item) {
    if (typeof _folderMenuItemLocked === 'function') return _folderMenuItemLocked(item);
    return _folderToolbarIsLockedPath(item?.path);
  }

  function _folderToolbarNormalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function _folderToolbarPathWithin(path, basePath) {
    const pathKey = _folderToolbarNormalizePath(path);
    const baseKey = _folderToolbarNormalizePath(basePath);
    return !!(pathKey && baseKey && (pathKey === baseKey || pathKey.startsWith(baseKey + '/')));
  }

  function _folderToolbarParentPath(path) {
    const normalized = _folderToolbarNormalizePath(path);
    const slash = normalized.lastIndexOf('/');
    return slash > 0 ? normalized.slice(0, slash) : '';
  }

  // フォルダツリーの最上位（ソースフォルダ・ワークスペース・ホーム）。これより上へは移動しない。
  function _folderToolbarTopFolderPaths() {
    const paths = [];
    document.querySelectorAll('#outliner-tree .tree-root-row').forEach(row => {
      const node = row.closest('.tree-node');
      const path = node?._nodeData?._isRoot ? node._nodeData.path : (node?.dataset?.path || '');
      if (path) paths.push(path);
    });
    if (typeof _homeFolderPath === 'string' && _homeFolderPath) paths.push(_homeFolderPath);
    return paths;
  }

  // 上のフォルダ: 区切り文字は元のパスの書式（\ と /）を保ったまま親を求める。
  function _folderToolbarUpTarget() {
    const current = _folderToolbarCurrentPath();
    if (!current) return null;
    const currentKey = _folderToolbarNormalizePath(current);
    const tops = _folderToolbarTopFolderPaths();
    // フォルダパネルの中で開いたフォルダ（ダブルクリック・Enter）は保存先の相対パスで持つ。最上位は絶対パスなので、
    // 相対パスのままでは「最上位の中」と判定できず、上のフォルダへが押せなかった（2026-11-22 M-014 フォルダパネル網羅テスト）。
    // 相対パスはツリーの同じフォルダの行（末尾が一致）を探し、その親の行を上のフォルダにする。
    if (!/^(?:[A-Za-z]:[\\/]|[\\/])/.test(String(current))) {
      const want = currentKey.toLowerCase();
      const node = Array.from(document.querySelectorAll('#outliner-tree .tree-node[data-path]')).find(candidate => {
        const key = _folderToolbarNormalizePath(candidate.dataset.path || '').toLowerCase();
        return key === want || key.endsWith('/' + want);
      });
      if (node) {
        if (node._nodeData?._isRoot || node.querySelector(':scope > .tree-root-row')) return null;
        const parent = node.parentElement?.closest?.('.tree-node');
        const parentPath = parent?._nodeData?.path || parent?.dataset?.path || '';
        if (parentPath) return { path: parentPath, name: parent?._nodeData?.name || parentPath.split(/[\\/]/).pop() || parentPath };
      }
      const cutRel = currentKey.lastIndexOf('/');
      if (cutRel > 0) {
        const path = currentKey.slice(0, cutRel);
        return { path, name: path.split('/').pop() || path };
      }
    }
    if (tops.some(top => _folderToolbarNormalizePath(top).toLowerCase() === currentKey.toLowerCase())) return null;
    const inside = tops.some(top => {
      const topKey = _folderToolbarNormalizePath(top);
      return topKey && currentKey !== topKey && _folderToolbarPathWithin(current, top);
    });
    if (!inside) return null;
    const trimmed = String(current).replace(/[\\/]+$/, '');
    const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    if (cut <= 0) return null;
    const path = trimmed.slice(0, cut);
    const node = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(path) : null;
    const name = node?._nodeData?.name || path.split(/[\\/]/).pop() || path;
    return { path, name };
  }

  async function folderToolbarGoUp() {
    const target = _folderToolbarUpTarget();
    if (!target || typeof openFolder !== 'function') return false;
    if (_folderIsIndependentSurface()) {
      return await global.GBSubPanel?.open({ type: 'folder', path: target.path, label: target.name });
    }
    return (await openFolder(target.name, target.path)) !== false;
  }

  function _folderToolbarSelectionItems() {
    // 選んでいない項目の右クリックメニューから操作した時は、その項目だけを対象にする（選択は変えない）。
    // 対象を渡すのはメニューの項目を押して処理を始める瞬間だけ（メニューを開いている間の再読込・キー操作には渡さない）
    const contextTargets = global._folderContextMenuTargets;
    if (contextTargets && Array.isArray(contextTargets.items) && contextTargets.closing === true) {
      return contextTargets.items.filter(item => item?.path);
    }
    try {
      if (typeof _normalizeFolderSelectionForVisibleItems === 'function') _normalizeFolderSelectionForVisibleItems();
    } catch {}
    let items = [];
    if (typeof _folderSelectedItems !== 'undefined' && Array.isArray(_folderSelectedItems) && _folderSelectedItems.length) {
      items = _folderSelectedItems;
    } else if (typeof _folderSelected !== 'undefined' && _folderSelected) {
      items = [_folderSelected];
    }
    // 大きなフォルダで多数を選んでいる時は、選択はパスごとに1件ずつ持っているので、重なりの確認を省く
    if (items.length > 2000 && globalThis.MeldexFolderLarge?.active?.()) return items;
    const byPath = new Map();
    items.forEach(item => {
      if (item?.path && !byPath.has(item.path)) byPath.set(item.path, item);
    });
    return Array.from(byPath.values());
  }

  function _folderToolbarOperationItems(items) {
    const byPath = new Map();
    (Array.isArray(items) ? items : []).forEach(item => {
      if (!item?.path || byPath.has(item.path)) return;
      byPath.set(item.path, item);
    });
    return Array.from(byPath.values());
  }

  function _folderToolbarTopLevelItems(items) {
    const withPath = (items || []).filter(item => item?.path);
    // 同じフォルダの直下どうしは親子にならない。大きなフォルダで全件を選んだ時に、下の確認（件数の2乗）を通さない。
    if (withPath.length > 200) {
      const parents = new Set(withPath.map(item => _folderToolbarParentPath(item.path)));
      if (parents.size === 1) return withPath;
    }
    const sorted = withPath
      .sort((a, b) => _folderToolbarNormalizePath(a.path).length - _folderToolbarNormalizePath(b.path).length);
    const topLevel = [];
    sorted.forEach(item => {
      if (!topLevel.some(parent => parent.path !== item.path && _folderToolbarPathWithin(item.path, parent.path))) {
        topLevel.push(item);
      }
    });
    return topLevel;
  }

  function folderToolbarElement(id, grid = _folderResolveRenderOverride()) {
    if (grid && !grid.dataset.mainFolderSurface) return subpanelToolbars.get(grid)?.querySelector(`[data-folder-toolbar-id="${id}"]`) || null;
    return document.getElementById(id);
  }

  // フォルダ操作はグローバルスコープの共通履歴を使う（meldexUndo/meldexRedoに委譲）
  function folderToolbarUndo() {
    if (typeof meldexUndo === 'function') return meldexUndo();
  }

  function folderToolbarRedo() {
    if (typeof meldexRedo === 'function') return meldexRedo();
  }

  function _folderToolbarScheduleUpdate() {
    if (_folderToolbarUpdateRaf) return;
    const update = () => {
      _folderToolbarUpdateRaf = 0;
      updateFolderToolbarActions();
    };
    _folderToolbarUpdateRaf = requestAnimationFrame(() => {
      if (typeof MeldexDnD !== 'undefined') MeldexDnD.afterDrag(update);
      else update();
    });
  }

  function _folderToolbarResolveRenamePath(path) {
    const resolved = window.GBOutlinerVirtualRender?.resolveUniquePath?.(path);
    if (resolved) return resolved;
    const wanted = _folderToolbarNormalizePath(path).toLowerCase();
    const matches = new Set();
    document.querySelectorAll('#outliner-tree .tree-node[data-path]').forEach(node => {
      const candidate = String(node.dataset.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const key = candidate.toLowerCase();
      if (key === wanted || key.endsWith('/' + wanted)) matches.add(candidate);
    });
    return matches.size === 1 ? Array.from(matches)[0] : path;
  }

  function _folderToolbarStartTitleRename(title) {
    const path = _folderToolbarCurrentPath();
    if (!title || !path || title.querySelector('input') || typeof startTreeLabelEdit !== 'function') return false;
    const renamePath = _folderToolbarResolveRenamePath(path);
    if (_folderToolbarIsLockedPath(path) || _folderToolbarIsLockedPath(renamePath)) {
      if (typeof showStatus === 'function') showStatus('編集ロック中のフォルダ名は変更できません', true);
      return false;
    }
    const normalizedPaths = new Set([path, renamePath].map(candidate => _folderToolbarNormalizePath(candidate).toLowerCase()));
    if (_folderToolbarTopFolderPaths().some(top => normalizedPaths.has(_folderToolbarNormalizePath(top).toLowerCase()))) return false;
    startTreeLabelEdit(title, {
      path: renamePath,
      pathAliases: renamePath !== path ? [path] : [],
      name: title.textContent || path.split(/[\\/]/).pop() || path,
      type: 'folder',
    }, _folderToolbarScheduleUpdate);
    return true;
  }

  function _folderToolbarBindEditableTitle(title, grid) {
    if (!title || title.dataset.inlineRenameBound === '1') return;
    title.dataset.inlineRenameBound = '1';
    title.tabIndex = 0;
    title.title = 'ダブルクリックまたはF2でフォルダ名を変更';
    title.dataset.gbTooltip = title.title;
    title.addEventListener('dblclick', event => {
      event.preventDefault();
      event.stopPropagation();
      _folderActivateSurface(grid);
      _folderToolbarStartTitleRename(title);
    });
    title.addEventListener('keydown', event => {
      if (event.key !== 'F2' && event.key !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      _folderActivateSurface(grid);
      _folderToolbarStartTitleRename(title);
    });
  }

  function updateFolderToolbarActions() {
    _folderOnSurface(_folderMainTransferredGrid, syncFolderToolbarActions);
    const grid = document.querySelector('#gb-subpanel-content .gb-subpanel-folder-root');
    if (grid && subpanelToolbars.has(grid)) _folderOnSurface(grid, syncFolderToolbarActions);
    if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
    _folderScheduleDropboxPoll();
    scheduleDesktopFolderWatch();
  }

  function syncFolderToolbarActions() {
    const buttons = Object.fromEntries(folderToolbarCommands.map(([name, id]) => [name, folderToolbarElement(id)]));
    if (!buttons.add) return;
    const selection = _folderToolbarSelectionItems();
    const hasSelection = selection.length > 0;
    const currentPath = _folderToolbarCurrentPath();
    const targetLocked = _folderToolbarIsLockedPath(currentPath);
    const setDisabled = (button, disabled) => {
      if (button && button.disabled !== !!disabled) button.disabled = !!disabled;
    };
    setDisabled(buttons.copy, !hasSelection);
    // 多数（大きなフォルダのすべて選択など）を選んでいる時は、1件ずつのロックの確認を省く（操作の時に確認する）
    const manySelected = selection.length > 2000;
    setDisabled(buttons.cut, !hasSelection || (!manySelected && (selection.some(item => item?.linked) || selection.every(_folderToolbarIsLockedItem))));
    setDisabled(buttons.delete, !hasSelection || (!manySelected && selection.every(_folderToolbarIsLockedItem)));
    setDisabled(buttons.paste, (! _folderToolbarClipboard?.items?.length && !window.MeldexOsFileIntake?.isSupported?.()) || !currentPath || targetLocked);
    setDisabled(buttons.add, !currentPath || targetLocked);
    setDisabled(buttons.addFolder, !currentPath || targetLocked);
    setDisabled(buttons.up, !_folderToolbarUpTarget());
    const expanded = _folderToolbarCreateTrigger === buttons.add ? 'true' : 'false';
    if (buttons.add.getAttribute('aria-expanded') !== expanded) buttons.add.setAttribute('aria-expanded', expanded);

  }

  // ツリーの指定したフォルダの子だけを差分で反映する。差分にできない時（仮想化・未読込以外の失敗）は全体を読み直す。
  async function _folderToolbarSyncTree(folders, fallback) {
    // ツリーの行は絶対パス、パネルの項目は相対パスで持つことがあるので、末尾の一致でツリーの行のパスへ直す
    // （ツリーに出ていないフォルダは直す必要が無い）。
    const toTreePath = path => {
      const want = _folderToolbarNormalizePath(path).toLowerCase();
      if (!want) return '';
      // ホーム直下はツリー行ではなくセクションの見出しとして表示する。
      if (typeof _homeFolderPath !== 'undefined' && _homeFolderPath
          && want === _folderToolbarNormalizePath(_homeFolderPath).toLowerCase()) return _homeFolderPath;
      const node = Array.from(document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node')).find(candidate => {
        const key = _folderToolbarNormalizePath(candidate._nodeData?.path || candidate.dataset?.path || '').toLowerCase();
        return key === want || key.endsWith('/' + want);
      });
      return node ? (node._nodeData?.path || node.dataset.path) : '';
    };
    // 同じフォルダは1回だけ調べる（多数の項目の移動では、移動元のフォルダが件数ぶん渡される）
    const list = Array.from(new Set(Array.from(new Set((folders || []).filter(Boolean))).map(toTreePath).filter(Boolean)));
    if (!list.length) return true;
    if (typeof _outlinerSyncFolderChildren === 'function') {
      let ok = true;
      for (const path of list) {
        try { if (!(await _outlinerSyncFolderChildren(path))) ok = false; } catch { ok = false; }
      }
      if (ok) return true;
    }
    if (typeof fallback === 'function') return fallback();
    if (typeof refreshOutliner === 'function') return refreshOutliner({ force: true, reason: 'folder-toolbar' });
    return false;
  }

  async function _folderToolbarRefresh(preservePaths = [], options = {}) {
    const folderPath = _folderToolbarCurrentPath();
    const surface = typeof _folderGridEl === 'function' ? _folderGridEl() : null;
    const surfaceOpts = typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {};
    const vault = typeof state !== 'undefined' ? state.vaultPath : '';
    const provider = global.MeldexStorageAdapter?.getProvider?.();
    const isCurrent = () => (typeof state !== 'undefined' ? state.vaultPath : '') === vault
      && global.MeldexStorageAdapter?.getProvider?.() === provider
      && (options.refreshFolder === false || (_folderToolbarCurrentPath() === folderPath
        && (!surface || surface.isConnected !== false)
        && (typeof _folderGridEl === 'function' ? _folderGridEl() : null) === surface))
      && (!options.isCurrent || options.isCurrent());
    // Dropboxは保存カーソルを進めた結果だけを反映し、表示中の大きなフォルダを
    // openFolderで再構築しない。認証・namespace・cursorの検証はprovider側に委ねる。
    if (options.reason === 'external-dropbox' && options.refreshFolder !== false
        && folderPath && provider?.refreshEntriesWithDelta && isCurrent()) {
      try {
        const delta = await provider.refreshEntriesWithDelta(folderPath);
        if (!isCurrent()) return false;
        if (delta?.baselineAvailable) {
          if (!delta.changed) return true;
          if (global.MeldexFolderLarge?.applyExternalDelta?.(delta)) {
            if (typeof _folderNotifyFoldersChanged === 'function') _folderNotifyFoldersChanged([folderPath]);
            void _folderToolbarSyncTree([folderPath], () => false);
            return true;
          }
          // 自タブの移動・貼り付け・作成・削除ですでに _folderItems（または移動中セット）へ反映済みの
          // 変化（Dropbox longpoll の自己エコー）ではパネルもツリーも再読込しない。
          if (typeof _folderItems !== 'undefined' && Array.isArray(_folderItems)
              && !(delta.changedPaths && delta.changedPaths.length)) {
            const norm = p => String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
            const sameLoose = (a, b) => a === b || (!!a && !!b && (a.endsWith('/' + b) || b.endsWith('/' + a)));
            const currentNorms = _folderItems.map(item => norm(item?.path)).filter(Boolean);
            const pendingSet = typeof _folderPendingMovePaths !== 'undefined' && _folderPendingMovePaths instanceof Set
              ? _folderPendingMovePaths : null;
            const addedAlready = (delta.addedPaths || []).every(p => {
              const target = norm(p);
              return target && currentNorms.some(cur => sameLoose(cur, target));
            });
            const removedAlready = (delta.removedPaths || []).every(p => {
              const target = norm(p);
              if (!target) return true;
              if (pendingSet && typeof _folderMembershipKey === 'function' && pendingSet.has(_folderMembershipKey(p))) return true;
              return !currentNorms.some(cur => sameLoose(cur, target));
            });
            if (addedAlready && removedAlready) return true;
          }
          // 別の端末・別のアプリでの変更: 変わった項目のカードの見本だけを取り直す（全カードは取り直さない）
          if (typeof _folderPreviewInvalidate === 'function') {
            _folderPreviewInvalidate([...(delta.changedPaths || []), ...(delta.addedPaths || []), ...(delta.removedPaths || [])]);
          }
          options = { ...options, treeFolders: [folderPath] };
        }
      } catch (error) {
        if (Number(error?.status || error?.httpStatus) === 429) throw error;
        console.warn('[Meldex] Dropbox外部変更の差分取得に失敗しました', error);
      }
    }
    // 他の面（メイン／サブパネル）が同じフォルダ・変わったフォルダを表示していれば、そちらも読み直す
    if (typeof _folderNotifyFoldersChanged === 'function') {
      _folderNotifyFoldersChanged([folderPath, ...(Array.isArray(options.treeFolders) ? options.treeFolders : [])].filter(Boolean));
    }
    const refreshTrees = () => {
      if (typeof refreshOutliner === 'function') return refreshOutliner({ force: true, reason: 'folder-toolbar' });
      const refreshJobs = [];
      if (typeof loadOutliner === 'function') refreshJobs.push(Promise.resolve().then(() => loadOutliner()));
      if (typeof renderHomeFolderTree === 'function') refreshJobs.push(Promise.resolve().then(() => renderHomeFolderTree()));
      return Promise.allSettled(refreshJobs);
    };
    // 変わったフォルダが分かっている時は、ツリーはそのフォルダの子だけを差分で反映し、パネルの読み直しと並行して行う
    // （全体の読み直しを待つと、パネルで作ったものがツリーに出るまで 0.3秒を超えていた: 2026-11-22 M-014）。
    if (Array.isArray(options.treeFolders) && options.treeFolders.length) {
      const treeSync = _folderToolbarSyncTree(options.treeFolders, refreshTrees);
      const folderOk = options.refreshFolder === false || !folderPath || typeof openFolder !== 'function'
        ? true
        : !isCurrent() ? false : (await openFolder(folderPath.split(/[\\/]/).pop() || folderPath, folderPath, {
          ...surfaceOpts, keepInteractionSurface: true,
          skipShowView: true, skipSaveLastView: true, skipNavPush: true, skipHighlight: true, skipGlobalUi: true,
          isLegacyLoadCurrent: isCurrent,
        })) !== false;
      if (options.refreshFolder !== false && folderOk && preservePaths.length && typeof renderFolderGrid === 'function' && isCurrent()) {
        renderFolderGrid({ preserveSelectedPaths: preservePaths });
      }
      await treeSync;
      _folderToolbarScheduleUpdate();
      return folderOk && isCurrent();
    }
    // Creation is already durable. Display its folder contents immediately;
    // refreshing other roots must not hold the new item behind a full scan.
    const treeResults = !options.backgroundTrees ? await refreshTrees() : [];
    if (!isCurrent()) return false;
    let folderOk = true;
    if (options.refreshFolder !== false && folderPath && typeof openFolder === 'function') {
      const scroller = options.preserveScroll && typeof _folderGridEl === 'function' ? _folderGridEl() : null;
      const scroll = scroller ? [scroller.scrollLeft, scroller.scrollTop] : null;
      folderOk = await openFolder(folderPath.split(/[\\/]/).pop() || folderPath, folderPath, {
        ...surfaceOpts, keepInteractionSurface: true,
        skipShowView: true,
        skipSaveLastView: true,
        skipNavPush: true,
        skipHighlight: true,
        skipGlobalUi: true,
        isLegacyLoadCurrent: isCurrent,
      }) !== false;
      if (!isCurrent()) return false;
      if (folderOk && preservePaths.length && typeof renderFolderGrid === 'function') {
        renderFolderGrid({ preserveSelectedPaths: preservePaths });
      }
      if (scroll) { scroller.scrollLeft = scroll[0]; scroller.scrollTop = scroll[1]; }
    }
    if (options.backgroundTrees) void Promise.resolve().then(refreshTrees)
      .catch(error => console.warn('[Meldex] フォルダツリーの更新に失敗しました', error));
    _folderToolbarScheduleUpdate();
    return folderOk && !(treeResults || []).some(result => result?.status === 'rejected');
  }

  function _folderToolbarCloseMenus(options = {}) {
    const cleanup = _folderToolbarMenuCleanup;
    _folderToolbarMenuCleanup = null;
    if (typeof cleanup === 'function') cleanup();
    document.querySelectorAll('.folder-toolbar-create-menu').forEach(menu => menu.remove());
    const trigger = _folderToolbarCreateTrigger;
    _folderToolbarCreateTrigger = null;
    trigger?.setAttribute('aria-expanded', 'false');
    if (options.restoreFocus) trigger?.focus?.();
    updateFolderToolbarActions();
  }

  // 作成直後の未編集の名前欄だけは、文字の履歴がないので直前の作成を戻せる。
  // 一度でも入力したら、空に戻ってもブラウザの文字編集履歴を優先する。
  function _folderBindCreateUndo(grid, path, entry) {
    const input = document.activeElement;
    if (!entry || !path || input?.tagName !== 'INPUT' || !grid?.contains(input)
        || input.closest('.fv-item')?.dataset.path !== path) return;
    const initial = input.value;
    const onKey = event => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey
          || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z'
          || input.value !== initial || typeof _historyGlobal === 'undefined'
          || _historyGlobal.undo.at(-1) !== entry || typeof historyUndo !== 'function'
          || (typeof _historyBusy !== 'undefined' && _historyBusy)) return;
      event.preventDefault();
      grid.focus({ preventScroll: true });
      void historyUndo('');
    };
    input.addEventListener('keydown', onKey);
    input.addEventListener('input', () => input.removeEventListener('keydown', onKey), { once: true });
  }

  async function _folderToolbarCreate(type, requestedParent = _folderToolbarCurrentPath()) {
    const parent = typeof _outlinerCreateParentPath === 'function' ? _outlinerCreateParentPath(requestedParent, type) : requestedParent;
    const grid = _folderGridEl();
    const surface = _folderResolveRenderOverride();
    const loadSeq = _folderSurfaceLoadSeq.get(surface || 'main');
    if (!parent) return;
    if (_folderToolbarIsLockedPath(parent)) {
      showStatus('編集ロック中のフォルダには作成できません', true);
      return;
    }
    // 作成を取り消せるようにする（右クリックの新規作成と同じ。2026-11-21 ユーザー決定）。枠は確定の時点で取る。
    // 作成の記録は共通の履歴に積む（フォルダツリーの新規作成と同じ。開いている画面の履歴に紛れ込ませない）
    const historyScope = '';
    const reservation = typeof historyReserve === 'function' ? historyReserve('新規作成: 無題', historyScope) : null;
    try {
      const finishPreview = typeof _folderStageCreateTreePreview === 'function' ? _folderStageCreateTreePreview(parent, type, '無題') : () => {};
      let res;
      try { res = await apiPost('/outliner/add', { type, label: '無題', parent }); }
      finally { finishPreview(); }
      const node = res?.node || {};
      const name = node.name || node.label || '無題';
      const sameSurface = () => grid?.isConnected && _folderSurfaceLoadSeq.get(surface || 'main') === loadSeq;
      const startRename = () => {
        if (!node.path || !sameSurface() || _folderToolbarCurrentPath() !== parent) return false;
        if (typeof _folderApplySavedDropResults === 'function') {
          _folderApplySavedDropResults(parent, [{ item: { ...node, name } }], []);
        }
        const item = _folderItems.find(item => item.path === node.path);
        if (!item) return false;
        if (_folderStartRename(item)) return true;
        renderFolderGrid({ preserveSelectedPaths: [node.path], renamePath: node.path });
        return true;
      };
      // フォームは入力先のシートも一緒に作る。取り消しで両方をゴミ箱へ移す（フォルダツリーの新規作成と同じ）。
      const companions = Array.isArray(node.companion_paths) ? node.companion_paths.filter(Boolean) : [];
      const pushHistory = () => {
        if (!node.path) return null;
        if (companions.length && typeof _pushCreatedOutlinerItemsHistory === 'function') {
          return _pushCreatedOutlinerItemsHistory([
            { path: node.path, type: node.type || type, kind: (node.type || type) === 'folder' ? 'folder' : 'file' },
            ...companions.map(path => ({ path, type: 'database', kind: 'folder' })),
          ], '新規作成: ' + name, historyScope, type === 'form-app' ? { companionOwner: node.path } : {});
        }
        return typeof pushCreatedOutlinerItemHistory === 'function'
          ? pushCreatedOutlinerItemHistory({ path: node.path, type: node.type || type }, '新規作成: ' + name, {
            scope: historyScope, refresh: () => _folderToolbarRefresh([], { backgroundTrees: true }),
          })
          : null;
      };
      try {
        const renameStarted = sameSurface() && _folderOnSurface(surface, startRename);
        if (sameSurface() && !renameStarted && (parent !== requestedParent || type === 'form-app')) {
          const label = parent.split(/[\\/]/).pop() || parent;
          if (surface) await window.GBSubPanel?.open({ type: 'folder', path: parent, label, state: { renamePath: node.path } });
          else await openFolder(label, parent, { renamePath: node.path });
        }
        void _folderToolbarSyncTree([parent]).catch(error => console.warn('[Meldex] 作成後のツリー更新に失敗しました', error));
      } finally {
        // 一覧更新に失敗しても、実際に作れた項目を取り消せるようにする。
        const entry = reservation ? reservation.capture(pushHistory) : pushHistory();
        _folderBindCreateUndo(grid, node.path, entry);
      }
      showStatus((node.type === 'folder' ? 'フォルダ' : 'ファイル') + 'を作成しました: ' + name);
    } catch (e) {
      reservation?.cancel();
      showStatus('作成に失敗しました: ' + (e?.message || e || ''), true);
    }
  }

  function _folderToolbarCreateMenuItem(label, type, icon) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'gb-context-menu-item folder-toolbar-create-menu-item';
    item.setAttribute('role', 'menuitem');
    const iconEl = document.createElement('span');
    iconEl.className = 'menu-icon';
    iconEl.innerHTML = _folderToolbarIcon(icon, 14);
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    item.append(iconEl, labelEl);
    item.addEventListener('click', () => {
      _folderToolbarCloseMenus({ restoreFocus: true });
      void _folderToolbarCreate(type);
    });
    return item;
  }

  function showFolderToolbarAddMenu(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    _folderToolbarCloseMenus();
    const parent = _folderToolbarCurrentPath();
    if (!parent) {
      showStatus('作成先フォルダを開いてください', true);
      return;
    }
    if (_folderToolbarIsLockedPath(parent)) {
      showStatus('編集ロック中のフォルダには作成できません', true);
      return;
    }
    const button = event?.currentTarget || document.getElementById('folder-toolbar-add');
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu folder-toolbar-create-menu';
    menu._meldexFolderSurface = _folderResolveRenderOverride() || null;
    menu.setAttribute('role', 'menu');
    menu.style.zIndex = '10000';
    const items = typeof _cloudPhase1CreateItems === 'function'
      ? _cloudPhase1CreateItems(CREATE_ITEMS.slice())
      : CREATE_ITEMS;
    items.forEach(([label, type, icon]) => {
      menu.appendChild(_folderToolbarCreateMenuItem(label, type, icon));
    });
    document.body.appendChild(menu);
    const rect = button?.getBoundingClientRect?.() || { left: 12, top: 40, bottom: 40, right: 12 };
    if (typeof positionPopup === 'function') {
      positionPopup(menu, rect, { prefer: 'below', gap: 6 });
    } else {
      const z = typeof _getZoom === 'function' ? _getZoom() : 1;
      menu.style.left = (rect.left / z) + 'px';
      menu.style.top = ((rect.bottom + 6) / z) + 'px';
      if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    }
    _folderToolbarCreateTrigger = button;
    button?.setAttribute?.('aria-expanded', 'true');
    const closeFromOutside = (ev) => {
      if (!menu.contains(ev.target) && ev.target !== button) {
        _folderToolbarCloseMenus();
      }
    };
    const closeFromKeyboard = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        _folderToolbarCloseMenus({ restoreFocus: true });
      }
    };
    menu.addEventListener('keydown', closeFromKeyboard, true);
    _folderToolbarMenuCleanup = () => {
      document.removeEventListener('pointerdown', closeFromOutside, true);
      menu.removeEventListener('keydown', closeFromKeyboard, true);
    };
    setTimeout(() => {
      document.addEventListener('pointerdown', closeFromOutside, true);
    }, 0);
    requestAnimationFrame(() => menu.querySelector('button')?.focus?.());
  }

  function folderToolbarCopyItems(sourceItems) {
    const items = _folderToolbarOperationItems(sourceItems);
    if (!items.length) return;
    _folderToolbarClipboard = {
      mode: 'copy',
      items: _folderToolbarTopLevelItems(items).map(item => ({
        path: item.path,
        name: item.name || item.path.split(/[\\/]/).pop() || '',
        type: item.type || 'file',
        linked: !!item.linked,
        file_id: item.file_id || '',
        link_folder_path: item.link_folder_path || '',
      })),
    };
    showStatus(_folderToolbarClipboard.items.length + ' 件をコピーしました');
    window.MeldexOsFileIntake?.markInternalCopy?.(_folderToolbarClipboard.items);
    updateFolderToolbarActions();
  }

  function folderToolbarCopySelection() {
    folderToolbarCopyItems(_folderToolbarSelectionItems());
  }

  function folderToolbarCutItems(sourceItems) {
    if (_folderToolbarOperationItems(sourceItems).some(item => item?.linked)) {
      showStatus('リンク表示中の項目は切り取りできません。リンク解除を使用してください', true);
      return;
    }
    const editable = _folderToolbarOperationItems(sourceItems)
      .filter(item => item?.path && !_folderToolbarIsLockedItem(item));
    if (!editable.length) {
      showStatus('編集ロック中の項目は切り取りできません', true);
      return;
    }
    _folderToolbarClipboard = {
      mode: 'cut',
      items: _folderToolbarTopLevelItems(editable).map(item => ({
        path: item.path,
        name: item.name || item.path.split(/[\\/]/).pop() || '',
        type: item.type || 'file',
        parent: _folderToolbarParentPath(item.path),
        linked: false,
        file_id: item.file_id || '',
        provider_id: item.provider_id || '',
        link_folder_path: item.link_folder_path || '',
      })),
    };
    showStatus(_folderToolbarClipboard.items.length + ' 件を切り取りました');
    window.MeldexOsFileIntake?.markInternalCopy?.(_folderToolbarClipboard.items);
    updateFolderToolbarActions();
  }

  function folderToolbarCutSelection() {
    folderToolbarCutItems(_folderToolbarSelectionItems());
  }

  function folderToolbarCanPasteTo(destFolder) {
    return !!(
      (_folderToolbarClipboard?.items?.length || window.MeldexOsFileIntake?.isSupported?.())
      && destFolder
      && !_folderToolbarIsLockedPath(destFolder)
    );
  }

  async function _folderToolbarPasteOsClipboard(destFolder, options = {}, surface = null, folderPath = '') {
    const data = await apiPost('/os-clipboard/read', {}, { silentError: true, priority: 'high' });
    if (!data?.items?.length) return false;
    if (_folderToolbarIsLockedPath(destFolder)) {
      showStatus('編集ロック中のフォルダには貼り付けできません', true);
      return true;
    }
    const historyLabel = data.cut ? '外部ファイルの移動' : '外部ファイルの貼り付け';
    const reservation = typeof historyReserve === 'function'
      ? historyReserve(historyLabel, '', null, { preserveRedoOnCancel: true })
      : null;
    let result;
    try {
      result = await runBackgroundJob('/os-clipboard/import', { ticket: data.ticket, path: destFolder }, {
        label: data.cut ? '外部ファイルを移動中' : '外部ファイルを貼り付け中',
        operationKind: data.cut ? 'external-file-move' : 'external-file-paste',
        operationDelayMs: 0,
        showInTray: true,
      });
    } catch (error) {
      reservation?.cancel();
      throw error;
    }
    if (!result?.ok) {
      reservation?.cancel();
      throw new Error(result?.error || '貼り付け処理の完了を確認できませんでした');
    }
    const vaultNorm = _folderToolbarNormalizePath(typeof state !== 'undefined' ? state.vaultPath : '');
    const toClientPath = rawPath => {
      const norm = _folderToolbarNormalizePath(rawPath);
      if (!norm) return '';
      if (vaultNorm && norm.toLowerCase().startsWith(vaultNorm.toLowerCase() + '/')) {
        return norm.slice(vaultNorm.length + 1);
      }
      return norm;
    };
    const createdPaths = (result.paths || []).map(toClientPath).filter(Boolean);
    const refreshBoth = async () => {
      if (typeof options.refresh === 'function') await options.refresh(createdPaths);
      const refresh = _folderOnSurface(surface, () => _folderToolbarRefresh(createdPaths, {
        refreshFolder: _folderToolbarCurrentPath() === folderPath,
        treeFolders: [destFolder],
      }));
      if (refresh !== undefined) await refresh;
      else {
        if (typeof _folderNotifyFoldersChanged === 'function') _folderNotifyFoldersChanged([destFolder]);
        await _folderToolbarSyncTree([destFolder]);
      }
    };
    if (typeof result.count === 'number' && createdPaths.length && typeof _pushCreatedOutlinerItemsHistory === 'function') {
      const createdItems = createdPaths.map((itemPath, index) => ({
        path: itemPath,
        kind: data.items[index]?.directory ? 'folder' : 'file',
      }));
      const register = () => _pushCreatedOutlinerItemsHistory(createdItems, historyLabel, '', { refresh: refreshBoth });
      if (reservation) reservation.capture(register); else register();
    } else if (typeof result.count !== 'number' && Array.isArray(result.moved) && result.moved.length === createdPaths.length
        && createdPaths.length && typeof historyPush === 'function') {
      const moves = createdPaths.map((newPath, index) => {
        const oldPath = toClientPath(result.moved[index]);
        return { oldPath, oldParent: _folderToolbarParentPath(oldPath), newPath };
      });
      const register = () => historyPush(historyLabel,
        async () => {
          for (const move of moves) {
            const back = await apiPost('/outliner/move', { path: move.newPath, dest_folder: move.oldParent });
            if (back?.new_path) move.oldPath = toClientPath(back.new_path);
          }
          await refreshBoth();
        },
        async () => {
          for (const move of moves) {
            const forward = await apiPost('/outliner/move', { path: move.oldPath, dest_folder: destFolder });
            if (forward?.new_path) move.newPath = toClientPath(forward.new_path);
          }
          await refreshBoth();
        },
        '');
      if (reservation) reservation.capture(register); else register();
    }
    reservation?.cancel();
    await refreshBoth();
    showStatus(`${createdPaths.length}件を${data.cut ? '移動' : '貼り付け'}しました`);
    return true;
  }

  async function folderToolbarPasteToFolder(destFolder, options = {}) {
    const grid = typeof _folderGridEl === 'function' ? _folderGridEl() : null;
    const surface = typeof _folderResolveRenderOverride === 'function' ? _folderResolveRenderOverride() : null;
    const folderPath = _folderToolbarCurrentPath();
    const loadSeq = _folderSurfaceLoadSeq.get(surface || 'main');
    const sameGrid = () => _folderSurfaceLoadSeq.get(surface || 'main') === loadSeq
      && (!grid || (grid.isConnected && grid === _folderGridEl()));
    const reflectMoves = moves => sameGrid() && typeof _folderApplyMoveToListing === 'function'
      && _folderApplyMoveToListing(moves, destFolder, { selectDestination: true });
    const clip = _folderToolbarClipboard;
    if (!destFolder) return;
    if (window.MeldexOsFileIntake?.isSupported?.()) {
      try {
        const handled = typeof _folderToolbarPasteOsClipboard === 'function'
          ? await _folderToolbarPasteOsClipboard(destFolder, options, surface, folderPath)
          : await window.MeldexOsFileIntake.pasteIntoFolder(destFolder);
        if (handled) return;
      } catch (error) { showStatus(error.message || '貼り付けに失敗しました', true); return; }
    }
    if (!clip?.items?.length) { showStatus('コピーしたファイルがありません'); return; }
    // 貼り付け先の確認は、貼り付けの共通処理（gb-folder-link-actions.js）へ渡す前にここで行う。共通処理からは
    // このファイルの内側の確認（ロック・自分の中）が見えず、フォルダを自分の中へ貼り付けると保存先のエラーが
    // そのまま出ていた（2026-11-22 M-014 フォルダパネル網羅テスト）。
    if (_folderToolbarIsLockedPath(destFolder)) {
      showStatus('編集ロック中のフォルダには貼り付けできません', true);
      return;
    }
    // 片方が保存先の相対パス・もう片方が絶対パスのことがある（ツリーから開いたフォルダ）。末尾の一致でも同じフォルダとみなす。
    const sameOrInside = (dest, base) => {
      const d = _folderToolbarNormalizePath(dest).toLowerCase();
      const b = _folderToolbarNormalizePath(base).toLowerCase();
      if (!d || !b) return false;
      if (d === b || d.startsWith(b + '/')) return true;
      return d.endsWith('/' + b) || d.includes('/' + b + '/') || b.endsWith('/' + d);
    };
    const intoSelf = clip.items.filter(item => item?.type === 'folder' && item.path && sameOrInside(destFolder, item.path));
    if (intoSelf.length) {
      showStatus(`フォルダをそのフォルダ自身の中へは貼り付けできません（${intoSelf[0].name || intoSelf[0].path}）`, true);
      return;
    }
    if (typeof executeFolderPasteWithChoice === 'function') {
      try {
        await executeFolderPasteWithChoice(clip, destFolder, {
          ...options,
          onCutResult: failedItems => {
            // The clipboard belongs to this closure. Do not overwrite a newer
            // copy/cut made while the asynchronous paste was in progress.
            if (_folderToolbarClipboard === clip) {
              _folderToolbarClipboard = failedItems.length ? { mode: 'cut', items: failedItems } : null;
            }
          },
          // 貼り付けたフォルダの中身を先に描き、ツリーの読み直しは後で行う（全体の読み直しを待つと 1〜2 秒かかっていた）
          folderSurface: surface,
          refreshMoveFolders: typeof options.refresh !== 'function',
          refresh: typeof options.refresh === 'function' ? options.refresh : ((paths, refreshOptions = {}) => {
            const folders = [destFolder, ...(clip.mode === 'cut' ? clip.items.map(item => _folderToolbarParentPath(item.path)) : [])];
            const refresh = _folderOnSurface(surface, () => _folderToolbarRefresh(paths || [], {
              ...refreshOptions,
              refreshFolder: refreshOptions.refreshFolder !== false && _folderToolbarCurrentPath() === folderPath,
              treeFolders: folders,
            }));
            if (refresh !== undefined) return refresh;
            _folderNotifyFoldersChanged(folders);
            return _folderToolbarSyncTree(folders);
          }),
        });
      } catch (error) {
        showStatus('貼り付けの処理を完了できませんでした: ' + (error?.userMessage || error?.message || error || ''), true);
      }
      return;
    }
    if (_folderToolbarIsLockedPath(destFolder)) {
      showStatus('編集ロック中のフォルダには貼り付けできません', true);
      return;
    }
    const pastedPaths = [];
    const failed = [];
    let skipped = 0;
    let processed = 0;
    const movedItems = [];
    const progress = window.MeldexImportProgress?.beginOperation?.(
      clip.mode === 'cut' ? 'ファイルを移動中' : 'ファイルを貼り付け中',
      clip.items.length,
      { delayMs: 0, kind: clip.mode === 'cut' ? 'file-move' : 'file-copy' },
    );
    const toolbarMover = clip.mode === 'cut' && typeof _folderCreateMover === 'function'
      ? _folderCreateMover(clip.items, destFolder, {
        skip: item => item.parent === _folderToolbarNormalizePath(destFolder) || _folderToolbarPathWithin(destFolder, item.path),
      })
      : null;
    for (const item of clip.items) {
      try {
        if (item.type === 'folder' && _folderToolbarPathWithin(destFolder, item.path)) {
          failed.push(item);
          continue;
        }
        if (clip.mode === 'cut') {
          if (item.parent === _folderToolbarNormalizePath(destFolder)) {
            skipped++;
            continue;
          }
          if (_folderToolbarPathWithin(destFolder, item.path)) {
            failed.push(item);
            continue;
          }
          const oldPath = item.path;
          const res = toolbarMover
            ? await toolbarMover.post(item, destFolder)
            : await apiPost('/outliner/move', {
              ..._folderMoveSourcePayload(item),
              dest_folder: destFolder,
              conflict_policy: 'error',
            });
          try {
            if (res?.new_path && typeof renameAppPathReferences === 'function') renameAppPathReferences(oldPath, res.new_path, { preserveMountedViews: true, label: res.new_name || item.name, fileId: res.file_id, type: item.type || 'page' });
          } catch (error) { console.warn('[Meldex] 移動後のパス更新に失敗しました', error); }
          try { if (typeof handleRelocateResponse === 'function') handleRelocateResponse(res); }
          catch (error) { console.warn('[Meldex] 移動後の表示更新に失敗しました', error); }
          const newPath = res?.new_path || item.path;
          pastedPaths.push(newPath);
          movedItems.push({ oldPath, newPath, currentPath: newPath, name: res?.new_name || item.name,
            type: item.type, fileId: res?.file_id || item.file_id, providerId: res?.provider_id || item.provider_id, item });
        } else {
          const res = await apiPost('/outliner/save-as', { path: item.path, dest_folder: destFolder });
          pastedPaths.push(res?.new_path || '');
        }
      } catch (error) {
        if (error?.userSkippedMoveConflict) skipped++;
        else failed.push(item);
      } finally {
        processed += 1;
        window.MeldexImportProgress?.updateOperation?.(processed, null, progress);
      }
    }
    window.MeldexImportProgress?.finishOperation?.(progress, {
      failed: failed.length,
      summary: `${pastedPaths.length}件完了・${failed.length}件失敗`,
    });
    if (clip.mode === 'cut') {
      _folderToolbarClipboard = failed.length ? { mode: 'cut', items: failed } : null;
    }
    const refresh = typeof options.refresh === 'function' ? options.refresh : _folderToolbarRefresh;
    if (clip.mode === 'cut') {
      window.MeldexFileMoveHistory?.register?.(movedItems, {
        label: 'フォルダ: 切り取り貼り付け',
        detail: `${movedItems.length} 件 → ${destFolder}`,
        refreshMoveFolders: typeof options.refresh !== 'function',
        refresh,
      });
    }
    if (typeof options.refresh === 'function') {
      await refresh(pastedPaths.filter(Boolean));
    } else {
      const reflected = clip.mode === 'cut' && reflectMoves(movedItems);
      if (pastedPaths.length) {
        await _folderToolbarRefresh(pastedPaths.filter(Boolean), {
          backgroundTrees: true, refreshFolder: sameGrid() && !reflected,
        });
      }
    }
    if (failed.length) {
      showStatus((pastedPaths.length || 0) + ' 件を貼り付け、' + failed.length + ' 件は失敗しました', true);
    } else if (pastedPaths.length) {
      showStatus(pastedPaths.length + ' 件を貼り付けました');
    } else if (skipped) {
      showStatus('同じフォルダへの移動のため、変更はありません');
    }
    updateFolderToolbarActions();
  }

  async function folderToolbarPasteSelection() {
    await folderToolbarPasteToFolder(_folderToolbarCurrentPath());
  }

  async function showFolderSelectionProperties(sourceItems, sourceEl) {
    const items = _folderToolbarOperationItems(sourceItems);
    if (!items.length) return;
    const fromTree = !!sourceEl?.closest?.('.tree-node');
    global.openRightPanelTab?.('information', sourceEl);
    // パネルの表示に伴う元タブの同期が「開いているフォルダ」を通知した後で、
    // メニューが指定した選択を渡す。待機中に利用者が選択を変えたら上書きしない。
    await global.GBPaneBridge?.whenSettled?.();
    const selected = fromTree && typeof treeSelection !== 'undefined'
      ? treeSelection.getNodeData() : (typeof _folderSelectedItems !== 'undefined' ? _folderSelectedItems : []);
    const paths = values => values.map(item => item.path).sort().join('\n');
    if (paths(selected) !== paths(items)) return;
    global.GBOptionTargetContext?.set(items.map(item => ({
      ...item, kind: item.type === 'folder' ? 'folder' : 'file',
    })), 'folder-menu');
  }

  function appendFolderOperationButtons(menu, options = {}) {
    if (!menu) return null;
    const row = document.createElement('div');
    row.className = 'folder-context-file-actions';
    row.setAttribute('role', 'toolbar');
    row.setAttribute('aria-label', 'ファイル操作');
    const actions = [
      ['copy', 'コピー', 'copy', options.onCopy, options.copyDisabled],
      ['cut', '切り取り', 'scissors', options.onCut, options.cutDisabled],
      ['paste', '貼り付け', 'clipboardPaste', options.onPaste, options.pasteDisabled],
      ['duplicate', '複製', 'copyPlus', options.onDuplicate, options.duplicateDisabled],
      ['delete', '削除', 'trash2', options.onDelete, options.deleteDisabled],
    ];
    actions.forEach(([name, label, icon, handler, disabled]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tb-icon-btn' + (name === 'delete' ? ' folder-toolbar-danger' : '');
      button.title = label;
      button.setAttribute('aria-label', label);
      button.dataset.contextFileAction = name;
      button.dataset.e2eId = `${options.e2ePrefix || 'folder-context'}-${name}`;
      button.innerHTML = _folderToolbarIcon(icon, 16);
      button.disabled = !!disabled || typeof handler !== 'function';
      if (!button.disabled) {
        button.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          options.closeMenu?.();
          await handler();
        });
      }
      row.appendChild(button);
    });
    menu.appendChild(row);
    return row;
  }

  async function folderToolbarDeleteSelection() {
    // 選んでいない項目の右クリックメニューからの削除か（その時は、選んでいた別の項目の選択を残す）
    const fromContextMenu = global._folderContextMenuTargets?.closing === true;
    const targets = _folderToolbarSelectionItems()
      .filter(item => item?.path && !_folderToolbarIsLockedItem(item));
    if (!targets.length) {
      showStatus('編集ロック中の項目は削除できません', true);
      return;
    }
    const topLevelTargets = _folderToolbarTopLevelItems(targets);
    if (typeof _folderCancelPendingSelection === 'function') _folderCancelPendingSelection(topLevelTargets);
    const sourcePath = _folderToolbarCurrentPath();
    const sourceGrid = typeof _folderGridEl === 'function' ? _folderGridEl() : null;
    const selectedPaths = typeof _folderSelectedItems !== 'undefined'
      ? _folderSelectedItems.map(item => item.path) : null;
    const vault = typeof state !== 'undefined' ? state.vaultPath : '';
    const provider = global.MeldexStorageAdapter?.getProvider?.();
    const sameStorage = () => (typeof state !== 'undefined' ? state.vaultPath : '') === vault
      && global.MeldexStorageAdapter?.getProvider?.() === provider;
    const refresh = async () => {
      if (!sameStorage()) return false;
      if (_folderToolbarCurrentPath() === sourcePath) {
        // 削除とその取り消しは、影響する親フォルダの子だけを一覧と並行して更新する。
        const parents = new Set([sourcePath]);
        for (const target of topLevelTargets) {
          const path = _folderToolbarNormalizePath(target.path);
          if (path.includes('/')) parents.add(path.slice(0, path.lastIndexOf('/')));
        }
        return _folderToolbarRefresh([], { treeFolders: [...parents] });
      }
      if (typeof _folderNotifyFoldersChanged === 'function') _folderNotifyFoldersChanged([sourcePath]);
      return false;
    };
    // handleDisplayedFolderLinkDelete は gb-folder-link-batch.js 側の定義。読み込み漏れ等で
    // 未定義の場合にReferenceErrorで削除処理全体が止まらないよう、存在確認してから呼ぶ
    // （2026-08-19 実UI検査: 同スクリプトがMeldex.htmlに読み込まれておらず、削除ボタンが
    // クリックしても無反応のまま静かに失敗していた）。
    const linkedDelete = typeof handleDisplayedFolderLinkDelete === 'function'
      ? await handleDisplayedFolderLinkDelete(topLevelTargets, sourcePath, { refresh })
      : { handled: false, result: null };
    if (linkedDelete.handled) return;
    const result = await deleteOutlinerItemsWithHistory(topLevelTargets, {
      label: topLevelTargets.length + ' 件を削除',
      refresh,
    });
    if (sameStorage() && _folderToolbarCurrentPath() === sourcePath
        && (typeof _folderGridEl === 'function' ? _folderGridEl() : null) === sourceGrid
        && (!selectedPaths || (typeof _folderSelectedItems !== 'undefined'
          && _folderSelectedItems.length === selectedPaths.length
          && _folderSelectedItems.every((item, index) => item.path === selectedPaths[index])))) {
      if (fromContextMenu && typeof _folderSelectedItems !== 'undefined') {
        const deleted = new Set(topLevelTargets.map(item => item.path));
        _folderSelectedItems = _folderSelectedItems.filter(item => !deleted.has(item.path));
        if (typeof _folderSelected !== 'undefined' && _folderSelected && deleted.has(_folderSelected.path)) {
          _folderSelected = _folderSelectedItems[_folderSelectedItems.length - 1] || null;
        }
      } else {
        if (typeof _folderSelectedItems !== 'undefined') _folderSelectedItems = [];
        if (typeof _folderSelected !== 'undefined') _folderSelected = null;
      }
    }
    await refresh();
    const deletedCount = result.deletedCount || result.succeeded.length;
    if (result.failedCount > 0) showStatus(`${deletedCount} 件を削除、${result.failedCount} 件は失敗しました`, true);
    else if (deletedCount > 0) showStatus(deletedCount + ' 件を削除しました（Undoで戻せます）');
    else showStatus('削除対象が見つからなかったため、表示を更新しました', true);
  }

  function _folderToolbarBindButton(button, iconName, handler) {
    if (!button || button.dataset.folderToolbarBound === '1') return;
    button.dataset.folderToolbarBound = '1';
    if (iconName) button.innerHTML = _folderToolbarIcon(iconName, 16);
    button.addEventListener('click', function(event) {
      const report = error => _folderReportFailure(button.title || 'フォルダ操作', error);
      try {
        return Promise.resolve(handler.call(this, event)).catch(report);
      } catch (error) {
        report(error);
      }
    });
  }

  function _folderToolbarWrapBulkBarUpdate() {
    if (_folderToolbarWrappedBulkBar || typeof global._updateFolderBulkBar !== 'function') return;
    const original = global._updateFolderBulkBar;
    global._updateFolderBulkBar = function(...args) {
      const result = original.apply(this, args);
      _folderToolbarScheduleUpdate();
      return result;
    };
    _folderToolbarWrappedBulkBar = true;
  }

  function _folderToolbarCloseExtraMenu() {
    _folderToolbarSortCleanup?.();
    _folderToolbarSortCleanup = null;
    document.querySelectorAll('.folder-toolbar-sort-menu, .folder-toolbar-layout-menu').forEach(menu => menu.remove());
    _folderToolbarChoiceTrigger?.setAttribute('aria-expanded', 'false');
    _folderToolbarChoiceTrigger = null;
  }

  function _folderToolbarMenuItem(menu, label, icon, action, active) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gb-context-menu-item tree-ctx-item';
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', active ? 'true' : 'false');
    button.innerHTML = _folderToolbarIcon(icon || 'arrowUpDown', 14)
      + '<span>' + (typeof esc === 'function' ? esc(label) : label) + '</span>'
      + (active ? '<span class="folder-toolbar-menu-check">' + _folderToolbarIcon('check', 14) + '</span>' : '');
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      const surface = _folderSurfaceOfTarget(button);
      _folderToolbarCloseExtraMenu();
      if (surface === undefined) return;
      _folderActivateSurface(surface);
      await action();
    });
    menu.appendChild(button);
  }

  function showFolderToolbarSortMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    _folderToolbarCloseExtraMenu();
    const trigger = event.currentTarget;
    const folderPath = _folderToolbarCurrentPath();
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu folder-toolbar-sort-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'フォルダの並び替え');
    const current = typeof getSortForFolder === 'function' ? getSortForFolder(folderPath) : { sort: 'name', order: 'asc' };
    const options = typeof getFolderSortOptions === 'function' ? getFolderSortOptions() : [
      { label: 'マニュアル', sort: 'manual', order: 'asc' },
      { label: '名前 ↑', sort: 'name', order: 'asc' },
      { label: '名前 ↓', sort: 'name', order: 'desc' },
    ];
    options.forEach(option => {
      const active = current.sort === option.sort && current.order === option.order;
      _folderToolbarMenuItem(menu, option.label, option.sort === 'manual' ? 'gripVertical' : 'arrowUpDown', async () => {
        const historyKeys = [
          typeof SORT_SETTINGS_KEY !== 'undefined' ? SORT_SETTINGS_KEY : 'outliner-sort',
          typeof MANUAL_ORDER_KEY !== 'undefined' ? MANUAL_ORDER_KEY : 'outliner-manual-order',
        ];
        const before = typeof captureOutlinerSettingsHistory === 'function' ? captureOutlinerSettingsHistory(historyKeys) : null;
        setSortSetting(folderPath, option.sort, option.order);
        if (typeof pushOutlinerSettingsHistory === 'function') {
          pushOutlinerSettingsHistory('フォルダ: 並び替え設定', before, option.label, historyKeys);
        }
        const selectedPaths = typeof _folderSelectedItems !== 'undefined'
          ? _folderSelectedItems.map(item => item?.path).filter(Boolean) : [];
        if (typeof renderFolderGrid === 'function') renderFolderGrid({ preserveSelectedPaths: selectedPaths, resetScrollTop: true });
        if (typeof loadOutliner === 'function') await loadOutliner({ force: true, reason: 'folder-toolbar-sort' });
      }, active);
    });
    // 大きなフォルダの表示では、サーバーで並べ替えられる順（名前・更新日時・作成日時）だけ選べる
    globalThis.MeldexFolderLarge?.adjustSortMenu?.(menu, options);
    _folderToolbarMountChoiceMenu(menu, trigger);
  }

  function _folderToolbarMountChoiceMenu(menu, trigger) {
    menu._meldexFolderSurface = _folderResolveRenderOverride() || null;
    _folderToolbarChoiceTrigger = trigger;
    menu._requestClose = _folderToolbarCloseExtraMenu;
    trigger.setAttribute('aria-expanded', 'true');
    window.attachMeldexDropdownCloseButton?.(menu, {trigger, close: _folderToolbarCloseExtraMenu});
    document.body.appendChild(menu);
    const rect = trigger.getBoundingClientRect();
    if (typeof positionPopup === 'function') positionPopup(menu, rect, { prefer: 'below', gap: 4 });
    else {
      menu.style.left = rect.left + 'px';
      menu.style.top = rect.bottom + 4 + 'px';
    }
    const closer = pointerEvent => {
      if (menu.contains(pointerEvent.target) || trigger.contains(pointerEvent.target)) return;
      _folderToolbarCloseExtraMenu();
    };
    const keyboard = keyEvent => {
      if (menu.contains(document.activeElement) && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(keyEvent.key)) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        const items = Array.from(menu.querySelectorAll('[role="menuitemradio"]:not(:disabled)'));
        const index = items.indexOf(document.activeElement);
        const next = keyEvent.key === 'Home' ? 0 : keyEvent.key === 'End' ? items.length - 1
          : (index + (keyEvent.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
        return;
      }
      if (keyEvent.key !== 'Escape') return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      _folderToolbarCloseExtraMenu();
      trigger.focus?.();
    };
    const timer = setTimeout(() => document.addEventListener('pointerdown', closer, true), 0);
    document.addEventListener('keydown', keyboard, true);
    menu.querySelector('[aria-checked="true"]')?.focus();
    _folderToolbarSortCleanup = () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', closer, true);
      document.removeEventListener('keydown', keyboard, true);
    };
  }

  function syncFolderLayoutControl() {
    const select = folderToolbarElement('folder-layout-select');
    const trigger = folderToolbarElement('folder-layout-menu-btn');
    const label = trigger?.querySelector('.folder-layout-label');
    if (label && select) {
      // 同じ内容で書き直さない（書き直すたびに、表示の監視が一覧全体の取り直しとツールバーの測り直しを始める）。
      const text = select.selectedOptions[0]?.textContent || '表示形式';
      if (label.textContent !== text) label.textContent = text;
      if (trigger.getAttribute('aria-label') !== '表示形式: ' + text) trigger.setAttribute('aria-label', '表示形式: ' + text);
    }
  }

  function showFolderToolbarLayoutMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget;
    const wasOpen = !!document.querySelector('.folder-toolbar-layout-menu');
    _folderToolbarCloseExtraMenu();
    if (wasOpen) return;
    const select = folderToolbarElement('folder-layout-select');
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu folder-toolbar-layout-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'フォルダの表示形式');
    const icons = typeof FOLDER_LAYOUT_ICONS === 'object' ? FOLDER_LAYOUT_ICONS
      : {grid:'layoutGrid', waterfall:'layoutDashboard', hflow:'layoutMatchHeight', vflow:'layoutMatchWidth', list:'list', 'list-small':'listCompact'};
    Array.from(select.options).forEach(option => {
      _folderToolbarMenuItem(menu, option.textContent, icons[option.value], () => {
        setFolderLayout(option.value);
        syncFolderLayoutControl();
        trigger.focus({preventScroll:true});
      }, _folderLayout === option.value);
    });
    _folderToolbarMountChoiceMenu(menu, trigger);
  }

  async function toggleFolderSubfolderContents() {
    const enabled = !(typeof isFolderSubfolderContentsEnabled === 'function' && isFolderSubfolderContentsEnabled());
    if (typeof setFolderSubfolderContentsEnabled === 'function') setFolderSubfolderContentsEnabled(enabled);
    syncFolderSubfolderContentsButtons();
    const folderPath = _folderToolbarCurrentPath();
    if (folderPath && typeof openFolder === 'function') {
      const label = document.getElementById('folder-title')?.textContent || folderPath;
      await openFolder(label, folderPath, {
        ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
        silent: true,
        skipShowView: true,
        skipNavPush: true,
        skipSaveLastView: true,
        skipHighlight: true,
        skipGlobalUi: true,
      });
    }
  }

  function syncFolderSubfolderContentsButtons() {
    const enabled = typeof isFolderSubfolderContentsEnabled === 'function' && isFolderSubfolderContentsEnabled();
    document.querySelectorAll('[data-folder-subfolder-contents]').forEach(button => {
      button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      button.classList.toggle('is-active', enabled);
      button.title = enabled ? 'サブフォルダの内容を表示中' : 'サブフォルダの内容を表示';
      button.setAttribute('aria-label', button.title);
    });
  }

  function _folderToolbarInstallExtraControls() {
    const layout = document.getElementById('folder-layout-select');
    if (layout && !document.getElementById('folder-toolbar-sort')) {
      const sortButton = document.createElement('button');
      sortButton.id = 'folder-toolbar-sort';
      sortButton.type = 'button';
      sortButton.className = 'tb-icon-btn';
      sortButton.title = '並び替え';
      sortButton.setAttribute('aria-label', 'フォルダを並び替え');
      sortButton.setAttribute('aria-haspopup', 'menu');
      sortButton.dataset.e2eId = 'folder-toolbar-sort';
      sortButton.innerHTML = _folderToolbarIcon('arrowUpDown', 16);
      layout.parentElement.insertBefore(sortButton, layout);
    }
    if (layout && !document.getElementById('folder-layout-menu-btn')) {
      const trigger = document.createElement('button');
      trigger.id = 'folder-layout-menu-btn';
      trigger.type = 'button';
      trigger.className = 'gb-select folder-layout-trigger';
      trigger.title = '表示形式';
      trigger.setAttribute('aria-label', '表示形式');
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.innerHTML = '<span class="folder-layout-label"></span>' + _folderToolbarIcon('chevronDown', 14);
      layout.insertAdjacentElement('afterend', trigger);
      layout.classList.add('gb-folder-layout-native');
      layout.tabIndex = -1;
      layout.setAttribute('aria-hidden', 'true');
      layout.addEventListener('change', syncFolderLayoutControl);
      syncFolderLayoutControl();
    }
    syncFolderSubfolderContentsButtons();
  }

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing || event.repeat) return;
    const key = event.key.toLowerCase();
    if (!['c', 'x', 'v'].includes(key) || _folderKeyboardEventFromTextEditor(event)) return;
    const target = event.target.closest?.('#folder-view, .gb-subpanel-folder-root, .gb-subpanel-folder-toolbar');
    if (!target) return;
    const surface = _folderSurfaceOfTarget(event.target);
    if (surface === undefined) return;
    _folderActivateSurface(surface);
    if (key === 'v' ? !folderToolbarCanPasteTo(_folderToolbarCurrentPath()) : !_folderToolbarSelectionItems().length) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === 'c') folderToolbarCopySelection();
    if (key === 'x') folderToolbarCutSelection();
    if (key === 'v') void folderToolbarPasteSelection().catch(error => _folderReportFailure('貼り付け', error));
  }, true);

  const folderToolbarCommands = [
    ['up', 'folder-toolbar-up', 'arrowUp', folderToolbarGoUp],
    ['addFolder', 'folder-toolbar-add-folder', 'folderPlus', () => _folderToolbarCreate('folder')],
    ['add', 'folder-toolbar-add', 'plus', showFolderToolbarAddMenu],
    ['copy', 'folder-toolbar-copy', 'copy', folderToolbarCopySelection],
    ['cut', 'folder-toolbar-cut', 'scissors', folderToolbarCutSelection],
    ['paste', 'folder-toolbar-paste', 'clipboardPaste', folderToolbarPasteSelection],
    ['delete', 'folder-toolbar-delete', 'trash2', folderToolbarDeleteSelection],
    ['undo', 'folder-toolbar-undo', 'undo2', folderToolbarUndo],
    ['redo', 'folder-toolbar-redo', 'redo2', folderToolbarRedo],
    ['sort', 'folder-toolbar-sort', null, showFolderToolbarSortMenu],
    ['layout', 'folder-layout-menu-btn', null, showFolderToolbarLayoutMenu],
  ];

  function bindFolderToolbar(toolbar, grid) {
    if (toolbar.dataset.folderSurfaceBound) return;
    toolbar.dataset.folderSurfaceBound = '1';
    toolbar.addEventListener('click', event => {
      if (event.target.closest('button')) _folderActivateSurface(grid);
    }, true);
    for (const [, id, icon, action] of folderToolbarCommands) {
      _folderToolbarBindButton(folderToolbarElement(id, grid), icon, action);
    }
    _folderToolbarBindEditableTitle(folderToolbarElement('folder-title', grid), grid);
  }

  function initFolderToolbarActions() {
    const toolbar = document.getElementById('folder-toolbar');
    if (!toolbar) return;
    _folderToolbarInstallExtraControls();
    toolbarTemplate ||= toolbar.cloneNode(true);
    bindFolderToolbar(toolbar, null);
    _folderToolbarWrapBulkBarUpdate();
    const grid = document.getElementById('folder-grid');
    if (grid && grid.dataset.folderToolbarSelectionBound !== '1') {
      grid.dataset.folderToolbarSelectionBound = '1';
      grid.addEventListener('click', _folderToolbarScheduleUpdate);
      grid.addEventListener('change', _folderToolbarScheduleUpdate);
      grid.addEventListener('contextmenu', _folderToolbarScheduleUpdate);
      grid.addEventListener('keyup', _folderToolbarScheduleUpdate);
    }
    updateFolderToolbarActions();
    _folderStartDropboxExternalPoll();
  }

  global.mountSubpanelFolderToolbar = function(grid) {
    if (!toolbarTemplate) initFolderToolbarActions();
    if (!toolbarTemplate) return;
    const toolbar = toolbarTemplate.cloneNode(true);
    toolbar.classList.add('gb-subpanel-folder-toolbar');
    toolbar.classList.remove('gb-toolbar-overflow-host');
    toolbar.removeAttribute('id');
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'サブパネルのフォルダ操作');
    toolbar.querySelector('.gb-toolbar-overflow-button')?.remove();
    toolbar.querySelectorAll('.gb-tbo-hidden, .gb-tbo-title-compact').forEach(el => {
      el.classList.remove('gb-tbo-hidden', 'gb-tbo-title-compact');
    });
    toolbar.querySelectorAll('[id]').forEach(el => {
      el.dataset.folderToolbarId = el.id;
      el.removeAttribute('id');
    });
    const fileIcon = toolbar.querySelector('.tb-file-icon');
    if (fileIcon) fileIcon.dataset.folderToolbarId = 'toolbar-file-icon-folder';
    subpanelToolbars.set(grid, toolbar);
    bindFolderToolbar(toolbar, grid);
    // 共通のボタンのうち、シェルの命令がメイン固定のものにフォルダと起点を渡す。
    const overrides = new Map([
      ['reloadCurrentOpenFile()', async () => {
        const path = _folderToolbarCurrentPath();
        if (!path) return;
        const label = folderToolbarElement('folder-title', grid)?.textContent || path;
        const ok = await openFolder(label, path, {
          ..._folderSurfaceOpts(), forceRefresh: true, reportError: true, keepInteractionSurface: true,
        });
        if (ok && grid.isConnected && typeof _folderRefreshTags === 'function') {
          await _folderOnSurface(grid, () => _folderRefreshTags(_folderItems, { rerender: true, all: true }));
        }
      }],
      ["openCurrentToolbarSearchReplace('folder')", event => openVaultSearchReplacePanel(_folderToolbarCurrentPath(), {
        surface: 'main', anchor: toolbar, trigger: event.currentTarget,
      })],
      ['showFolderDisplaySettings()', event => showFolderDisplaySettings({ triggerEl: event.currentTarget })],
      ['showFolderFilterSettings()', event => showFolderDisplaySettings({ triggerEl: event.currentTarget, filterOnly: true })],
      ['showFolderPanelSettings()', event => showFolderDisplaySettings({ triggerEl: event.currentTarget })],
    ]);
    for (const button of toolbar.querySelectorAll('button[data-action]')) {
      const action = overrides.get(button.dataset.action);
      if (!action) continue;
      button.removeAttribute('data-action');
      _folderToolbarBindButton(button, null, action);
    }
    grid.before(toolbar);
    _folderToolbarScheduleUpdate();
  };

  global.folderToolbarElement = folderToolbarElement;

  global.initFolderToolbarActions = initFolderToolbarActions;
  global.updateFolderToolbarActions = updateFolderToolbarActions;
  global.watchDesktopFolderChanges = watchDesktopFolderChanges;
  global.refreshFolderAfterExternalChange = (options = {}) => {
    const path = _folderToolbarCurrentPath();
    const scroller = typeof _folderGridEl === 'function' ? _folderGridEl() : null;
    const visible = !!path && !!scroller?.getClientRects().length;
    const changedPaths = Array.isArray(options.changedPaths) ? options.changedPaths.filter(p => typeof p === 'string' && p) : null;
    const changedFolders = Array.isArray(options.changedFolders) ? options.changedFolders.filter(p => typeof p === 'string' && p) : [];
    // カードの見本の覚えを、外部の変更に合わせて捨てる。場所の分かる変更はその場所だけ。
    // Dropboxの変更確認は自分の操作の折り返しも届くため、ここでは捨てず、差分を確かめた後で変わった項目だけ捨てる。
    if (changedPaths?.length || changedFolders.length) {
      if (typeof _folderPreviewInvalidate === 'function') _folderPreviewInvalidate([...(changedPaths || []), ...changedFolders]);
    } else if (options.reason !== 'external-dropbox' && typeof _folderPreviewClear === 'function') {
      _folderPreviewClear();
    }
    if (changedPaths?.length || changedFolders.length) {
      const parents = [...new Set([...(changedPaths || []).map(_folderToolbarParentPath),
        ...changedFolders, ...changedFolders.map(_folderToolbarParentPath)])];
      const sameFolder = parents.some(parent => {
        const current = _folderToolbarNormalizePath(path), changed = _folderToolbarNormalizePath(parent);
        return current === changed || current.endsWith('/' + changed) || changed.endsWith('/' + current);
      });
      return _folderToolbarRefresh(_folderToolbarSelectionItems().map(item => item.path), {
        treeFolders: parents, refreshFolder: visible && sameFolder,
        preserveScroll: true, reason: options.reason, isCurrent: options.isCurrent,
      });
    }
    return _folderToolbarRefresh(_folderToolbarSelectionItems().map(item => item.path), {
      preserveScroll: true,
      refreshFolder: visible,
      reason: options.reason,
      isCurrent: () => _folderToolbarCurrentPath() === path
        && (!visible || _folderGridEl() === scroller && !!scroller.getClientRects().length)
        && (!options.isCurrent || options.isCurrent()),
    });
  };
  global.showFolderToolbarAddMenu = showFolderToolbarAddMenu;
  global.folderToolbarCreate = _folderToolbarCreate;
  global.folderToolbarGoUp = folderToolbarGoUp;
  global.folderToolbarSyncTree = _folderToolbarSyncTree;
  global.folderToolbarCopySelection = folderToolbarCopySelection;
  global.folderToolbarCutSelection = folderToolbarCutSelection;
  global.folderToolbarPasteSelection = folderToolbarPasteSelection;
  global.folderToolbarDeleteSelection = folderToolbarDeleteSelection;
  global.folderToolbarCopyItems = folderToolbarCopyItems;
  global.folderToolbarCutItems = folderToolbarCutItems;
  global.folderToolbarCanPasteTo = folderToolbarCanPasteTo;
  // メニューの「リンクファイルとして貼り付け」が、コピーした項目を読むための入口（書き換えない）
  global.folderToolbarClipboardSnapshot = () => (_folderToolbarClipboard ? { mode: _folderToolbarClipboard.mode, items: [...(_folderToolbarClipboard.items || [])] } : null);
  global.folderToolbarPasteToFolder = folderToolbarPasteToFolder;
  global.appendFolderOperationButtons = appendFolderOperationButtons;
  global.showFolderSelectionProperties = showFolderSelectionProperties;
  global.showFolderToolbarSortMenu = showFolderToolbarSortMenu;
  global.syncFolderLayoutControl = syncFolderLayoutControl;
  global.toggleFolderSubfolderContents = toggleFolderSubfolderContents;
  global.syncFolderSubfolderContentsButtons = syncFolderSubfolderContentsButtons;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFolderToolbarActions, { once: true });
  } else {
    initFolderToolbarActions();
  }
})(window);
