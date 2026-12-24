/* gb-layout.part01.js */
/* ==============================
   gb-layout.js: レイアウトツリー管理（v5.0 ペインシステム）
   ============================== */

const GBLayout = (() => {
  const STORAGE_KEY = 'gb:layout';
  const ACTIVE_PANE_STORAGE_KEY = 'gb:layout:active-pane';
  const BACKUP_KEY = 'gb:layout:backup-pre-b';
  // 標準シェルだけで深度4を使うため、利用者がメインペインを1段は分割できる上限にする。
  // 深度5のペインは再分割できず、無制限な入れ子は従来どおり防ぐ。
  const MAX_DEPTH = 5;
  const MIN_PANE_SIZE = 32; // px（折り畳みボタン1つ分まで縮小可能）
  const FREE_LAYOUT_UI_ENABLED = false;
  const MAIN_TAB_REORDER_MIME = 'application/x-meldex-main-tab-reorder';

  let _root = null;       // LayoutNode (ツリーのルート)
  let _paneMap = {};       // paneId → { node, el, component }
  let _activePane = null;  // 現在フォーカスのあるペインID
  let _layoutEl = null;    // #gb-layout-root DOM要素
  let _paneIdCounter = 0;
  let _maximizedPaneId = null;    // 最大化中のペインID
  let _savedRootForMaximize = null; // 最大化前のルートツリー
  let _loadedLayoutFromStorage = false;
  let _lastExpandedDockId = '';
  const SAVE_LAYOUT_DEBOUNCE_MS = 80;
  let _saveLayoutTimer = null;
  let _saveLayoutPending = false;
  let _meldexNodeHoverTimer = null;
  let _meldexNodeHoverTabId = '';

  function _showFreeLayoutUi() {
    return FREE_LAYOUT_UI_ENABLED;
  }

  function _paneRoleName(node) {
    const role = String(node?.meldexRole || '').trim();
    if (role) return role;
    if (node?.id === 'pane-main') return 'main';
    if (_root?.type === 'pane' && _root?.id === node?.id) return 'main';
    return '';
  }

  function _paneRoleClassName(role) {
    return String(role || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unknown';
  }

  function _applyPaneRoleAttributes(pane, node) {
    const role = _paneRoleName(node);
    if (!pane || !role) return;
    pane.dataset.meldexRole = role;
    pane.classList.add('gb-pane-role-' + _paneRoleClassName(role));
  }

  function _isMainPaneNode(node) {
    return !!node && (node.id === 'pane-main' || _paneRoleName(node) === 'main' || (_root?.type === 'pane' && _root?.id === node.id));
  }

  function _canReorderMainPaneTabs(node) {
    return !_showFreeLayoutUi()
      && _isMainPaneNode(node)
      && !node?.locked
      && !node?.collapsed
      && Array.isArray(node?.tabs)
      && node.tabs.length > 1;
  }

  // ファイルdropは自由レイアウト用のドッキング操作とは別契約。
  // 固定レイアウトでも、利用者が日常的に使うメインタブ行は開く対象として受け入れる。
  function _canAcceptNodeDropOnTabBar(node) {
    return _showFreeLayoutUi() || _isMainPaneNode(node);
  }

  function _isSidebarPaneNode(node) {
    const role = _paneRoleName(node);
    return role === 'left-sidebar' || role === 'right-sidebar' || role === 'chat-sidebar';
  }

  function _activeTabForPaneNode(node) {
    if (!node || !Array.isArray(node.tabs) || node.tabs.length === 0) return null;
    const index = Number.isInteger(node.activeTabIndex) ? node.activeTabIndex : -1;
    return node.tabs[index] || node.tabs[0] || null;
  }

  function _isCloudMobileLayout() {
    return document.body?.dataset?.cloudMobile === '1';
  }

  function _shouldShowMobileMainTabActions(node) {
    return !_showFreeLayoutUi()
      && (_isMobileLayout() || _isCloudMobileLayout())
      && _isMainPaneNode(node)
      && !!_activeTabForPaneNode(node);
  }

  function _shouldShowPaneActionsButton(node) {
    return _showFreeLayoutUi() || _shouldShowMobileMainTabActions(node);
  }

  function _isMobileMainTabActionsButton(node) {
    return _shouldShowMobileMainTabActions(node);
  }

  function _showPaneMoreButtonMenu(e, node) {
    if (_showFreeLayoutUi()) {
      _showPaneActionsMenu(e, node);
      return;
    }
    if (!_isMainPaneNode(node)) return;
    const activeTab = _activeTabForPaneNode(node);
    if (!activeTab) return;
    if (typeof setActivePane === 'function') setActivePane(node.id, { skipCallback: true });
    _showTabContextMenu(e, node.id, activeTab);
  }

  // === データモデル ===
  function createPaneNode(id, tabs, activeTabIndex) {
    return {
      type: 'pane',
      id: id || ('pane-' + (++_paneIdCounter)),
      tabs: tabs || [],
      activeTabIndex: activeTabIndex != null ? activeTabIndex : -1,
      locked: false,
      // 戻る/進む履歴はタブ単位（tab.navHistory/tab.navIndex）で持つ（②タブ別ナビ履歴、
      // 2026-07-21）。ペイン単位の navHistory/navIndex は廃止済み。旧形式の layout JSON に
      // 残る pane.navHistory は _normalizePaneNode でアクティブタブへ移譲してから削除する。
    };
  }

  function createSplitNode(direction, ratio, children) {
    return {
      type: 'split',
      id: 'split-' + (++_paneIdCounter),
      direction: direction || 'horizontal',
      ratio: ratio != null ? ratio : 0.5,
      children: children || [null, null],
    };
  }

  // === デフォルトレイアウト ===
  function defaultLayout() {
    return createPaneNode('pane-main', [], -1);
  }

  const FIXED_RAIL_LEFT_TYPES = new Set(['outliner']);
  const FIXED_RAIL_RIGHT_DEFAULTS = window.GBRailContract?.defaults?.() || [
    ['オプション', 'detail'],
    ['プロパティ', 'information'], ['タグ', 'tags'], ['バックリンク', 'backlinks'], ['アノテート', 'annotation'], ['テーマ', 'file-theme'],
    ['ヒストリー', 'history'], ['バージョン管理', 'version'],
  ];
  const FIXED_RAIL_RIGHT_TYPES = window.GBRailContract?.types?.()
    || new Set(FIXED_RAIL_RIGHT_DEFAULTS.map(([, type]) => type));

  function _fixedRailGeneratedId(prefix) {
    return `${prefix}-fixed-${Date.now().toString(36)}-${(++_paneIdCounter).toString(36)}`;
  }

  function _bumpCounterFromLayout(node) {
    if (!node) return;
    const n = parseInt(String(node.id || '').replace(/^(pane|split|panelset)-/, ''), 10);
    if (Number.isFinite(n) && n > _paneIdCounter) _paneIdCounter = n;
    if (node.type === 'split' && Array.isArray(node.children)) node.children.forEach(_bumpCounterFromLayout);
    if (node.type === 'panelset' && Array.isArray(node.groups)) node.groups.forEach(g => _bumpCounterFromLayout(g?.root));
  }

  function _fixedRailTab(label, type) {
    const icon = typeof uiTypeIconName === 'function' ? uiTypeIconName(type) : '';
    return { id: _fixedRailGeneratedId('tab'), type, label, path: '', icon: icon || type, state: {} };
  }

  function _collectFixedRailPanes(node, out = []) {
    if (!node) return out;
    if (node.type === 'pane') out.push(node);
    else if (node.type === 'split' && Array.isArray(node.children)) node.children.forEach(child => _collectFixedRailPanes(child, out));
    else if (node.type === 'panelset' && Array.isArray(node.groups)) node.groups.forEach(g => _collectFixedRailPanes(g?.root, out));
    return out;
  }

  function _hasFixedRailRoles(node) {
    const roles = new Set();
    (function walk(n) {
      if (!n) return;
      if (n.meldexRole) roles.add(n.meldexRole);
      if (n.type === 'split' && Array.isArray(n.children)) n.children.forEach(walk);
      if (n.type === 'panelset' && Array.isArray(n.groups)) n.groups.forEach(g => walk(g?.root));
    })(node);
    return roles.has('left-sidebar') && roles.has('main') && roles.has('right-sidebar');
  }

  function _findFixedRailPanelset(node, role) {
    if (!node) return null;
    if (node.type === 'panelset' && node.meldexRole === role) return node;
    if (node.type === 'split' && Array.isArray(node.children)) {
      for (const child of node.children) {
        const found = _findFixedRailPanelset(child, role);
        if (found) return found;
      }
    }
    if (node.type === 'panelset' && Array.isArray(node.groups)) {
      for (const group of node.groups) {
        const found = _findFixedRailPanelset(group?.root, role);
        if (found) return found;
      }
    }
    return null;
  }

  function _ensureFixedRightRailDefaults(node) {
    const rightDock = _findFixedRailPanelset(node, 'right-sidebar');
    if (!rightDock || !Array.isArray(rightDock.groups)) return node;
    const mainDock = _findFixedRailPanelset(node, 'main');
    const main = _collectFixedRailPanes(mainDock)[0]
      || _collectFixedRailPanes(node).find(pane => pane.meldexRole === 'main' || pane.id === 'pane-main');
    const separateGroups = [];
    rightDock.groups.forEach(group => {
      _collectFixedRailPanes(group?.root).forEach(pane => {
        if (!Array.isArray(pane.tabs)) return;
        const activeTab = pane.tabs[pane.activeTabIndex];
        if (main) {
          const viewers = pane.tabs.filter(tab => tab.type === 'preview');
          main.tabs = [...(main.tabs || []), ...viewers];
          pane.tabs = pane.tabs.filter(tab => tab.type !== 'preview');
        }
        // 旧レイアウトで同居している補助パネルも、レールごとに独立させる。
        const keep = pane.tabs.includes(activeTab) ? activeTab : pane.tabs[0];
        pane.tabs = pane.tabs.filter(tab => {
          if (tab === keep || !FIXED_RAIL_RIGHT_TYPES.has(tab.type)) return true;
          const separate = createPaneNode(null, [tab], 0);
          separate.meldexRole = 'right-sidebar';
          separateGroups.push({ id: _fixedRailGeneratedId('group'), root: separate });
          return false;
        });
        pane.activeTabIndex = keep ? pane.tabs.indexOf(keep) : -1;
      });
    });
    rightDock.groups.push(...separateGroups);
    if (separateGroups.length) rightDock.meldexRailOrderVersion = 0;
    rightDock.groups.forEach(group => {
      _collectFixedRailPanes(group?.root).forEach(pane => {
        if (!Array.isArray(pane.tabs)) return;
        const retiredTypes = new Set(window.GBRailContract?.retiredTypes?.() || ['timer']);
        pane.tabs = pane.tabs.filter(tab => !['calendar', 'search'].includes(tab?.type) && !retiredTypes.has(tab?.type));
        if (pane.activeTabIndex >= pane.tabs.length) pane.activeTabIndex = pane.tabs.length ? 0 : -1;
      });
    });
    const originalGroupCount = rightDock.groups.length;
    rightDock.groups = rightDock.groups.filter(group => (
      _collectFixedRailPanes(group?.root).some(pane => (pane.tabs || []).length)
    ));
    if (rightDock.groups.length !== originalGroupCount) {
      if (!rightDock.groups.some(group => group.id === rightDock.activeGroupId)) {
        rightDock.activeGroupId = rightDock.groups[0]?.id || null;
      }
    }
    const seen = new Set();
    rightDock.groups.forEach(group => {
      _collectFixedRailPanes(group?.root).forEach(pane => (pane.tabs || []).forEach(tab => seen.add(tab?.type || '')));
    });
    FIXED_RAIL_RIGHT_DEFAULTS.forEach(([label, type]) => {
      if (seen.has(type)) return;
      const pane = createPaneNode(null, [_fixedRailTab(label, type)], 0);
      pane.meldexRole = 'right-sidebar';
      const group = { id: _fixedRailGeneratedId('group'), root: pane };
      rightDock.groups.push(group);
      if (!rightDock.activeGroupId) rightDock.activeGroupId = group.id;
      seen.add(type);
    });
    // 既存レイアウトは一度だけ正規順序へ移す。幅・開閉・activeGroupIdと、
    // 未知のカスタムグループのスロットはそのまま保持する。
    const railVersion = Number(window.GBRailContract?.version || 2);
    if (Number(rightDock.meldexRailOrderVersion || 0) < railVersion) {
      const ordered = rightDock.groups
        .filter(group => {
          const type = _collectFixedRailPanes(group?.root)[0]?.tabs?.[0]?.type || '';
          return FIXED_RAIL_RIGHT_TYPES.has(type);
        })
        .sort((a, b) => {
          const aType = _collectFixedRailPanes(a?.root)[0]?.tabs?.[0]?.type || '';
          const bType = _collectFixedRailPanes(b?.root)[0]?.tabs?.[0]?.type || '';
          const aOrder = window.GBRailContract?.order?.(aType) ?? FIXED_RAIL_RIGHT_DEFAULTS.findIndex(([, type]) => type === aType);
          const bOrder = window.GBRailContract?.order?.(bType) ?? FIXED_RAIL_RIGHT_DEFAULTS.findIndex(([, type]) => type === bType);
          return aOrder - bOrder;
        });
      let orderedIndex = 0;
      rightDock.groups = rightDock.groups.map((group) => {
        const type = _collectFixedRailPanes(group?.root)[0]?.tabs?.[0]?.type || '';
        return FIXED_RAIL_RIGHT_TYPES.has(type) ? ordered[orderedIndex++] : group;
      });
      rightDock.meldexRailOrderVersion = railVersion;
    }
    return node;
  }

  // 旧版でファイルタブに置き換わった固定サイドバーを復旧する。
  // タブの履歴・未保存状態を含めてメインへ移し、既存のメインタブは保持する。
  function _repairFixedRailFileTabs(node) {
    if (!node || window._gbSingleWindow || !_hasFixedRailRoles(node)) return false;
    const leftDock = _findFixedRailPanelset(node, 'left-sidebar');
    const rightDock = _findFixedRailPanelset(node, 'right-sidebar');
    const mainDock = _findFixedRailPanelset(node, 'main');
    const allPanes = _collectFixedRailPanes(node);
    const main = _collectFixedRailPanes(mainDock).find(pane => pane.id === 'pane-main')
      || _collectFixedRailPanes(mainDock)[0]
      || allPanes.find(pane => pane.meldexRole === 'main' || pane.id === 'pane-main');
    if (!main) return false;
    const fileTypes = new Set(['page', 'board', 'scriptnote', 'form-app', 'pivot', 'entity', 'folder', 'media', 'html', 'csv']);
    const isFile = tab => fileTypes.has(tab?.type) || (tab?.type === 'calendar' && !!tab.path);
    let changed = false;
    const sidePanes = new Set([..._collectFixedRailPanes(leftDock), ..._collectFixedRailPanes(rightDock),
      ...allPanes.filter(pane => ['left-sidebar', 'right-sidebar'].includes(pane.meldexRole))]);
    for (const pane of sidePanes) {
      const active = pane.tabs?.[pane.activeTabIndex];
      const files = (pane.tabs || []).filter(isFile);
      if (!files.length) continue;
      main.tabs = main.tabs || [];
      for (const tab of files) {
        if (main.tabs.some(other => other.id === tab.id)) tab.id = _fixedRailGeneratedId('tab');
        main.tabs.push(tab);
      }
      pane.tabs = pane.tabs.filter(tab => !isFile(tab));
      pane.activeTabIndex = Math.max(0, pane.tabs.indexOf(active));
      if (!pane.tabs.length) pane.activeTabIndex = -1;
      changed = true;
    }
    if (leftDock) {
      let outlinerGroup = leftDock.groups?.find(group => _collectFixedRailPanes(group?.root)
        .some(pane => pane.tabs?.some(tab => tab.type === 'outliner')));
      if (!outlinerGroup) {
        const empty = _collectFixedRailPanes(leftDock).find(pane => !pane.tabs?.length);
        const pane = empty || createPaneNode(null, [], 0);
        pane.meldexRole = 'left-sidebar';
        pane.tabs = [_fixedRailTab('フォルダツリー', 'outliner')];
        pane.activeTabIndex = 0;
        if (!empty) {
          outlinerGroup = { id: _fixedRailGeneratedId('group'), root: pane };
          leftDock.groups.push(outlinerGroup);
        } else outlinerGroup = leftDock.groups.find(group => _collectFixedRailPanes(group?.root).includes(pane));
        leftDock.activeGroupId = outlinerGroup.id;
        changed = true;
      }
      const activeGroup = leftDock.groups.find(group => group.id === leftDock.activeGroupId);
      if (!_collectFixedRailPanes(activeGroup?.root).some(pane => pane.tabs?.length)) {
        leftDock.activeGroupId = outlinerGroup.id;
        changed = true;
      }
    } else {
      const leftPane = allPanes.find(pane => pane.meldexRole === 'left-sidebar');
      if (leftPane && !leftPane.tabs?.some(tab => tab.type === 'outliner')) {
        leftPane.tabs = [...(leftPane.tabs || []), _fixedRailTab('フォルダツリー', 'outliner')];
        leftPane.activeTabIndex = leftPane.tabs.length - 1;
        changed = true;
      }
    }
    if (changed && (main.activeTabIndex < 0 || main.activeTabIndex >= main.tabs.length)) main.activeTabIndex = 0;
    return changed;
  }

  function _countFixedRailTabs(node) {
    const rightDock = _findFixedRailPanelset(node, 'right-sidebar');
    if (!rightDock || !Array.isArray(rightDock.groups)) return 0;
    let count = 0;
    rightDock.groups.forEach(group => {
      _collectFixedRailPanes(group?.root).forEach(pane => { count += (pane.tabs || []).length; });
    });
    return count;
  }

  // 固定レール（左右サイドバー）は「1パネル = 1タブ」構成のため、タブを1つ閉じると
  // パネルごと消え、レールのアイコンも一緒に消える。欠損の補填は起動時とレイアウト
  // 全差し替え時にしか走らないので、消えたまま次回起動まで戻らなかった。
  // 閉じる操作を入口で止めるための判定。
  function isFixedRailPane(paneId) {
    if (!paneId || window._gbSingleWindow) return false;
    const found = findNode(_root, paneId);
    return !!found?.node && found.node.type === 'pane' && _isSidebarPaneNode(found.node);
  }

  // タブ単位の判定。チャット欄はチャットのタブだけが固定で、旧版の不具合で紛れ込んだ
  // バージョン管理などの他のタブは、他のタブ行と同じく閉じられる（2026-11-24 利用者報告）。
  function _isClosableChatDockTab(node, tab) {
    return _paneRoleName(node) === 'chat-sidebar' && !!tab && tab.type !== 'chat';
  }

  function isFixedRailTab(paneId, tabOrId) {
    if (!isFixedRailPane(paneId)) return false;
    const node = findNode(_root, paneId)?.node;
    const tab = tabOrId && typeof tabOrId === 'object'
      ? tabOrId
      : (node?.tabs || []).find(item => item.id === tabOrId);
    return !_isClosableChatDockTab(node, tab);
  }

  // どの経路で右レールの既定パネルが欠けても補填し、恒久的な消失を防ぐ安全網。
  // 追加が発生した場合だけ true を返す（呼び出し側で再描画するため）。
  function ensureFixedRailDefaults() {
    if (!_root || window._gbSingleWindow) return false;
    if (!_hasFixedRailRoles(_root)) return false;
    const rightDock = _findFixedRailPanelset(_root, 'right-sidebar');
    const before = JSON.stringify({
      tabs: _countFixedRailTabs(_root),
      orderVersion: rightDock?.meldexRailOrderVersion || 0,
      groups: rightDock?.groups?.map(group => _collectFixedRailPanes(group?.root)[0]?.tabs?.[0]?.type || '') || [],
    });
    _ensureFixedRightRailDefaults(_root);
    const afterDock = _findFixedRailPanelset(_root, 'right-sidebar');
    const after = JSON.stringify({
      tabs: _countFixedRailTabs(_root),
      orderVersion: afterDock?.meldexRailOrderVersion || 0,
      groups: afterDock?.groups?.map(group => _collectFixedRailPanes(group?.root)[0]?.tabs?.[0]?.type || '') || [],
    });
    return after !== before;
  }

  function _fixedRailPanelset(roots, role, activeIndex, popupWidth) {
    const groups = roots.map(root => ({ id: _fixedRailGeneratedId('group'), root }));
    const active = groups[Math.max(0, Math.min(groups.length - 1, activeIndex || 0))];
    const node = { type: 'panelset', id: _fixedRailGeneratedId('panelset'), groups, activeGroupId: active?.id || null, collapsed: false, meldexRole: role };
    if (popupWidth) node.defaultPopupWidth = popupWidth;
    return node;
  }

  function _fixedRailRatios() {
    const total = Math.max(1, _layoutEl?.clientWidth || window.innerWidth || 1600);
    const minWork = Math.min(400, Math.max(260, total * 0.25));
    let left = 260, right = 360;
    if (left + right + minWork > total) {
      const scale = Math.max(0.35, (total - minWork) / (left + right));
      left *= scale; right *= scale;
    }
    return { leftRatio: left / total, workRatio: Math.max(1, total - left - right) / Math.max(1, total - left), leftWidth: Math.round(left), rightWidth: Math.round(right) };
  }

  function _migrateLayoutToFixedRailsIfNeeded(node) {
    _bumpCounterFromLayout(node);
    if (!node || window._gbSingleWindow) return node;
    if (_hasFixedRailRoles(node)) {
      _repairFixedRailFileTabs(node);
      return _ensureFixedRightRailDefaults(node);
    }
    const storedActivePaneId = _readStoredActivePaneId();
    const leftTabs = [], rightTabs = [], contentTabs = [];
    let contentActiveIndex = -1;
    _collectFixedRailPanes(node).forEach((pane) => {
      const tabs = Array.isArray(pane.tabs) ? pane.tabs : [];
      if (!tabs.length) contentTabs.push(_fixedRailTab('フォルダ', 'folder'));
      tabs.forEach((tab, tabIdx) => {
        const type = tab?.type || '';
        if (type === 'search' || type === 'calendar') return;
        if (FIXED_RAIL_LEFT_TYPES.has(type)) leftTabs.push(tab);
        else if (FIXED_RAIL_RIGHT_TYPES.has(type)) rightTabs.push(tab);
        else {
          if (pane.id === storedActivePaneId && pane.activeTabIndex === tabIdx) contentActiveIndex = contentTabs.length;
          contentTabs.push(tab);
        }
      });
    });
    if (!contentTabs.length) contentTabs.push(_fixedRailTab('フォルダ', 'folder'));
    const mainPane = createPaneNode('pane-main', contentTabs, contentActiveIndex >= 0 ? contentActiveIndex : 0);
    mainPane.meldexRole = 'main';
    const leftPane = createPaneNode(null, [leftTabs[0] || _fixedRailTab('フォルダツリー', 'outliner')], 0);
    leftPane.meldexRole = 'left-sidebar';
    const seenRight = new Set(rightTabs.map(tab => tab?.type || '').filter(Boolean));
    FIXED_RAIL_RIGHT_DEFAULTS.forEach(([label, type]) => { if (!seenRight.has(type)) rightTabs.push(_fixedRailTab(label, type)); });
    const rightPanes = rightTabs.map(tab => {
      const pane = createPaneNode(null, [tab], 0);
      pane.meldexRole = 'right-sidebar';
      return pane;
    });
    const activeRightIndex = Math.max(0, rightPanes.findIndex(p => p.tabs?.[0]?.type === 'detail'));
    const ratios = _fixedRailRatios();
    const leftDock = _fixedRailPanelset([leftPane], 'left-sidebar', 0, ratios.leftWidth);
    const workDock = _fixedRailPanelset([mainPane], 'main', 0, 0);
    const rightDock = _fixedRailPanelset(rightPanes, 'right-sidebar', activeRightIndex, ratios.rightWidth);
    const contentSplit = createSplitNode('horizontal', ratios.workRatio, [workDock, rightDock]);
    return createSplitNode('horizontal', ratios.leftRatio, [leftDock, contentSplit]);
  }

  // === B案正規化: ドック = 水平split の子を常に panelset でラップ ===
  // マイグレーション規則（計画書 Phase 2 / §5.1）:
  //   1. 水平split の子は pane/split なら panelset でラップ、panelset ならそのまま
  //   2. 垂直split の子はラップしない（垂直split = 同ドック内の縦並び）
  //   3. panelset の groups[].root は再帰処理（内部に水平split がある場合のため）
  //   4. 旧 collapsed は panelset.collapsed へ移行する。
  //      _savedRatio は現在も折りたたみ復元幅として使うため、collapsed 中の有効値は保持する。
  function _wrapInPanelset(node) {
    if (!node) return node;
    if (node.type === 'panelset') return node;
    const collapsed = !!node.collapsed;
    const savedRatio = Number(node._savedRatio);
    const defaultPopupWidth = Number(node.defaultPopupWidth);
    delete node.collapsed;
    delete node._savedRatio;
    delete node.defaultPopupWidth;
    // GBPanelSet と同形式（panelset-<timestamp>-<counter>）で生成し、
    // 既存 panelset/group との ID 衝突を回避
    const ts = Date.now().toString(36);
    const n1 = ++_paneIdCounter;
    const n2 = ++_paneIdCounter;
    const groupId = 'group-' + ts + '-' + n2;
    const panelset = {
      type: 'panelset',
      id: 'panelset-' + ts + '-' + n1,
      groups: [{ id: groupId, root: node }],
      activeGroupId: groupId,
      collapsed,
    };
    if (collapsed && Number.isFinite(savedRatio) && savedRatio > 0 && savedRatio < 1) {
      panelset._savedRatio = savedRatio;
    }
    if (Number.isFinite(defaultPopupWidth) && defaultPopupWidth > 0) {
      panelset.defaultPopupWidth = Math.round(defaultPopupWidth);
    }
    return panelset;
  }

  function migrateLayoutToB(node) {
    if (!node) return node;
    // 単独 pane / split をルートに持つ場合もすべて panelset にラップ
    if (node.type === 'pane') {
      return _wrapInPanelset(migrateSubtree(node));
    }
    if (node.type === 'split') {
      const migrated = migrateSubtree(node);
      // split ノード自体は panelset でラップしない。描画時に水平split の子がすべて panelset の前提。
      return migrated;
    }
    if (node.type === 'panelset') {
      return migrateSubtree(node);
    }
    return node;
  }

  function _normalizeCollapseSavedRatio(node) {
    if (!node || !Object.prototype.hasOwnProperty.call(node, '_savedRatio')) return;
    const saved = Number(node._savedRatio);
    if (node.collapsed && Number.isFinite(saved) && saved > 0 && saved < 1) {
      node._savedRatio = saved;
      return;
    }
    delete node._savedRatio;
  }

  function migrateSubtree(node) {
    if (!node) return node;
    if (node.type === 'pane') {
      _normalizeCollapseSavedRatio(node);
      return node;
    }
    if (node.type === 'split' && Array.isArray(node.children)) {
      _normalizeCollapseSavedRatio(node);
      const isHorizontal = node.direction === 'horizontal';
      node.children = node.children.map((child) => {
        if (!child) return child;
        const processed = migrateSubtree(child);
        if (isHorizontal) {
          // 水平split の子は panelset でラップ必須
          return _wrapInPanelset(processed);
        }
        return processed;
      });
      return node;
    }
    if (node.type === 'panelset' && Array.isArray(node.groups)) {
      // 旧 split.collapsed が panelset.collapsed に移行されている前提
      if (typeof node.collapsed !== 'boolean') node.collapsed = false;
      _normalizeCollapseSavedRatio(node);
      node.groups.forEach((g) => {
        if (g?.root) g.root = migrateSubtree(g.root);
      });
      const validIds = node.groups.map(g => g?.id).filter(Boolean);
      if (!validIds.includes(node.activeGroupId)) {
        node.activeGroupId = validIds[0] || null;
      }
      return node;
    }
    return node;
  }

  // === レイアウトの保存/復元 ===
  function _writeLayoutToStorage() {
    // 単一タブポップアウト窓 (?single=1) では localStorage を汚染しないよう保存を抑止
    if (window._gbSingleWindow) return false;
    try {
      // 保存前に B 案正規化を冪等適用（手動操作で水平split の子が panelset 以外になった場合の救済）
      if (_root) _root = migrateLayoutToB(_root);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(_root));
      _writeActivePaneToStorage();
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('レイアウトを保存できませんでした。端末の空き容量と保存設定を確認してください', true);
      return false;
    }
    try {
      if (typeof _autoSaveCurrentAppLayout === 'function') _autoSaveCurrentAppLayout();
    } catch (e) {
      if (typeof showStatus === 'function') showStatus('アプリのレイアウトを保存できませんでした', true);
      return false;
    }
    return true;
  }

  function _readStoredActivePaneId() {
    if (window._gbSingleWindow) return '';
    try {
      return localStorage.getItem(ACTIVE_PANE_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  }

  function _writeActivePaneToStorage() {
    if (window._gbSingleWindow) return false;
    try {
      if (_activePane) localStorage.setItem(ACTIVE_PANE_STORAGE_KEY, _activePane);
      else localStorage.removeItem(ACTIVE_PANE_STORAGE_KEY);
      return true;
    } catch {
      return false;
    }
  }

  function _flushSaveLayout() {
    if (_saveLayoutTimer) {
      clearTimeout(_saveLayoutTimer);
      _saveLayoutTimer = null;
    }
    if (!_saveLayoutPending) return false;
    _saveLayoutPending = false;
    return _writeLayoutToStorage();
  }

  function saveLayout(options) {
    // 単一タブポップアウト窓 (?single=1) では localStorage を汚染しないよう保存を抑止
    if (window._gbSingleWindow) return;
    _saveLayoutPending = true;
    if (options?.immediate) {
      _flushSaveLayout();
      return;
    }
    if (_saveLayoutTimer) return;
    _saveLayoutTimer = setTimeout(_flushSaveLayout, SAVE_LAYOUT_DEBOUNCE_MS);
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', _flushSaveLayout);
    window.addEventListener('pagehide', _flushSaveLayout);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) _flushSaveLayout();
    });
  }

  function loadLayout() {
    // 単一タブポップアウト窓では保存済みレイアウトを読み込まず、最小レイアウトで起動
    if (window._gbSingleWindow) return null;
    try {
      const rawSaved = localStorage.getItem(STORAGE_KEY);
      const saved = JSON.parse(rawSaved);
      if (saved && (saved.type === 'pane' || saved.type === 'split' || saved.type === 'panelset')) {
        _normalizePaneNode(saved);
        if (_repairFixedRailFileTabs(saved)) {
          try {
            const backupKey = 'gb:layout:backup-pre-rail-repair';
            if (!localStorage.getItem(backupKey)) localStorage.setItem(backupKey, rawSaved);
            localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
          } catch (e) { /* 保存できない場合も復旧済みレイアウトで表示を続ける。 */ }
        }
        // B 案マイグレーション: 水平split の子を panelset でラップ済みでなければバックアップしてから変換
        const needsMigration = _needsBMigration(saved);
        if (needsMigration) {
          try { if (rawSaved) localStorage.setItem(BACKUP_KEY, rawSaved); } catch (e) {}
          try {
            return _migrateLayoutToFixedRailsIfNeeded(migrateLayoutToB(saved));
          } catch (err) {
            // マイグレーション失敗時はバックアップを維持し、デフォルトレイアウトを返す
            try { localStorage.setItem('gb:layout:migration-error', String(err?.message || err)); } catch (e) {}
            return null;
          }
        }
        return _migrateLayoutToFixedRailsIfNeeded(saved);
      }
    } catch (e) {}
    return null;
  }

  function _needsBMigration(node, isRoot = true) {
    if (!node) return false;
    if (node.type === 'split' && node.direction === 'horizontal' && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && child.type !== 'panelset') return true;
        if (child && _needsBMigration(child, false)) return true;
      }
      return false;
    }
    if (node.type === 'split' && Array.isArray(node.children)) {
      return node.children.some(child => _needsBMigration(child, false));
    }
    if (node.type === 'panelset' && Array.isArray(node.groups)) {
      return node.groups.some(g => g?.root && _needsBMigration(g.root, false));
    }
    // ルート単独の pane → 要マイグレーション
    if (node.type === 'pane') return !!isRoot;
    return false;
  }

  function _normalizePaneNode(node) {
    if (!node) return;
    if (node.type === 'pane') {
      node.locked = !!node.locked;
      if (!Array.isArray(node.tabs)) node.tabs = [];
      node.tabs.forEach((tab) => {
        if (!tab || typeof tab !== 'object') return;
        if (tab.type === 'folder' && !tab.path && tab.label === 'エクスプローラー') {
          tab.label = 'フォルダ';
        }
        // アプリ名変更前の汎用スケジュールタブだけを現行名へ移行する。
        // パス付きのカレンダーファイルはユーザーが付けた名前なので変更しない。
        if (tab.type === 'calendar' && !tab.path && tab.label === 'スケジューラー') {
          tab.label = 'スケジュール';
        }
        // 詳細パネル → オプションパネル リネーム (v0.5.255/0.5.263) 以前のレイアウトに残る
        // 旧ラベル '詳細' / 旧アイコン 'info' を現行値に置換する
        if (tab.type === 'detail') {
          if (tab.label === '詳細') tab.label = 'オプション';
          if (tab.icon === 'info' || tab.icon === 'panelRight') tab.icon = 'slidersHorizontal';
        }
        if (tab.type === 'subpanel' && (!tab.icon || tab.icon === 'panelRight')) {
          tab.icon = 'panelRightDashed';
        }
        // 旧レイアウトに空／汎用アイコンが保存されていても、右サイドバーの
        // 主要パネルは現行の種別アイコンへ揃える。
        if (['information', 'backlinks', 'file-theme'].includes(tab.type)) {
          const fallbackIcons = { information: 'info', backlinks: 'fileSymlink', 'file-theme': 'palette' };
          const canonicalIcon = (typeof uiTypeIconName === 'function' ? uiTypeIconName(tab.type) : '')
            || fallbackIcons[tab.type];
          if (canonicalIcon) tab.icon = canonicalIcon;
        }
        // タブピン留め機能は廃止されたため、既存レイアウト JSON の pinned プロパティを除去
        if ('pinned' in tab) delete tab.pinned;
        // タブ単位の戻る/進む履歴（②タブ別ナビ履歴、2026-07-21）: 各タブへ防御的に初期化する。
        if (!Array.isArray(tab.navHistory)) tab.navHistory = [];
        tab.navHistory.forEach((entry) => {
          if (entry?.type === 'calendar' && !entry.path && entry.label === 'スケジューラー') {
            entry.label = 'スケジュール';
          }
        });
        if (!Number.isInteger(tab.navIndex)) tab.navIndex = tab.navHistory.length ? tab.navHistory.length - 1 : -1;
        if (tab.navIndex >= tab.navHistory.length) tab.navIndex = tab.navHistory.length - 1;
      });
      if (!Number.isInteger(node.activeTabIndex)) node.activeTabIndex = node.tabs.length ? 0 : -1;
      // 旧形式マイグレーション: pane.navHistory/pane.navIndex（ペイン単位・廃止済み）が
      // 残っている場合、アクティブタブの navHistory が空ならそこへ移譲する。
      // アクティブタブが既に独自の履歴を持つ場合は上書きしない（新形式の値を優先）。
      if (Array.isArray(node.navHistory) && node.navHistory.length) {
        const activeTab = node.tabs[node.activeTabIndex];
        if (activeTab && Array.isArray(activeTab.navHistory) && activeTab.navHistory.length === 0) {
          activeTab.navHistory = node.navHistory;
          activeTab.navHistory.forEach((entry) => {
            if (entry?.type === 'calendar' && !entry.path && entry.label === 'スケジューラー') {
              entry.label = 'スケジュール';
            }
          });
          activeTab.navIndex = Number.isInteger(node.navIndex) ? node.navIndex : (activeTab.navHistory.length - 1);
          if (activeTab.navIndex >= activeTab.navHistory.length) activeTab.navIndex = activeTab.navHistory.length - 1;
        }
      }
      // pane.navHistory/navIndex は旧形式の名残。移譲の有無によらず常に除去する
      // （旧版ロールバック時は旧版の _normalizePaneNode が navHistory=[] を再生成するため
      // 追加のみ変更でスキーマ互換を保てる）。
      delete node.navHistory;
      delete node.navIndex;
      return;
    }
    if (node.type === 'split' && Array.isArray(node.children)) {
      node.children.forEach(_normalizePaneNode);
      return;
    }
    if (node.type === 'panelset' && Array.isArray(node.groups)) {
      // 非アクティブグループの activeGroupId 補完＋各 group.root を再帰正規化
      const validIds = node.groups.map(g => g?.id).filter(Boolean);
      if (!validIds.includes(node.activeGroupId)) {
        node.activeGroupId = validIds[0] || null;
      }
      node.groups.forEach((g) => { if (g?.root) _normalizePaneNode(g.root); });
    }
  }

  function isPaneLocked(paneId) {
    const info = findNode(_root, paneId);
    return !!info?.node?.locked;
  }

  function hasLockedPane() {
    return getAllPanes(_root).some(pane => !!pane.locked);
  }

  function findFirstUnlockedPane(excludePaneId) {
    const panes = getAllPanes(_root, { activeOnly: true }).filter(pane => pane.id !== excludePaneId && !pane.locked);
    const contentPane = panes.find((pane) => {
      const activeTab = pane.tabs?.[pane.activeTabIndex];
      return !(_isNavPaneType && _isNavPaneType(activeTab?.type));
    });
    return contentPane || panes[0] || null;
  }

  function setPaneLocked(paneId, locked) {
    const info = findNode(_root, paneId);
    if (!info?.node || info.node.type !== 'pane') return false;
    info.node.locked = !!locked;
    render();
    saveLayout();
    return true;
  }

  function togglePaneLocked(paneId) {
    const info = findNode(_root, paneId);
    if (!info?.node || info.node.type !== 'pane') return false;
    return setPaneLocked(paneId, !info.node.locked);
  }

  // 任意のノード（pane/split/panelset）が属する「カラム」（= 最も近い水平スプリットの
  // 直接子ノード）の ID を返す。カラムが見つからなければ null（ルート直下の単独ノード等）。
  function _findColumnAncestorId(nodeId) {
    // walk は対象 nodeId が見つかれば true を返す。
    // 水平 split が子から true を受け取ったら、その子の ID を _result に保存。
    let _result = null;
    function walk(node) {
      if (!node) return false;
      if (node.id === nodeId) return true;
      if (node.type === 'split' && Array.isArray(node.children)) {
        for (const child of node.children) {
          if (walk(child)) {
            if (node.direction === 'horizontal' && !_result) {
              _result = child.id;
            }
            return true;
          }
        }
      }
      if (node.type === 'panelset' && Array.isArray(node.groups)) {
        for (const g of node.groups) {
          if (g?.root && walk(g.root)) return true;
        }
      }
      return false;
    }
    walk(_root);
    return _result;
  }

  // === DOM生成 ===
  function renderNode(node, depth) {
    if (!node) return document.createElement('div');
    depth = depth || 0;

    if (node.type === 'pane') {
      return renderPane(node, depth);
    } else if (node.type === 'split') {
      return renderSplit(node, depth);
    } else if (node.type === 'panelset') {
      // 通常 panelset は renderAsColumn 経由で描画される。ここはフォールバック。
      const active = Array.isArray(node.groups) ? node.groups.find(g => g && g.id === node.activeGroupId) : null;
      if (active?.root) return renderNode(active.root, depth);
      return document.createElement('div');
    }
    return document.createElement('div');
  }

  // 「列」= 水平スプリットの子 or 単独ルート。
  // B案: すべての水平split の子は panelset 化されているため、このパスは常に panelset を処理。
  // 新設計（Phase 3）: renderDock で左端ドックバー常設 + 本体の2カラム構造に統一。
  function renderAsColumn(node, depth) {
    const isPanelset = node?.type === 'panelset';
    const panelSetApi = typeof GBPanelSet !== 'undefined' ? GBPanelSet : null;

    // 通常列はラッパーなしで直接レンダリング（B案化前のレイアウトへのフォールバック）
    if (!isPanelset) return renderNode(node, depth);

    // Phase 3: renderDock に一本化（collapsed ⇔ 展開 の切替はノード内の `collapsed` で管理）
    if (typeof panelSetApi?.renderDock === 'function') {
      return panelSetApi.renderDock(node, depth);
    }

    // フォールバック（renderDock 未定義時、旧コード経路）
    if (node.collapsed) {
      const bar = document.createElement('div');
      bar.className = 'gb-split-collapsed gb-split-collapsed-horizontal';
      bar.dataset.columnNodeId = node.id || '';

      // カラム移動用ドラッグハンドル
      const dragHandle = document.createElement('span');
      dragHandle.className = 'gb-split-collapsed-drag-handle';
      dragHandle.draggable = _showFreeLayoutUi();
      dragHandle.title = 'ドラッグ: カラム移動';
      dragHandle.innerHTML = lucide('gripVertical', 12);
      dragHandle.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
      dragHandle.addEventListener('dragstart', (e) => {
        e.stopPropagation();
        const columnId = _findColumnAncestorId(node.id) || node.id;
        e.dataTransfer.setData('application/x-gb-column', JSON.stringify({ nodeId: columnId }));
        e.dataTransfer.effectAllowed = 'move';
      });
      dragHandle.addEventListener('dragend', () => {
        if (typeof GBDocking !== 'undefined' && typeof GBDocking.hideIndicator === 'function') {
          GBDocking.hideIndicator();
        }
      });
      if (_showFreeLayoutUi()) bar.appendChild(dragHandle);

      _appendCollapsedIcons(bar, node, () => {
        node.collapsed = false;
        _adjustSplitForCollapse(node);
        saveLayout();
      });
      return bar;
    }

    // パネルセット列: タブバー + アクティブグループの中身
    const col = document.createElement('div');
    col.className = 'gb-column';
    col.dataset.columnNodeId = node?.id || '';

    if (typeof panelSetApi?.renderPanelSetTabbar === 'function') {
      col.appendChild(panelSetApi.renderPanelSetTabbar(node));
    }
    const body = document.createElement('div');
    body.className = 'gb-column-body';
    if (typeof panelSetApi?.renderActiveGroupContent === 'function') {
      body.appendChild(panelSetApi.renderActiveGroupContent(node, depth));
    } else {
      const active = Array.isArray(node.groups)
        ? node.groups.find(g => g && g.id === node.activeGroupId) : null;
      if (active?.root) body.appendChild(renderNode(active.root, depth));
    }
    col.appendChild(body);
    return col;
  }

  // 折り畳み時: 親splitの比率を操作して領域を最小化/復元
  const COLLAPSE_SIZE = 0.025; // 折り畳み時の比率（2.5%≒約34px @1400px幅）
  function _clampSplitRatio(value) {
    return Math.max(0.08, Math.min(0.92, value));
  }

  function _splitRatioLooksCollapsedForChild(splitNode, childIndex) {
    if (!splitNode || splitNode.type !== 'split') return false;
    const tolerance = 0.002;
    return childIndex === 0
      ? splitNode.ratio <= COLLAPSE_SIZE + tolerance
      : splitNode.ratio >= 1 - COLLAPSE_SIZE - tolerance;
  }

  function _splitRenderedContentSize(splitNode) {
    const fallback = splitNode?.direction === 'horizontal'
      ? (_layoutEl?.clientWidth || window.innerWidth || 1200)
      : (_layoutEl?.clientHeight || window.innerHeight || 800);
    if (!splitNode?.id || typeof document === 'undefined') return Math.max(1, fallback);
    const el = document.querySelector(`.gb-split[data-split-id="${splitNode.id}"]`);
    const rect = el?.getBoundingClientRect?.();
    const size = splitNode.direction === 'horizontal' ? rect?.width : rect?.height;
    const zoom = (typeof _getZoom === 'function' ? _getZoom() : (parseFloat(document.documentElement.style.zoom) || 1)) || 1;
    return Math.max(1, Number(size) ? Number(size) / zoom : fallback);
  }

  function _fallbackExpandedSplitRatio(splitNode, childIndex, targetNode) {
    const requestedPx = splitNode?.direction === 'horizontal' ? Number(targetNode?.defaultPopupWidth || 0) : 0;
    const contentSize = _splitRenderedContentSize(splitNode);
    if (requestedPx > 0 && contentSize > 0) {
      const targetRatio = Math.min(0.75, requestedPx / contentSize);
      return _clampSplitRatio(childIndex === 0 ? targetRatio : 1 - targetRatio);
    }
    return childIndex === 0 ? 0.28 : 0.72;
  }

  function _hasDefaultExpandedWidth(targetNode) {
    return Number(targetNode?.defaultPopupWidth || 0) > 0;
  }

  // ==== 固定サイドバー（フォルダツリー・右サイドバー・チャット）の幅 ====
  // 幅は親の分割に対する比率で持っているため、チャットの開閉などで親の幅が変わると
  // 開き直した時の幅がばらつき、極端に狭く開くことがあった。閉じる時の実際の幅（px）を
  // 覚えて開く時に戻し、使える範囲（最低幅〜画面の45%）に収める。
  const _FIXED_DOCK_ROLES = ['left-sidebar', 'right-sidebar', 'chat-sidebar'];
  // 幅はレールを含む。フォルダツリーは名前が読める幅、チャットは発言が読める幅を下限にする。
  const _FIXED_DOCK_MIN_PX = { 'left-sidebar': 260, 'right-sidebar': 280, 'chat-sidebar': 320 };
  const _FIXED_DOCK_DEFAULT_PX = { 'left-sidebar': 300, 'right-sidebar': 360, 'chat-sidebar': 400 };
  const _FIXED_DOCK_MAX_FRACTION = 0.45;
  let _fixedDockWidthsNormalized = false;
  const _SPLIT_HANDLE_PX = 4;
  const _RAIL_PX = 32;

  function _isFixedDockRole(role) {
    return _FIXED_DOCK_ROLES.includes(role);
  }

  // 描画される幅を配置データから求める（CSSの配置と同じ規則）。レール（32px）を描くのは
  // 左右の固定サイドバーと、複数の内容を重ねた枠だけ。中身が1つの枠はレールを描かない。
  function _allocatedWidths() {
    const widths = new Map();
    const available = Math.max(1, _layoutEl?.clientWidth || window.innerWidth || 1200);
    // renderSplit と同じく、チャット欄とサブパネル列は閉じると幅0で描かれる。
    const collapsedWidth = (node) => (['chat-sidebar', 'subpanel-workspace'].includes(node?.meldexRole) ? 0 : _RAIL_PX);
    const visit = (node, width) => {
      if (!node) return;
      widths.set(node.id, width);
      if (node.type === 'panelset') {
        if (node.collapsed) return;
        const rail = (node.meldexRole === 'left-sidebar' || node.meldexRole === 'right-sidebar'
          || (Array.isArray(node.groups) && node.groups.length > 1)) ? _RAIL_PX : 0;
        const group = node.groups?.find(item => item.id === node.activeGroupId) || node.groups?.[0];
        visit(group?.root, Math.max(0, width - rail));
        return;
      }
      if (node.type !== 'split' || !Array.isArray(node.children) || node.children.length !== 2) return;
      if (node.direction !== 'horizontal') {
        node.children.forEach(child => visit(child, width));
        return;
      }
      const space = Math.max(0, width - _SPLIT_HANDLE_PX);
      const [a, b] = node.children;
      const first = a.collapsed ? collapsedWidth(a)
        : b.collapsed ? space - collapsedWidth(b)
          : space * Number(node.ratio || 0.5);
      visit(a, first);
      visit(b, space - first);
    };
    visit(_root, available);
    return { widths, available };
  }

  function _fixedDockLimits(dock, available) {
    const min = _FIXED_DOCK_MIN_PX[dock?.meldexRole] || 220;
    const max = Math.max(min, Math.floor(available * _FIXED_DOCK_MAX_FRACTION));
    return { min, max };
  }

  // 固定サイドバーの幅を px で指定する（直接の親の水平分割の比率で表す）。
  function _setFixedDockPx(dock, px, allocation) {
    const parent = typeof findParent === 'function' ? findParent(_root, dock.id)?.node : null;
    if (!parent || parent.type !== 'split' || parent.direction !== 'horizontal' || !Array.isArray(parent.children)) return false;
    const index = parent.children.indexOf(dock);
    if (index < 0 || parent.children[1 - index]?.collapsed) return false;
    const { widths } = allocation || _allocatedWidths();
    const space = Number(widths.get(parent.id) || 0) - _SPLIT_HANDLE_PX;
    if (!(space > 0)) return false;
    const fraction = Math.max(0.05, Math.min(0.95, px / space));
    parent.ratio = index === 0 ? fraction : 1 - fraction;
    return true;
  }

  // 閉じる直前の幅を覚える（開き直した時に同じ幅で戻すため）。
  function _rememberFixedDockWidth(dock) {
    if (!dock || dock.collapsed || !_isFixedDockRole(dock.meldexRole)) return;
    const px = Number(_allocatedWidths().widths.get(dock.id) || 0);
    if (px > _RAIL_PX * 2) dock._expandedPx = Math.round(px);
  }

  // 開いた直後の幅を、覚えていた幅（無ければ既定幅）にして使える範囲へ収める。
  // 利用者が調節した幅（userWidth）を持つものは、その幅を上限に、今の画面幅での比率の幅へ戻す。
  function _applyExpandedFixedDockWidth(dock) {
    if (!dock || dock.collapsed || !_isFixedDockRole(dock.meldexRole) || _isMobileLayout()) return;
    const allocation = _allocatedWidths();
    const userTarget = _fixedDockUserTargetPx(dock, allocation.available);
    if (userTarget > 0) {
      _setFixedDockPx(dock, userTarget, allocation);
      return;
    }
    const { min, max } = _fixedDockLimits(dock, allocation.available);
    const wanted = Number(dock._expandedPx) > 0 ? Number(dock._expandedPx) : (_FIXED_DOCK_DEFAULT_PX[dock.meldexRole] || 260);
    _setFixedDockPx(dock, Math.max(min, Math.min(max, wanted)), allocation);
  }

  // ==== 利用者が調節したフォルダツリー・右サイドバーの幅（2026-11-20 ユーザー指示） ====
  // 境界線のドラッグ・キーボードで調節した幅を上限（px）として、その時の画面幅に対する比率と一緒に
  // 配置データ（userWidth）へ保存する。ウィンドウが狭くなる時は比率どおりに狭くし、広くなる時は
  // 調節した幅より広くしない（増えた幅はメインパネル側へ回る）。メインパネル・サブパネルの幅は対象外。
  const _USER_WIDTH_DOCK_ROLES = ['left-sidebar', 'right-sidebar'];

  function _fixedDockUserWidth(dock) {
    const value = dock?.userWidth;
    const px = Number(value?.px);
    const fraction = Number(value?.fraction);
    return (px > 0 && fraction > 0 && fraction < 1) ? { px, fraction } : null;
  }

  // 今の画面幅での幅: 比率の幅と、調節した幅の小さい方。
  function _fixedDockUserTargetPx(dock, available) {
    const userWidth = _USER_WIDTH_DOCK_ROLES.includes(dock?.meldexRole) ? _fixedDockUserWidth(dock) : null;
    if (!userWidth) return 0;
    return Math.max(_RAIL_PX * 2, Math.min(userWidth.px, userWidth.fraction * available));
  }

  function _userWidthDocks(includeCollapsed) {
    return _USER_WIDTH_DOCK_ROLES
      .map(role => _findFixedRailPanelset(_root, role))
      .filter(dock => dock && (includeCollapsed || !dock.collapsed));
  }

  function _recordFixedDockUserWidth(dock, px, available) {
    if (!dock || !(px > _RAIL_PX * 2) || !(available > 0)) return false;
    dock.userWidth = { px: Math.round(px), fraction: Math.round((px / available) * 100000) / 100000 };
    return true;
  }

  // 描画済みの幅（拡大率を除いた px）。
  function _renderedFixedDockPx(dock) {
    const el = _layoutEl?.querySelector?.(`[data-panelset-id="${dock.id}"]`);
    const width = el?.getBoundingClientRect?.().width;
    if (!(width > 0)) return 0;
    const zoom = (typeof _getZoom === 'function' ? Number(_getZoom()) : 1) || 1;
    return width / zoom;
  }

  // 境界線の操作の前後で、幅が変わったサイドバーを「利用者が調節した」として記録する。
  function _snapshotFixedDockWidths() {
    const out = new Map();
    if (_isMobileLayout() || _maximizedPaneId) return out;
    _userWidthDocks(false).forEach(dock => out.set(dock.id, _renderedFixedDockPx(dock)));
    return out;
  }

  function _commitFixedDockUserWidths(before) {
    if (!(before instanceof Map) || !before.size || _isMobileLayout() || _maximizedPaneId) return false;
    const available = Math.max(1, _layoutEl?.clientWidth || window.innerWidth || 1);
    let changed = false;
    _userWidthDocks(false).forEach(dock => {
      if (!before.has(dock.id)) return;
      const now = _renderedFixedDockPx(dock);
      if (Math.abs(now - Number(before.get(dock.id) || 0)) < 1) return;
      changed = _recordFixedDockUserWidth(dock, now, available) || changed;
    });
    return changed;
  }

  // 調節した幅を持たない（以前の版で保存した）配置は、今の幅を調節した幅として扱う。
  function _adoptCurrentFixedDockWidths(allocation) {
    _userWidthDocks(false).forEach(dock => {
      if (_fixedDockUserWidth(dock)) return;
      _recordFixedDockUserWidth(dock, Number(allocation.widths.get(dock.id) || 0), allocation.available);
    });
  }

  // 調節した幅と比率から、今の画面幅での幅へ合わせる（分割の比率だけを書き換える）。
  function _applyFixedDockUserWidths() {
    let changed = false;
    for (const dock of _userWidthDocks(false)) {
      const allocation = _allocatedWidths();
      const target = _fixedDockUserTargetPx(dock, allocation.available);
      const current = Number(allocation.widths.get(dock.id) || 0);
      if (!(target > 0) || Math.abs(target - current) < 0.5) continue;
      changed = _setFixedDockPx(dock, target, allocation) || changed;
    }
    return changed;
  }

  // ウィンドウの大きさが変わった時: 配置を作り直さず、変わった分割の幅だけをその場で書き直す。
  function _syncFixedDockWidthsForViewport() {
    if (!_layoutEl || !_root || _isMobileLayout() || _maximizedPaneId || !_hasFixedRailRoles(_root)) return false;
    const splits = [];
    const collect = (n) => {
      if (!n) return;
      if (n.type === 'split') {
        if (!n.collapsed) splits.push(n);
        (n.children || []).forEach(collect);
      } else if (n.type === 'panelset') {
        (n.groups || []).forEach(group => collect(group?.root));
      }
    };
    collect(_root);
    const before = new Map(splits.map(split => [split.id, split.ratio]));
    _ensureReadableMainPane();
    let touched = false;
    splits.forEach(split => {
      if (before.get(split.id) === split.ratio) return;
      const el = _layoutEl.querySelector(`.gb-split[data-split-id="${split.id}"]`);
      if (el && _applySplitChildStylesInPlace(split, el)) touched = true;
    });
    return touched;
  }

  // 描画済みの分割の子要素の幅を、renderSplit と同じ規則で書き直す（DOMは作り直さない）。
  function _applySplitChildStylesInPlace(node, splitEl) {
    const first = splitEl.querySelector(':scope > .gb-split-first');
    const second = splitEl.querySelector(':scope > .gb-split-second');
    if (!first || !second || !Array.isArray(node.children) || node.children.length !== 2) return false;
    const horizontal = node.direction === 'horizontal';
    const key = horizontal ? 'width' : 'height';
    const zeroWidthRoles = ['chat-sidebar', 'subpanel-workspace'];
    const [a, b] = node.children;
    [[first, a, b], [second, b, a]].forEach(([el, self, other], index) => {
      el.style.width = '';
      el.style.height = '';
      el.style.flex = '';
      el.style.flexShrink = '';
      if (self?.collapsed) {
        el.style[key] = horizontal && zeroWidthRoles.includes(self.meldexRole) ? '0px' : '32px';
        el.style.flexShrink = '0';
      } else if (other?.collapsed) {
        el.style.flex = '1';
      } else {
        const ratio = Number(node.ratio || 0.5);
        el.style[key] = ((index === 0 ? ratio : 1 - ratio) * 100).toFixed(2) + '%';
      }
    });
    splitEl.dataset.ratio = node.ratio;
    return true;
  }

  // 固定サイドバー（フォルダツリー／右サイドバー）の開閉を、配置全体を作り直さずに反映する。
  // 全体の描画し直しはノート本文・チャット欄などの表示部品をいったん外して付け直すため、
  // 長い会話を開いていると開くまで数百ミリ秒かかっていた。反映できない時は false を返し、
  // 呼び出し側が従来どおり全体を描画する。
  // チャット欄の列を、その場で隠す／表示し直す。全体描画では閉じたチャット欄は中身ごと
  // 描かれないため、中身が残っている（その場で閉じた）時だけ扱える。準備だけ確かめて
  // 実際の書き換えは apply() で行う（途中で中止して画面を半端な状態にしないため）。
  function _prepareZeroWidthDockInPlace(node) {
    const col = _layoutEl.querySelector(`.gb-chat-sidebar[data-panelset-id="${node.id}"]`);
    const body = col?.querySelector(':scope > .gb-dock-body');
    const parent = typeof findParent === 'function' ? findParent(_root, node.id)?.node : null;
    const splitEl = parent?.type === 'split'
      ? _layoutEl.querySelector(`.gb-split[data-split-id="${parent.id}"]`) : null;
    const handle = splitEl?.querySelector(':scope > .gb-split-handle');
    if (!col || !body || !handle) return null;
    // 閉じた状態で描かれた境界線には幅調整の操作が付いていない。開く時は全体描画で作り直す。
    if (!node.collapsed && handle.getAttribute('role') !== 'separator') return null;
    return {
      apply() {
        const collapsed = !!node.collapsed;
        col.classList.toggle('gb-dock-collapsed', collapsed);
        body.style.display = collapsed ? 'none' : 'flex';
        handle.hidden = collapsed;
        handle.style.display = collapsed ? 'none' : '';
        return true;
      },
    };
  }

  function _toggleFixedRailInPlace(node, options) {
    if (!node || node.type !== 'panelset') return false;
    const isChat = node.meldexRole === 'chat-sidebar';
    // チャットと同じ幅ゼロで閉じる独立列。復元済みのシートや縦書きを取り外さない。
    const isSubpanel = node.meldexRole === 'subpanel-workspace';
    if (node.meldexRole !== 'left-sidebar' && node.meldexRole !== 'right-sidebar' && !isChat && !isSubpanel) return false;
    if (!_layoutEl || _isMobileLayout() || _maximizedPaneId) return false;
    if (typeof GBDockPopup !== 'undefined' && GBDockPopup.isOpen?.()) return false;
    if (typeof GBPanelSet === 'undefined' || typeof GBPanelSet.syncFixedDockCollapsed !== 'function') return false;
    // 開く時は、中身が描画済みのペインだけを対象にする（未描画なら全体描画で取り付ける）。
    // 描かれるのは表示中のグループだけ（右サイドバーは複数グループを持つ）。
    const activeGroup = node.groups?.find(group => group?.id === node.activeGroupId) || node.groups?.[0];
    const panes = typeof getAllPanes === 'function' && activeGroup?.root ? getAllPanes(activeGroup.root) : [];
    if (!panes.length || panes.some(pane => !_paneMap[pane.id]?.contentEl?.isConnected)) return false;
    // 閉じた状態で全体描画されたペインには、本物の表示部品ではなく表示用の写し
    // （.gb-legacy-snapshot-host）だけが置かれる。その場合は全体描画で本物を取り付け直す。
    // 本物が残っていて写しが重なっているだけなら、写しを外して（取り付け処理と同じ）その場で開く。
    const isSnapshot = el => el.classList?.contains('gb-legacy-snapshot-host');
    const preparedRightDock = node.meldexRole === 'right-sidebar' && options?.rightDockContentPrepared;
    if (!node.collapsed && !preparedRightDock
        && panes.some(pane => ![..._paneMap[pane.id].contentEl.children].some(child => !isSnapshot(child)))) return false;
    const dock = isChat || isSubpanel ? _prepareZeroWidthDockInPlace(node) : null;
    if ((isChat || isSubpanel) && !dock) return false;
    const splitEls = new Map();
    const splits = [];
    const collect = (n) => {
      if (!n) return;
      if (n.type === 'split') {
        if (!n.collapsed) splits.push(n);
        (n.children || []).forEach(collect);
      } else if (n.type === 'panelset') {
        (n.groups || []).forEach(group => collect(group?.root));
      }
    };
    collect(_root);
    for (const split of splits) {
      const el = _layoutEl.querySelector(`.gb-split[data-split-id="${split.id}"]`);
      // 描画されていない分割（折りたたみ中の枠の中など）は書き換え不要。描画済みのものだけ扱う。
      if (el) splitEls.set(split.id, el);
    }
    if (dock ? !dock.apply() : !GBPanelSet.syncFixedDockCollapsed(node)) return false;
    if (!node.collapsed) {
      panes.forEach(pane => _paneMap[pane.id].contentEl.querySelectorAll(':scope > .gb-legacy-snapshot-host').forEach(el => el.remove()));
    }
    splits.forEach(split => {
      const el = splitEls.get(split.id);
      if (el) _applySplitChildStylesInPlace(split, el);
    });
    if (typeof GBPanelSet.syncLeftRailActiveApp === 'function') GBPanelSet.syncLeftRailActiveApp();
    if (isSubpanel) {
      _layoutEl.querySelectorAll('.gb-pane-subpanel-toggle').forEach(button => _syncSubpanelToggle(button, !node.collapsed));
    }
    if (isChat && typeof GBPanelSet.syncRightRailChatButton === 'function') GBPanelSet.syncRightRailChatButton();
    // 幅が変わったことだけを通知する（ウィンドウの大きさを変えた時と同じ非破壊の経路）。
    _notifyLayoutViewportResize();
    return true;
  }

  // 固定サイドバーを同時に開いても、文書を数文字幅まで圧縮しない。
  // 他のサイドバーは閉じずに最低幅まで縮めて場所を空ける（勝手に閉じると、開いていた
  // チャットやフォルダツリーが消えたように見えるため）。最後に開いたものは最後に縮める。
  // 最低幅まで縮めても足りない場合は、そのまま表示する。
  function _ensureReadableMainPane() {
    if (_isMobileLayout() || _maximizedPaneId || !_hasFixedRailRoles(_root)) return;
    const main = _collectFixedRailPanes(_root).find(pane => pane.meldexRole === 'main' || pane.id === 'pane-main');
    if (!main) return;
    const docks = _FIXED_DOCK_ROLES
      .map(role => _findFixedRailPanelset(_root, role)).filter(dock => dock && !dock.collapsed);
    if (!docks.length) {
      _ensureMainSheetBesideSubpanel(main);
      return;
    }
    // 極端に狭いまま開いているもの（古い保存値など）は、文書の幅を削らない範囲で最低幅へ戻す。
    // 読み込み直後の1回だけ行う。毎回行うと、利用者が境界線のドラッグで細くした幅まで戻してしまう。
    const normalizeNarrow = !_fixedDockWidthsNormalized;
    _fixedDockWidthsNormalized = true;
    for (const dock of normalizeNarrow ? docks : []) {
      const allocation = _allocatedWidths();
      const width = Number(allocation.widths.get(dock.id) || 0);
      const { min } = _fixedDockLimits(dock, allocation.available);
      const mainWidth = Number(allocation.widths.get(main.id) || 0);
      const minimum = Math.min(400, allocation.available - 100);
      const grow = Math.min(min - width, mainWidth - minimum);
      // 最低幅をわずかに下回るだけの幅（丸めやチャット開閉の調整分）は直さない。
      if (width > 0 && width < min * 0.75 && grow > 1) _setFixedDockPx(dock, width + grow, allocation);
    }
    // 利用者が調節した幅を上限に、今の画面幅での幅へ合わせる（狭い時は下の処理で本文の幅を確保する）。
    _adoptCurrentFixedDockWidths(_allocatedWidths());
    _applyFixedDockUserWidths();
    const ordered = docks.filter(dock => dock.id !== _lastExpandedDockId)
      .concat(docks.filter(dock => dock.id === _lastExpandedDockId));
    for (const dock of ordered) {
      const allocation = _allocatedWidths();
      const minimum = Math.min(400, allocation.available - 100);
      const mainWidth = Number(allocation.widths.get(main.id) || 0);
      if (mainWidth >= minimum) break;
      const dockWidth = Number(allocation.widths.get(dock.id) || 0);
      const { min } = _fixedDockLimits(dock, allocation.available);
      const room = dockWidth - min;
      if (room <= 1) continue;
      _setFixedDockPx(dock, dockWidth - Math.min(room, minimum - mainWidth), allocation);
    }
    _ensureMainSheetBesideSubpanel(main);
  }

  // ==== サブパネルを開いた時のメインのシートの幅（2026-12-01 利用者判断） ====
  // メインがシートを表示している時、サブパネルを開いてもメインを「固定列＋1列分」より狭くしない。
  // 足りない分はサブパネル側を狭める（サブパネルにも最低幅を残す）。それでも足りない狭い画面では、
  // シート側が固定を一時的に外す（gb-db-table.part03.js の _dbUpdatePinnedOverflow）。
  // 左右の固定サイドバーの記憶幅（userWidth）には触れない。比率だけを書き換える。
  const _SUBPANEL_MIN_PX = 240;
  const _SHEET_MIN_EXTRA_COLUMN_PX = 150;

  // メインのシートに必要な幅（ペイン全体の幅）。シートを表示していない・未描画なら 0。
  function _mainSheetMinimumPx(main) {
    const contentEl = _paneMap[main?.id]?.contentEl;
    const table = contentEl?.querySelector?.('#pivot-table, .pivot-table');
    if (!table || !table.getClientRects().length) return 0;
    const headers = Array.from(table.querySelectorAll('thead th'));
    const pinned = headers.filter(th => th.classList.contains('col-row-controls-header')
      || th.classList.contains('col-pinned')
      || (th.classList.contains('col-entity-header') && th.style.position === 'sticky'));
    if (!pinned.length) return 0;
    const pinnedWidth = pinned.reduce((sum, th) => sum + (th.offsetWidth || 0), 0);
    const firstFree = headers.find(th => !pinned.includes(th) && th.dataset.prop);
    const column = Math.max(60, Math.min(_SHEET_MIN_EXTRA_COLUMN_PX, firstFree?.offsetWidth || _SHEET_MIN_EXTRA_COLUMN_PX));
    // ペインの枠・スクロールバーの分（ペインの幅と表の表示幅の差）を足す。
    const zoom = (typeof _getZoom === 'function' ? Number(_getZoom()) : 1) || 1;
    const paneWidth = (_paneMap[main.id]?.el?.getBoundingClientRect?.().width || 0) / zoom;
    let host = table.parentElement;
    while (host && host !== contentEl.parentElement && !/(auto|scroll)/.test(getComputedStyle(host).overflowX)) host = host.parentElement;
    const chrome = paneWidth > 0 && host?.clientWidth > 0 ? Math.max(0, paneWidth - host.clientWidth) : 0;
    return Math.ceil(pinnedWidth + column + chrome);
  }

  function _ensureMainSheetBesideSubpanel(main) {
    const dock = _findFixedRailPanelset(_root, 'subpanel-workspace');
    if (!dock || dock.collapsed) return;
    const required = _mainSheetMinimumPx(main);
    if (!(required > 0)) return;
    const allocation = _allocatedWidths();
    const mainWidth = Number(allocation.widths.get(main.id) || 0);
    if (!(mainWidth > 0) || mainWidth >= required - 0.5) return;
    const subWidth = Number(allocation.widths.get(dock.id) || 0);
    const room = subWidth - _SUBPANEL_MIN_PX;
    if (room <= 1) return;
    _setFixedDockPx(dock, subWidth - Math.min(room, required - mainWidth), allocation);
  }

  // 左右レール導入後、内側の水平split（作業領域 | 右サイドバー）は panelset で
  // ラップされるため、split そのものでも panelset 越しでも取り出せるようにする。
  function _innerHorizontalSplit(node) {
    if (!node) return null;
    if (node.type === 'split' && node.direction === 'horizontal' && Array.isArray(node.children) && node.children.length === 2) {
      return node;
    }
    if (node.type === 'panelset' && Array.isArray(node.groups) && node.groups.length === 1) {
      const root = node.groups[0]?.root;
      if (root && root.type === 'split' && root.direction === 'horizontal' && Array.isArray(root.children) && root.children.length === 2) {
        return root;
      }
    }
    return null;
  }

  function _restoreExpandedSplitRatio(splitNode, childIndex, targetNode) {
    if (!splitNode || splitNode.type !== 'split') return;
    const saved = Number(targetNode?._savedRatio);
    if (Number.isFinite(saved) && saved > 0 && saved < 1) {
      splitNode.ratio = saved;
      delete targetNode._savedRatio;
      return;
    }
    if (_hasDefaultExpandedWidth(targetNode)) {
      splitNode.ratio = _fallbackExpandedSplitRatio(splitNode, childIndex, targetNode);
      if (targetNode && Object.prototype.hasOwnProperty.call(targetNode, '_savedRatio')) {
        delete targetNode._savedRatio;
      }
      return;
    }
    if (_splitRatioLooksCollapsedForChild(splitNode, childIndex)) {
      splitNode.ratio = _fallbackExpandedSplitRatio(splitNode, childIndex, targetNode);
    }
    if (targetNode && Object.prototype.hasOwnProperty.call(targetNode, '_savedRatio')) {
      delete targetNode._savedRatio;
    }
  }

  function _adjustSplitForCollapse(targetNode, options) {
    if (!targetNode.collapsed && ['left-sidebar', 'right-sidebar', 'chat-sidebar'].includes(targetNode.meldexRole)) {
      _lastExpandedDockId = targetNode.id;
    }
    // targetNodeはペインまたはsplitノード
    const parentInfo = findParent(_root, targetNode.id);
    if (!parentInfo) return;
    const splitNode = parentInfo.node;
    if (splitNode.type !== 'split' || !Array.isArray(splitNode.children)) {
      if (!options?.skipRender) render();
      return;
    }
    const idx0has = findNode(splitNode.children[0], targetNode.id);
    const childIndex = idx0has ? 0 : 1;
    const otherChild = splitNode.children[childIndex === 0 ? 1 : 0];
    const otherCollapsed = otherChild && otherChild.collapsed;

    if (targetNode.collapsed) {
      if (targetNode._savedRatio == null) targetNode._savedRatio = splitNode.ratio;
      if (otherCollapsed) {
        // 両側が折りたたみでも比率は潰さない。再展開時に各ドックの記憶幅/高さへ戻す。
      } else {
        splitNode.ratio = childIndex === 0 ? COLLAPSE_SIZE : (1 - COLLAPSE_SIZE);
      }
    } else {
      if (otherCollapsed) {
        if (targetNode._savedRatio != null || _hasDefaultExpandedWidth(targetNode) || _splitRatioLooksCollapsedForChild(splitNode, childIndex)) {
          _restoreExpandedSplitRatio(splitNode, childIndex, targetNode);
        } else {
          // 初期折りたたみレイアウトは親 split の ratio 自体が展開幅を保持する。
          // ここで 0.975/0.025 に寄せると左 260px / 右 360px の初期幅を失う。
        }
      } else if (targetNode._savedRatio != null) {
        _restoreExpandedSplitRatio(splitNode, childIndex, targetNode);
      } else {
        // 初期折りたたみレイアウトは親 split の ratio 自体が展開幅を保持する。
        // ここで 0.5 に戻すと左 260px / 右 360px の初期幅を失う。
        if (_hasDefaultExpandedWidth(targetNode) || _splitRatioLooksCollapsedForChild(splitNode, childIndex)) {
          _restoreExpandedSplitRatio(splitNode, childIndex, targetNode);
        }
      }
    }

    // --- 左レール開閉で右サイドバーのピクセル幅を変えない ---
    // 内側の水平split（作業領域 | 右サイドバー）を panelset 越しでも取り出し、
    // その時点の比率から右サイドバーの実ピクセル幅を求め、コンテンツ領域幅が
    // 変わっても同じピクセル幅になるよう比率を再計算する。
    // スナップショット（_savedInnerRatio）は使わず毎回現在値から算出するため、
    // 折りたたみ中に右幅をドラッグ調整しても展開時に破棄されない。
    if (targetNode.meldexRole === 'chat-sidebar') {
      // チャットの開閉では既存の両サイドバーの幅を保ち、作業領域で吸収する。
      const fullWidth = _splitRenderedContentSize(splitNode);
      const remaining = targetNode.collapsed ? fullWidth - 4
        : (childIndex === 1 ? splitNode.ratio : 1 - splitNode.ratio) * (fullWidth - 4);
      let leftWidth = 0;
      for (const [role, selector] of [['left-sidebar', '.gb-dock-fixed-left'], ['right-sidebar', '.gb-dock-fixed-right']]) {
        const dock = _findFixedRailPanelset(otherChild, role);
        const parent = dock && findParent(_root, dock.id)?.node;
        const pixels = document.querySelector(selector)?.getBoundingClientRect?.().width || 0;
        if (role === 'left-sidebar') leftWidth = pixels;
        if (!dock || dock.collapsed || parent?.type !== 'split' || !pixels) continue;
        const available = role === 'left-sidebar' ? remaining : remaining - leftWidth - 4;
        const fraction = Math.max(.05, Math.min(.9, pixels / Math.max(1, available - 4)));
        parent.ratio = role === 'left-sidebar' ? fraction : 1 - fraction;
      }
    }
    const innerSplit = targetNode.meldexRole === 'chat-sidebar' ? null : _innerHorizontalSplit(otherChild);
    if (innerSplit) {
      const layoutW = _splitRenderedContentSize(splitNode);
      const handlePx = 4;
      // 左レール展開時のルート比率（折りたたみ時は保存値、展開時は復元済みの現在値）
      const expandedRootRatio = targetNode.collapsed
        ? Number(targetNode._savedRatio)
        : Number(splitNode.ratio);
      const expandedPaneW = (childIndex === 0 ? (1 - expandedRootRatio) : expandedRootRatio) * (layoutW - handlePx);
      const expandedInnerW = expandedPaneW - handlePx;      // 左レール展開時の内側split外形
      const collapsedInnerW = (layoutW - 32 - handlePx) - handlePx; // 左レール折りたたみ時（左32px固定）
      const curRatio = Number(innerSplit.ratio);
      if (Number.isFinite(expandedRootRatio) && expandedRootRatio > 0 && expandedRootRatio < 1
          && Number.isFinite(curRatio) && expandedInnerW > 0 && collapsedInnerW > 0) {
        if (targetNode.collapsed) {
          // 展開→折りたたみ: 広がったコンテンツ幅でも右サイドバーのピクセル幅を維持
          const rightPx = (1 - curRatio) * expandedInnerW;
          innerSplit.ratio = Math.max(0.1, Math.min(0.95, 1 - rightPx / collapsedInnerW));
        } else {
          // 折りたたみ→展開: 狭まったコンテンツ幅でも右サイドバーのピクセル幅を維持
          const rightPx = (1 - curRatio) * collapsedInnerW;
          innerSplit.ratio = Math.max(0.1, Math.min(0.95, 1 - rightPx / expandedInnerW));
        }
      }
      // 旧実装が永続化した陳腐な保存値を掃除する
      if (Object.prototype.hasOwnProperty.call(innerSplit, '_savedInnerRatio')) delete innerSplit._savedInnerRatio;
      if (otherChild !== innerSplit && Object.prototype.hasOwnProperty.call(otherChild, '_savedInnerRatio')) delete otherChild._savedInnerRatio;
    }

    if (!options?.skipRender) render();
  }

  function _syncSubpanelToggle(button, open) {
    button.classList.toggle('is-active', open);
    button.title = open ? 'サブパネルを閉じる' : 'サブパネルを表示';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(open));
    button.setAttribute('aria-expanded', String(open));
  }

  function setNodeCollapsed(nodeId, collapsed, options) {
    const info = findNode(_root, nodeId);
    const node = info?.node || null;
    if (!node || (node.type !== 'pane' && node.type !== 'split' && node.type !== 'panelset')) return false;
    const nextCollapsed = !!collapsed;
    if (node.collapsed === nextCollapsed) {
      if (options?.activePaneId && typeof setActivePane === 'function') {
        setActivePane(options.activePaneId, { skipCallback: !!options.skipActivePaneCallback });
      }
      return true;
    }
    if (nextCollapsed) _rememberFixedDockWidth(node);
    node.collapsed = nextCollapsed;
    // 固定レール（フォルダツリー/右サイドバー）をユーザーが明示的に閉じたことを記録する。
    // この記録がある間、ファイルを開く等に伴う付随的な revealPane では開き直さない
    // （ユーザー操作起点の reveal だけがこの記録を解除して開く）。
    if (node.meldexRole === 'left-sidebar' || node.meldexRole === 'right-sidebar') {
      if (nextCollapsed) node._userCollapsed = true;
      else delete node._userCollapsed;
    }
    _adjustSplitForCollapse(node, { skipRender: true });
    if (!nextCollapsed) _applyExpandedFixedDockWidth(node);
    _ensureReadableMainPane();
    let nextActivePane = options?.activePaneId || '';
    if (nextCollapsed) {
      // 閉じるサイドバーの中に操作対象やフォーカスを残さない（全体描画では要素ごと
      // 退避されて外れていたが、その場で閉じると非表示になるだけのため）。表示中のうちに
      // 切り替えておく（隠した後だと、表示部品が写しへ置き換わり開き直しが遅くなる）。
      const dockEl = _layoutEl?.querySelector(`[data-panelset-id="${node.id}"]`);
      const focused = typeof document !== 'undefined' ? document.activeElement : null;
      if (dockEl && focused && dockEl.contains(focused) && typeof focused.blur === 'function') focused.blur();
      const closedPaneIds = new Set((typeof getAllPanes === 'function' ? getAllPanes(node) : []).map(pane => pane.id));
      if (!nextActivePane && closedPaneIds.has(_activePane)) {
        nextActivePane = _collectFixedRailPanes(_root).find(pane => pane.meldexRole === 'main' || pane.id === 'pane-main')?.id || '';
      }
    }
    const previousActivePane = _activePane;
    if (nextActivePane && nextActivePane !== previousActivePane && typeof setActivePane === 'function') {
      // 操作対象が変わる時は通常の切り替え処理（表示状態・詳細パネル・注釈表示の同期）を
      // その場で通す。その場で開閉した時は全体描画の後処理が走らないため。
      setActivePane(nextActivePane, { sync: true, restoreBeforePaintOnly: nextCollapsed });
    }
    const inPlace = _toggleFixedRailInPlace(node, options);
    if (nextActivePane && nextActivePane === previousActivePane && !inPlace && typeof setActivePane === 'function') {
      setActivePane(nextActivePane, { skipCallback: !!options?.skipActivePaneCallback });
    }
    if (!inPlace) render();
    if (!options?.skipSave) saveLayout({ immediate: true });
    return true;
  }

  // パネルのタブ1枚（アイコン・名前・「…」）。メインパネルとサブパネルのタブ行が同じ部品を使う。
  function _createPaneTabElement(tab, opts = {}) {
    const tabEl = document.createElement('div');
    tabEl.className = 'gb-tab' + (opts.active ? ' active' : '');
    tabEl.dataset.tabTitle = tab.label || 'タブ';
    if (opts.e2eId) tabEl.dataset.e2eId = opts.e2eId;
    tabEl.tabIndex = -1;
    tabEl.setAttribute('aria-haspopup', 'menu');
    tabEl.setAttribute('aria-expanded', 'false');

    const iconSpan = document.createElement('span');
    iconSpan.className = 'gb-tab-icon';
    if (typeof lucide === 'function') {
      const fallback = lucide(tab.icon || 'page', 14);
      iconSpan.innerHTML = window.MeldexFileIcons?.tabIcon(tab, 14, fallback) ?? fallback;
    }
    tabEl.appendChild(iconSpan);

    const labelSpan = document.createElement('span');
    labelSpan.className = 'gb-tab-label';
    labelSpan.textContent = tab.label || '';
    tabEl.appendChild(labelSpan);

    if (typeof opts.onMore === 'function') {
      const tabMoreBtn = document.createElement('button');
      tabMoreBtn.type = 'button';
      tabMoreBtn.className = 'gb-tab-more';
      if (opts.moreE2eId) tabMoreBtn.dataset.e2eId = opts.moreE2eId;
      tabMoreBtn.title = tab.label || 'タブ';
      tabMoreBtn.setAttribute('aria-label', `${tab.label || 'タブ'}のタブ操作`);
      tabMoreBtn.setAttribute('aria-haspopup', 'menu');
      tabMoreBtn.setAttribute('aria-expanded', 'false');
      tabMoreBtn.draggable = false;
      tabMoreBtn.innerHTML = lucide('list', 14);
      tabMoreBtn.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
      });
      tabMoreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        opts.onMore(e);
      });
      tabEl.appendChild(tabMoreBtn);
    }
    return tabEl;
  }

  function renderPane(node, depth) {
    const pane = document.createElement('div');
    pane.className = 'gb-pane' + (node.id === _activePane ? ' gb-pane-active' : '') + (node.locked ? ' gb-pane-locked' : '');
    pane.dataset.paneId = node.id;
    pane.dataset.paneLocked = node.locked ? '1' : '0';
    _applyPaneRoleAttributes(pane, node);

    // タブバー
    const tabBar = document.createElement('div');
    tabBar.className = 'gb-pane-tabs';

    // ドラッグハンドル（先頭に配置）
    const dragHandle = document.createElement('span');
    dragHandle.className = 'gb-pane-drag-handle';
    dragHandle.draggable = _showFreeLayoutUi() && !node.locked;
    dragHandle.title = node.locked ? 'ロック中のパネルは移動できません' : 'ドラッグ: パネル移動 / Alt+Shift+ドラッグ: カラム移動';
    dragHandle.innerHTML = lucide('gripVertical', 12);
    const isColumnDragModifier = (event) => !!(event?.altKey && event?.shiftKey);
    let _altHeld = false;
    dragHandle.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      _altHeld = isColumnDragModifier(e);
    });
    dragHandle.addEventListener('mousedown', (e) => { _altHeld = isColumnDragModifier(e); });
    dragHandle.addEventListener('dragstart', (e) => {
      if (!_showFreeLayoutUi()) {
        e.preventDefault();
        return;
      }
      if (node.locked) {
        e.preventDefault();
        return;
      }
      const useColumn = _altHeld || isColumnDragModifier(e);
      _altHeld = false;
      if (useColumn) {
        const columnId = _findColumnAncestorId(node.id);
        if (columnId) {
          e.dataTransfer.setData('application/x-gb-column', JSON.stringify({ nodeId: columnId }));
          e.dataTransfer.effectAllowed = 'move';
          return;
        }
      }
      e.dataTransfer.setData('application/x-gb-pane', JSON.stringify({ paneId: node.id }));
      e.dataTransfer.effectAllowed = 'move';
    });
    // ドロップが受理されなかった場合（ESC キャンセルや無効ゾーン落下）でも
    // 残存しがちなドロップインジケータを確実に消す
    dragHandle.addEventListener('dragend', () => {
      if (typeof GBDocking !== 'undefined' && typeof GBDocking.hideIndicator === 'function') {
        GBDocking.hideIndicator();
      }
    });
    if (_showFreeLayoutUi()) tabBar.appendChild(dragHandle);

    const navCtrls = document.createElement('span');
    navCtrls.className = 'gb-pane-nav-ctrls';
    navCtrls.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
    // サブパネルのタブ行はメインパネルと同じ部品で描く。戻る/進むはサブパネルのタブの履歴を使う。
    const isSubpanelWorkspace = node.meldexRole === 'subpanel-workspace' && typeof window.GBSubPanel?.renderTabStrip === 'function';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'gb-pane-nav-btn gb-pane-nav-back';
    backBtn.dataset.e2eId = `pane-${node.id}-nav-back`;
    backBtn.title = '戻る (Alt+←) / 右クリックで履歴';
    backBtn.innerHTML = lucide('arrowLeft', 18);
    backBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isSubpanelWorkspace) { window.GBSubPanel.navBack?.(); return; }
      if (typeof navBack === 'function') navBack(node.id);
    });
    backBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isSubpanelWorkspace) return;
      if (typeof GBPanelSet?.rightRailNavigationState === 'function' && GBPanelSet.rightRailNavigationState(node.id)) return;
      if (typeof showPaneNavHistoryDropdown === 'function') showPaneNavHistoryDropdown(e, node.id, 'back');
    });
    const forwardBtn = document.createElement('button');
    forwardBtn.type = 'button';
    forwardBtn.className = 'gb-pane-nav-btn gb-pane-nav-forward';
    forwardBtn.dataset.e2eId = `pane-${node.id}-nav-forward`;
    forwardBtn.title = '進む (Alt+→) / 右クリックで履歴';
    forwardBtn.innerHTML = lucide('arrowRight', 18);
    forwardBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isSubpanelWorkspace) { window.GBSubPanel.navForward?.(); return; }
      if (typeof navForward === 'function') navForward(node.id);
    });
    forwardBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isSubpanelWorkspace) return;
      if (typeof GBPanelSet?.rightRailNavigationState === 'function' && GBPanelSet.rightRailNavigationState(node.id)) return;
      if (typeof showPaneNavHistoryDropdown === 'function') showPaneNavHistoryDropdown(e, node.id, 'forward');
    });
    navCtrls.appendChild(backBtn);
    navCtrls.appendChild(forwardBtn);
    tabBar.appendChild(navCtrls);

    // 折り畳み状態の class 適用（ボタン本体は border 上のホバーボタンに移行）
    const hasSplit = !!findParent(_root, node.id);
    if (hasSplit) {
      const isCollapsed = !!node.collapsed;
      const parentSplit = findParent(_root, node.id);
      const splitDir = parentSplit ? parentSplit.node.direction : 'horizontal';
      if (isCollapsed) {
        pane.classList.add('gb-pane-collapsed');
        pane.classList.add('gb-pane-collapsed-' + splitDir);
      }
    }

    // パネル操作: 「…」ボタン1つに集約し、ドロップダウンメニューで表示
    // （以前は ロック/最小化/最大化/閉じる の4ボタンが横並びだった）
    const ctrls = document.createElement('span');
    ctrls.className = 'gb-pane-ctrls';
    const showPaneActionsButton = _shouldShowPaneActionsButton(node);
    const mobileMainTabActions = _isMobileMainTabActionsButton(node);
    if (mobileMainTabActions) ctrls.classList.add('gb-pane-mobile-main-tab-ctrls');
    ctrls.addEventListener('pointerdown', (e) => { e.stopPropagation(); });

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'gb-pane-btn gb-pane-more';
    if (mobileMainTabActions) moreBtn.classList.add('gb-pane-mobile-tab-more');
    moreBtn.dataset.e2eId = `pane-${node.id}-actions`;
    const activeTabTitle = node.tabs?.[node.activeTabIndex]?.label || 'タブ';
    moreBtn.title = mobileMainTabActions ? activeTabTitle : 'パネル操作';
    moreBtn.setAttribute('aria-label', mobileMainTabActions ? `${activeTabTitle}のタブ操作` : moreBtn.title);
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.innerHTML = lucide('list', 12);
    // pointerdown で即反応（span だと click が拾われないケースがあったため button に変更）
    moreBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      _showPaneMoreButtonMenu(e, node);
    });
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
    });
    if (showPaneActionsButton) ctrls.appendChild(moreBtn);
    if (_isMainPaneNode(node) && !window._gbSingleWindow && window.GBIndependentSubpanel) {
      const subpanelButton = document.createElement('button');
      const open = window.GBIndependentSubpanel.isOpen();
      subpanelButton.type = 'button';
      subpanelButton.className = 'gb-pane-btn gb-pane-subpanel-toggle';
      subpanelButton.dataset.e2eId = 'main-tab-subpanel-toggle';
      _syncSubpanelToggle(subpanelButton, open);
      subpanelButton.setAttribute('aria-controls', 'gb-subpanel-root');
      subpanelButton.innerHTML = lucide('panelRight', 16);
      subpanelButton.addEventListener('click', async (e) => {
        e.stopPropagation();
        await window.GBIndependentSubpanel.toggle();
      });
      ctrls.appendChild(subpanelButton);
    }
    if (node.meldexRole === 'subpanel-workspace' && window.GBIndependentSubpanel) {
      const closeSubpanel = document.createElement('button');
      closeSubpanel.type = 'button';
      closeSubpanel.className = 'gb-pane-btn gb-pane-subpanel-close';
      closeSubpanel.dataset.e2eId = 'subpanel-tab-close';
      closeSubpanel.title = 'サブパネルを閉じる';
      closeSubpanel.setAttribute('aria-label', closeSubpanel.title);
      closeSubpanel.setAttribute('aria-controls', 'gb-subpanel-root');
      closeSubpanel.innerHTML = lucide('x', 16);
      closeSubpanel.addEventListener('click', async event => {
        event.stopPropagation();
        await window.GBIndependentSubpanel.close();
      });
      ctrls.appendChild(closeSubpanel);
    }

    // タブ群のスクロールコンテナ: タブが多すぎても右端の ctrls が切れないよう、
    // タブ部分だけを横スクロール可能な中間コンテナに入れる
    const tabsScroll = document.createElement('div');
    tabsScroll.className = 'gb-pane-tabs-scroll';

    // タブ
    // サブパネルは土台タブ（サブパネル本体）を出さず、開いているファイル／フォルダのタブを並べる。
    const subpanelTabStrip = node.meldexRole === 'subpanel-workspace' && typeof window.GBSubPanel?.renderTabStrip === 'function';
    if (subpanelTabStrip) window.GBSubPanel.renderTabStrip(tabsScroll, node);
    if (!subpanelTabStrip && node.tabs && node.tabs.length > 0) {
      node.tabs.forEach((tab, i) => {
        const tabEl = _createPaneTabElement(tab, {
          active: i === node.activeTabIndex,
          e2eId: `pane-${node.id}-tab-${tab.id}`,
          moreE2eId: `pane-${node.id}-tab-${tab.id}-actions`,
          onMore: (_isMainPaneNode(node) || _isClosableChatDockTab(node, tab)) && !node.collapsed ? (e) => _showTabContextMenu(e, node.id, tab) : null,
        });
        tabEl.dataset.tabId = tab.id;
        const canReorderMainTab = _canReorderMainPaneTabs(node);
        const canDragMainFile = _isMainPaneNode(node) && !node.locked && !node.collapsed && !!tab.path;
        tabEl.draggable = _showFreeLayoutUi() || canReorderMainTab || canDragMainFile;

        // 閉じる操作は右クリックメニュー経由に統一（タブ内に × ボタンは置かない）

        tabEl.addEventListener('click', (e) => {
          // 折り畳み中ならクリックで展開 + クリックしたタブをアクティブ化
          if (node.collapsed) {
            node.collapsed = false;
            // クリックしたタブをアクティブに
            const tabIdx = node.tabs.findIndex(t => t.id === tab.id);
            if (tabIdx >= 0) node.activeTabIndex = tabIdx;
            _adjustSplitForCollapse(node);
            saveLayout();
            return;
          }
          GBTabs.activateTab(node.id, tab.id, { preserveActivePane: _isPassivePaneTab(tab, node) });
        });

        // ファイルをドラッグしたまま既存タブにホバーすると、
        // ドロップ先アプリを確認できるように切り替える。ドロップ自体は
        // 切り替え後のノート/ボード/フォルダ等の既存ハンドラに委ねる。
        tabEl.addEventListener('dragover', (e) => {
          if (!(typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(e, 'node'))
              && !Array.from(e.dataTransfer?.types || []).includes('application/x-meldex-node')) return;
          if (node.tabs[node.activeTabIndex]?.id === tab.id) return;
          e.preventDefault();
          if (_meldexNodeHoverTabId === tab.id && _meldexNodeHoverTimer) return;
          if (_meldexNodeHoverTimer) clearTimeout(_meldexNodeHoverTimer);
          _meldexNodeHoverTabId = tab.id;
          _meldexNodeHoverTimer = setTimeout(() => {
            _meldexNodeHoverTimer = null;
            _meldexNodeHoverTabId = '';
            GBTabs.activateTab(node.id, tab.id, { preserveActivePane: _isPassivePaneTab(tab, node) });
          }, 450);
        });
        tabEl.addEventListener('dragleave', (e) => {
          if (tabEl.contains(e.relatedTarget)) return;
          if (_meldexNodeHoverTabId !== tab.id) return;
          if (_meldexNodeHoverTimer) clearTimeout(_meldexNodeHoverTimer);
          _meldexNodeHoverTimer = null;
          _meldexNodeHoverTabId = '';
        });

        // 右クリックメニュー（デスクトップ）＋ 長押しで同メニュー（タッチ）
        tabEl.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          _showTabContextMenu(e, node.id, tab);
        });
        if (typeof addLongPressHandler === 'function') {
          addLongPressHandler(tabEl, (e) => _showTabContextMenu(e, node.id, tab));
        }

        // D&D
        let tabDragMode = '';
        tabEl.addEventListener('dragstart', (e) => {
          if (e.target?.closest?.('.gb-tab-more')) {
            e.preventDefault();
            return;
          }
          if (!_showFreeLayoutUi() && !canReorderMainTab && !canDragMainFile) {
            e.preventDefault();
            return;
          }
          tabDragMode = _showFreeLayoutUi() ? 'free' : 'main-reorder';
          if (tabDragMode === 'main-reorder') {
            if (canReorderMainTab) e.dataTransfer.setData(MAIN_TAB_REORDER_MIME, JSON.stringify({ tabId: tab.id, paneId: node.id }));
            const filePayload = canDragMainFile && typeof MeldexDnD !== 'undefined'
              && MeldexDnD.writeNodePayload(e.dataTransfer, tab, 'main');
            if (!filePayload) e.dataTransfer.effectAllowed = 'move';
            if (typeof setLowOpacityDragImage === 'function') setLowOpacityDragImage(e, tabEl, 0.35);
            tabEl.classList.add('dragging');
            window._gbTabDragSrcPaneId = node.id;
            return;
          }
          e.dataTransfer.setData('application/x-gb-tab', JSON.stringify({ tabId: tab.id, paneId: node.id }));
          e.dataTransfer.effectAllowed = 'move';
          // text/uri-list を併せて入れておくと OS シェル側で「URL の D&D」として
          // 認識され、窓外ドロップ時の赤い禁止カーソルが出にくい。
          // path 無しの tool タブはポップアウト不可のため uri-list もセットしない
          // （空の relative URL から Meldex トップ URL が生成されるのを防ぐ）。
          try {
            if (tab.path && typeof buildSingleTabWindowUrl === 'function') {
              const rel = buildSingleTabWindowUrl({ name: tab.label, path: tab.path, type: tab.type });
              if (rel) {
                const uri = new URL(rel, location.origin).toString();
                e.dataTransfer.setData('text/uri-list', uri);
              }
            }
            e.dataTransfer.setData('text/plain', tab.label || '');
          } catch {}
          // ドロップインジケータが隠れないよう、プレビュー画像を低不透明度 + カーソルから離す
          if (typeof setLowOpacityDragImage === 'function') setLowOpacityDragImage(e, tabEl, 0.35);
          tabEl.classList.add('dragging');
          window._gbTabDragSrcPaneId = node.id;
        });
        tabEl.addEventListener('dragend', (e) => {
          if (_meldexNodeHoverTimer) clearTimeout(_meldexNodeHoverTimer);
          _meldexNodeHoverTimer = null;
          _meldexNodeHoverTabId = '';
          tabEl.classList.remove('dragging');
          window._gbTabDragSrcPaneId = '';
          // 全 tab bar の drop マーカーを念のためクリア (Esc キャンセル等の漏れ対策)
          document.querySelectorAll('.gb-tab.gb-tab-drop-before, .gb-tab.gb-tab-drop-after')
            .forEach(t => t.classList.remove('gb-tab-drop-before', 'gb-tab-drop-after'));
          if (tabDragMode === 'main-reorder') {
            tabDragMode = '';
            return;
          }
          tabDragMode = '';
          // ウィンドウ外にドロップ: 共通ヘルパーで単一窓として開く
          if (typeof isDragDroppedOutsideWindow !== 'function' || !isDragDroppedOutsideWindow(e)) return;
          // path 無しの tool タブは popout できないので、元タブも閉じない
          const opened = (typeof openItemsAsSingleTabWindows === 'function')
            ? openItemsAsSingleTabWindows([{ name: tab.label, path: tab.path, type: tab.type }])
            : 0;
          if (opened > 0) GBTabs.closeTab(node.id, tab.id);
        });

        tabsScroll.appendChild(tabEl);
      });
    }

    // 新規パネル追加ボタン（最後のタブの次に配置。パネルメニューと同じ項目を開く）
    const addTabBtn = document.createElement('button');
    addTabBtn.type = 'button';
    addTabBtn.className = 'gb-pane-btn gb-pane-add-tab';
    addTabBtn.dataset.e2eId = `pane-${node.id}-add-tab`;
    addTabBtn.title = node.locked ? 'ロック中のパネルには追加できません' : '新しいパネルを追加';
    addTabBtn.disabled = !!node.locked;
    addTabBtn.setAttribute('aria-disabled', node.locked ? 'true' : 'false');
    addTabBtn.innerHTML = lucide('plus', 12);
    addTabBtn.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
    addTabBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (node.locked) {
        e.preventDefault();
        if (typeof showStatus === 'function') showStatus('ロック中のパネルには新しいタブを追加できません', true);
        return;
      }
      // ＋ボタンを押したペインをアクティブにしてからメニューを開く
      // → パネルメニュー経由の追加先がこのペインになる
      // サブパネルはメインパネルの操作対象を奪わないよう、追加先だけをメニューへ渡す。
      if (!subpanelTabStrip && typeof setActivePane === 'function') setActivePane(node.id);
      if (typeof showPanelMenu === 'function') showPanelMenu(e, { paneId: node.id });
    });
    if (!_isSidebarPaneNode(node)) tabsScroll.appendChild(addTabBtn);

    tabBar.appendChild(tabsScroll);
    if (ctrls.childElementCount) tabBar.appendChild(ctrls);

    // タブバーの D&D 並び替え（同ペイン内のタブを並び替える）
    // 別ペインからのタブ移動は docking システム側が処理する
    // インジケータは DOM 要素ではなく target タブ自身の box-shadow inset で描く
    // (DOM 挿入だと bar のレイアウトが変動するため)
    // 挿入位置の印は今付けているタブだけを付け替える。同じなら何も書かない（M-027。dragover のたびにタブ行全体を探して外さない）
    const _dropMark = typeof MeldexDnD !== 'undefined' && MeldexDnD.createDropMark ? MeldexDnD.createDropMark() : null;
    const _clearDropMarkers = () => {
      _dropMark?.clear();
      tabBar.querySelectorAll('.gb-tab.gb-tab-drop-before, .gb-tab.gb-tab-drop-after')
        .forEach(t => t.classList.remove('gb-tab-drop-before', 'gb-tab-drop-after'));
    };
    const _setDropMarker = (element, className) => {
      if (_dropMark) { _dropMark.set(element, className); return; }
      _clearDropMarkers();
      if (element && className) element.classList.add(className);
    };
    // タブの矩形はドロップ先に入った時とスクロール・寸法変更の後だけ読む
    const _tabDropPosition = clientX => {
      if (typeof MeldexDnD !== 'undefined' && MeldexDnD.tabDropPosition) {
        return MeldexDnD.tabDropPosition(tabsScroll, clientX);
      }
      const tabs = Array.from(tabsScroll.querySelectorAll(':scope > .gb-tab'));
      const before = tabs.find(el => {
        const r = el.getBoundingClientRect();
        return clientX < r.left + r.width / 2;
      });
      return { before, last: tabs[tabs.length - 1] };
    };
    tabBar.addEventListener('dragover', (e) => {
      if (subpanelTabStrip) return; // サブパネルのタブ列が自前で受け付ける
      const types = (typeof MeldexDnD !== 'undefined' && MeldexDnD.transferTypes?.(e)) || e.dataTransfer.types;
      const isMainReorder = types.includes(MAIN_TAB_REORDER_MIME);
      const isTab = types.includes('application/x-gb-tab');
      const isNode = types.includes('application/x-meldex-node')
        || (typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(e, 'node'));
      if (!isMainReorder && ((!isTab || !_showFreeLayoutUi()) && (!isNode || !_canAcceptNodeDropOnTabBar(node)))) return;
      if (isMainReorder) {
        if (!_canReorderMainPaneTabs(node) || window._gbTabDragSrcPaneId !== node.id) return;
      }
      if (node.locked) {
        if (isTab) {
          const srcPaneId = window._gbTabDragSrcPaneId || '';
          if (srcPaneId && srcPaneId !== node.id) return;
        } else if (isNode) {
          return; // ロックペインにはフォルダツリーからも追加不可
        }
      }
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = isNode && !isMainReorder ? 'copy' : 'move';
      const { before, last } = _tabDropPosition(e.clientX);
      if (isNode && typeof MeldexDnD !== 'undefined') MeldexDnD.flushDropFeedback?.(e);
      // ペイン分割インジケータの更新は矩形の読取後に行う。
      if (typeof GBDocking !== 'undefined') GBDocking.hideIndicator();
      if (before) _setDropMarker(before, 'gb-tab-drop-before');
      else if (last) _setDropMarker(last, 'gb-tab-drop-after');
      else _setDropMarker(null, ''); // 空ペインは drop ハンドラ側で末尾挿入
    });
    tabBar.addEventListener('dragleave', (e) => {
      // 子要素間の dragleave で消さないように、related target が tabBar 内かチェック
      if (tabBar.contains(e.relatedTarget)) return;
      _clearDropMarkers();
    });
    tabBar.addEventListener('drop', async (e) => {
      if (subpanelTabStrip) return; // サブパネルのタブ列が自前で受け付ける
      const mainReorderData = e.dataTransfer.getData(MAIN_TAB_REORDER_MIME);
      const tabData = e.dataTransfer.getData('application/x-gb-tab');
      const hasNode = typeof MeldexDnD !== 'undefined'
        ? MeldexDnD.hasDropKind(e, 'node')
        : !!e.dataTransfer.getData('application/x-meldex-node');
      if (!mainReorderData && ((!tabData || !_showFreeLayoutUi()) && (!hasNode || !_canAcceptNodeDropOnTabBar(node)))) return;
      e.preventDefault();
      e.stopPropagation();
      _clearDropMarkers();
      // 挿入位置を計算 (タブ並び替えの安全性のため ID ベースで計算)
      const tabEls = Array.from(tabsScroll.querySelectorAll(':scope > .gb-tab'));
      let insertBeforeTabId = null;
      for (const el of tabEls) {
        const r = el.getBoundingClientRect();
        if (e.clientX < r.left + r.width / 2) { insertBeforeTabId = el.dataset.tabId; break; }
      }
      const _resolveInsertIndex = () => {
        if (insertBeforeTabId) {
          const i = node.tabs.findIndex(t => t.id === insertBeforeTabId);
          return i < 0 ? node.tabs.length : i;
        }
        return node.tabs.length;
      };
      // === 固定レイアウトのメインパネル内だけで使う並べ替え ===
      if (mainReorderData) {
        let data;
        try { data = JSON.parse(mainReorderData); } catch (err) { return; }
        if (!_canReorderMainPaneTabs(node) || data.paneId !== node.id || !data.tabId) return;
        const insertIndex = _resolveInsertIndex();
        const fromIdx = node.tabs.findIndex(t => t.id === data.tabId);
        if (fromIdx < 0 || insertIndex === fromIdx || insertIndex === fromIdx + 1) return;
        GBTabs.moveTab(node.id, data.tabId, node.id, insertIndex);
        return;
      }
      // === パネルタブの D&D（既存処理） ===
      if (tabData) {
        let data;
        try { data = JSON.parse(tabData); } catch (err) { return; }
        if (!data.tabId || !data.paneId) return;
        if (node.locked && data.paneId !== node.id) {
          if (typeof showStatus === 'function') showStatus('ロック中のパネルには新しいタブを追加できません', true);
          return;
        }
        const insertIndex = _resolveInsertIndex();
        // 同ペイン内: 並び替え。別ペイン: 指定位置に挿入
        if (data.paneId === node.id) {
          const fromIdx = node.tabs.findIndex(t => t.id === data.tabId);
          if (fromIdx < 0) return;
          if (insertIndex === fromIdx || insertIndex === fromIdx + 1) return; // 同位置
        }
        GBTabs.moveTab(data.paneId, data.tabId, node.id, insertIndex);
        return;
      }
      // === フォルダツリーからのファイル D&D（ペインのタブとして開く） ===
      if (node.locked) {
        if (typeof showStatus === 'function') showStatus('ロック中のパネルには新しいタブを追加できません', true);
        return;
      }
      // サブパネルのタブを移す: サブパネル側の保存を確定してタブを閉じてから、このパネルで開く。
      let subpanelTabData = null;
      try { subpanelTabData = JSON.parse(e.dataTransfer.getData(window.GBSubPanel?.TAB_MIME || 'application/x-meldex-subpanel-tab') || 'null'); } catch (err) { subpanelTabData = null; }
      if (subpanelTabData?.id && typeof window.GBSubPanel?.takeTab === 'function') {
        const hotMove = await window.GBSubPanel.moveFolderTabToMain?.(subpanelTabData.id, node.id, _resolveInsertIndex());
        if (hotMove != null) return;
        const moved = await window.GBSubPanel.takeTab(subpanelTabData.id);
        if (!moved?.path) return;
        const insertAt = _resolveInsertIndex();
        const movedTabId = GBTabs.addTab(node.id, moved.label || '', moved.type, moved.path, { ...(moved.state || {}) }, { preferTargetPane: true });
        if (movedTabId) {
          const endIdx = node.tabs.length - 1;
          if (node.tabs[endIdx]?.id === movedTabId && endIdx > insertAt) GBTabs.moveTab(node.id, movedTabId, node.id, insertAt);
          const destination = GBTabs.findPaneIdForTab?.(movedTabId) || node.id;
          if (GBLayout.activePane !== destination || GBTabs.getActiveTab?.(destination)?.id !== movedTabId) {
            GBTabs.activateTab(destination, movedTabId);
          }
        }
        return;
      }
      const resolved = typeof MeldexDnD !== 'undefined' ? await MeldexDnD.resolveDropData(e, 'node') : null;
      let payload = resolved?.payload || null;
      if (!payload) {
        try { payload = JSON.parse(e.dataTransfer.getData('application/x-meldex-node')); } catch (err) { return; }
      }
      const items = Array.isArray(payload?.items) && payload.items.length
        ? payload.items
        : [{ name: payload?.name, path: payload?.path, type: payload?.type }];
      if (items.length !== 1) {
        if (resolved) MeldexDnD.failDrop(resolved);
        if (typeof showStatus === 'function') {
          showStatus('複数選択はタブ列へ一括追加できないため、全件を変更しませんでした', true);
        }
        return;
      }
      let insertIndex = _resolveInsertIndex();
      let openedFromDrop = 0;
      for (const it of items) {
        if (!it || !it.path) continue;
        const normalizedTarget = typeof MeldexDnD !== 'undefined'
          ? await MeldexDnD.normalizeOpenTargetAsync?.(it)
          : null;
        const openType = normalizedTarget?.type || (typeof _normalizeOpenTypeForNav === 'function'
          ? _normalizeOpenTypeForNav(it.type)
          : (it.type === 'database' ? 'pivot' : (it.type === 'scenario' ? 'scriptnote' : (it.type || 'page'))));
        const openLabel = normalizedTarget?.label || it.name || '';
        const openState = normalizedTarget?.state || null;
        // addTab は dedup / ロックフォールバックで「別ペインへ移譲」する場合がある。
        // そのケースを node.tabs.length の差分で検出し、このペインに新規追加された時だけ
        // 挿入位置補正と insertIndex 前進を行う。
        const lenBefore = node.tabs.length;
        const tabId = GBTabs.addTab(node.id, openLabel, openType, normalizedTarget?.path || it.path, openState, { preferTargetPane: true });
        if (!tabId) continue;
        openedFromDrop += 1;
        const addedHere = node.tabs.length > lenBefore
          && node.tabs[node.tabs.length - 1]?.id === tabId;
        if (addedHere) {
          const endIdx = node.tabs.length - 1;
          if (endIdx > insertIndex) {
            GBTabs.moveTab(node.id, tabId, node.id, insertIndex);
          }
          insertIndex += 1;
        }
        if (typeof navOpen === 'function') {
          const entry = normalizedTarget || { type: openType, label: openLabel, path: it.path, state: openState || {} };
          // 予定表を開く selectDatabase の汎用 pivot 履歴で専用タブを上書きしない。
          // 新規タブにだけ、戻る・進むでも予定表を復元できる履歴を残す。
          const calendarFile = entry.type === 'timeline' && entry.calendarFile === true;
          if (calendarFile && addedHere && typeof _forcedNavPush === 'function') {
            _forcedNavPush({ type: entry.type, path: entry.path, label: entry.label, calendarFile }, node.id);
          }
          await navOpen(
            entry,
            { skipAutoAppLayout: true, paneId: node.id, skipNavPush: calendarFile, skipViewPersistence: calendarFile }
