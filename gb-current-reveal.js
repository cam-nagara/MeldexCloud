/* gb-current-reveal.js: 現在開いている項目をフォルダツリー上で表示 */
(function () {
  'use strict';

  const DB_VIEW_TYPES = new Set(['database', 'db', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']);

  function _normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/g, '');
  }

  function _activePaneId(event) {
    const paneEl = event?.target?.closest?.('.gb-pane[data-pane-id]');
    return paneEl?.dataset?.paneId || (typeof GBLayout !== 'undefined' ? GBLayout.activePane : '');
  }

  function _activeTab(event) {
    if (typeof GBTabs === 'undefined' || typeof GBTabs.getActiveTab !== 'function') return null;
    try { return GBTabs.getActiveTab(_activePaneId(event)); } catch { return null; }
  }

  function _statePath(key) {
    return (typeof state !== 'undefined' && state) ? state[key] || '' : '';
  }

  function _tabPath(tab, ...keys) {
    if (tab?.path) return tab.path;
    const tabState = tab?.state || {};
    for (const key of keys) {
      if (tabState[key]) return tabState[key];
    }
    return '';
  }

  function _currentRevealPath(hint, event) {
    const editor = window.GBEditorHost?.get();
    if (editor) return editor.path;
    const tab = _activeTab(event);
    const type = hint || tab?.type || '';
    if (type === 'entity') return _tabPath(tab, 'entityPath') || _statePath('currentEntityPath');
    if (type === 'page') return _tabPath(tab, 'pagePath') || _statePath('currentPagePath');
    if (type === 'board') return _tabPath(tab, 'boardPath') || _statePath('currentBoardPath');
    if (type === 'scriptnote') return _tabPath(tab, 'scenarioPath', 'scriptnotePath');
    if (DB_VIEW_TYPES.has(type)) return _tabPath(tab, 'dbPath') || _statePath('currentDbPath');
    if (type === 'folder') {
      // フォルダパネルで項目が選択されている時は、その項目（ファイルを含む）を
      // 明示的な「フォルダツリーで表示」の対象にする。通常の選択だけではツリーを
      // 展開せず、この操作を行った時だけ親を展開して対象位置へスクロールする。
      const selectedPath = typeof _folderSelected !== 'undefined' ? _folderSelected?.path || '' : '';
      return selectedPath || _tabPath(tab, 'folderPath') || (typeof _folderPath !== 'undefined' ? _folderPath : '');
    }
    if (type === 'csv') return _tabPath(tab, 'csvPath') || (typeof _csvPath !== 'undefined' ? _csvPath : '');
    if (type === 'media') return _tabPath(tab, 'mediaPath', 'pagePath') || _statePath('currentPagePath');
    if (type === 'calendar') return _tabPath(tab, 'calendarPath', 'dbPath')
      || (tab ? '' : (typeof _calRenderState !== 'undefined' ? _calRenderState?.dbPath || '' : ''));
    return _tabPath(tab, 'path', 'dbPath', 'pagePath', 'boardPath', 'folderPath', 'csvPath', 'scenarioPath')
      || _statePath('currentEntityPath')
      || _statePath('currentPagePath')
      || _statePath('currentDbPath')
      || _statePath('currentBoardPath');
  }

  function _findOutlinerTab(options) {
    if (typeof GBLayout === 'undefined' || typeof GBLayout.getAllPanes !== 'function') return null;
    const panes = options?.activeOnly
      ? (GBLayout.getAllPanes(GBLayout.root, { activeOnly: true }) || [])
      : (GBLayout.getAllPanes(GBLayout.root) || []);
    for (const pane of panes) {
      const tab = (pane.tabs || []).find(t => t.type === 'outliner');
      if (tab) return { paneId: pane.id, tab };
    }
    return null;
  }

  function _captureActivePane() {
    if (typeof GBLayout === 'undefined') return null;
    const paneId = GBLayout.activePane || '';
    let tabId = '';
    if (paneId && typeof GBTabs !== 'undefined' && typeof GBTabs.getActiveTab === 'function') {
      try { tabId = GBTabs.getActiveTab(paneId)?.id || ''; } catch {}
    }
    return { paneId, tabId };
  }

  function _restoreActivePane(snapshot) {
    if (!snapshot?.paneId || typeof GBLayout === 'undefined') return;
    if (snapshot.tabId && typeof GBTabs !== 'undefined' && typeof GBTabs.activateTab === 'function') {
      try {
        GBTabs.activateTab(snapshot.paneId, snapshot.tabId);
        return;
      } catch {}
    }
    try { GBLayout.setActivePane(snapshot.paneId); } catch {}
  }

  function _activatePanelsetGroupForPane(paneId) {
    if (!paneId || typeof GBLayout === 'undefined') return false;
    let changed = false;
    const containsPane = (node) => !!(node && typeof GBLayout.findNode === 'function' && GBLayout.findNode(node, paneId));
    const walk = (node) => {
      if (!node) return false;
      if (node.type === 'pane') return node.id === paneId;
      if (node.type === 'split' && Array.isArray(node.children)) {
        return node.children.some(child => walk(child));
      }
      if (node.type === 'panelset' && Array.isArray(node.groups)) {
        for (const group of node.groups) {
          if (!group?.root || !containsPane(group.root)) continue;
          if (node.activeGroupId !== group.id) {
            node.activeGroupId = group.id;
            changed = true;
          }
          walk(group.root);
          return true;
        }
      }
      return false;
    };
    walk(GBLayout.root);
    return changed;
  }

  function _activateOutlinerMatch(match, activeSnapshot) {
    if (!match?.paneId || !match?.tab?.id || typeof GBLayout === 'undefined') return false;
    try {
      const groupChanged = _activatePanelsetGroupForPane(match.paneId);
      let layoutChanged = groupChanged;
      if (typeof GBLayout.revealPane === 'function') {
        const revealed = GBLayout.revealPane(match.paneId, { deferRender: true, activate: false });
        layoutChanged = layoutChanged || revealed;
        if ((revealed || groupChanged) && typeof GBLayout.render === 'function') GBLayout.render();
      } else if (groupChanged && typeof GBLayout.render === 'function') {
        GBLayout.render();
      }
      if (typeof GBTabs !== 'undefined' && typeof GBTabs.activateTab === 'function') {
        GBTabs.activateTab(match.paneId, match.tab.id, { preserveActivePane: true });
      }
      if (layoutChanged && typeof GBLayout.saveLayout === 'function') GBLayout.saveLayout({ immediate: true });
      if (activeSnapshot?.paneId && GBLayout.activePane !== activeSnapshot.paneId) {
        _restoreActivePane(activeSnapshot);
      }
      return true;
    } catch {
      return false;
    }
  }

  function _createOutlinerPane(activeSnapshot) {
    if (typeof GBLayout === 'undefined' || typeof GBTabs === 'undefined') return false;
    if (typeof GBLayout.createPaneNode !== 'function' || typeof GBLayout.splitPane !== 'function' || typeof GBTabs.createTab !== 'function') return false;
    const sourcePaneId = activeSnapshot?.paneId || GBLayout.activePane || GBLayout.findFirstPane?.(GBLayout.root)?.id || '';
    if (!sourcePaneId) return false;
    const tab = GBTabs.createTab('フォルダツリー', 'outliner', '');
    const pane = GBLayout.createPaneNode(null, [tab], 0);
    const paneId = GBLayout.splitPane(sourcePaneId, 'horizontal', 'left', pane, { skipHistory: true });
    if (!paneId) return false;
    _restoreActivePane(activeSnapshot);
    return true;
  }

  function _wouldReplaceActiveTab(match, activeSnapshot) {
    return !!(match?.paneId && activeSnapshot?.paneId
      && match.paneId === activeSnapshot.paneId
      && activeSnapshot.tabId
      && match.tab?.id !== activeSnapshot.tabId);
  }

  function _hasOutlinerNodes() {
    return !!document.querySelector('#outliner-tree .tree-node, #body-home .tree-node');
  }

  function _hasVisibleOutlinerNodes() {
    const nodes = document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node');
    return Array.from(nodes).some(node => _isTreeNodeVisible(node));
  }

  function _ensureSidebarOutlinerVisible() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return false;
    sidebar.style.display = 'flex';
    sidebar.classList.add('open');
    return true;
  }

  function _ensureOutlinerVisible(activeSnapshot) {
    // スマホ表示ではフォルダツリーは全画面の画面として開く（メインメニューの「フォルダツリーで表示」から）。
    if (document.body?.dataset?.cloudMobile === '1' && typeof window.MeldexCloudMobile?.openSidebar === 'function') {
      if (window.MeldexCloudMobile.openSidebar(false) !== false) return true;
    }
    if (_hasVisibleOutlinerNodes() && _ensureSidebarOutlinerVisible()) return true;
    const visible = _findOutlinerTab({ activeOnly: true });
    if (visible && !_wouldReplaceActiveTab(visible, activeSnapshot) && _activateOutlinerMatch(visible, activeSnapshot)) return true;
    if (_createOutlinerPane(activeSnapshot)) return true;
    const existing = activeSnapshot?.paneId ? null : _findOutlinerTab();
    if (existing && _activateOutlinerMatch(existing, activeSnapshot)) return true;
    return _ensureSidebarOutlinerVisible();
  }

  function _findTreeNodeExact(path) {
    const target = _normalizePath(path);
    if (!target) return null;
    if (typeof _findTreeNodeByPath === 'function') {
      const node = _findTreeNodeByPath(target);
      if (node && _isTreeNodeVisible(node)) return node;
    }
    const nodes = document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node');
    const targetKey = _revealPathKey(target);
    const parentKey = targetKey.slice(0, targetKey.lastIndexOf('/'));
    for (const node of nodes) {
      const item = node._nodeData;
      const nodePath = _revealPathKey(item?.path || node.dataset?.path || '');
      if (nodePath === targetKey && _isTreeNodeVisible(node)) return node;
      // シートの論理パスは保管場所からの相対表記。別の保存先にある同名の行と混同しない。
      if (item?.type === 'entity' && item._dbPath && nodePath && targetKey.endsWith('/' + nodePath)
          && _revealPathKey(item._dbPath) === parentKey && _isTreeNodeVisible(node)) return node;
    }
    return _mountVirtualTreeNode(target, path);
  }

  // 子が多いフォルダ（仮想表示）では、見えている範囲の行しか作られていない。
  // 対象が仮想表示の一覧に含まれていれば、その行までスクロールして作らせる。
  function _mountVirtualTreeNode(target, rawPath) {
    const render = window.GBOutlinerVirtualRender;
    if (!render || typeof render.containerForPath !== 'function' || typeof render.ensureLogicalIndexMounted !== 'function') return null;
    for (const key of [rawPath, target]) {
      const owner = key && render.containerForPath(key);
      const state = owner && owner._virtualState;
      if (!state || !Array.isArray(state.flat)) continue;
      const index = state.flat.findIndex(entry => entry && _normalizePath(entry.id || '') === target);
      if (index < 0) continue;
      const node = render.ensureLogicalIndexMounted(owner, index) || state.mountedByIndex?.get?.(index);
      if (node && _isTreeNodeVisible(node)) return node;
    }
    return null;
  }

  function _isTreeNodeVisible(node) {
    if (!node?.isConnected) return false;
    let el = node;
    while (el && el.nodeType === 1) {
      if (el.hidden) return false;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : el.style;
      if (style?.display === 'none' || style?.visibility === 'hidden') return false;
      el = el.parentElement;
    }
    return true;
  }

  function _revealPathKey(path) {
    const value = _normalizePath(path);
    return /^[A-Za-z]:\/|^\/\//.test(value) ? value.toLowerCase() : value;
  }

  function _visibleRootPaths() {
    const roots = [...document.querySelectorAll('#outliner-tree > .tree-node, #body-workspaces .tree-node[data-workspace-id]')]
      .filter(node => node._nodeData?._isRoot)
      .map(node => _normalizePath(node._nodeData.path));
    if (typeof _homeFolderPath === 'string' && _homeFolderPath) roots.push(_normalizePath(_homeFolderPath));
    return roots.filter(Boolean);
  }

  function _candidateRevealPaths(path) {
    return /\.md$/i.test(path) ? [path] : [path, path + '.md'];
  }

  function _pathPrefixes(path) {
    const root = _visibleRootPaths()
      .filter(value => _revealPathKey(path).startsWith(_revealPathKey(value) + '/'))
      .sort((a, b) => b.length - a.length)[0];
    if (!root) return [];
    const parts = path.slice(root.length + 1).split('/');
    const prefixes = [root];
    for (let i = 1; i < parts.length; i++) prefixes.push(root + '/' + parts.slice(0, i).join('/'));
    return prefixes;
  }

  function _nodeChildrenContainer(node) {
    return node?.querySelector?.(':scope > .tree-children') || null;
  }

  async function _waitForTreeNodeChildren(node) {
    const children = _nodeChildrenContainer(node);
    const toggle = node?.querySelector?.(':scope > .tree-node-row .tree-toggle');
    if (!children || children.dataset.loaded === 'true' || toggle?.dataset.expanded !== 'true') return;
    if (typeof MutationObserver === 'function') {
      await new Promise(resolve => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timeout);
          observer.disconnect();
          resolve();
        };
        const check = () => {
          if (!node.isConnected || toggle.dataset.expanded !== 'true' || children.dataset.loaded === 'true') finish();
        };
        const observer = new MutationObserver(check);
        // 一覧の読み込みが続いている間は 1.5 秒で打ち切らない（項目の多い Cloud のフォルダは一覧が 1.5 秒で届かず、
        // 「フォルダツリーで表示できませんでした」になっていた）。読み込みの終了・失敗で抜け、延長は合計 30 秒まで。
        let extensions = 0;
        const onTimeout = () => {
          if (children.dataset.loading === 'true' && extensions < 19) {
            extensions += 1;
            timeout = setTimeout(onTimeout, 1500);
            return;
          }
          finish();
        };
        let timeout = setTimeout(onTimeout, 1500);
        observer.observe(node.parentElement || node, { attributes: true, attributeFilter: ['data-loaded', 'data-expanded'], childList: true, subtree: true });
        check();
      });
      return;
    }
    for (let i = 0; i < 30; i++) {
      await _sleep(50);
      if (!node.isConnected || toggle.dataset.expanded !== 'true' || children.dataset.loaded === 'true') return;
    }
  }

  async function _expandTreeNode(node) {
    if (!node) return false;
    const toggle = node.querySelector(':scope > .tree-node-row .tree-toggle');
    const children = _nodeChildrenContainer(node);
    if (!toggle || !children) return false;
    if (toggle.dataset.expanded !== 'true') {
      toggle.click();
      await _waitForTreeNodeChildren(node);
      return true;
    }
    children.classList.remove('collapsed');
    await _waitForTreeNodeChildren(node);
    return false;
  }

  async function _ensureHomeFolderForReveal(path) {
    const home = typeof _homeFolderPath === 'string' ? _normalizePath(_homeFolderPath) : '';
    const target = _normalizePath(path);
    const body = document.getElementById('body-home');
    if (!home || !target.startsWith(home + '/') || !body) return false;
    try {
      if (body.classList.contains('collapsed')) {
        if (typeof toggleSidebarSection !== 'function') return false;
        await toggleSidebarSection('home');
      } else if (body.dataset.loaded !== 'true' || !_findTreeNodeExact(target)) {
        if (typeof renderHomeFolderTree !== 'function') return false;
        await renderHomeFolderTree({ reason: 'reveal-home-target' });
      }
      return body.dataset.loaded === 'true';
    } catch {
      return false;
    }
  }

  async function _expandTreeNodeAncestors(node) {
    const ancestors = [];
    for (let parent = node?.parentElement?.closest('.tree-node'); parent; parent = parent.parentElement?.closest('.tree-node')) {
      ancestors.unshift(parent);
    }
    for (const ancestor of ancestors) await _expandTreeNode(ancestor);
  }

  function _mountSkillRevealNode(path, container, root, target) {
    if (!container || typeof createTreeNodeFromBrowse !== 'function' || !/(?:^|\/)_skills\//i.test(target)) return null;
    const name = path.split('/').pop();
    if (name !== '_skills' && !/(?:^|\/)_skills\//i.test(path)) return null;
    const type = path === target ? 'page' : 'folder';
    const node = createTreeNodeFromBrowse({ path, name, type }, root);
    container.appendChild(node);
    return node;
  }

  // 保存先にはあるのにツリーに無い時（アプリの外や別の画面で作られた直後）、その親フォルダだけを1回読み直す。
  // 全体の読み直しはしない（Cloud の一覧の通信が膨らむ）。1回の「フォルダツリーに表示」で読み直すのは1フォルダまで。
  async function _resyncParentOnce(missingPath, sync) {
    if (!sync || sync.used || typeof _outlinerSyncFolderChildren !== 'function') return false;
    const cut = String(missingPath || '').lastIndexOf('/');
    const parentPath = cut > 0 ? missingPath.slice(0, cut) : '';
    const parent = parentPath ? _findTreeNodeExact(parentPath) : null;
    if (!parent || _nodeChildrenContainer(parent)?.dataset.loaded !== 'true') return false;
    sync.used = true;
    try { return (await _outlinerSyncFolderChildren(parentPath)) === true; } catch { return false; }
  }

  async function _expandTreeToPath(path, sync = { used: false }) {
    const findTarget = () => _findTreeNodeExact(path)
      || (/\.md$/i.test(path) ? _findTreeNodeExact(path.slice(0, -3)) : null);
    let target = findTarget();
    const prefixes = _pathPrefixes(path);
    const root = prefixes[0];
    let start = prefixes.length - 1;
    while (!target && start >= 0 && !_findTreeNodeExact(prefixes[start])) start--;
    let container = start === -1 && typeof _homeFolderPath === 'string' && root === _homeFolderPath.replace(/\\/g, '/')
      ? document.getElementById('body-home') : null;
    let reachedParent = start === prefixes.length - 1 && start >= 0;
    if (!target && (start >= 0 || container)) {
      for (const prefix of prefixes.slice(Math.max(0, start))) {
        if (container?.id === 'body-home' && prefix === root) continue;
        let node = _findTreeNodeExact(prefix) || _mountSkillRevealNode(prefix, container, root, path);
        if (!node && await _resyncParentOnce(prefix, sync)) node = _findTreeNodeExact(prefix);
        if (!node) { reachedParent = false; break; }
        reachedParent = prefix === prefixes.at(-1);
        await _expandTreeNode(node);
        container = /(?:^|\/)_skills\//i.test(path) ? _nodeChildrenContainer(node) : null;
        target = findTarget();
        if (target) break;
      }
      // 親までは開けたのに対象の行が無い: 読み込み済みの一覧が古い。親だけを1回読み直す。
      if (!target && reachedParent && await _resyncParentOnce(path, sync)) target = findTarget();
      if (reachedParent && container) target ||= _mountSkillRevealNode(path, container, root, path);
    }
    // Cloudのフォルダツリーの行は「__dropbox_root__/<ソース>/…」で並ぶが、開いているファイルは
    // ソースフォルダからの相対パスを持つ。相対パスのままでは根を特定できず閉じた根を開けないため、
    // 表示中のDropboxの根ごとに根付きのパスへ直してたどる。
    if (!target && !prefixes.length && !/^__dropbox_root__\//.test(path)) {
      for (const rootPath of _visibleRootPaths()) {
        if (!/^__dropbox_root__\/[^/]+$/.test(rootPath)) continue;
        target = await _expandTreeToPath(rootPath + '/' + path, sync);
        if (target) break;
      }
    }
    if (target) await _expandTreeNodeAncestors(target);
    return target;
  }

  async function _ensureOutlinerLoadedIfEmpty() {
    if (_hasOutlinerNodes()) return;
    if (typeof loadOutliner === 'function') {
      try { await Promise.resolve(loadOutliner()); } catch {}
    }
  }

  function _selectTreeNode(node, options) {
    if (!node) return false;
    document.querySelectorAll('.tree-node-row.active').forEach(row => row.classList.remove('active'));
    const row = node.querySelector('.tree-node-row');
    if (row) {
      row.classList.add('active');
      row.scrollIntoView({ block: 'center' });
      if (!options?.preserveFocus) row.focus?.({ preventScroll: true });
    }
    if (typeof treeSelection !== 'undefined' && treeSelection) {
      treeSelection.clear();
      treeSelection.add(node);
      treeSelection.lastClicked = node;
    }
    return true;
  }

  function _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // revealCurrentInFolderTree / revealPathInFolderTree 共通部。パスは呼び出し側で
  // 正規化・空チェック済みのものを渡す（メッセージ文言は呼び出し側ごとに変えたいため）。
  async function _performFolderTreeReveal(path, activeSnapshot) {
    if (!_ensureOutlinerVisible(activeSnapshot)) {
      if (typeof showStatus === 'function') showStatus('フォルダツリーを開けませんでした', true);
      return false;
    }
    await _ensureOutlinerLoadedIfEmpty();
    const candidates = _candidateRevealPaths(path);
    let target = candidates.find(candidate => _findTreeNodeExact(candidate));
    if (!target) {
      try {
        const result = await apiPost('/paths/exist', { paths: candidates, include_resolved: true }, { silentError: true });
        const candidate = candidates.find(value => result?.results?.[value]);
        target = candidate ? _normalizePath(result.resolved_paths?.[candidate] || candidate) : '';
      } catch {}
    }
    if (!target) {
      showStatus('フォルダツリーで表示できませんでした', true);
      return false;
    }
    if (!document.body?.dataset?.cloudMode || document.body.dataset.cloudMode === 'desktop') {
      const rootPath = _pathPrefixes(target)[0] || target;
      const workspaceTree = document.getElementById('body-workspaces');
      if (workspaceTree?.classList.contains('collapsed') && [...workspaceTree.querySelectorAll('.tree-node[data-workspace-id]')]
          .some(node => _revealPathKey(node._nodeData?.path) === _revealPathKey(rootPath))) {
        toggleSidebarSection('workspaces');
      }
    }
    await _ensureHomeFolderForReveal(target);
    const expandedNode = await _expandTreeToPath(target);
    if (expandedNode && _selectTreeNode(expandedNode, { preserveFocus: true })) {
      if (activeSnapshot?.paneId && typeof GBLayout !== 'undefined' && GBLayout.activePane !== activeSnapshot.paneId) {
        _restoreActivePane(activeSnapshot);
      }
      return true;
    }
    if (typeof showStatus === 'function') showStatus('フォルダツリーで表示できませんでした', true);
    return false;
  }

  async function revealCurrentInFolderTree(hint, event) {
    const activeSnapshot = _captureActivePane();
    const path = _normalizePath(_currentRevealPath(hint, event));
    if (!path) {
      if (typeof showStatus === 'function') showStatus('現在の項目の場所を特定できません', true);
      return false;
    }
    return _performFolderTreeReveal(path, activeSnapshot);
  }

  // リンク右クリックメニュー等、任意のパスを指定してフォルダツリー上に表示する版。
  // revealCurrentInFolderTree と違い「現在開いているタブ」を経由せず、渡されたパスを
  // そのまま対象にする。
  async function revealPathInFolderTree(path) {
    const target = _normalizePath(path);
    if (!target) {
      if (typeof showStatus === 'function') showStatus('表示する項目のパスを特定できません', true);
      return false;
    }
    const activeSnapshot = _captureActivePane();
    return _performFolderTreeReveal(target, activeSnapshot);
  }

  window.revealCurrentInFolderTree = revealCurrentInFolderTree;
  window.revealPathInFolderTree = revealPathInFolderTree;
  window.getCurrentFolderTreeRevealPath = (hint, event) => _currentRevealPath(hint, event);
})();
