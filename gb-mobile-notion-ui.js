/* Notion-inspired Mobile UI controller for Meldex (v5 - Polished Complete Edition)
 * - Stable Home (snapshot-diffed rendering, accurate file types, clean inline tree)
 * - Full-width Tree & single-tap Back/Home navigation
 * - Clean Folder Gallery (4:3 uniform cards) & 1-col List view with 1-tap open & long-press menu
 * - Sticky-Done Note format bar + '+' Block Insert sheet
 * - Accurate App Menu bottom sheet for every app (Board / Note / Folder / Sheet / Scenario / CSV)
 * 利用者向けの「従来のスマホUIへ一時切替」は撤去した（2026-12-22）。以前の切替で保存された
 * localStorage 'meldex-mobile-notion-ui' = '0' は消さずに読み飛ばし、このUIで起動する。
 * 検査・開発用プレビューだけが ?notion_ui=0 と setEnabled(false)（その画面の間だけ）で外せる。
 */
(function () {
  if (window.__MeldexMobileNotionUiInstalled) return;
  window.__MeldexMobileNotionUiInstalled = true;

  const CREATE_ITEMS = [
    { label: 'クイックメモ', type: 'quick-memo', icon: 'notebookPen' },
    { label: 'メモチャット', type: 'memo-chat', icon: 'messagesSquare' },
    { label: 'ノート', type: 'page', icon: 'fileText' },
    { label: 'フォルダ', type: 'folder', icon: 'folderPlus' },
    { label: 'シナリオ', type: 'scriptnote', icon: 'bookOpen' },
    { label: 'シート', type: 'database', icon: 'tableProperties' },
    { label: 'ボード', type: 'board', icon: 'presentation' },
    { label: 'フォーム', type: 'form-app', icon: 'clipboardList' },
    { label: 'マップ', type: 'map', icon: 'map' },
    { label: 'カレンダー', type: 'calendar', icon: 'calendar' },
  ];
  const FOLDER_LAYOUTS = [
    { id: 'list', label: 'リスト', shortLabel: 'リスト', icon: 'list' },
    { id: 'grid', label: 'ギャラリー', shortLabel: 'ギャラリー', icon: 'layoutGrid' },
    { id: 'waterfall', label: 'ウォーターフォール', shortLabel: '段組', icon: 'columns3' },
    { id: 'hflow', label: '高さ揃え', shortLabel: '高さ揃え', icon: 'layoutMatchHeight' },
    { id: 'vflow', label: '幅揃え', shortLabel: '幅揃え', icon: 'layoutMatchWidth' },
  ];
  const NOTE_BLOCKS = [
    { label: '見出し 1', icon: 'heading1', run: () => _execHeading('H1') },
    { label: '見出し 2', icon: 'heading2', run: () => _execHeading('H2') },
    { label: '見出し 3', icon: 'heading3', run: () => _execHeading('H3') },
    { label: '本文', icon: 'pilcrow', run: () => _execHeading('P') },
    { label: '箇条書き', icon: 'list', run: () => _execRt('insertUnorderedList') },
    { label: '番号リスト', icon: 'listOrdered', run: () => _execRt('insertOrderedList') },
    { label: '引用', icon: 'textQuote', run: () => _execRt('formatBlock', 'BLOCKQUOTE') },
    { label: 'コールアウト', icon: 'lightbulb', run: () => { if (typeof insertCallout === 'function') insertCallout(); } },
    { label: '表を挿入', icon: 'table', run: () => { if (typeof insertNoteTable === 'function') insertNoteTable(); } },
    { label: '水平線', icon: 'minus', run: () => _execRt('insertHorizontalRule') },
  ];

  let _homeOpen = false;
  let _searchOpen = false;
  let _sheetOpen = false;
  let _rightOpen = false;
  let _rightCloseTimer = 0;
  let _rightTab = 'information';
  let _activePanel = 'main';
  let _rightPanelReturnSlot = null;
  let _initialHomeChecked = false;
  let _syncTimer = null;
  let _lastHomeSnapshot = '';

  const LEFT_RAIL_APPS = [
    { type: 'folder', label: 'フォルダ', icon: 'folder' },
    { type: 'page', label: 'ノート', icon: 'fileText' },
    { type: 'scriptnote', label: 'シナリオ', icon: 'bookOpen' },
    { type: 'database', label: 'シート', icon: 'tableProperties' },
    { type: 'board', label: 'ボード', icon: 'presentation' },
    { type: 'form-app', label: 'フォーム', icon: 'clipboardList' },
    { type: 'map', label: 'マップ', icon: 'map' },
    { type: 'calendar', label: 'スケジュール', icon: 'calendar' },
    { type: 'preview', label: 'ビューワー', icon: 'panelTop' },
  ];

  const RIGHT_RAIL_TABS = [
    { id: 'detail', label: 'オプション', icon: 'slidersHorizontal' },
    { sep: true },
    { id: 'calendar', label: 'スケジュール', icon: 'calendar' },
    { id: 'chat', label: 'チャット', icon: 'messagesSquare' },
    { id: 'tags', label: 'タグ', icon: 'tag' },
    { id: 'annotation', label: 'アノテート', icon: 'squarePen' },
    { sep: true },
    { id: 'history', label: '履歴', icon: 'history' },
  ];

  function _execHeading(tag) {
    if (typeof rtHeading === 'function') rtHeading(tag);
    else if (typeof rtCmd === 'function') rtCmd('formatBlock', tag);
  }

  function _execRt(cmd, arg) {
    if (typeof rtCmd === 'function') rtCmd(cmd, arg);
    else document.execCommand?.(cmd, false, arg || null);
  }

  // 検査・開発用。保存はしないので、開き直すとこのUIへ戻る。
  let _disabledForThisPage = false;

  function _isFeatureEnabled() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      if (params.get('notion_ui') === '0') return false;
      if (params.get('notion_ui') === '1') return true;
    } catch {}
    return !_disabledForThisPage;
  }

  function _isAdaptiveLayoutEnabled() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      if (params.get('adaptive_layout') === '0') return false;
      if (params.get('adaptive_layout') === '1') return true;
      if (localStorage.getItem('meldex-mobile-adaptive-layout') === '0') return false;
    } catch {}
    return true;
  }

  function _computeLayoutMode() {
    if (!_isMobileActive() || !_isAdaptiveLayoutEnabled()) return 'portrait';
    const w = Math.max(0, window.innerWidth || document.documentElement?.clientWidth || 0);
    const h = Math.max(0, window.innerHeight || document.documentElement?.clientHeight || 0);
    let hasDualSegments = false;
    try {
      const params = new URLSearchParams(window.location.search || '');
      if (params.get('fold_segments') === '2') hasDualSegments = true;
      else if (window.matchMedia && window.matchMedia('(horizontal-viewport-segments: 2)').matches) hasDualSegments = true;
    } catch {}
    if (hasDualSegments || (w >= 680 && h >= 520)) return 'fold';
    if (w >= 540 && w > h && h <= 519) return 'landscape';
    return 'portrait';
  }

  function _isMobileActive() {
    if (!_isFeatureEnabled()) return false;
    const ds = document.body?.dataset || {};
    if (ds.singleWindow === '1' || window._gbSingleWindow) return false;
    return ds.cloudMobile === '1' || ds.mobileUi === '1' || window.innerWidth <= 1024;
  }

  function _icon(name, size, fallback) {
    if (typeof lucide === 'function') return lucide(name, size || 20);
    return `<span aria-hidden="true">${fallback || '•'}</span>`;
  }

  function _normalizePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function _inferTypeFromPath(path, rawType) {
    const lowPath = String(path || '').toLowerCase();
    const packageType = globalThis.MeldexDocumentPackage?.browseTypeForPath?.(lowPath);
    if (packageType) return packageType;
    if (lowPath.endsWith('.mel-board') || lowPath.endsWith('.board.md')) return 'board';
    if (lowPath.endsWith('.mel-scenario') || lowPath.endsWith('.scriptnote.json')) return 'scriptnote';
    if (lowPath.endsWith('.mel-sheet')) return 'database';
    if (lowPath.endsWith('.mel-map')) return 'map';
    if (lowPath.endsWith('.mel-form')) return 'form';
    if (lowPath.endsWith('.mel-timer') || lowPath.endsWith('.timer.json')) return 'timer';
    if (lowPath.endsWith('.csv')) return 'csv';
    if (lowPath.endsWith('.pdf')) return 'pdf';
    if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(lowPath)) return 'image';
    if (lowPath.endsWith('.md')) return 'page';
    const rt = String(rawType || '').toLowerCase();
    if (rt && rt !== 'file' && rt !== 'unknown') return rt;
    return 'page';
  }

  function _iconForType(type) {
    switch (String(type || '').toLowerCase()) {
      case 'folder': return 'folder';
      case 'page': case 'note': case 'md': return 'fileText';
      case 'database': case 'sheet': return 'tableProperties';
      case 'board': return 'presentation';
      case 'scriptnote': case 'scenario': return 'bookOpen';
      case 'calendar': return 'calendar';
      case 'map': return 'map';
      case 'form': case 'form-app': return 'clipboardList';
      case 'timer': return 'timer';
      case 'csv': return 'table';
      case 'pdf': return 'fileText';
      case 'image': return 'image';
      default: return 'file';
    }
  }

  function _typeLabel(type) {
    switch (String(type || '').toLowerCase()) {
      case 'folder': return 'フォルダ';
      case 'page': case 'note': return 'ノート';
      case 'database': case 'sheet': return 'シート';
      case 'board': return 'ボード';
      case 'scriptnote': case 'scenario': return 'シナリオ';
      case 'calendar': return 'カレンダー';
      case 'map': return 'マップ';
      case 'form': case 'form-app': return 'フォーム';
      case 'timer': return 'タイマー';
      case 'csv': return 'CSV';
      case 'pdf': return 'PDF';
      case 'image': return '画像';
      default: return 'ページ';
    }
  }

  function _isSidebarOpen() {
    const sb = document.getElementById('sidebar');
    return !!(sb && (sb.classList.contains('cloud-mobile-tree-screen-open') || sb.classList.contains('open')));
  }

  function _isFolderViewVisible() {
    const fv = document.getElementById('folder-view');
    return !!(fv && getComputedStyle(fv).display !== 'none');
  }

  function _getActivePaneContext() {
    try {
      const paneId = typeof GBLayout !== 'undefined' ? GBLayout.activePane : null;
      const tab = paneId && typeof GBTabs !== 'undefined' ? GBTabs.getActiveTab?.(paneId) : null;
      const component = tab && typeof getComponentInstance === 'function'
        ? (getComponentInstance(tab.id) || { paneId, tabId: tab.id, state: tab.state || {} })
        : null;
      return { paneId, tab, component };
    } catch {
      return { paneId: null, tab: null, component: null };
    }
  }

  function _getActiveTabDomTitle() {
    const el = document.querySelector('.gb-pane.active .gb-pane-tab.active .gb-pane-tab-title, .gb-pane-tab.active .gb-pane-tab-title, .tab-item.active .tab-label');
    return (el?.textContent || '').trim();
  }

  function _getCurrentDocInfo() {
    const { tab } = _getActivePaneContext();
    const tabType = String(tab?.componentType || tab?.type || '').toLowerCase();
    const tabPath = String(tab?.path || tab?.state?.path || '');
    const tabTitle = String(tab?.label || tab?.title || tab?.state?.label || '').trim() || _getActiveTabDomTitle();

    const activeBoard = document.querySelector('#bd-canvas, .bd-view-tabs-row');
    const boardVisible = !!(activeBoard && activeBoard.offsetParent !== null);
    if (tabType === 'board' || boardVisible) {
      const bdTitleEl = document.querySelector('[id*="bd-title"], .bd-toolbar-title, [data-cloud-mobile-board-title]');
      const domBdTitle = (bdTitleEl?.textContent || '').trim();
      const nameFromPath = tabPath ? tabPath.replace(/\\/g, '/').split('/').pop().replace(/\.mel-board$/i, '').replace(/\.board\.md$/i, '') : '';
      return { title: tabTitle || domBdTitle || nameFromPath || 'ボード', kind: 'board', icon: 'presentation', path: tabPath };
    }
    const activeScript = document.querySelector('.sn2-editor, .scriptnote-editor');
    if (tabType === 'scriptnote' || tabType === 'scenario' || (activeScript && activeScript.offsetParent !== null)) {
      return { title: tabTitle || 'シナリオ', kind: 'scriptnote', icon: 'bookOpen', path: tabPath };
    }
    if (tabType === 'calendar') {
      return { title: tabTitle || 'カレンダー', kind: 'calendar', icon: 'calendar', path: tabPath };
    }
    if (tabType === 'csv') {
      return { title: tabTitle || 'CSV', kind: 'csv', icon: 'table', path: tabPath };
    }
    if (_isFolderViewVisible()) {
      const title = (document.getElementById('folder-title')?.textContent || '').trim() || tabTitle || 'フォルダ';
      return { title, kind: 'folder', icon: 'folder', path: tabPath };
    }
    const pageView = document.getElementById('page-view');
    if (pageView && getComputedStyle(pageView).display !== 'none') {
      const title = (document.getElementById('page-title')?.textContent || '').trim() || tabTitle || '無題のノート';
      return { title, kind: 'page', icon: 'fileText', path: tabPath };
    }
    const dbView = document.getElementById('db-view-container');
    if (dbView && getComputedStyle(dbView).display !== 'none') {
      const title = (document.getElementById('toolbar-category')?.textContent || '').trim() || tabTitle || 'シート';
      return { title, kind: 'database', icon: 'tableProperties', path: tabPath };
    }
    if (tabTitle) {
      const kind = _inferTypeFromPath(tabPath, tabType);
      return { title: tabTitle, kind, icon: _iconForType(kind), path: tabPath };
    }
    const currentTitle = (document.getElementById('current-title')?.textContent || '').trim();
    if (currentTitle) return { title: currentTitle, kind: 'page', icon: 'file', path: tabPath };
    return { title: 'Meldex', kind: 'home', icon: 'home', path: '' };
  }

  function _getOpenTabs() {
    const tabs = Array.from(document.querySelectorAll('.gb-pane-tabs-scroll > .gb-tab[data-tab-id], .gb-pane-tab, .tab-item'));
    return tabs
      .map((el) => {
        const title = (
          el.querySelector('.gb-tab-label, .gb-pane-tab-title, .tab-label')?.textContent
          || el.textContent
          || ''
        ).replace(/×$/, '').trim();
        return { el, title, active: el.classList.contains('active') };
      })
      .filter((t) => t.title);
  }

  function _collectDomItems(containerId, selector, fallbackKind) {
    const container = document.getElementById(containerId);
    if (!container) return [];
    const rows = Array.from(container.querySelectorAll(selector));
    const seenPath = new Set();
    const seenTitle = new Set();
    const out = [];
    for (const row of rows) {
      const labelEl = row.querySelector('.tree-label, .tree-name, .sidebar-item-label, .fav-label, span:last-of-type') || row;
      const title = (labelEl.textContent || '').trim();
      if (!title) continue;
      const node = row.closest?.('.tree-node');
      const data = node?._nodeData || row._nodeData || {};
      const path = String(data.path || row.dataset?.path || '');
      const normPath = _normalizePath(path);
      const normTitle = title.toLowerCase();
      if (normPath && seenPath.has(normPath)) continue;
      if (!normPath && seenTitle.has(normTitle)) continue;
      if (normPath) seenPath.add(normPath);
      seenTitle.add(normTitle);
      const rawType = data.type || row.dataset?.type || (data._isRoot ? 'folder' : fallbackKind);
      const type = _inferTypeFromPath(path, rawType);
      out.push({ title, path, type, el: row, data });
    }
    return out;
  }

  function _collectTreeHierarchy() {
    const containers = [
      document.getElementById('body-workspaces'),
      document.getElementById('outliner-tree'),
      document.getElementById('body-home'),
    ].filter(Boolean);
    const results = [];
    const seen = new Set();
    const walk = (parentEl, depth) => {
      const children = Array.from(parentEl.children || []).filter((el) => el.classList?.contains('tree-node'));
      for (const node of children) {
        const row = node.querySelector(':scope > .tree-node-row');
        if (!row) continue;
        const labelEl = row.querySelector('.tree-label, .tree-name, span:last-of-type') || row;
        const title = (labelEl.textContent || '').trim();
        if (!title) continue;
        const data = node._nodeData || row._nodeData || {};
        const path = String(data.path || '');
        const key = (_normalizePath(path) || title.toLowerCase()) + '::' + depth;
        if (seen.has(key)) continue;
        seen.add(key);
        const type = data._isRoot ? 'folder' : _inferTypeFromPath(path, data.type);
        const toggleEl = row.querySelector('.tree-toggle');
        const expanded = toggleEl?.dataset?.expanded === 'true' || toggleEl?.classList?.contains('expanded');
        const childrenBox = node.querySelector(':scope > .tree-children');
        // Strict container check: leaf files never get expand chevron or '+' add button
        const isContainer = !!(data._isRoot || type === 'folder' || type === 'database');
        results.push({
          title,
          path,
          type,
          depth,
          el: row,
          toggleEl,
          expanded: !!expanded,
          isContainer,
          data,
        });
        if (isContainer && expanded && childrenBox) {
          walk(childrenBox, Math.min(depth + 1, 5));
        }
      }
    };
    containers.forEach((c) => walk(c, 0));
    return results;
  }

  function _activateItem(item) {
    closeHome();
    closeSearch();
    closeSheet();
    if (window.MeldexCloudMobile?.closeSidebar) {
      window.MeldexCloudMobile.closeSidebar({ reason: 'notion-open-item' });
    }
    if (item?.el && item.el.isConnected) {
      item.el.click();
      setTimeout(_syncAll, 140);
      return;
    }
    if (item?.path && typeof openFile === 'function') {
      openFile(item.path);
      setTimeout(_syncAll, 140);
    }
  }

  function _navigateBack() {
    if (_rightOpen) {
      _dismissRightDrawer();
      return;
    }
    if (_homeOpen) return;
    // Try pane/tab navigation back first (Notion-like history back)
    const { paneId } = _getActivePaneContext();
    const backBtn = document.querySelector('.gb-pane.gb-pane-active .gb-pane-nav-back:not([disabled])');
    if (backBtn) {
      backBtn.click();
      setTimeout(_syncAll, 140);
      return;
    }
    if (paneId && typeof GBTabs !== 'undefined' && typeof GBTabs.canGoBack === 'function' && GBTabs.canGoBack(paneId)) {
      GBTabs.goBack?.(paneId);
      setTimeout(_syncAll, 140);
      return;
    }
    if (_isFolderViewVisible()) {
      const upBtn = document.getElementById('folder-toolbar-up');
      if (upBtn && !upBtn.disabled && getComputedStyle(upBtn).display !== 'none') {
        upBtn.click();
        setTimeout(_syncAll, 140);
        return;
      }
      openHome();
      return;
    }
    openHome();
  }

  function _navigateForward() {
    if (_rightOpen || _homeOpen) return;
    const { paneId } = _getActivePaneContext();
    const fwdBtn = document.querySelector('.gb-pane.gb-pane-active .gb-pane-nav-forward:not([disabled])');
    if (fwdBtn) {
      fwdBtn.click();
      setTimeout(_syncAll, 140);
      return;
    }
    if (paneId && typeof GBTabs !== 'undefined' && typeof GBTabs.canGoForward === 'function' && GBTabs.canGoForward(paneId)) {
      GBTabs.goForward?.(paneId);
      setTimeout(_syncAll, 140);
    }
  }

  /* ==============================
     Left Rail & Right Sidebar + Right Rail (100% synced from Desktop Dock Bars)
     ============================== */
  const _rightContentReturnSlots = new Map();
  let _dockedRightPopup = null;

  function _cloneButtonIconHtml(srcBtn) {
    const svg = srcBtn.querySelector('svg');
    if (svg) return svg.outerHTML;
    const ico = srcBtn.querySelector('.ico, .left-chrome-avatar, img, span');
    if (ico) return ico.outerHTML;
    return _icon('circle', 16, '•');
  }

  function _renderLeftRail() {
    const rail = document.getElementById('mn-left-rail');
    if (!rail) return;
    const topGroup = rail.querySelector('.mn-rail-group.top');
    const bottomGroup = rail.querySelector('.mn-rail-group.bottom');
    if (!topGroup || !bottomGroup) return;

    // 1. Top group: mirror EVERY .gb-dock-icon from desktop .gb-dock-bar-left
    topGroup.replaceChildren();
    const dockBar = document.querySelector('.gb-dock-bar-left');
    const dockBtns = dockBar
      ? Array.from(dockBar.querySelectorAll('.gb-dock-icon:not(.gb-dock-rail-toggle)'))
      : [];
    if (dockBtns.length) {
      dockBtns.forEach((src) => {
        if (src.classList.contains('gb-dock-rail-separator')) {
          const sep = document.createElement('div');
          sep.className = 'mn-rail-sep';
          topGroup.appendChild(sep);
          return;
        }
        const label = src.getAttribute('aria-label') || src.getAttribute('title') || src.dataset?.gbTooltip || 'パネル';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mn-rail-btn' + (src.classList.contains('active') || src.getAttribute('aria-pressed') === 'true' ? ' active' : '');
        btn.dataset.e2eId = `mn-left-rail-${src.dataset?.e2eId || src.id || label}`;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.innerHTML = _cloneButtonIconHtml(src);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const isOutliner = /フォルダ|ツリー|outliner/i.test(label) && !src.classList.contains('gb-dock-rail-app');
          if (!isOutliner) {
            window.MeldexCloudMobile?.closeSidebar?.({ reason: 'left-rail-dock-open' });
          }
          src.click();
          setTimeout(() => { _renderLeftRail(); _syncAll(); }, 120);
        });
        topGroup.appendChild(btn);
        if (src.classList.contains('gb-rail-separator-after')) {
          const sep = document.createElement('div');
          sep.className = 'mn-rail-sep';
          topGroup.appendChild(sep);
        }
      });
    } else {
      const treeBtn = document.createElement('button');
      treeBtn.type = 'button';
      treeBtn.className = 'mn-rail-btn active';
      treeBtn.dataset.e2eId = 'mn-left-rail-tree';
      treeBtn.title = 'フォルダツリー';
      treeBtn.setAttribute('aria-label', 'フォルダツリー');
      treeBtn.innerHTML = _icon('folderTree', 18, '☰');
      treeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-left-rail-tree' });
        else {
          closeRightDrawer();
          window.MeldexCloudMobile?.openSidebar?.(true);
        }
        setTimeout(_syncAll, 80);
      });
      topGroup.appendChild(treeBtn);

      const sep = document.createElement('div');
      sep.className = 'mn-rail-sep';
      topGroup.appendChild(sep);

      LEFT_RAIL_APPS.forEach((app) => {
        if (app.type === 'map' && typeof MeldexMapDocument !== 'undefined' && !MeldexMapDocument.isAvailable?.()) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mn-rail-btn';
        btn.dataset.e2eId = `mn-left-rail-app-${app.type}`;
        btn.title = `${app.label}を開く`;
        btn.setAttribute('aria-label', `${app.label}を開く`);
        btn.innerHTML = _icon(app.icon, 18, '•');
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          window.MeldexCloudMobile?.closeSidebar?.({ reason: 'left-rail-app' });
          const nativeBtn = document.querySelector(`[data-e2e-id="fixed-left-rail-app-${app.type}"]`);
          if (nativeBtn) {
            nativeBtn.click();
          } else if (typeof openAppInMainPane === 'function') {
            openAppInMainPane(app.type);
          } else if (typeof GBTabs !== 'undefined' && typeof GBLayout !== 'undefined') {
            const paneId = window.GBPaneDefaultLayout?.resolveMainPaneId?.({ contentOnly: true }) || GBLayout.activePane;
            if (paneId) GBTabs.openOrActivateTab?.(paneId, app.label, app.type, '');
          }
          setTimeout(_syncAll, 120);
        });
        topGroup.appendChild(btn);
      });
    }

    // 2. Bottom group: mirror EVERY button from desktop #left-chrome-floating
    bottomGroup.replaceChildren();
    const floatingBtns = Array.from(document.querySelectorAll('#left-chrome-floating button'));
    floatingBtns.forEach((src, idx) => {
      const label = src.getAttribute('aria-label') || src.getAttribute('title') || '操作';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mn-rail-btn';
      btn.dataset.e2eId = `mn-left-rail-bottom-${src.id || idx}`;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.innerHTML = _cloneButtonIconHtml(src);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.MeldexCloudMobile?.closeSidebar?.({ reason: 'left-rail-action' });
        src.click();
      });
      bottomGroup.appendChild(btn);
    });
  }

  function _dockElementIntoHost(el, host) {
    if (!el || !host) return;
    const key = el.id || ('el-' + Math.random().toString(36).slice(2));
    if (!el.id) el.id = key;
    if (!_rightContentReturnSlots.has(key)) {
      _rightContentReturnSlots.set(key, {
        parent: el.parentNode,
        nextSibling: el.nextSibling,
        cssText: el.style.cssText,
      });
    }
    if (el.parentNode !== host) host.appendChild(el);
    el.classList.add('active');
    el.style.setProperty('display', 'flex', 'important');
    el.style.setProperty('flex-direction', 'column', 'important');
    el.style.setProperty('position', 'static', 'important');
    el.style.setProperty('flex', '1 1 auto', 'important');
    el.style.setProperty('min-height', '0', 'important');
    el.style.setProperty('width', '100%', 'important');
    el.style.setProperty('max-width', '100%', 'important');
    el.style.setProperty('height', '100%', 'important');
    el.style.setProperty('max-height', '100%', 'important');
    el.style.setProperty('box-shadow', 'none', 'important');
    el.style.setProperty('border', 'none', 'important');
    el.style.setProperty('overflow-y', 'auto', 'important');
  }

  function _restoreRightContents() {
    _rightContentReturnSlots.forEach((slot, id) => {
      const el = document.getElementById(id);
      if (!el || !slot?.parent?.isConnected) return;
      el.style.cssText = slot.cssText || '';
      if (slot.nextSibling && slot.nextSibling.parentNode === slot.parent) {
        slot.parent.insertBefore(el, slot.nextSibling);
      } else {
        slot.parent.appendChild(el);
      }
    });
    _rightContentReturnSlots.clear();
    _dockedRightPopup = null;
  }

  function _captureActiveRightPopupIntoDrawer(label) {
    const host = document.getElementById('mn-right-drawer-host');
    if (!host || !_rightOpen) return;
    // Dedicated chat handling first: always dock #rp-chat directly into drawer host and hide right rail
    if (_rightTab === 'chat') {
      const rpChat = document.getElementById('rp-chat');
      const drawer = document.getElementById('mn-right-drawer');
      if (drawer) drawer.dataset.mnTab = 'chat';
      if (rpChat) {
        Array.from(host.children).forEach((c) => {
          if (c !== rpChat) c.style.setProperty('display', 'none', 'important');
        });
        _dockElementIntoHost(rpChat, host);
        rpChat.classList.add('active');
        rpChat.style.setProperty('display', 'flex', 'important');
        rpChat.style.setProperty('flex-direction', 'column', 'important');
        rpChat.style.setProperty('flex', '1 1 auto', 'important');
        rpChat.style.setProperty('min-height', '0', 'important');
        const titleEl = document.getElementById('mn-right-drawer-title');
        if (titleEl) titleEl.textContent = label || 'チャット';
        setTimeout(_syncScrollableToolbars, 80);
        return;
      }
    }
    const drawerEl = document.getElementById('mn-right-drawer');
    if (drawerEl) drawerEl.dataset.mnTab = _rightTab || '';
    // Desktop dock bar opens a .gb-dock-popup; dock it seamlessly inside our drawer host
    const popups = Array.from(document.querySelectorAll('.gb-dock-popup'));
    const popup = popups[popups.length - 1] || null;
    if (popup) {
      Array.from(host.children).forEach((c) => {
        if (c !== popup) c.style.setProperty('display', 'none', 'important');
      });
      _dockElementIntoHost(popup, host);
      // Hide popup's redundant header close bar since drawer already has header + close
      const ph = popup.querySelector('.gb-dock-popup-header');
      if (ph) ph.style.setProperty('display', 'none', 'important');
      _dockedRightPopup = popup;
      const titleEl = document.getElementById('mn-right-drawer-title');
      if (titleEl && label) titleEl.textContent = label;
      return;
    }
    // Fallback: if a #rp-* panel became active, dock it directly
    const activeRp = document.querySelector('#right-panel .rp-content.active') || document.getElementById(`rp-${_rightTab}`);
    if (activeRp) {
      Array.from(host.children).forEach((c) => {
        if (c !== activeRp) c.style.setProperty('display', 'none', 'important');
      });
      _dockElementIntoHost(activeRp, host);
    }
  }

  function _renderRightRail() {
    const rail = document.getElementById('mn-right-rail');
    if (!rail) return;
    rail.replaceChildren();
    const topGroup = document.createElement('div');
    topGroup.className = 'mn-rail-group top';
    const bottomGroup = document.createElement('div');
    bottomGroup.className = 'mn-rail-group bottom';
    rail.appendChild(topGroup);
    rail.appendChild(bottomGroup);

    const isBottomType = (type, el) => {
      if (window.GBRailContract?.isBottom?.(type)) return true;
      if (el?.classList?.contains('gb-dock-rail-quick-memo') || el?.classList?.contains('gb-dock-rail-chat') || el?.classList?.contains('gb-dock-rail-annotate')) return true;
      return ['subpanel', 'chat', 'annotate-tool', 'quick-memo'].includes(String(type || ''));
    };

    const insertCreateAndSubpanelBeforeQuickMemo = () => {
      const quickMemoEl = bottomGroup.querySelector('[data-mn-right-tab="quick-memo"]');

      const createBtn = document.createElement('button');
      createBtn.type = 'button';
      createBtn.className = 'mn-rail-btn';
      createBtn.dataset.e2eId = 'mn-right-rail-create';
      createBtn.dataset.mnRightTab = 'create';
      createBtn.title = '新規作成';
      createBtn.setAttribute('aria-label', '新規作成');
      createBtn.innerHTML = _icon('plus', 18, '+');
      createBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openCreateSheet();
      });

      const subpanelBtn = document.createElement('button');
      subpanelBtn.type = 'button';
      subpanelBtn.className = 'mn-rail-btn' + (_activePanel === 'subpanel' ? ' active' : '');
      subpanelBtn.dataset.e2eId = 'mn-right-rail-subpanel';
      subpanelBtn.dataset.mnRightTab = 'subpanel';
      subpanelBtn.title = 'サブパネル';
      subpanelBtn.setAttribute('aria-label', 'サブパネル');
      subpanelBtn.innerHTML = _icon('columns2', 18, '◫');
      subpanelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeRightDrawer();
        if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-rail-subpanel' });
        _setActivePanel(_activePanel === 'main' ? 'subpanel' : 'main');
      });

      if (quickMemoEl && quickMemoEl.parentNode === bottomGroup) {
        bottomGroup.insertBefore(createBtn, quickMemoEl);
        bottomGroup.insertBefore(subpanelBtn, quickMemoEl);
      } else {
        bottomGroup.appendChild(createBtn);
        bottomGroup.appendChild(subpanelBtn);
      }
    };

    // Mirror EVERY .gb-dock-icon from desktop .gb-dock-bar-right (all 12 desktop icons)
    const dockBar = document.querySelector('.gb-dock-bar-right');
    const dockBtns = dockBar
      ? Array.from(dockBar.querySelectorAll('.gb-dock-icon:not(.gb-dock-rail-toggle)'))
      : [];
    if (dockBtns.length) {
      dockBtns.forEach((src, idx) => {
        const label = src.getAttribute('aria-label') || src.getAttribute('title') || src.dataset?.gbTooltip || `パネル ${idx + 1}`;
        const tabType = src.dataset?.tabType
          || (src.classList.contains('gb-dock-rail-annotate') ? 'annotate-tool'
            : src.classList.contains('gb-dock-rail-quick-memo') ? 'quick-memo'
              : src.classList.contains('gb-dock-rail-subpanel') ? 'subpanel' : '');
        // Subpanel is explicitly placed right above Quick Memo alongside Create (+)
        if (tabType === 'subpanel') return;
        const targetGroup = isBottomType(tabType, src) ? bottomGroup : topGroup;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mn-rail-btn' + (tabType && tabType === _rightTab ? ' active' : '');
        btn.dataset.e2eId = `mn-right-rail-${tabType || idx}`;
        btn.dataset.mnRightIdx = String(idx);
        if (tabType) btn.dataset.mnRightTab = tabType;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.innerHTML = _cloneButtonIconHtml(src);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const isLandscape = document.body?.dataset?.mnLayout === 'landscape';
          if (src.classList.contains('gb-dock-rail-quick-memo')) {
            closeRightDrawer();
            _openQuickMemoMobile();
            return;
          }
          if (src.classList.contains('gb-dock-rail-annotate')) {
            closeRightDrawer();
            src.click();
            setTimeout(_syncAll, 80);
            return;
          }
          if (tabType === 'auto') {
            // オートは右ドロワーの中身を持たず、単独アプリを起動するだけ。
            closeRightDrawer();
            src.click();
            return;
          }
          if (isLandscape && _rightOpen && tabType && _rightTab === tabType) {
            _dismissRightDrawer();
            return;
          }
          if (tabType) _rightTab = tabType;
          if (!_rightOpen) {
            openRightDrawer(_rightTab);
            return;
          }
          rail.querySelectorAll('.mn-rail-btn').forEach((b) => b.classList.toggle('active', b === btn));
          const titleEl = document.getElementById('mn-right-drawer-title');
          if (titleEl) titleEl.textContent = label;
          _restoreRightContents();
          src.click();
          setTimeout(() => {
            _captureActiveRightPopupIntoDrawer(label);
            rail.querySelectorAll('.mn-rail-btn').forEach((b) => b.classList.toggle('active', b === btn));
            _syncAll();
          }, 50);
        });
        targetGroup.appendChild(btn);
        if (src.classList.contains('gb-rail-separator-after') && targetGroup === topGroup) {
          const sep = document.createElement('div');
          sep.className = 'mn-rail-sep';
          targetGroup.appendChild(sep);
        }
      });
      insertCreateAndSubpanelBeforeQuickMemo();
      return;
    }
    // Fallback using single source of truth window.GBRailContract
    const defs = window.GBRailContract?.definitions?.() || RIGHT_RAIL_TABS.filter((t) => !t.sep).map((t) => ({ type: t.id, label: t.label, icon: t.icon }));
    const quickMemo = window.GBRailContract?.quickMemo;
    const allDefs = quickMemo ? [...defs, quickMemo] : defs;
    allDefs.forEach((def) => {
      if (def.type === 'subpanel') return;
      // 右ドックが未生成のときも、起動できない単独オートは表示しない。
      if (def.type === 'auto' && !window.MeldexAutoLauncher?.available()) return;
      const targetGroup = isBottomType(def.type, null) ? bottomGroup : topGroup;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mn-rail-btn' + (def.type === _rightTab ? ' active' : '');
      btn.dataset.e2eId = `mn-right-rail-${def.type}`;
      btn.dataset.mnRightTab = def.type;
      btn.title = def.label;
      btn.setAttribute('aria-label', def.label);
      btn.innerHTML = _icon(def.icon, 18, '•');
      btn.addEventListener('click', () => {
        const isLandscape = document.body?.dataset?.mnLayout === 'landscape';
        if (def.type === 'auto') {
          closeRightDrawer();
          window.MeldexAutoLauncher.open();
          return;
        }
        if (def.type === 'quick-memo') {
          closeRightDrawer();
          _openQuickMemoMobile();
          return;
        }
        if (def.type === 'annotate-tool' && typeof toggleAnnotationToolbar === 'function') {
          closeRightDrawer();
          toggleAnnotationToolbar();
          setTimeout(_syncAll, 80);
          return;
        }
        if (isLandscape && _rightOpen && _rightTab === def.type) {
          _dismissRightDrawer();
          return;
        }
        _rightTab = def.type;
        if (!_rightOpen) {
          openRightDrawer(_rightTab);
          return;
        }
        rail.querySelectorAll('.mn-rail-btn').forEach((b) => b.classList.toggle('active', b === btn));
        _activateRightTab(def.type);
      });
      targetGroup.appendChild(btn);
      if (def.separatorAfter && targetGroup === topGroup) {
        const sep = document.createElement('div');
        sep.className = 'mn-rail-sep';
        targetGroup.appendChild(sep);
      }
    });
    insertCreateAndSubpanelBeforeQuickMemo();
  }

  function _activateRightTab(tabId) {
    _rightTab = tabId || _rightTab || 'detail';
    const rail = document.getElementById('mn-right-rail');
    const targetBtn = rail?.querySelector(`.mn-rail-btn[data-mn-right-tab="${_rightTab}"]`) || rail?.querySelector('.mn-rail-btn');
    if (targetBtn && targetBtn.dataset.mnRightIdx != null) {
      targetBtn.click();
      return;
    }
    if (typeof switchRightTab === 'function') {
      try { switchRightTab(_rightTab); } catch {}
    }
    const def = window.GBRailContract?.definition?.(_rightTab);
    const label = def?.label || RIGHT_RAIL_TABS.find((t) => t.id === _rightTab)?.label || '右サイドバー';
    const titleEl = document.getElementById('mn-right-drawer-title');
    if (titleEl) titleEl.textContent = label;
    rail?.querySelectorAll('.mn-rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.mnRightTab === _rightTab));
    _captureActiveRightPopupIntoDrawer(label);
  }

  function openRightDrawer(tabId) {
    if (!_isMobileActive()) return;
    _finishRightClose();
    closeSearch();
    closeSheet();
    window.MeldexCloudMobile?.closeSidebar?.({ reason: 'notion-right-drawer' });
    const drawer = document.getElementById('mn-right-drawer');
    if (!drawer) return;
    const effectiveTab = tabId || (_rightTab === 'chat' ? 'information' : _rightTab) || 'information';
    _rightTab = effectiveTab;
    drawer.dataset.mnTab = effectiveTab;
    _rightOpen = true;
    drawer.classList.add('open');
    _renderRightRail();
    _activateRightTab(tabId || _rightTab);
    _syncAll();
    // 閉じている間に保留された「対象」欄の更新を、開いた時に流す。
    if (typeof _syncLegacyRightPanelTargetHeaders === 'function') _syncLegacyRightPanelTargetHeaders();
    window.MeldexTagManagement?.flushDeferredTargetSync?.();
    window._flushDeferredFileInfoPanel?.();
    document.dispatchEvent(new CustomEvent('meldex:right-rail-revealed'));
  }

  // keepContents: the user only dismissed the drawer, so leave its contents in place until it has slid out.
  // Callers that go on to open something else tear down immediately, because they reuse the same desktop panels.
  function closeRightDrawer(options) {
    if (!_rightOpen) {
      if (!options?.keepContents) _finishRightClose();
      return;
    }
    _rightOpen = false;
    document.getElementById('mn-right-drawer')?.classList.remove('open');
    _rightCloseTimer = setTimeout(_finishRightClose, 240);
    if (!options?.keepContents) _finishRightClose();
    _syncAll();
  }

  function _dismissRightDrawer() {
    closeRightDrawer({ keepContents: true });
  }

  function _finishRightClose() {
    if (!_rightCloseTimer) return;
    clearTimeout(_rightCloseTimer);
    _rightCloseTimer = 0;
    _restoreRightContents();
    if (window.GBChatSidebar?.isOpen?.()) {
      try { window.GBChatSidebar.close(); } catch {}
    }
    // Dismiss any open desktop dock popup cleanly
    document.querySelectorAll('.gb-dock-popup-close').forEach((btn) => btn.click());
  }

  /* ==============================
     DOM Creation
     ============================== */
  function _ensureElements() {
    if (!document.body) return;

    if (!document.getElementById('mn-top-header')) {
      const header = document.createElement('header');
      header.id = 'mn-top-header';
      header.setAttribute('aria-label', 'モバイルヘッダー');
      header.innerHTML = [
        '<button type="button" class="mn-header-left-btn" data-e2e-id="mn-header-main-menu" data-mn-action="main-menu" aria-label="メインメニュー">',
        `  <span class="mn-header-left-icon">${_icon('menu', 19, '≡')}</span>`,
        '  <span class="mn-header-left-label"></span>',
        '</button>',
        '<button type="button" class="mn-header-title-btn" data-e2e-id="mn-header-tabs" data-mn-action="tabs" aria-label="現在のページ">',
        `  <span class="mn-header-title-icon">${_icon('home', 16, '')}</span>`,
        '  <span class="mn-header-title-text">Meldex</span>',
        '  <span class="mn-header-tab-pill" hidden>0</span>',
        '</button>',
        '<div class="mn-header-actions">',
        `  <button type="button" class="mn-icon-btn" data-e2e-id="mn-header-more" data-mn-action="more" aria-label="その他メニュー">${_icon('menu', 20, '操作')}</button>`,
        '</div>',
      ].join('');
      header.addEventListener('click', _onHeaderClick);
      document.body.appendChild(header);
    }

    // Left Rail (attached to Folder Tree, 100% synced from desktop left dock + #left-chrome-floating)
    if (!document.getElementById('mn-left-rail')) {
      const rail = document.createElement('aside');
      rail.id = 'mn-left-rail';
      rail.setAttribute('aria-label', '左レール');
      rail.innerHTML = '<div class="mn-rail-group top"></div><div class="mn-rail-group bottom"></div>';
      document.body.appendChild(rail);
    }

    // Right Sidebar Drawer + Right Rail (100% synced from desktop right dock)
    if (!document.getElementById('mn-right-drawer')) {
      const drawer = document.createElement('aside');
      drawer.id = 'mn-right-drawer';
      drawer.setAttribute('aria-label', '右サイドバー');
      drawer.innerHTML = [
        '<div class="mn-right-drawer-main">',
        '  <div class="mn-right-drawer-header">',
        '    <span class="mn-right-drawer-title" id="mn-right-drawer-title">右サイドバー</span>',
        `    <button type="button" class="mn-icon-btn" id="mn-right-drawer-close" aria-label="右サイドバーを閉じる">${_icon('x', 19, '×')}</button>`,
        '  </div>',
        '  <div class="mn-right-drawer-host" id="mn-right-drawer-host"></div>',
        '</div>',
        '<div id="mn-right-rail" aria-label="右レール"></div>',
      ].join('');
      drawer.querySelector('#mn-right-drawer-close').addEventListener('click', _dismissRightDrawer);
      document.body.appendChild(drawer);
      window.MeldexCloudMobile?.watchDrawerTouch?.(drawer);
    }

    // Dedicated full-width Subpanel stage (pushes Main Panel out to left when active)
    if (!document.getElementById('mn-subpanel-stage')) {
      const stage = document.createElement('section');
      stage.id = 'mn-subpanel-stage';
      stage.setAttribute('aria-label', 'サブパネル');
      document.body.appendChild(stage);
    }

    if (!document.getElementById('mn-land-kb-editor')) {
      const kbEd = document.createElement('section');
      kbEd.id = 'mn-land-kb-editor';
      kbEd.setAttribute('aria-label', '横向きテキスト入力');
      kbEd.dataset.e2eId = 'mn-land-kb-editor';
      kbEd.innerHTML = [
        '<div class="mn-land-kb-header">',
        '  <span class="mn-land-kb-title">テキスト入力</span>',
        '  <button type="button" class="mn-land-kb-done" data-e2e-id="mn-land-kb-done">完了</button>',
        '</div>',
        '<textarea id="mn-land-kb-textarea" class="mn-land-kb-textarea" data-e2e-id="mn-land-kb-textarea" placeholder="ここに入力すると左パネルへ即時反映されます..."></textarea>',
      ].join('');
      const ta = kbEd.querySelector('#mn-land-kb-textarea');
      ta.addEventListener('input', () => _applyLandKbEditorInput(ta.value));
      kbEd.querySelector('.mn-land-kb-done').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ta.blur();
        if (_landKbTarget && typeof _landKbTarget.blur === 'function') _landKbTarget.blur();
        delete document.body.dataset.mnLandKbSplit;
        kbEd.classList.remove('open');
      });
      document.body.appendChild(kbEd);
    }

    if (!document.getElementById('mn-bottom-nav')) {
      const nav = document.createElement('nav');
      nav.id = 'mn-bottom-nav';
      nav.dataset.meldexOperationAvoid = '';
      nav.setAttribute('aria-label', 'モバイルナビゲーション');
      const items = [
        { id: 'tree', label: 'ツリー', icon: 'folderTree', fallback: '☰' },
        { id: 'panel', label: 'パネル', icon: 'columns2', fallback: '◫' },
        { id: 'create', label: '新規作成', icon: 'plus', fallback: '+' },
        { id: 'sidebar', label: 'サイドバー', icon: 'panelRight', fallback: '◨' },
        { id: 'chat', label: 'チャット', icon: 'messagesSquare', fallback: '💬' },
        { id: 'annotate', label: 'アノテート', icon: 'pencil', fallback: '✎' },
      ];
      nav.innerHTML = [
        '<button type="button" class="mn-nav-item mn-land-only-btn" data-e2e-id="mn-land-app-menu" data-mn-land-action="main-menu" aria-label="アプリメニュー">',
        '  <span class="mn-nav-icon mn-land-app-icon"></span>',
        '  <span class="mn-nav-label">メニュー</span>',
        '</button>',
        ...items.map((item) => [
          `<button type="button" class="mn-nav-item" data-e2e-id="mn-nav-${item.id}" data-mn-nav="${item.id}" aria-label="${item.label}">`,
          `  <span class="mn-nav-icon">${_icon(item.icon, 20, item.fallback)}</span>`,
          `  <span class="mn-nav-label">${item.label}</span>`,
          '</button>',
        ].join('')),
        '<button type="button" class="mn-nav-item mn-land-only-btn" data-e2e-id="mn-land-more" data-mn-land-action="more" aria-label="その他メニュー">',
        `  <span class="mn-nav-icon">${_icon('menu', 20, '操作')}</span>`,
        '  <span class="mn-nav-label">その他</span>',
        '</button>',
      ].join('');
      nav.addEventListener('click', (e) => {
        const landBtn = e.target?.closest?.('[data-mn-land-action]');
        if (landBtn) {
          const act = landBtn.dataset.mnLandAction;
          if (act === 'main-menu') openAppMenuSheet({ placement: 'top' });
          else if (act === 'more') openMoreSheet({ placement: 'top' });
          return;
        }
        _onBottomNavClick(e);
      });
      document.body.appendChild(nav);
    }

    // Remove legacy overlays if present
    document.getElementById('mn-home-overlay')?.remove();
    document.getElementById('mn-search-overlay')?.remove();
    document.getElementById('mn-folder-bar')?.remove();

    // Ensure chevron-down dropdown button in #sidebar-search-bar so all tree tools are 1-tap accessible
    const searchBar = document.getElementById('sidebar-search-bar');
    if (searchBar && !document.getElementById('mn-tree-tools-dropdown-btn')) {
      const ddBtn = document.createElement('button');
      ddBtn.type = 'button';
      ddBtn.id = 'mn-tree-tools-dropdown-btn';
      ddBtn.dataset.e2eId = 'mn-tree-tools-dropdown';
      ddBtn.title = 'フォルダツリーの操作';
      ddBtn.setAttribute('aria-label', 'フォルダツリーの操作');
      ddBtn.setAttribute('aria-haspopup', 'menu');
      ddBtn.setAttribute('aria-expanded', 'false');
      ddBtn.innerHTML = _icon('chevronDown', 16, '∨');
      ddBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _toggleTreeToolsMenu(ddBtn);
      });
      searchBar.appendChild(ddBtn);
    }
    if (!document.getElementById('mn-tree-tools-menu')) {
      const menu = document.createElement('div');
      menu.id = 'mn-tree-tools-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'フォルダツリーの操作');
      document.body.appendChild(menu);
    }

    if (!document.getElementById('mn-sheet-backdrop')) {
      const backdrop = document.createElement('div');
      backdrop.id = 'mn-sheet-backdrop';
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeSheet();
      });
      document.body.appendChild(backdrop);
    }

    if (!document.getElementById('mn-format-bar')) {
      const bar = document.createElement('div');
      bar.id = 'mn-format-bar';
      bar.setAttribute('aria-label', 'テキスト書式バー');
      const actions = [
        { cmd: 'blocks', icon: 'plus', title: 'ブロックを追加' },
        { sep: true },
        { cmd: 'bold', label: 'B', title: '太字' },
        { cmd: 'italic', label: 'I', title: '斜体' },
        { cmd: 'strikeThrough', label: 'S', title: '取り消し線' },
        { sep: true },
        { cmd: 'insertUnorderedList', icon: 'list', title: '箇条書き' },
        { cmd: 'insertOrderedList', icon: 'listOrdered', title: '番号付きリスト' },
        { cmd: 'blockquote', icon: 'textQuote', title: '引用' },
        { sep: true },
        { cmd: 'undo', icon: 'undo2', title: '元に戻す' },
        { cmd: 'redo', icon: 'redo2', title: 'やり直し' },
      ];
      const scrollHtml = actions.map((a) => {
        if (a.sep) return '<span class="mn-fmt-sep" aria-hidden="true"></span>';
        const inner = a.icon ? _icon(a.icon, 17, a.label || '') : `<span>${a.label}</span>`;
        return `<button type="button" class="mn-fmt-btn" data-e2e-id="mn-fmt-${a.cmd}" data-mn-fmt="${a.cmd}" aria-label="${a.title}">${inner}</button>`;
      }).join('');
      bar.innerHTML = [
        `<div class="mn-fmt-scroll">${scrollHtml}</div>`,
        '<div class="mn-fmt-sticky">',
        '  <button type="button" class="mn-fmt-btn done" data-e2e-id="mn-fmt-blur" data-mn-fmt="blur" aria-label="編集終了">完了</button>',
        '</div>',
      ].join('');
      bar.addEventListener('pointerdown', (e) => {
        if (e.target?.closest?.('.mn-fmt-btn')) e.preventDefault();
      });
      bar.addEventListener('click', _onFormatBarClick);
      document.body.appendChild(bar);
    }

    // Ensure chat panel has a dedicated close button on mobile
    const chatHeaderRow = document.querySelector('#rp-chat > div:first-child');
    if (chatHeaderRow && !document.getElementById('mn-chat-close-btn')) {
      const closeBtn = document.createElement('button');
      closeBtn.id = 'mn-chat-close-btn';
      closeBtn.type = 'button';
      closeBtn.title = 'チャットを閉じる';
      closeBtn.setAttribute('aria-label', 'チャットを閉じる');
      closeBtn.innerHTML = _icon('x', 18, '×');
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeRightDrawer();
        if (window.GBChatSidebar?.close) window.GBChatSidebar.close();
      });
      chatHeaderRow.appendChild(closeBtn);
    }

    // Folder view now uses desktop #folder-toolbar directly (all buttons accessible)
  }

  function _closeTreeToolsMenu() {
    const menu = document.getElementById('mn-tree-tools-menu');
    const btn = document.getElementById('mn-tree-tools-dropdown-btn');
    if (menu) menu.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function _toggleTreeToolsMenu(anchorBtn) {
    const menu = document.getElementById('mn-tree-tools-menu');
    if (!menu) return;
    if (menu.classList.contains('open')) {
      _closeTreeToolsMenu();
      return;
    }
    const items = [
      { id: 'btn-tree-sort', label: '並べ替え', icon: 'arrowUpDown' },
      { id: 'btn-tree-display', label: '表示設定', icon: 'layoutGrid' },
      { id: 'btn-filter-toggle', label: 'フィルタ', icon: 'filter' },
      { id: 'btn-outliner-refresh', label: 'フォルダツリーを更新', icon: 'refreshCw' },
    ];
    menu.replaceChildren();
    items.forEach((entry) => {
      const nativeBtn = document.getElementById(entry.id);
      if (!nativeBtn) return;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'mn-tree-tools-item';
      item.setAttribute('role', 'menuitem');
      item.dataset.e2eId = `mn-tree-tool-${entry.id}`;
      item.innerHTML = `${_icon(entry.icon, 16, '•')}<span>${entry.label}</span>`;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        _closeTreeToolsMenu();
        nativeBtn.click();
      });
      menu.appendChild(item);
    });
    const rect = anchorBtn.getBoundingClientRect();
    const vpW = window.innerWidth || 390;
    menu.style.top = `${Math.round(rect.bottom + 6)}px`;
    menu.style.right = `${Math.max(8, Math.round(vpW - rect.right))}px`;
    menu.style.left = 'auto';
    menu.classList.add('open');
    anchorBtn.setAttribute('aria-expanded', 'true');
  }

  /* ==============================
     A. Notion Home (Snapshot-diffed to eliminate DOM churn & missed taps)
     ============================== */
  function _renderHome(force) {
    const home = document.getElementById('mn-home-overlay');
    if (!home) return;
    const recent = _collectDomItems('body-recent', '.sidebar-item, .tree-node-row, .fav-item', 'page').slice(0, 12);
    const favs = _collectDomItems('body-favorites', '.fav-item, .sidebar-item, .tree-node-row', 'page').slice(0, 10);
    const treeItems = _collectTreeHierarchy();

    // Enrich recent/favs types using known tree items when recent DOM lacks full path
    const titleTypeMap = new Map();
    treeItems.forEach((t) => {
      if (t.title && t.type) titleTypeMap.set(t.title.toLowerCase(), t.type);
    });
    const allTreeRows = _collectDomItems('outliner-tree', '.tree-node-row', 'file');
    allTreeRows.forEach((t) => {
      if (t.title && t.type) titleTypeMap.set(t.title.toLowerCase(), t.type);
    });
    recent.forEach((r) => {
      const known = titleTypeMap.get(r.title.toLowerCase());
      if (known && (r.type === 'page' || !r.path)) r.type = known;
    });
    favs.forEach((f) => {
      const known = titleTypeMap.get(f.title.toLowerCase());
      if (known && (f.type === 'page' || !f.path)) f.type = known;
    });

    const snapshot = JSON.stringify({
      r: recent.map((i) => [i.title, i.type, i.path]),
      f: favs.map((i) => [i.title, i.type, i.path]),
      t: treeItems.map((i) => [i.title, i.type, i.depth, i.expanded, i.isContainer]),
    });
    if (!force && snapshot === _lastHomeSnapshot && home.childElementCount > 0) return;
    _lastHomeSnapshot = snapshot;

    home.replaceChildren();

    // 1. Jump back in (Recent cards)
    const recentSec = document.createElement('div');
    recentSec.className = 'mn-section';
    recentSec.innerHTML = `<div class="mn-section-header"><span class="mn-section-title">${_icon('clock', 13, '')}<span>最近使った項目</span></span></div>`;
    if (recent.length) {
      const rail = document.createElement('div');
      rail.className = 'mn-recent-rail';
      recent.forEach((item, idx) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'mn-recent-card';
        card.dataset.e2eId = `mn-recent-card-${idx}`;
        card.innerHTML = [
          '<div class="mn-recent-card-cover">',
          `  <span class="mn-recent-card-icon">${_icon(_iconForType(item.type), 15, '📄')}</span>`,
          '</div>',
          '<div class="mn-recent-card-body">',
          '  <div class="mn-recent-card-title"></div>',
          '  <div class="mn-recent-card-meta"></div>',
          '</div>',
        ].join('');
        card.querySelector('.mn-recent-card-title').textContent = item.title;
        card.querySelector('.mn-recent-card-meta').textContent = _typeLabel(item.type);
        card.addEventListener('click', () => _activateItem(item));
        rail.appendChild(card);
      });
      recentSec.appendChild(rail);
    } else {
      const empty = document.createElement('div');
      empty.className = 'mn-list-card';
      empty.innerHTML = '<div class="mn-empty-hint">最近開いたページはここに並びます</div>';
      recentSec.appendChild(empty);
    }
    home.appendChild(recentSec);

    // 2. Favorites (if any)
    if (favs.length) {
      const favSec = document.createElement('div');
      favSec.className = 'mn-section';
      favSec.innerHTML = `<div class="mn-section-header"><span class="mn-section-title">${_icon('star', 13, '')}<span>お気に入り</span></span></div>`;
      const list = document.createElement('div');
      list.className = 'mn-tree-list';
      favs.forEach((item, idx) => {
        const row = document.createElement('div');
        row.className = 'mn-tree-row';
        row.innerHTML = [
          '<span class="mn-tree-toggle-spacer" aria-hidden="true"></span>',
          `<button type="button" class="mn-tree-main" data-e2e-id="mn-fav-item-${idx}">`,
          `  <span class="mn-tree-icon">${_icon(_iconForType(item.type), 17, '📄')}</span>`,
          '  <span class="mn-tree-label"></span>',
          '</button>',
        ].join('');
        row.querySelector('.mn-tree-label').textContent = item.title;
        row.querySelector('.mn-tree-main').addEventListener('click', () => _activateItem(item));
        list.appendChild(row);
      });
      favSec.appendChild(list);
      home.appendChild(favSec);
    }

    // 3. Inline Collapsible Page Tree (Notion "Private / Workspace")
    const treeSec = document.createElement('div');
    treeSec.className = 'mn-section';
    const headerRow = document.createElement('div');
    headerRow.className = 'mn-section-header';
    headerRow.innerHTML = `<span class="mn-section-title">${_icon('layers', 13, '')}<span>ページ・フォルダ</span></span>`;
    const addRootBtn = document.createElement('button');
    addRootBtn.type = 'button';
    addRootBtn.className = 'mn-section-action';
    addRootBtn.dataset.e2eId = 'mn-home-tree-add-root';
    addRootBtn.innerHTML = `${_icon('plus', 14, '+')}<span>新規</span>`;
    addRootBtn.addEventListener('click', () => openCreateSheet());
    headerRow.appendChild(addRootBtn);
    treeSec.appendChild(headerRow);

    if (treeItems.length) {
      const list = document.createElement('div');
      list.className = 'mn-tree-list';
      treeItems.forEach((item, idx) => {
        const row = document.createElement('div');
        row.className = 'mn-tree-row';
        row.dataset.mnKind = item.isContainer ? 'folder' : 'file';
        row.style.paddingLeft = `${4 + item.depth * 18}px`;

        if (item.isContainer) {
          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'mn-tree-toggle' + (item.expanded ? ' expanded' : '');
          toggleBtn.dataset.e2eId = `mn-home-tree-toggle-${idx}`;
          toggleBtn.setAttribute('aria-label', item.expanded ? '折りたたむ' : '展開する');
          toggleBtn.innerHTML = _icon('chevronRight', 15, '›');
          toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (item.toggleEl) {
              item.toggleEl.click();
              setTimeout(() => _renderHome(true), 160);
              setTimeout(() => _renderHome(true), 450);
            }
          });
          row.appendChild(toggleBtn);
        } else {
          const spacer = document.createElement('span');
          spacer.className = 'mn-tree-toggle-spacer';
          spacer.setAttribute('aria-hidden', 'true');
          row.appendChild(spacer);
        }

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'mn-tree-main';
        mainBtn.dataset.e2eId = `mn-home-tree-item-${idx}`;
        mainBtn.innerHTML = [
          `<span class="mn-tree-icon">${_icon(_iconForType(item.type), 17, '📄')}</span>`,
          '<span class="mn-tree-label"></span>',
        ].join('');
        mainBtn.querySelector('.mn-tree-label').textContent = item.title;
        mainBtn.addEventListener('click', () => _activateItem(item));
        row.appendChild(mainBtn);

        if (item.isContainer && item.path) {
          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'mn-tree-add-btn';
          addBtn.dataset.e2eId = `mn-home-tree-add-${idx}`;
          addBtn.setAttribute('aria-label', `${item.title} に新規作成`);
          addBtn.innerHTML = _icon('plus', 16, '+');
          addBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openCreateSheet({ path: item.path, name: item.title });
          });
          row.appendChild(addBtn);
        }

        list.appendChild(row);
      });
      treeSec.appendChild(list);
    } else {
      const empty = document.createElement('div');
      empty.className = 'mn-list-card';
      empty.innerHTML = '<div class="mn-empty-hint">まだページがありません。右上の「＋新規」から作成できます。</div>';
      treeSec.appendChild(empty);
    }
    home.appendChild(treeSec);
  }

  function _buildListRow(item) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'mn-list-row';
    row.dataset.e2eId = `mn-list-row-${item.path || item.title || 'item'}`;
    row.innerHTML = [
      `<span class="mn-list-row-icon">${_icon(_iconForType(item.type), 18, '📄')}</span>`,
      '<span class="mn-list-row-body">',
      '  <span class="mn-list-row-title"></span>',
      '  <span class="mn-list-row-sub"></span>',
      '</span>',
      `<span class="mn-list-row-chevron">${_icon('chevronRight', 16, '›')}</span>`,
    ].join('');
    row.querySelector('.mn-list-row-title').textContent = item.title;
    row.querySelector('.mn-list-row-sub').textContent = _typeLabel(item.type);
    row.addEventListener('click', () => _activateItem(item));
    return row;
  }

  function openHome() {
    if (!_isMobileActive()) return;
    _homeOpen = false;
    closeSheet();
    closeRightDrawer();
    _renderLeftRail();
    window.MeldexCloudMobile?.openSidebar?.(true);
    _syncAll();
  }

  function closeHome() {
    _homeOpen = false;
    _syncAll();
  }

  /* ==============================
     C. Folder View Sync & Bottom Sheet Controls
     ============================== */
  function _getCurrentFolderLayout() {
    const sel = document.getElementById('folder-layout-select');
    if (sel?.value) return sel.value;
    const grid = document.getElementById('folder-grid');
    if (grid?.classList.contains('list-layout')) return 'list';
    if (grid?.classList.contains('vflow-layout')) return 'vflow';
    if (grid?.classList.contains('waterfall-layout')) return 'waterfall';
    if (grid?.classList.contains('hflow-layout')) return 'hflow';
    return 'grid';
  }

  function _syncFolderBar() {
    if (!_isMobileActive() || !_isFolderViewVisible()) return;
    const layoutLabelEl = document.getElementById('mn-folder-layout-label');
    if (layoutLabelEl) {
      const cur = _getCurrentFolderLayout();
      const found = FOLDER_LAYOUTS.find((l) => l.id === cur);
      const label = found ? (found.shortLabel || found.label) : 'ギャラリー';
      layoutLabelEl.textContent = label;
      const layoutBtn = layoutLabelEl.closest('button');
      if (layoutBtn) layoutBtn.setAttribute('aria-label', `表示形式: ${label}`);
    }
  }

  function openFolderLayoutSheet() {
    const current = _getCurrentFolderLayout();
    _openSheet('表示形式', '', (scroll) => {
      const grid = document.createElement('div');
      grid.className = 'mn-sheet-tile-grid';
      FOLDER_LAYOUTS.forEach((opt) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'mn-sheet-tile' + (opt.id === current ? ' active' : '');
        tile.dataset.e2eId = `mn-folder-layout-${opt.id}`;
        tile.innerHTML = `${_icon(opt.icon, 17, '')}<span></span>`;
        tile.querySelector('span:last-child').textContent = opt.label;
        tile.addEventListener('click', () => {
          closeSheet();
          if (typeof setFolderLayout === 'function') {
            setFolderLayout(opt.id);
          } else {
            const sel = document.getElementById('folder-layout-select');
            if (sel) {
              sel.value = opt.id;
              sel.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
          setTimeout(_syncFolderBar, 80);
        });
        grid.appendChild(tile);
      });
      scroll.appendChild(grid);
    });
  }

  function _onFolderBarClick(event) {
    const btn = event.target?.closest?.('[data-mn-folder]');
    if (!btn) return;
    const action = btn.dataset.mnFolder;
    if (action === 'layout') {
      openFolderLayoutSheet();
    } else if (action === 'sort') {
      const sortBtn = document.getElementById('folder-toolbar-sort');
      if (sortBtn) sortBtn.click();
      else if (typeof showOutlinerSortMenu === 'function') showOutlinerSortMenu(event);
    } else if (action === 'filter') {
      if (typeof showFolderFilterSettings === 'function') showFolderFilterSettings();
      else document.getElementById('folder-filter-btn')?.click();
    } else if (action === 'add') {
      openCreateSheet();
    }
  }

  /* ==============================
     Search Overlay (Deduplicated & Accurate Types)
     ============================== */
  function openSearch() {
    if (!_isMobileActive()) return;
    _searchOpen = false;
    closeSheet();
    closeRightDrawer();
    _renderLeftRail();
    window.MeldexCloudMobile?.openSidebar?.(true);
    setTimeout(() => document.getElementById('sidebar-search-input')?.focus?.(), 100);
    _syncAll();
  }

  function closeSearch() {
    _searchOpen = false;
    _syncAll();
  }

  function _renderSearchResults() {
    const body = document.getElementById('mn-search-body');
    const query = (document.getElementById('mn-search-input')?.value || '').trim().toLowerCase();
    if (!body) return;
    body.replaceChildren();

    // Prefer tree items first because they always have accurate full paths & types
    const pool = [
      ..._collectDomItems('outliner-tree', '.tree-node-row', 'file'),
      ..._collectDomItems('body-workspaces', '.tree-node-row', 'file'),
      ..._collectDomItems('body-favorites', '.fav-item, .sidebar-item, .tree-node-row', 'page'),
      ..._collectDomItems('body-recent', '.sidebar-item, .tree-node-row, .fav-item', 'page'),
    ];
    const unique = [];
    const seenPath = new Set();
    const seenTitle = new Set();
    for (const item of pool) {
      const np = _normalizePath(item.path);
      const nt = item.title.toLowerCase();
      if (np && seenPath.has(np)) continue;
      if (seenTitle.has(nt)) continue;
      if (np) seenPath.add(np);
      seenTitle.add(nt);
      if (!query || nt.includes(query) || np.includes(query)) {
        unique.push(item);
      }
    }

    const secTitle = document.createElement('div');
    secTitle.className = 'mn-section-header';
    secTitle.innerHTML = `<span class="mn-section-title">${query ? `検索結果 (${unique.length})` : 'ページ・フォルダ'}</span>`;
    body.appendChild(secTitle);

    const card = document.createElement('div');
    card.className = 'mn-list-card';
    if (unique.length) {
      unique.slice(0, 40).forEach((item) => card.appendChild(_buildListRow(item)));
    } else {
      card.innerHTML = '<div class="mn-empty-hint">一致するページが見つかりませんでした</div>';
    }
    body.appendChild(card);

    if (query) {
      const fullBtn = document.createElement('button');
      fullBtn.type = 'button';
      fullBtn.className = 'mn-list-row';
      fullBtn.dataset.e2eId = 'mn-search-fulltext';
      fullBtn.style.marginTop = '12px';
      fullBtn.style.border = '1px solid var(--mn-border)';
      fullBtn.style.borderRadius = '12px';
      fullBtn.style.background = 'var(--mn-card-bg)';
      fullBtn.innerHTML = [
        `<span class="mn-list-row-icon">${_icon('search', 18, '🔍')}</span>`,
        '<span class="mn-list-row-body">',
        `  <span class="mn-list-row-title">「${window.MeldexEscape.html(query)}」で全文検索する</span>`,
        '  <span class="mn-list-row-sub">ソースフォルダ内の本文を検索</span>',
        '</span>',
      ].join('');
      fullBtn.addEventListener('click', () => {
        closeSearch();
        closeHome();
        window.MeldexCloudMobile?.openSidebar?.(true);
        if (typeof openSearchPanel === 'function') openSearchPanel();
        const sp = document.getElementById('sp-query');
        if (sp) {
          sp.value = query;
          if (typeof doVaultSearch === 'function') doVaultSearch();
        }
      });
      body.appendChild(fullBtn);
    }
  }

  /* ==============================
     Bottom Sheets (Create / Blocks / App Menu / More / Tabs)
     ============================== */
  function _openSheet(title, subtitle, buildContent, opts) {
    const backdrop = document.getElementById('mn-sheet-backdrop');
    if (!backdrop) return;
    _closeTreeToolsMenu();
    const isTop = opts?.placement === 'top';
    _sheetOpen = true;
    backdrop.replaceChildren();
    backdrop.classList.toggle('from-top', isTop);
    const sheet = document.createElement('div');
    sheet.className = 'mn-sheet';
    sheet.dataset.mnPlacement = isTop ? 'top' : 'bottom';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', title);

    const handle = document.createElement('div');
    handle.className = 'mn-sheet-handle';
    sheet.appendChild(handle);

    const header = document.createElement('div');
    header.className = 'mn-sheet-header';
    header.innerHTML = [
      '<div>',
      '  <div class="mn-sheet-title"></div>',
      subtitle ? '  <div class="mn-sheet-sub"></div>' : '',
      '</div>',
      `<button type="button" class="mn-icon-btn" data-e2e-id="mn-sheet-close" aria-label="閉じる">${_icon('x', 19, '×')}</button>`,
    ].join('');
    header.querySelector('.mn-sheet-title').textContent = title;
    if (subtitle) header.querySelector('.mn-sheet-sub').textContent = subtitle;
    header.querySelector('button').addEventListener('click', closeSheet);
    sheet.appendChild(header);

    const scroll = document.createElement('div');
    scroll.className = 'mn-sheet-scroll';
    buildContent(scroll);
    sheet.appendChild(scroll);

    // Swipe down (bottom sheet) or swipe up (top sheet) to dismiss
    let dragStartY = 0;
    let dragDeltaY = 0;
    let dragging = false;
    const startDrag = (e) => {
      if (!isTop && scroll.scrollTop > 0 && !e.target.closest('.mn-sheet-handle, .mn-sheet-header')) return;
      dragging = true;
      dragStartY = e.clientY;
      dragDeltaY = 0;
      sheet.style.transition = 'none';
    };
    const moveDrag = (e) => {
      if (!dragging) return;
      if (isTop) {
        dragDeltaY = Math.min(0, e.clientY - dragStartY);
        if (dragDeltaY < 0) sheet.style.transform = `translateY(${dragDeltaY}px)`;
      } else {
        dragDeltaY = Math.max(0, e.clientY - dragStartY);
        if (dragDeltaY > 0) sheet.style.transform = `translateY(${dragDeltaY}px)`;
      }
    };
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      sheet.style.transition = '';
      if ((isTop && dragDeltaY < -64) || (!isTop && dragDeltaY > 64)) closeSheet();
      else sheet.style.transform = '';
    };
    handle.addEventListener('pointerdown', startDrag);
    header.addEventListener('pointerdown', startDrag);
    sheet.addEventListener('pointermove', moveDrag);
    sheet.addEventListener('pointerup', endDrag);
    sheet.addEventListener('pointercancel', endDrag);

    backdrop.appendChild(sheet);
    backdrop.classList.add('open');
  }

  function closeSheet() {
    _sheetOpen = false;
    const backdrop = document.getElementById('mn-sheet-backdrop');
    if (backdrop) {
      backdrop.classList.remove('open', 'from-top');
      backdrop.replaceChildren();
    }
  }

  function _resolveCreateTarget(explicitTarget) {
    if (explicitTarget?.path) return explicitTarget;
    // If currently viewing a file (note, board, etc.), default to its parent directory
    const doc = _getCurrentDocInfo();
    if (!_homeOpen && doc.path && doc.kind !== 'folder') {
      const normalized = doc.path.replace(/\\/g, '/');
      const idx = normalized.lastIndexOf('/');
      if (idx > 0) {
        const parentPath = normalized.slice(0, idx);
        const parentName = parentPath.split('/').pop() || 'フォルダ';
        return { path: parentPath, name: parentName };
      }
    }
    if (_isFolderViewVisible()) {
      const target = window.MeldexCloudMobileExplorer?.currentFolderTarget?.();
      if (target?.path) return target;
    }
    const selected = window.MeldexCloudMobileExplorer?.selectedFolderTarget?.();
    if (selected?.path) return selected;
    const firstRoot = document.querySelector('#outliner-tree .tree-node');
    if (firstRoot?._nodeData?.path) {
      return {
        path: firstRoot._nodeData.path,
        name: firstRoot._nodeData.name || 'ソースフォルダ',
      };
    }
    return { path: '', name: 'ソースフォルダ' };
  }

  function _openQuickMemoMobile() {
    if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-quick-memo' });
    closeRightDrawer();
    closeSheet();
    if (window.GBQuickMemoPanel?.open) {
      window.GBQuickMemoPanel.open();
    } else if (typeof GBQuickMemoPanel !== 'undefined' && GBQuickMemoPanel.open) {
      GBQuickMemoPanel.open();
    } else {
      document.querySelector('.gb-dock-rail-quick-memo')?.click();
    }
    setTimeout(_syncAll, 140);
  }

  async function _createItem(type, explicitTarget) {
    closeSheet();
    closeHome();
    if (type === 'quick-memo') {
      _openQuickMemoMobile();
      return;
    }
    if (type === 'memo-chat') {
      if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-memo-chat' });
      window.MeldexMemoChatLinks?.openApp?.();
      return;
    }
    const target = _resolveCreateTarget(explicitTarget);
    if (typeof addItemAt === 'function' && target.path) {
      await addItemAt(target.path, type);
      window.MeldexCloudMobile?.closeSidebar?.({ reason: 'notion-create' });
      setTimeout(_syncAll, 160);
      return;
    }
    if (window.MeldexCloudMobileExplorer?.openCreateSheet) {
      window.MeldexCloudMobileExplorer.openCreateSheet();
      return;
    }
    if (typeof showStatus === 'function') showStatus('作成先フォルダを選択してください', true);
  }

  function openCreateSheet(explicitTarget, opts) {
    const target = _resolveCreateTarget(explicitTarget);
    _openSheet('新規作成', target.name ? `作成先: ${target.name}` : '', (scroll) => {
      const grid = document.createElement('div');
      grid.className = 'mn-sheet-tile-grid';
      const rawCreateItems = CREATE_ITEMS.filter((entry) => {
        if (entry.type === 'map' && typeof MeldexMapDocument !== 'undefined' && !MeldexMapDocument.isAvailable?.()) return false;
        return true;
      });
      const visibleCreateItems = window.MeldexCloudBootstrap?.filterPhase1CreateItems?.(rawCreateItems) || rawCreateItems;
      visibleCreateItems.forEach((entry) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'mn-sheet-tile';
        tile.dataset.e2eId = `mn-create-${entry.type}`;
        tile.innerHTML = `${_icon(entry.icon, 18, '+')}<span></span>`;
        tile.querySelector('span:last-child').textContent = entry.label;
        tile.addEventListener('click', () => _createItem(entry.type, target));
        grid.appendChild(tile);
      });
      scroll.appendChild(grid);
    }, opts);
  }

  function openNoteBlockSheet() {
    _openSheet('ブロックを追加', '', (scroll) => {
      const grid = document.createElement('div');
      grid.className = 'mn-sheet-tile-grid';
      NOTE_BLOCKS.forEach((entry, idx) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'mn-sheet-tile';
        tile.dataset.e2eId = `mn-block-${idx}`;
        tile.innerHTML = `${_icon(entry.icon, 17, '+')}<span></span>`;
        tile.querySelector('span:last-child').textContent = entry.label;
        tile.addEventListener('click', () => {
          closeSheet();
          entry.run();
        });
        grid.appendChild(tile);
      });
      scroll.appendChild(grid);
    });
  }

  function openTabsSheet(opts) {
    const tabs = _getOpenTabs();
    if (!tabs.length) return;
    _openSheet('開いているページ', `${tabs.length} 件`, (scroll) => {
      const card = document.createElement('div');
      card.className = 'mn-list-card';
      tabs.forEach((t, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mn-list-row';
        row.dataset.e2eId = `mn-tab-row-${idx}`;
        if (t.el.dataset.tabId) row.dataset.tabId = t.el.dataset.tabId;
        row.innerHTML = [
          `<span class="mn-list-row-icon">${_icon(t.active ? 'check' : 'fileText', 18, '•')}</span>`,
          '<span class="mn-list-row-body">',
          '  <span class="mn-list-row-title"></span>',
          t.active ? '  <span class="mn-list-row-sub">現在表示中</span>' : '',
          '</span>',
        ].join('');
        row.querySelector('.mn-list-row-title').textContent = t.title;
        row.addEventListener('click', () => {
          closeSheet();
          closeHome();
          t.el.click();
          setTimeout(_syncAll, 120);
        });
        const more = t.el.querySelector('.gb-tab-more');
        if (!more) {
          card.appendChild(row);
          return;
        }
        const line = document.createElement('div');
        line.className = 'mn-page-tab-row';
        const actions = document.createElement('button');
        actions.type = 'button';
        actions.className = 'mn-icon-btn';
        actions.dataset.e2eId = `mn-tab-actions-${idx}`;
        actions.dataset.tabId = t.el.dataset.tabId;
        actions.setAttribute('aria-label', `${t.title}のタブ操作`);
        actions.setAttribute('aria-haspopup', 'menu');
        actions.innerHTML = _icon('list', 18, '…');
        actions.addEventListener('click', () => {
          if (!t.el.isConnected || more.disabled) return;
          const rect = actions.getBoundingClientRect();
          closeSheet();
          t.el.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom,
          }));
        });
        // 「×」でそのタブを閉じる。未保存の確認など、閉じる時の保護は本体のタブと同じ処理に任せる。
        const paneId = t.el.closest('.gb-pane')?.dataset?.paneId;
        const tabId = t.el.dataset.tabId;
        const tabsApi = typeof GBTabs !== 'undefined' ? GBTabs : window.GBTabs;
        if (!paneId || !tabId || typeof tabsApi?.closeTab !== 'function') {
          line.append(row, actions);
          card.appendChild(line);
          return;
        }
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'mn-icon-btn';
        close.dataset.e2eId = `mn-tab-close-${idx}`;
        close.dataset.tabId = tabId;
        close.setAttribute('aria-label', `${t.title}を閉じる`);
        close.innerHTML = _icon('x', 18, '×');
        close.addEventListener('click', async () => {
          if (!t.el.isConnected) return;
          // 確認画面が一覧の下に隠れないよう、先に一覧を閉じる。
          closeSheet();
          await tabsApi.closeTab(paneId, tabId);
          setTimeout(_syncAll, 120);
        });
        line.append(row, actions, close);
        card.appendChild(line);
      });
      scroll.appendChild(card);
    }, opts);
  }

  function openAppMenuSheet(opts) {
    const doc = _getCurrentDocInfo();
    const { component } = _getActivePaneContext();
    const toolType = doc.kind === 'home' ? 'folder' : (doc.kind || 'page');
    let rawItems = [];
    if (typeof buildToolMenuItems === 'function') {
      try {
        rawItems = buildToolMenuItems(toolType, component) || [];
      } catch {
        rawItems = [];
      }
    }
    const flat = [];
    const collect = (list, prefix) => {
      for (const item of list || []) {
        if (!item || item.type === 'separator' || item.sep || item.separator || item.hidden) continue;
        const label = String(item.label || item.title || '').trim();
        const children = Array.isArray(item.submenu) && item.submenu.length ? item.submenu : item.children;
        if (Array.isArray(children) && children.length) {
          collect(children, label ? `${prefix}${label} / ` : prefix);
          continue;
        }
        if (!label) continue;
        const fn = item.action || item.onClick || item.run;
        if (typeof fn !== 'function' && !item.disabled) continue;
        flat.push({
          label: prefix ? `${prefix}${label}` : label,
          icon: item.icon || 'chevronRight',
          disabled: !!item.disabled,
          run: fn,
        });
      }
    };
    collect(rawItems, '');

    const titleMap = {
      board: 'ボードメニュー',
      page: 'ノートメニュー',
      database: 'シートメニュー',
      folder: 'フォルダメニュー',
      scriptnote: 'シナリオメニュー',
      calendar: 'カレンダーメニュー',
      form: 'フォームメニュー',
      'form-app': 'フォームメニュー',
      map: 'マップメニュー',
      pdf: 'ビューワーメニュー',
      csv: 'CSVメニュー',
    };
    _openSheet(titleMap[toolType] || 'アプリメニュー', doc.title, (scroll) => {
      if (!flat.length) {
        const empty = document.createElement('div');
        empty.className = 'mn-list-card';
        empty.innerHTML = '<div class="mn-empty-hint">この画面の専用メニュー項目はありません</div>';
        scroll.appendChild(empty);
        return;
      }
      const card = document.createElement('div');
      card.className = 'mn-list-card';
      flat.forEach((entry, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mn-list-row';
        row.dataset.e2eId = `mn-app-menu-${idx}`;
        if (entry.disabled) {
          row.disabled = true;
          row.style.opacity = '0.45';
        }
        row.innerHTML = [
          `<span class="mn-list-row-icon">${_icon(entry.icon, 17, '•')}</span>`,
          '<span class="mn-list-row-body">',
          '  <span class="mn-list-row-title"></span>',
          '</span>',
        ].join('');
        row.querySelector('.mn-list-row-title').textContent = entry.label;
        row.addEventListener('click', () => {
          closeSheet();
          if (typeof entry.run === 'function') entry.run();
        });
        card.appendChild(row);
      });
      scroll.appendChild(card);
    }, opts);
  }

  function openMoreSheet(opts) {
    const doc = _getCurrentDocInfo();
    _openSheet(doc.title, '', (scroll) => {
      // Toolbars are always visible on mobile; Settings/Command/Trash/Help live in Left Rail,
      // Right Panel tabs live in Right Rail, and App Menu lives in Top-Left Main Menu.
      const card = document.createElement('div');
      card.className = 'mn-list-card';
      const actions = [
        {
          icon: 'search',
          title: 'ページ内検索',
          run: () => { if (typeof openCurrentToolbarSearchReplace === 'function') openCurrentToolbarSearchReplace(doc.kind || 'page'); },
        },
        {
          icon: 'panelRight',
          title: '右サイドバーを開く',
          run: () => { setTimeout(() => openRightDrawer(), 30); },
        },
        ...(window.MeldexAutoLauncher?.available?.() ? [{
          icon: window.MeldexAutoLauncher.icon || 'clapperboard',
          title: 'オートアプリを開く',
          run: () => { window.MeldexAutoLauncher.open(); },
        }] : []),
        {
          icon: 'refreshCw',
          title: '最新の差分を再読み込み',
          run: () => { if (typeof reloadCurrentOpenFile === 'function') reloadCurrentOpenFile(); },
        },
      ];
      actions.forEach((act) => card.appendChild(_buildActionRow(act)));
      scroll.appendChild(card);
    }, opts);
  }

  function _buildActionRow(act) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'mn-list-row';
    row.dataset.e2eId = `mn-action-${act.icon || 'row'}`;
    row.innerHTML = [
      `<span class="mn-list-row-icon">${_icon(act.icon, 18, '•')}</span>`,
      '<span class="mn-list-row-body">',
      '  <span class="mn-list-row-title"></span>',
      act.sub ? '  <span class="mn-list-row-sub"></span>' : '',
      '</span>',
    ].join('');
    row.querySelector('.mn-list-row-title').textContent = act.title;
    if (act.sub) row.querySelector('.mn-list-row-sub').textContent = act.sub;
    row.addEventListener('click', () => {
      closeSheet();
      closeHome();
      act.run();
    });
    return row;
  }

  /* ==============================
     Event Handlers
     ============================== */
  function _mountSubpanelIntoStage() {
    const stage = document.getElementById('mn-subpanel-stage');
    if (!stage) return;
    window.GBIndependentSubpanel?.open?.();
    let root = document.getElementById('gb-subpanel-root');
    if (!root && typeof window.GBSubPanel?.mount === 'function') {
      try { window.GBSubPanel.mount(stage); } catch {}
      root = document.getElementById('gb-subpanel-root');
    }
    if (root) {
      if (root.parentNode !== stage) {
        stage.replaceChildren();
        stage.appendChild(root);
      }
      root.style.setProperty('display', 'flex', 'important');
      return;
    }
    if (!stage.children.length) {
      stage.innerHTML = [
        '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;flex:1;padding:32px;text-align:center;color:var(--mn-fg-muted);gap:10px;">',
        `  ${_icon('panelRight', 32, '◫')}`,
        '  <div style="font-size:15px;font-weight:600;color:var(--mn-fg);">サブパネル</div>',
        '  <div style="font-size:13px;line-height:1.5;">リンクや比較表示をサブパネルで開くとここに表示されます。</div>',
        '</div>',
      ].join('');
    }
  }

  function _setActivePanel(mode) {
    _activePanel = mode === 'subpanel' ? 'subpanel' : 'main';
    if (_activePanel === 'subpanel') {
      _mountSubpanelIntoStage();
      if (document.body) document.body.dataset.mnActivePanel = 'subpanel';
    } else {
      if (document.body) delete document.body.dataset.mnActivePanel;
      window.GBEditorHost?.returnToMain?.();
    }
    _syncAll();
  }

  function _resolveMainMenuAppIconHtml(doc) {
    const rawKind = doc?.kind || 'page';
    const appType = rawKind === 'csv' ? 'database'
      : rawKind === 'scenario' ? 'scriptnote'
        : rawKind === 'form' ? 'form-app'
          : rawKind;
    // スマホの見出し（公式変種）は開いているアプリのアイコンを出す。デスクトップのメインメニューボタンは
    // 2026-12-05から通常サイズのハンバーガーだが、見出し右上の「その他」もハンバーガー形のため、ここはアプリのアイコンのまま。
    if (typeof toolbarAppIconHtml === 'function') {
      try {
        const wrap = document.createElement('div');
        wrap.innerHTML = toolbarAppIconHtml(appType, { menu: false });
        const btn = wrap.querySelector('.tb-app-icon');
        if (btn && btn.innerHTML.trim()) return btn.innerHTML;
      } catch {}
    }
    return _icon(_iconForType(appType), 19, '•');
  }

  function _onHeaderClick(event) {
    const btn = event.target?.closest?.('[data-mn-action]');
    if (!btn) return;
    const action = btn.dataset.mnAction;
    if (action === 'main-menu') {
      openAppMenuSheet({ placement: 'top' });
    } else if (action === 'tabs') {
      openTabsSheet({ placement: 'top' });
    } else if (action === 'quick-create') {
      openCreateSheet(null, { placement: 'top' });
    } else if (action === 'more') {
      openMoreSheet({ placement: 'top' });
    }
  }

  function _onBottomNavClick(event) {
    const btn = event.target?.closest?.('[data-mn-nav]');
    if (!btn) return;
    const id = btn.dataset.mnNav;
    _closeTreeToolsMenu();
    if (id === 'tree') {
      closeRightDrawer();
      closeSheet();
      _renderLeftRail();
      window.MeldexCloudMobile?.toggleSidebarDrawer?.(true);
      setTimeout(() => { _renderLeftRail(); _syncAll(); }, 60);
    } else if (id === 'panel') {
      const overlayOpen = _isSidebarOpen() || _rightOpen || _sheetOpen;
      if (overlayOpen) {
        if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-nav-panel' });
        _dismissRightDrawer();
        closeSheet();
        _setActivePanel('main');
      } else {
        _setActivePanel(_activePanel === 'main' ? 'subpanel' : 'main');
      }
    } else if (id === 'create') {
      openCreateSheet(null, { placement: 'bottom' });
    } else if (id === 'sidebar') {
      if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-nav-sidebar' });
      closeSheet();
      if (_rightOpen && _rightTab !== 'chat') {
        _dismissRightDrawer();
      } else {
        openRightDrawer(_rightTab === 'chat' ? 'information' : _rightTab);
      }
    } else if (id === 'chat') {
      if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-nav-chat' });
      closeSheet();
      if (_rightOpen && _rightTab === 'chat') {
        _dismissRightDrawer();
      } else {
        openRightDrawer('chat');
      }
    } else if (id === 'annotate') {
      if (_isSidebarOpen()) window.MeldexCloudMobile?.closeSidebar?.({ reason: 'mn-nav-annotate' });
      closeRightDrawer();
      closeSheet();
      if (typeof toggleAnnotationToolbar === 'function') {
        toggleAnnotationToolbar();
      } else {
        document.querySelector('.gb-dock-rail-annotate')?.click();
      }
      setTimeout(() => { _syncScrollableToolbars(); _syncAll(); }, 180);
    }
  }

  function _onFormatBarClick(event) {
    const btn = event.target?.closest?.('[data-mn-fmt]');
    if (!btn) return;
    const cmd = btn.dataset.mnFmt;
    if (cmd === 'blur') {
      document.activeElement?.blur?.();
      _syncFormatBar();
      return;
    }
    if (cmd === 'blocks') {
      openNoteBlockSheet();
      return;
    }
    if (cmd === 'blockquote') {
      _execRt('formatBlock', 'BLOCKQUOTE');
      return;
    }
    _execRt(cmd);
  }

  /* ==============================
     Sync & Lifecycle
     ============================== */
  function _syncFormatBar(ev) {
    const bar = document.getElementById('mn-format-bar');
    if (!bar) return;
    const active = (ev && ev.type === 'focusin' && ev.target instanceof Element)
      ? ev.target
      : document.activeElement;
    const inNoteEditor = _isMobileActive()
      && !_homeOpen
      && !_searchOpen
      && !_sheetOpen
      && !_isSidebarOpen()
      && !!active?.closest?.('#page-content, #entity-freetext');
    bar.classList.toggle('visible', inNoteEditor);
  }

  // 同じ内容なら書かない（M-027）。_syncAll は文書全体の class・style の変化のたびに呼ばれるため、毎回 innerHTML を
  // 書き直すと要素の追加として他の監視（読み上げ・設定・選択など）が文書全体を調べ直し、ドラッグ中のフレームが延びていた。
  function _setHtmlIfChanged(el, html) {
    if (!el || el.__mnHtml === html) return;
    el.__mnHtml = html;
    el.innerHTML = html;
  }
  function _setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  // 並びの種類の印を body に付ける。body の印を変えると文書全体のスタイルを計算し直すので、
  // 並びを切り替える時は画面の作り直しより前に呼び、作り直しの計算と1回にまとめる（2026-12-24 実測: 300行のシナリオで1回約300ms）。
  function _syncBodyLayoutMode(sidebarOpen = _isSidebarOpen()) {
    const layoutMode = _computeLayoutMode();
    if (document.body) {
      if (document.body.dataset.mnLayout !== layoutMode) document.body.dataset.mnLayout = layoutMode;
      if (layoutMode === 'fold') {
        const foldSplit = sidebarOpen
          ? 'left-tree'
          : (_rightOpen ? 'right-drawer' : (_activePanel === 'subpanel' ? 'right-subpanel' : 'none'));
        if (document.body.dataset.mnFoldSplit !== foldSplit) document.body.dataset.mnFoldSplit = foldSplit;
      } else if ('mnFoldSplit' in document.body.dataset) {
        delete document.body.dataset.mnFoldSplit;
      }
    }
    return layoutMode;
  }

  function _syncAll() {
    const header = document.getElementById('mn-top-header');
    const nav = document.getElementById('mn-bottom-nav');
    if (!header || !nav) return;

    const doc = _getCurrentDocInfo();

    const leftBtn = header.querySelector('[data-mn-action="main-menu"]');
    const leftIcon = header.querySelector('.mn-header-left-icon');
    const leftLabel = header.querySelector('.mn-header-left-label');
    if (leftBtn && leftIcon && leftLabel) {
      const appIconHtml = _resolveMainMenuAppIconHtml(doc);
      _setHtmlIfChanged(leftIcon, appIconHtml);
      _setTextIfChanged(leftLabel, '');
      const appIcon = doc.kind || 'page';
      if (leftBtn.dataset.appIcon !== appIcon) leftBtn.dataset.appIcon = appIcon;
      const leftAria = `${doc.title || 'アプリ'}のメインメニューを開く`;
      if (leftBtn.getAttribute('aria-label') !== leftAria) leftBtn.setAttribute('aria-label', leftAria);
      const landIcon = nav.querySelector('.mn-land-app-icon');
      if (landIcon) _setHtmlIfChanged(landIcon, appIconHtml);
    }

    const iconEl = header.querySelector('.mn-header-title-icon');
    const textEl = header.querySelector('.mn-header-title-text');
    const pillEl = header.querySelector('.mn-header-tab-pill');
    if (iconEl) {
      if (_activePanel === 'subpanel') {
        _setHtmlIfChanged(iconEl, _icon('panelRight', 16, '◫'));
      } else {
        const customIcon = doc.path && window.MeldexFileIcons?.render
          ? window.MeldexFileIcons.render({ path: doc.path, type: doc.kind, name: doc.title }, 16, _icon(doc.icon, 16, ''))
          : _icon(doc.icon, 16, '');
        _setHtmlIfChanged(iconEl, customIcon || _icon(doc.icon, 16, ''));
      }
    }
    if (textEl) _setTextIfChanged(textEl, _activePanel === 'subpanel' ? 'サブパネル' : String(doc.title ?? ''));

    const tabs = _getOpenTabs();
    if (pillEl) {
      if (tabs.length > 1) {
        _setTextIfChanged(pillEl, String(tabs.length));
        if (pillEl.hidden) pillEl.hidden = false;
      } else if (!pillEl.hidden) {
        pillEl.hidden = true;
      }
    }

    const sidebarOpen = _isSidebarOpen();
    const annBar = document.querySelector('.cloud-mobile-annotationbar');
    const desktopAnnBar = document.getElementById('ann-toolbar');
    const annotateOpen = !!(
      (annBar && !annBar.hidden && getComputedStyle(annBar).display !== 'none')
      || (desktopAnnBar && desktopAnnBar.classList.contains('visible') && getComputedStyle(desktopAnnBar).display !== 'none')
    );
    const layoutMode = _syncBodyLayoutMode(sidebarOpen);
    const rpChatEl = document.getElementById('rp-chat');
    if (rpChatEl && rpChatEl.closest('#mn-right-drawer')) {
      rpChatEl.style.setProperty('flex-direction', 'column', 'important');
      _syncLandscapeChatChrome(layoutMode === 'landscape');
    }

    // Keep #mn-right-rail docked inside #mn-right-drawer so Right Rail + Sidebar slide together
    const rightRailEl = document.getElementById('mn-right-rail');
    const rightDrawerEl = document.getElementById('mn-right-drawer');
    if (rightRailEl && rightDrawerEl && rightRailEl.parentNode !== rightDrawerEl) {
      rightDrawerEl.appendChild(rightRailEl);
    }
    if ('mnLandLeftRail' in document.body.dataset) delete document.body.dataset.mnLandLeftRail;
    if ('mnLandRightRail' in document.body.dataset) delete document.body.dataset.mnLandRightRail;
    const panelVisible = layoutMode === 'fold'
      ? (_activePanel === 'subpanel' || (!sidebarOpen && !_rightOpen && !annotateOpen))
      : (!sidebarOpen && !_rightOpen && !annotateOpen);
    nav.querySelectorAll('.mn-nav-item').forEach((btn) => {
      const id = btn.dataset.mnNav;
      const isActive = (id === 'tree' && sidebarOpen)
        || (id === 'panel' && panelVisible)
        || (id === 'sidebar' && _rightOpen && _rightTab !== 'chat')
        || (id === 'chat' && _rightOpen && _rightTab === 'chat')
        || (id === 'annotate' && annotateOpen);
      btn.classList.toggle('active', isActive);
      if (id === 'panel') {
        if (btn.dataset.mnPanelState !== _activePanel) btn.dataset.mnPanelState = _activePanel;
        const lbl = btn.querySelector('.mn-nav-label');
        if (lbl) _setTextIfChanged(lbl, _activePanel === 'subpanel' ? (layoutMode === 'fold' ? '2画面' : 'サブ') : 'パネル');
      }
    });

    _syncSheetToolbar();
    _syncLatestAnnotationBar();
    _syncScrollableToolbars();
    _syncVerticalScrollRails();
    _syncLandscapeKeyboardSplit(layoutMode);
    _syncFormatBar();
  }

  let _landKbTarget = null;
  let _landKbBlock = null;

  function _resolveLandKbTarget() {
    const active = document.activeElement;
    if (active && !active.closest?.('#mn-land-kb-editor')) {
      if (active.matches?.('textarea, input[type="text"], input[type="search"], input:not([type])')) {
        return { kind: 'input', el: active, label: active.getAttribute('aria-label') || active.placeholder || 'テキスト入力' };
      }
      const ce = active.closest?.('#page-content, [contenteditable="true"]');
      if (ce) {
        const sel = window.getSelection?.();
        let node = sel?.anchorNode || null;
        if (node && node.nodeType === 3) node = node.parentElement;
        const block = node?.closest?.('p, li, h1, h2, h3, h4, h5, h6, blockquote, div') || ce;
        return { kind: 'editable', el: ce, block: ce.contains(block) ? block : ce, label: 'ノート本文入力' };
      }
    }
    const pageView = document.getElementById('page-view');
    const pageContent = document.getElementById('page-content');
    const isPageVisible = !!(
      pageView
      && !pageView.closest('#legacy-views')
      && getComputedStyle(pageView).display !== 'none'
      && pageView.getBoundingClientRect().height > 0
      && pageContent
      && getComputedStyle(pageContent).display !== 'none'
    );
    if (isPageVisible) {
      const firstBlock = pageContent.querySelector('p, li, h1, h2, div') || pageContent;
      return { kind: 'editable', el: pageContent, block: firstBlock, label: 'ノート本文入力' };
    }
    return null;
  }

  function _applyLandKbEditorInput(val) {
    if (!_landKbTarget) return;
    if (_landKbTarget.kind === 'input' && _landKbTarget.el?.isConnected) {
      _landKbTarget.el.value = val;
      _landKbTarget.el.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (_landKbTarget.kind === 'editable' && _landKbTarget.el?.isConnected) {
      const targetBlock = (_landKbBlock && _landKbTarget.el.contains(_landKbBlock)) ? _landKbBlock : _landKbTarget.el;
      targetBlock.textContent = val;
      _landKbTarget.el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function _syncLandscapeKeyboardSplit(layoutMode) {
    const kbEd = document.getElementById('mn-land-kb-editor');
    const isKbOpen = document.body?.dataset?.cloudMobileKeyboard === '1';
    if (layoutMode !== 'landscape' || !isKbOpen) {
      delete document.body.dataset.mnLandKbSplit;
      if (kbEd) kbEd.classList.remove('open');
      _landKbTarget = null;
      _landKbBlock = null;
      return;
    }
    const qmEl = document.querySelector('.gb-quick-memo-panel:not([hidden])');
    const qmVisible = !!(qmEl && getComputedStyle(qmEl).display !== 'none');
    if (_rightOpen) {
      document.body.dataset.mnLandKbSplit = 'drawer';
      if (kbEd) kbEd.classList.remove('open');
      return;
    }
    if (qmVisible) {
      document.body.dataset.mnLandKbSplit = 'quick-memo';
      if (kbEd) kbEd.classList.remove('open');
      return;
    }
    // Main panel editing: left half = panel preview, right half = live-synced text input pane
    document.body.dataset.mnLandKbSplit = 'editor';
    if (kbEd) {
      const wasOpen = kbEd.classList.contains('open');
      kbEd.classList.add('open');
      const ta = kbEd.querySelector('#mn-land-kb-textarea');
      const titleEl = kbEd.querySelector('.mn-land-kb-title');
      if (!wasOpen || !_landKbTarget || !_landKbTarget.el?.isConnected) {
        const info = _resolveLandKbTarget();
        _landKbTarget = info;
        _landKbBlock = info?.block || null;
        if (titleEl) titleEl.textContent = info?.label || 'テキスト入力';
        if (ta) {
          const text = info
            ? (info.kind === 'input' ? (info.el.value || '') : (info.block?.textContent || ''))
            : '';
          if (ta.value !== text) ta.value = text;
        }
      }
    }
  }

  let _chatControlsPopupSlot = null;

  function _closeChatControlsPopup() {
    const pop = document.getElementById('mn-chat-controls-popup');
    if (_chatControlsPopupSlot && _chatControlsPopupSlot.el && _chatControlsPopupSlot.parent) {
      const { el, parent, nextSibling } = _chatControlsPopupSlot;
      el.classList.remove('mn-in-popup');
      if (nextSibling && nextSibling.parentNode === parent) parent.insertBefore(el, nextSibling);
      else parent.appendChild(el);
    }
    _chatControlsPopupSlot = null;
    pop?.remove();
    document.getElementById('mn-land-chat-tab-menu')?.remove();
  }

  function _toggleChatControlsPopup(anchorBtn, controlsSelector) {
    const existing = document.getElementById('mn-chat-controls-popup');
    if (existing) {
      _closeChatControlsPopup();
      return;
    }
    document.getElementById('mn-land-chat-tab-menu')?.remove();
    const controlsEl = document.querySelector(controlsSelector);
    if (!controlsEl) return;

    const pop = document.createElement('div');
    pop.id = 'mn-chat-controls-popup';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'チャット操作メニュー');
    pop.dataset.e2eId = 'mn-chat-controls-popup';

    _chatControlsPopupSlot = {
      el: controlsEl,
      parent: controlsEl.parentNode,
      nextSibling: controlsEl.nextSibling,
    };
    controlsEl.classList.add('mn-in-popup');
    pop.appendChild(controlsEl);
    document.body.appendChild(pop);

    const rect = anchorBtn.getBoundingClientRect();
    const popW = Math.min(340, window.innerWidth - 20);
    pop.style.width = `${popW}px`;
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, rect.left));
    pop.style.left = `${left}px`;
    pop.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 6)}px`;

    const onOutside = (ev) => {
      if (!pop.isConnected) {
        document.removeEventListener('pointerdown', onOutside, true);
        return;
      }
      if (!pop.contains(ev.target) && !anchorBtn.contains(ev.target)) {
        _closeChatControlsPopup();
        document.removeEventListener('pointerdown', onOutside, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
  }

  function _getChatTabButtons() {
    const bar = document.querySelector('#rp-chat > div:first-child');
    if (!bar) return [];
    const candidates = Array.from(bar.querySelectorAll('button, [role="tab"], .chat-tab, .chat-mode-tab, .rp-subtab, [data-chat-tab], [data-tab], [data-action]'));
    const list = candidates.length ? candidates : Array.from(bar.children);
    const seen = new Set();
    return list.filter((b) => {
      if (!b || seen.has(b)) return false;
      seen.add(b);
      if (b.id === 'mn-chat-close-btn' || b.classList.contains('mn-tb-scroll-btn')) return false;
      if (b.hidden || b.style.display === 'none') return false;
      const txt = (b.textContent || '').trim();
      if (!txt || txt === '×' || txt === '‹' || txt === '›') return false;
      return true;
    });
  }

  function _toggleLandscapeChatTabMenu(anchorBtn) {
    const existing = document.getElementById('mn-land-chat-tab-menu');
    if (existing) {
      existing.remove();
      return;
    }
    _closeChatControlsPopup();
    const tabs = _getChatTabButtons();
    if (!tabs.length) return;

    const menu = document.createElement('div');
    menu.id = 'mn-land-chat-tab-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'チャット切替');
    menu.dataset.e2eId = 'mn-land-chat-tab-menu';

    tabs.forEach((srcBtn, idx) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'mn-ann-tool-menu-item';
      item.setAttribute('role', 'menuitemradio');
      const isAct = srcBtn.classList.contains('active') || srcBtn.getAttribute('aria-selected') === 'true';
      item.setAttribute('aria-checked', String(isAct));
      item.classList.toggle('active', isAct);
      item.dataset.e2eId = `mn-land-chat-tab-opt-${idx}`;
      item.textContent = (srcBtn.textContent || '').trim();
      item.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.remove();
        srcBtn.click();
        setTimeout(() => _syncLandscapeChatChrome(true), 60);
      });
      menu.appendChild(item);
    });

    const rect = anchorBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - 168, rect.left))}px`;
    menu.style.top = `${Math.min(window.innerHeight - 160, rect.bottom + 4)}px`;
    document.body.appendChild(menu);

    const onOutside = (ev) => {
      if (!menu.isConnected) {
        document.removeEventListener('pointerdown', onOutside, true);
        return;
      }
      if (!menu.contains(ev.target) && !anchorBtn.contains(ev.target)) {
        menu.remove();
        document.removeEventListener('pointerdown', onOutside, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
  }

  function _syncLandscapeChatChrome(isLandscape) {
    if (!isLandscape) {
      _closeChatControlsPopup();
      return;
    }
    const tabs = _getChatTabButtons();
    const activeTab = tabs.find((b) => b.classList.contains('active') || b.getAttribute('aria-selected') === 'true') || tabs[0];
    const activeLabel = activeTab ? (activeTab.textContent || '').trim() : 'チャット';

    // 1. Insert compact Tab Dropdown on the LEFT of room/session toolbar + Close button on the RIGHT
    const bars = [
      { sel: '.team-room-toolbar', key: 'team' },
      { sel: '.chat-session-toolbar', key: 'llm' },
    ];
    bars.forEach(({ sel, key }) => {
      const bar = document.querySelector(sel);
      if (!bar) return;
      let ddBtn = bar.querySelector(`.mn-land-chat-tab-dd[data-mn-key="${key}"]`);
      if (!ddBtn) {
        ddBtn = document.createElement('button');
        ddBtn.type = 'button';
        ddBtn.className = 'mn-land-chat-tab-dd';
        ddBtn.dataset.mnKey = key;
        ddBtn.dataset.e2eId = `mn-land-chat-tab-dd-${key}`;
        ddBtn.setAttribute('aria-haspopup', 'menu');
        ddBtn.innerHTML = `<span class="mn-land-chat-tab-label"></span>${_icon('chevronDown', 12, '▾')}`;
        ddBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          _toggleLandscapeChatTabMenu(ddBtn);
        });
        bar.prepend(ddBtn);
      }
      const lbl = ddBtn.querySelector('.mn-land-chat-tab-label');
      if (lbl && lbl.textContent !== activeLabel) lbl.textContent = activeLabel;

      let closeBtn = bar.querySelector(`.mn-land-chat-bar-close[data-mn-key="${key}"]`);
      if (!closeBtn) {
        closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'mn-land-chat-bar-close';
        closeBtn.dataset.mnKey = key;
        closeBtn.dataset.e2eId = `mn-land-chat-close-${key}`;
        closeBtn.title = 'チャットを閉じる';
        closeBtn.setAttribute('aria-label', 'チャットを閉じる');
        closeBtn.innerHTML = _icon('x', 14, '×');
        closeBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          _closeChatControlsPopup();
          closeRightDrawer();
          if (window.GBChatSidebar?.close) window.GBChatSidebar.close();
        });
        bar.appendChild(closeBtn);
      }
    });

    // 2. Insert single Popup Trigger button for message controls inside #team-composer and #chat-composer
    const composers = [
      { composerSel: '#team-composer', rowSel: '#team-composer > div:has(> #team-input)', controlsSel: '.team-composer-controls', key: 'team' },
      { composerSel: '#chat-composer', rowSel: '#chat-composer > div:has(> #chat-input)', controlsSel: '.chat-composer-controls', key: 'llm' },
    ];
    composers.forEach(({ rowSel, controlsSel, key }) => {
      const row = document.querySelector(rowSel);
      if (!row) return;
      let popBtn = row.querySelector(`.mn-chat-controls-trigger[data-mn-key="${key}"]`);
      if (!popBtn) {
        popBtn = document.createElement('button');
        popBtn.type = 'button';
        popBtn.className = 'mn-chat-controls-trigger';
        popBtn.dataset.mnKey = key;
        popBtn.dataset.e2eId = `mn-chat-controls-trigger-${key}`;
        popBtn.title = '添付・オプション';
        popBtn.setAttribute('aria-label', '添付・オプション');
        popBtn.setAttribute('aria-haspopup', 'dialog');
        popBtn.innerHTML = _icon('slidersHorizontal', 15, '⚙');
        popBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          _toggleChatControlsPopup(popBtn, controlsSel);
        });
        row.prepend(popBtn);
      }
    });
  }

  function _closeAnnOpacityPopover() {
    document.getElementById('mn-ann-opacity-popover')?.remove();
    document.getElementById('mn-ann-pen-line-menu')?.remove();
  }

  const _MN_PEN_LINE_TOOLS = [
    { tool: 'pen', label: 'ペン', icon: 'pencil' },
    { tool: 'polyline', label: '折れ線', icon: 'activity' },
    { tool: 'ellipse-line', label: '円形', icon: 'circle' },
    { tool: 'rect-line', label: '矩形', icon: 'square' },
  ];

  function _selectAnnStrokeOrLineTool(tool) {
    if (typeof _annotationSelectTool === 'function') {
      _annotationSelectTool(tool);
    } else if (typeof ann !== 'undefined') {
      ann.tool = tool;
      if (typeof _updateAnnotationBrushCursor === 'function') _updateAnnotationBrushCursor();
      if (typeof _syncAnnStateToIframe === 'function') _syncAnnStateToIframe();
    }
    window.MeldexCloudMobileEditBar?.refresh?.();
    _syncLatestAnnotationBar();
  }

  function _toggleAnnPenLineMenu(anchorBtn) {
    const existing = document.getElementById('mn-ann-pen-line-menu');
    if (existing) {
      existing.remove();
      return;
    }
    document.getElementById('mn-ann-opacity-popover')?.remove();
    const currentTool = (typeof ann !== 'undefined' && ann?.tool) ? ann.tool : 'pen';
    const menu = document.createElement('div');
    menu.id = 'mn-ann-pen-line-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'ペン・ラインツール');
    menu.dataset.e2eId = 'mn-ann-pen-line-menu';

    _MN_PEN_LINE_TOOLS.forEach((item) => {
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'mn-ann-tool-menu-item';
      opt.setAttribute('role', 'menuitemradio');
      opt.setAttribute('aria-checked', String(currentTool === item.tool));
      opt.classList.toggle('active', currentTool === item.tool);
      opt.dataset.e2eId = `mn-ann-tool-${item.tool}`;
      opt.innerHTML = `${_icon(item.icon, 16, '•')}<span></span>`;
      opt.querySelector('span:last-child').textContent = item.label;
      opt.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.remove();
        _selectAnnStrokeOrLineTool(item.tool);
      });
      menu.appendChild(opt);
    });

    const rect = anchorBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - 160, rect.left))}px`;
    document.body.appendChild(menu);

    const onOutside = (ev) => {
      if (!menu.isConnected) {
        document.removeEventListener('pointerdown', onOutside, true);
        return;
      }
      if (!menu.contains(ev.target) && !anchorBtn.contains(ev.target)) {
        menu.remove();
        document.removeEventListener('pointerdown', onOutside, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
  }

  function _applyAnnOpacityValue(val) {
    const num = Math.max(0, Math.min(1, Number(val)));
    const clamped = Number.isFinite(num) ? Math.round(num * 20) / 20 : 1;
    const input = document.getElementById('ann-opacity');
    if (input) {
      input.value = String(clamped);
      if (typeof input.oninput === 'function') input.oninput.call(input);
      else input.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (typeof ann !== 'undefined') {
      ann.opacity = clamped;
      const overlay = document.getElementById('ann-overlay');
      if (overlay) overlay.style.opacity = clamped;
    }
    _syncLatestAnnotationBar();
  }

  function _toggleAnnOpacityPopover(anchorBtn) {
    const existing = document.getElementById('mn-ann-opacity-popover');
    if (existing) {
      existing.remove();
      return;
    }
    const desktopInput = document.getElementById('ann-opacity');
    const curVal = desktopInput ? parseFloat(desktopInput.value) : (typeof ann !== 'undefined' && Number.isFinite(Number(ann.opacity)) ? Number(ann.opacity) : 1);
    const current = Number.isFinite(curVal) ? Math.max(0, Math.min(1, curVal)) : 1;

    const pop = document.createElement('div');
    pop.id = 'mn-ann-opacity-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'アノテート不透明度');
    pop.dataset.e2eId = 'mn-ann-opacity-popover';

    const header = document.createElement('div');
    header.className = 'mn-ann-opacity-head';
    header.innerHTML = '<span>全体の不透明度</span><strong class="mn-ann-opacity-val"></strong>';
    const valLabel = header.querySelector('.mn-ann-opacity-val');
    valLabel.textContent = `${Math.round(current * 100)}%`;

    const range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '1';
    range.step = '0.05';
    range.value = String(current);
    range.className = 'mn-ann-opacity-range';
    range.setAttribute('aria-label', '全体の不透明度スライダー');
    range.dataset.e2eId = 'mn-ann-opacity-slider';
    range.addEventListener('input', () => {
      valLabel.textContent = `${Math.round(parseFloat(range.value) * 100)}%`;
      _applyAnnOpacityValue(range.value);
    });

    const presets = document.createElement('div');
    presets.className = 'mn-ann-opacity-presets';
    [1, 0.75, 0.5, 0.25].forEach((p) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mn-ann-opacity-chip';
      chip.dataset.e2eId = `mn-ann-opacity-${Math.round(p * 100)}`;
      chip.textContent = `${Math.round(p * 100)}%`;
      chip.classList.toggle('active', Math.abs(current - p) < 0.03);
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        range.value = String(p);
        valLabel.textContent = `${Math.round(p * 100)}%`;
        presets.querySelectorAll('.mn-ann-opacity-chip').forEach((c) => c.classList.toggle('active', c === chip));
        _applyAnnOpacityValue(p);
      });
      presets.appendChild(chip);
    });

    pop.appendChild(header);
    pop.appendChild(range);
    pop.appendChild(presets);
    document.body.appendChild(pop);

    const onOutside = (ev) => {
      if (!pop.isConnected) {
        document.removeEventListener('pointerdown', onOutside, true);
        return;
      }
      if (!pop.contains(ev.target) && (!anchorBtn || !anchorBtn.contains(ev.target))) {
        pop.remove();
        document.removeEventListener('pointerdown', onOutside, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
  }

  function _syncLatestAnnotationBar() {
    // Keep desktop #ann-toolbar anchored to bottom-right on Fold / Landscape (clear inline top/left)
    const desktopAnnTb = document.getElementById('ann-toolbar');
    const curLayout = document.body?.dataset?.mnLayout || 'portrait';
    if (desktopAnnTb && desktopAnnTb.classList.contains('visible') && (curLayout === 'fold' || curLayout === 'landscape')) {
      desktopAnnTb.style.top = '';
      desktopAnnTb.style.left = '';
      _enhanceScrollableToolbar(desktopAnnTb);
    }

    const bar = document.getElementById('cloud-mobile-annotationbar');
    if (!bar || bar.hidden) {
      _closeAnnOpacityPopover();
      return;
    }
    const row = bar.querySelector('.cloud-mobile-annotationbar-row');
    if (!row) return;

    const mkAnnBtn = (e2eId, label, iconName, onClick, opts = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cloud-mobile-annotationbar-btn mn-ann-extra-btn';
      btn.dataset.e2eId = e2eId;
      btn.setAttribute('aria-label', label);
      btn.innerHTML = `<span class="cloud-mobile-icon" aria-hidden="true">${_icon(iconName, 18, '•')}</span><span class="cloud-mobile-label"></span>`;
      btn.querySelector('.cloud-mobile-label').textContent = label;
      if (opts.preserveSelection) {
        btn.addEventListener('pointerdown', (e) => { e.preventDefault(); });
        btn.addEventListener('mousedown', (e) => { e.preventDefault(); });
      }
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick(e, btn);
        setTimeout(_syncLatestAnnotationBar, 60);
      });
      return btn;
    };

    // 0. ペンボタンへラインとそのメニュー（ペン / 折れ線 / 円形 / 矩形）を統合
    const strokeBtn = row.querySelector('[data-e2e-id="cloud-mobile-annotationbar-stroke"]');
    if (strokeBtn) {
      if (!strokeBtn.dataset.mnPenLineBound) {
        strokeBtn.dataset.mnPenLineBound = '1';
        strokeBtn.setAttribute('aria-haspopup', 'menu');
        strokeBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          _toggleAnnPenLineMenu(strokeBtn);
        }, true);
      }
      const curTool = (typeof ann !== 'undefined' && ann?.tool) ? ann.tool : 'pen';
      const activeEntry = _MN_PEN_LINE_TOOLS.find((t) => t.tool === curTool) || null;
      const displayEntry = activeEntry || _MN_PEN_LINE_TOOLS[0];
      strokeBtn.classList.toggle('active', !!activeEntry);
      strokeBtn.setAttribute('aria-pressed', String(!!activeEntry));
      const strokeIcon = strokeBtn.querySelector('.cloud-mobile-icon');
      if (strokeIcon && strokeIcon.dataset.mnIcon !== displayEntry.icon) {
        strokeIcon.innerHTML = _icon(displayEntry.icon, 18, '✎');
        strokeIcon.dataset.mnIcon = displayEntry.icon;
      }
      const strokeLabel = strokeBtn.querySelector('.cloud-mobile-label');
      if (strokeLabel && strokeLabel.textContent !== displayEntry.label) {
        strokeLabel.textContent = displayEntry.label;
      }
      strokeBtn.setAttribute('aria-label', `ペン・ライン（${displayEntry.label}）`);
    }

    // 1. ハイライト (selection highlight, desktop #ann-highlight-selection) right after ペン
    let hlBtn = row.querySelector('[data-e2e-id="mn-ann-highlight"]');
    if (!hlBtn && strokeBtn) {
      hlBtn = mkAnnBtn('mn-ann-highlight', 'ハイライト', 'highlighter', () => {
        const src = document.getElementById('ann-highlight-selection');
        if (src) src.click();
      }, { preserveSelection: true });
      strokeBtn.after(hlBtn);
    }
    if (hlBtn) {
      const srcHl = document.getElementById('ann-highlight-selection');
      const isDisabled = !srcHl || srcHl.getAttribute('aria-disabled') === 'true' || srcHl.classList.contains('disabled');
      hlBtn.setAttribute('aria-disabled', String(isDisabled));
      hlBtn.classList.toggle('is-disabled', isDisabled);
      if (srcHl?.title) hlBtn.title = srcHl.title;
    }

    // 2. 色ボタンのアイコンをパレットではなくカラースウォッチへ置換 (desktop #ann-color-swatch)
    const colorBtn = row.querySelector('[data-e2e-id="cloud-mobile-annotationbar-color"]');
    if (colorBtn) {
      const activeColor = (typeof ann !== 'undefined' && ann?.color)
        || document.getElementById('ann-color-swatch')?.dataset?.color
        || '#c48080';
      const iconWrap = colorBtn.querySelector('.cloud-mobile-icon');
      if (iconWrap) {
        let swatch = iconWrap.querySelector('.mn-ann-color-swatch');
        if (!swatch) {
          iconWrap.innerHTML = '';
          swatch = document.createElement('span');
          swatch.className = 'mn-ann-color-swatch';
          swatch.setAttribute('aria-hidden', 'true');
          iconWrap.appendChild(swatch);
        }
        swatch.style.background = activeColor;
      }
      colorBtn.querySelector('.mn-ann-color-dot')?.remove();
    }

    // 3. 不透明度 (desktop #ann-opacity) right after 色
    let opBtn = row.querySelector('[data-e2e-id="mn-ann-opacity"]');
    if (!opBtn && colorBtn) {
      opBtn = mkAnnBtn('mn-ann-opacity', '100%', 'contrast', (_e, btn) => {
        _toggleAnnOpacityPopover(btn);
      });
      colorBtn.after(opBtn);
    }
    if (opBtn) {
      const desktopOp = document.getElementById('ann-opacity');
      const val = desktopOp ? parseFloat(desktopOp.value) : (typeof ann !== 'undefined' && Number.isFinite(Number(ann.opacity)) ? Number(ann.opacity) : 1);
      const pct = Math.round((Number.isFinite(val) ? val : 1) * 100);
      const lbl = opBtn.querySelector('.cloud-mobile-label');
      if (lbl && lbl.textContent !== `${pct}%`) lbl.textContent = `${pct}%`;
      opBtn.title = `全体の不透明度 (${pct}%)`;
      opBtn.setAttribute('aria-label', `全体の不透明度 ${pct}%`);
      opBtn.classList.toggle('active', !!document.getElementById('mn-ann-opacity-popover'));
    }

    // 4. スクリーンショット (desktop showScreenshotMenu(event)) right after 不透明度
    let ssBtn = row.querySelector('[data-e2e-id="mn-ann-screenshot"]');
    if (!ssBtn && opBtn) {
      ssBtn = mkAnnBtn('mn-ann-screenshot', 'スクショ', 'camera', (e) => {
        _closeAnnOpacityPopover();
        if (typeof showScreenshotMenu === 'function') showScreenshotMenu(e);
      });
      opBtn.after(ssBtn);
    }

    // 5. 表示ロック (desktop #ann-view-lock-btn) right after スクショ
    let lockBtn = row.querySelector('[data-e2e-id="mn-ann-view-lock"]');
    if (!lockBtn && ssBtn) {
      lockBtn = mkAnnBtn('mn-ann-view-lock', 'ロック', 'unlock', () => {
        _closeAnnOpacityPopover();
        const src = document.getElementById('ann-view-lock-btn');
        if (src && !src.disabled) src.click();
      });
      ssBtn.after(lockBtn);
    }
    if (lockBtn) {
      const srcLock = document.getElementById('ann-view-lock-btn');
      const disabled = !srcLock || !!srcLock.disabled || srcLock.getAttribute('aria-disabled') === 'true';
      const locked = !!srcLock && (srcLock.classList.contains('vl-lock-icon-locked') || srcLock.getAttribute('aria-pressed') === 'true');
      lockBtn.disabled = disabled;
      lockBtn.classList.toggle('is-disabled', disabled);
      lockBtn.classList.toggle('active', locked);
      lockBtn.setAttribute('aria-pressed', String(locked));
      const iconName = locked ? 'lock' : 'unlock';
      const iconWrap = lockBtn.querySelector('.cloud-mobile-icon');
      if (iconWrap && iconWrap.dataset.mnIcon !== iconName) {
        iconWrap.innerHTML = _icon(iconName, 18, locked ? '🔒' : '🔓');
        iconWrap.dataset.mnIcon = iconName;
      }
      if (srcLock?.title) lockBtn.title = srcLock.title;
    }
  }

  // 同じ値なら書かない。class を書くと値が同じでも「変化」として監視に届き、同期→書き込み→同期が
  // 約0.12秒ごとに止まらず繰り返されていた（スマホ向けの並びで、操作していない間も。2026-12-24 実測）。
  function _setClassIfChanged(el, name, on) {
    if (el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
  }

  function _updateToolbarScrollArrows(tb) {
    if (!tb) return;
    const leftBtn = tb.querySelector(':scope > .mn-tb-scroll-btn.left');
    const rightBtn = tb.querySelector(':scope > .mn-tb-scroll-btn.right');
    if (!leftBtn || !rightBtn) return;
    const maxScroll = Math.max(0, tb.scrollWidth - tb.clientWidth);
    const hasOverflow = maxScroll > 6;
    _setClassIfChanged(leftBtn, 'visible', hasOverflow && tb.scrollLeft > 4);
    _setClassIfChanged(rightBtn, 'visible', hasOverflow && tb.scrollLeft < maxScroll - 4);
  }

  let _tbScrollSerial = 0;

  function _enhanceScrollableToolbar(tb) {
    if (!tb || !(tb instanceof Element)) return;
    if (!tb.dataset.mnScrollEnhanced) {
      tb.dataset.mnScrollEnhanced = '1';
      const tbKey = (tb.id || tb.dataset.editorLocalId || `tb${++_tbScrollSerial}`).replace(/[^a-zA-Z0-9_-]/g, '');
      const mkBtn = (dir) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `mn-tb-scroll-btn ${dir}`;
        b.dataset.e2eId = `mn-tb-scroll-${tbKey}-${dir}`;
        b.setAttribute('aria-label', dir === 'left' ? 'ツールバーを左へスクロール' : 'ツールバーを右へスクロール');
        b.innerHTML = _icon(dir === 'left' ? 'chevronLeft' : 'chevronRight', 15, dir === 'left' ? '‹' : '›');
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const delta = dir === 'left' ? -150 : 150;
          const maxScroll = Math.max(0, tb.scrollWidth - tb.clientWidth);
          tb.scrollLeft = Math.max(0, Math.min(maxScroll, tb.scrollLeft + delta));
          _updateToolbarScrollArrows(tb);
          setTimeout(() => _updateToolbarScrollArrows(tb), 220);
        });
        return b;
      };
      tb.prepend(mkBtn('left'));
      tb.append(mkBtn('right'));
      tb.addEventListener('scroll', () => _updateToolbarScrollArrows(tb), { passive: true });

      // Enable pointer-drag horizontal slide (works for both mouse & touch)
      let drag = null;
      tb.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        if (e.target?.closest?.('.mn-tb-scroll-btn')) return;
        drag = { x: e.clientX, startScroll: tb.scrollLeft, moved: false, id: e.pointerId };
      }, true);
      tb.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.x;
        if (!drag.moved && Math.abs(dx) > 6) drag.moved = true;
        if (drag.moved) {
          tb.scrollLeft = drag.startScroll - dx;
          _updateToolbarScrollArrows(tb);
        }
      }, true);
      const endDrag = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const wasMoved = drag.moved;
        drag = null;
        if (wasMoved) {
          const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
          tb.addEventListener('click', swallow, { capture: true, once: true });
          setTimeout(() => tb.removeEventListener('click', swallow, true), 120);
        }
      };
      tb.addEventListener('pointerup', endDrag, true);
      tb.addEventListener('pointercancel', endDrag, true);
    }
    _updateToolbarScrollArrows(tb);
  }

  function _syncScrollableToolbars() {
    if (!_isMobileActive()) return;
    const selectors = [
      '#page-rt-toolbar',
      '[data-editor-local-id="page-rt-toolbar"]',
      '#app-toolbar',
      '#folder-toolbar',
      '#se-toolbar',
      '.bd-toolbar',
      '.gb-form-app-toolbar',
      '.gb-toolbar-map',
      '.csv-workbench-bar',
      '.cloud-mobile-annotationbar-row',
      '.chat-composer-controls',
      '.team-composer-controls',
      '.chat-session-toolbar',
      '#rp-chat > div:first-child',
      '.db-view-tabs',
      '.tl-settings',
      '.sp-opts',
    ];
    document.querySelectorAll(selectors.join(',')).forEach((tb) => {
      const style = getComputedStyle(tb);
      if (style.display !== 'none' && tb.clientWidth > 0) {
        _enhanceScrollableToolbar(tb);
      }
    });
  }

  function _updateVerticalRailArrows(rail) {
    if (!rail) return;
    const upBtn = rail.querySelector(':scope > .mn-rail-scroll-btn.up');
    const downBtn = rail.querySelector(':scope > .mn-rail-scroll-btn.down');
    if (!upBtn || !downBtn) return;
    // Never show vertical arrows on horizontal bottom nav (portrait / fold)
    if (rail.id === 'mn-bottom-nav' && document.body?.dataset?.mnLayout !== 'landscape') {
      _setClassIfChanged(upBtn, 'visible', false);
      _setClassIfChanged(downBtn, 'visible', false);
      return;
    }
    const maxScroll = Math.max(0, rail.scrollHeight - rail.clientHeight);
    const hasOverflow = maxScroll > 6;
    _setClassIfChanged(upBtn, 'visible', hasOverflow && rail.scrollTop > 4);
    _setClassIfChanged(downBtn, 'visible', hasOverflow && rail.scrollTop < maxScroll - 4);
  }

  function _enhanceVerticalScrollRail(rail) {
    if (!rail || !(rail instanceof Element)) return;
    if (!rail.dataset.mnVertRailScrollBound) {
      rail.dataset.mnVertRailScrollBound = '1';
      rail.addEventListener('scroll', () => _updateVerticalRailArrows(rail), { passive: true });
      // Enable pointer-drag vertical swipe on the entire rail (works for both mouse & touch)
      let drag = null;
      rail.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        if (e.target?.closest?.('.mn-rail-scroll-btn')) return;
        drag = { y: e.clientY, startScroll: rail.scrollTop, moved: false, id: e.pointerId };
      }, true);
      rail.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dy = e.clientY - drag.y;
        if (!drag.moved && Math.abs(dy) > 6) drag.moved = true;
        if (drag.moved) {
          rail.scrollTop = drag.startScroll - dy;
          _updateVerticalRailArrows(rail);
        }
      }, true);
      const endDrag = (e) => {
        if (!drag || (e && e.pointerId !== drag.id)) return;
        const wasMoved = drag.moved;
        drag = null;
        if (wasMoved) {
          const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
          rail.addEventListener('click', swallow, { capture: true, once: true });
          setTimeout(() => rail.removeEventListener('click', swallow, true), 120);
        }
      };
      rail.addEventListener('pointerup', endDrag, true);
      rail.addEventListener('pointercancel', endDrag, true);
    }
    const key = (rail.id || 'rail').replace(/[^a-zA-Z0-9_-]/g, '');
    const mkBtn = (dir) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `mn-rail-scroll-btn ${dir}`;
      b.dataset.e2eId = `mn-rail-scroll-${key}-${dir}`;
      b.setAttribute('aria-label', dir === 'up' ? 'レールを上へスクロール' : 'レールを下へスクロール');
      b.innerHTML = _icon(dir === 'up' ? 'chevronUp' : 'chevronDown', 14, dir === 'up' ? '⌃' : '⌄');
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const delta = dir === 'up' ? -120 : 120;
        const maxScroll = Math.max(0, rail.scrollHeight - rail.clientHeight);
        rail.scrollTop = Math.max(0, Math.min(maxScroll, rail.scrollTop + delta));
        _updateVerticalRailArrows(rail);
        setTimeout(() => _updateVerticalRailArrows(rail), 180);
      });
      return b;
    };
    let upBtn = rail.querySelector(':scope > .mn-rail-scroll-btn.up');
    let downBtn = rail.querySelector(':scope > .mn-rail-scroll-btn.down');
    if (!upBtn) upBtn = mkBtn('up');
    if (!downBtn) downBtn = mkBtn('down');
    if (rail.firstElementChild !== upBtn) rail.prepend(upBtn);
    if (rail.lastElementChild !== downBtn) rail.append(downBtn);
    _updateVerticalRailArrows(rail);
  }

  function _syncVerticalScrollRails() {
    if (!_isMobileActive()) return;
    ['#mn-left-rail', '#mn-right-rail', '#mn-bottom-nav'].forEach((sel) => {
      const rail = document.querySelector(sel);
      if (!rail) return;
      const style = getComputedStyle(rail);
      if (style.display !== 'none' && rail.clientHeight > 0) {
        _enhanceVerticalScrollRail(rail);
      }
    });
  }

  function _syncSheetToolbar() {
    if (!_isMobileActive()) return;
    const pivotView = document.getElementById('pivot-view');
    const isPivotVisible = !!(pivotView && getComputedStyle(pivotView).display !== 'none' && !pivotView.closest('#legacy-views'));
    const allAppTbs = document.querySelectorAll('#app-toolbar');
    if (!isPivotVisible) {
      allAppTbs.forEach((tb) => {
        if (tb.dataset.sheetToolbar !== '0') tb.dataset.sheetToolbar = '0';
        _setClassIfChanged(tb, 'visible', false);
      });
      return;
    }
    const paneContent = pivotView.closest('.gb-pane-content') || pivotView.parentElement;
    if (!paneContent) return;
    const tbDb = document.getElementById('tb-db');
    if (!tbDb) return;
    const appTb = paneContent.querySelector('#app-toolbar') || document.getElementById('app-toolbar');
    if (!appTb) return;
    if (!appTb.contains(tbDb)) appTb.appendChild(tbDb);
    if (appTb.parentNode !== paneContent) paneContent.insertBefore(appTb, paneContent.firstChild);
    if (appTb.dataset.sheetToolbar !== '1') appTb.dataset.sheetToolbar = '1';
    _setClassIfChanged(appTb, 'visible', true);
    if (tbDb.style.display === 'none' || !tbDb.style.display) {
      tbDb.style.display = 'flex';
    }
  }

  function _maybeOpenInitialHome() {
    if (_initialHomeChecked || !_isMobileActive()) return;
    const splash = document.getElementById('gb-splash');
    if (splash && getComputedStyle(splash).display !== 'none') return;
    const onboarding = document.querySelector('.meldex-onboarding-overlay');
    if (onboarding && getComputedStyle(onboarding).display !== 'none') return;
    _initialHomeChecked = true;
    // Home screen is retired; Folder Tree already contains Recent / Favorites / Workspaces / Source Folders.
    const welcome = document.getElementById('welcome-view');
    const pageView = document.getElementById('page-view');
    const folderView = document.getElementById('folder-view');
    const hasVisibleDoc = (pageView && getComputedStyle(pageView).display !== 'none')
      || (folderView && getComputedStyle(folderView).display !== 'none');
    const tabs = _getOpenTabs();
    if (!hasVisibleDoc && ((welcome && getComputedStyle(welcome).display !== 'none') || tabs.length === 0)) {
      _renderLeftRail();
      window.MeldexCloudMobile?.openSidebar?.(true);
    }
  }

  function refresh() {
    if (!document.body) return;
    const active = _isMobileActive();
    // PC起動時は非表示のモバイル用ヘッダーとナビを作らない。
    // 初めて幅が狭くなった時に作り、使用後に広げた時は通常どおり閉じる。
    if (!active && !document.getElementById('mn-top-header')) return;
    _ensureElements();
    if (active) {
      document.body.dataset.mobileNotionUi = '1';
      document.body.dataset.mnShowToolbar = '1';
      _syncBodyLayoutMode();
      if (window.innerWidth > 768 && typeof GBLayout !== 'undefined' && typeof GBLayout.render === 'function' && document.querySelector('#gb-layout-root > .gb-split')) {
        try { GBLayout.render(); } catch {}
      }
    } else {
      delete document.body.dataset.mobileNotionUi;
      delete document.body.dataset.mnShowToolbar;
      closeHome();
      closeSearch();
      closeSheet();
      closeRightDrawer();
    }
    _syncAll();
    if (active) setTimeout(_maybeOpenInitialHome, 250);
  }

  function _scheduleSync() {
    if (_syncTimer) clearTimeout(_syncTimer);
    _syncTimer = setTimeout(() => {
      _syncTimer = null;
      _syncAll();
      if (_homeOpen) _renderHome(false);
    }, 120);
  }

  /* ==============================
     Mobile Touch Theories: Single-Tap Open, Long-Press Menu, Edge-Swipe Drawers
     ============================== */
  function _installMobileTouchInteractions() {
    if (document.__MeldexMobileNotionTouchInstalled) return;
    document.__MeldexMobileNotionTouchInstalled = true;

    let tapState = null;
    let longPressTimer = null;
    let suppressNextClickUntil = 0;

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    document.addEventListener('pointerdown', (e) => {
      if (!_isMobileActive() || _homeOpen || _searchOpen || _sheetOpen || _isSidebarOpen()) return;
      if (e.button && e.button !== 0) return;
      const itemEl = e.target?.closest?.('#folder-grid .fv-item');
      if (!itemEl || !itemEl._folderItem) return;
      if (e.target.closest('.fv-more-btn, .fv-check, button, input, a')) return;

      clearLongPress();
      tapState = {
        el: itemEl,
        item: itemEl._folderItem,
        x: e.clientX,
        y: e.clientY,
        moved: false,
        longPressed: false,
        pointerId: e.pointerId,
      };
      longPressTimer = setTimeout(() => {
        if (!tapState || tapState.moved) return;
        tapState.longPressed = true;
        suppressNextClickUntil = Date.now() + 450;
        if (typeof showFolderItemContextMenu === 'function') {
          showFolderItemContextMenu(
            {
              clientX: tapState.x,
              clientY: tapState.y,
              target: tapState.el,
              currentTarget: tapState.el,
              preventDefault() {},
              stopPropagation() {},
            },
            tapState.item,
            // 長押しはスマホでの選択の入口（チェックボックスを出さない画面）。選んでからメニューを出す
            { selectTarget: true }
          );
        }
      }, 460);
    }, true);

    document.addEventListener('pointermove', (e) => {
      if (!tapState || e.pointerId !== tapState.pointerId) return;
      if (Math.hypot(e.clientX - tapState.x, e.clientY - tapState.y) > 10) {
        tapState.moved = true;
        clearLongPress();
      }
    }, true);

    document.addEventListener('pointerup', (e) => {
      if (!tapState || e.pointerId !== tapState.pointerId) return;
      const state = tapState;
      tapState = null;
      clearLongPress();
      if (state.moved || state.longPressed) return;
      if (e.target?.closest?.('.fv-more-btn, .fv-check, button, input, a')) return;
      suppressNextClickUntil = Date.now() + 350;
      if (typeof openFolderItem === 'function') {
        openFolderItem(state.item);
        setTimeout(_syncAll, 140);
      }
    }, true);

    document.addEventListener('pointercancel', () => {
      tapState = null;
      clearLongPress();
    }, true);

    document.addEventListener('click', (e) => {
      if (Date.now() < suppressNextClickUntil && e.target?.closest?.('#folder-grid .fv-item')) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    // 2. Visual pills shown at the screen edges while swiping
    const ensureEdgeIndicator = () => {
      let el = document.getElementById('mn-edge-indicator');
      if (!el && document.body) {
        el = document.createElement('div');
        el.id = 'mn-edge-indicator';
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = _icon('chevronLeft', 22, '‹');
        document.body.appendChild(el);
      }
      return el;
    };
    const resetEdgeIndicator = () => {
      const el = document.getElementById('mn-edge-indicator');
      if (!el) return;
      el.classList.remove('active', 'ready');
      el.style.left = '-48px';
    };

    const ensureRightIndicator = () => {
      let el = document.getElementById('mn-right-edge-indicator');
      if (!el && document.body) {
        el = document.createElement('div');
        el.id = 'mn-right-edge-indicator';
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = _icon('chevronRight', 22, '›');
        document.body.appendChild(el);
      }
      return el;
    };
    const resetRightIndicator = () => {
      const el = document.getElementById('mn-right-edge-indicator');
      if (!el) return;
      el.classList.remove('active', 'ready');
      el.style.right = '-48px';
    };

    // 3. Edge swipes: left edge opens the Folder Tree, right edge opens the Right Sidebar.
    //    Both sides share one implementation so thresholds and feedback cannot drift apart.
    let edgeOpen = null;
    const isEdgeSwipeBlocked = (target) => {
      // ボード描画面では端から始めたパンもキャンバスが扱う。ヘッダーの端は開閉用。
      if (target?.closest?.('#bd-canvas')) return true;
      // Inside an open drawer the same movement means "drag to close" (gb-cloud-mobile.js)
      if (target?.closest?.('#sidebar.cloud-mobile-tree-screen-open, #mn-left-rail, #mn-right-drawer')) return true;
      if (target?.closest?.('.modal-overlay, .gb-modal-overlay, .gb-cal-modal-overlay, .link-modal-overlay, .cloud-mobile-menu-overlay, .cloud-mobile-overflow-overlay, .cloud-conflict-resolver-overlay, [role="dialog"], #ann-overlay, .ann-note, .cloud-mobile-annotationbar')) return true;
      try { return typeof ann !== 'undefined' && !!(ann.active || ann.drawing); } catch { return false; }
    };
    const resetEdgeOpen = () => {
      edgeOpen = null;
      resetEdgeIndicator();
      resetRightIndicator();
    };
    const runEdgeOpen = (side) => {
      resetEdgeOpen();
      if (side === 'right') {
        openRightDrawer();
        return;
      }
      closeRightDrawer();
      closeSheet();
      _renderLeftRail();
      window.MeldexCloudMobile?.openSidebar?.(true);
      setTimeout(_syncAll, 80);
    };
    const moveEdgeOpen = (x, y) => {
      const dx = edgeOpen.side === 'left' ? x - edgeOpen.x : edgeOpen.x - x;
      const dy = Math.abs(y - edgeOpen.y);
      if (!edgeOpen.engaged && dy > 44 && dy > dx) return resetEdgeOpen();
      if (dx > 12) {
        edgeOpen.engaged = true;
        const ind = edgeOpen.side === 'left' ? ensureEdgeIndicator() : ensureRightIndicator();
        if (ind) {
          _setHtmlIfChanged(ind, edgeOpen.side === 'left' ? _icon('folderTree', 20, '›') : _icon('panelRight', 20, '‹'));
          ind.classList.add('active');
          ind.style[edgeOpen.side] = `${Math.round(Math.min(24, -36 + dx * 0.7))}px`;
          ind.classList.toggle('ready', dx >= 60);
        }
      }
      if (dx >= 72) runEdgeOpen(edgeOpen.side);
    };
    const endEdgeOpen = (x) => {
      const { side, engaged } = edgeOpen;
      const dx = side === 'left' ? x - edgeOpen.x : edgeOpen.x - x;
      if (engaged && dx >= 60) runEdgeOpen(side);
      else resetEdgeOpen();
    };
    // Content that can still scroll in the swipe direction (wide sheets) keeps the gesture for itself
    const canScrollForEdgeSwipe = (target, side) => {
      for (let node = target; node && node !== document.body; node = node.parentElement) {
        const room = side === 'left' ? node.scrollLeft : node.scrollWidth - node.clientWidth - node.scrollLeft;
        if (room > 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
      }
      return false;
    };

    document.addEventListener('pointerdown', (e) => {
      if (edgeOpen) resetEdgeOpen();
      if (e.pointerType === 'touch' && e.isPrimary === false) return;
      if (!_isMobileActive() || _searchOpen || _sheetOpen) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Landscape keeps the vertical footer on the left edge, so the zone reaches past it
      const leftZone = document.body?.dataset?.mnLayout === 'landscape' ? 84 : 36;
      const side = e.clientX <= leftZone ? 'left' : (e.clientX >= (window.innerWidth || 390) - 36 ? 'right' : '');
      if (!side || (side === 'left' ? _isSidebarOpen() : _rightOpen) || isEdgeSwipeBlocked(e.target)) return;
      edgeOpen = { side, x: e.clientX, y: e.clientY, pointerId: e.pointerId, engaged: false, touch: false };
    }, true);
    document.addEventListener('pointermove', (e) => {
      if (!edgeOpen || e.pointerId !== edgeOpen.pointerId) return;
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) return resetEdgeOpen();
      moveEdgeOpen(e.clientX, e.clientY);
    }, true);
    document.addEventListener('pointerup', (e) => {
      if (edgeOpen && e.pointerId === edgeOpen.pointerId) endEdgeOpen(e.clientX);
    }, true);
    document.addEventListener('pointercancel', (e) => {
      if (edgeOpen && e.pointerId === edgeOpen.pointerId && !edgeOpen.touch) resetEdgeOpen();
    }, true);
    // The browser cancels pointer events once a vertical scroller claims the finger, but touch events keep coming.
    // These listeners are passive, so they never delay scrolling.
    document.addEventListener('touchstart', (e) => {
      if (!edgeOpen) return;
      if (e.touches.length !== 1) resetEdgeOpen();
      else edgeOpen.touch = !canScrollForEdgeSwipe(e.target, edgeOpen.side);
    }, { capture: true, passive: true });
    document.addEventListener('touchmove', (e) => {
      if (edgeOpen?.touch && e.touches.length === 1) moveEdgeOpen(e.touches[0].clientX, e.touches[0].clientY);
    }, { capture: true, passive: true });
    document.addEventListener('touchend', (e) => {
      if (edgeOpen?.touch && e.changedTouches.length) endEdgeOpen(e.changedTouches[0].clientX);
    }, { capture: true, passive: true });
    document.addEventListener('touchcancel', () => { if (edgeOpen) resetEdgeOpen(); }, { capture: true, passive: true });

    // 4. Horizontal swipe inside main panel & subpanel: swipe right = back, swipe left = forward (Notion style)
    let panelSwipe = null;
    const isSwipeExcludedTarget = (target) => !!target?.closest?.(
      '#bd-canvas, #pivot-view, #app-toolbar, #folder-toolbar, .csv-workbench-bar, .chat-composer-controls, .team-composer-controls, .chat-session-toolbar, .db-view-tabs, .mn-tb-scroll-btn, .mn-recent-rail, .mn-folder-pills, .gb-toolbar, .cloud-mobile-boardbar, .cloud-mobile-annotationbar, input, textarea, select, [contenteditable="true"]:focus'
    );
    document.addEventListener('pointerdown', (e) => {
      if (!_isMobileActive() || _homeOpen || _searchOpen || _sheetOpen || _rightOpen || _isSidebarOpen()) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const vw = window.innerWidth || 390;
      if (e.clientX <= 36 || e.clientX >= vw - 36) return; // edges handled above
      if (!e.target?.closest?.('#main-area, #gb-subpanel-root, .cloud-mobile-side-drawer')) return;
      if (isSwipeExcludedTarget(e.target)) return;
      // アノテートの操作中の横ドラッグ（線を引く、付箋やしっぽを動かす）は「戻る／進む」にしない。
      // 付箋のしっぽを横へ伸ばすとフォルダ画面へ切り替わっていた（2026-12-23 M-014 フォーム網羅）。
      if (document.body.classList.contains('ann-toolbar-active')
          || e.target?.closest?.('.ann-note, .ann-tail-handle')) return;
      panelSwipe = { x: e.clientX, y: e.clientY, pointerId: e.pointerId, fired: false, dir: 0 };
    }, true);

    document.addEventListener('pointermove', (e) => {
      if (!panelSwipe || panelSwipe.fired || e.pointerId !== panelSwipe.pointerId) return;
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
        panelSwipe = null;
        resetEdgeIndicator();
        resetRightIndicator();
        return;
      }
      const dx = e.clientX - panelSwipe.x;
      const dy = Math.abs(e.clientY - panelSwipe.y);
      if (dy > 44 && dy > Math.abs(dx) * 0.7) {
        panelSwipe = null;
        resetEdgeIndicator();
        resetRightIndicator();
        return;
      }
      if (Math.abs(dx) > 24 && Math.abs(dx) > dy * 1.5) {
        panelSwipe.dir = dx > 0 ? 1 : -1;
        e.preventDefault();
        if (dx > 0) {
          const ind = ensureEdgeIndicator();
          if (ind) {
            _setHtmlIfChanged(ind, _icon('chevronLeft', 22, '‹'));
            ind.classList.add('active');
            ind.style.left = `${Math.round(Math.min(20, -36 + dx * 0.55))}px`;
            ind.classList.toggle('ready', dx >= 72);
          }
        } else {
          const ind = ensureRightIndicator();
          if (ind) {
            _setHtmlIfChanged(ind, _icon('chevronRight', 22, '›'));
            ind.classList.add('active');
            ind.style.right = `${Math.round(Math.min(20, -36 + Math.abs(dx) * 0.55))}px`;
            ind.classList.toggle('ready', Math.abs(dx) >= 72);
          }
        }
      }
    }, true);

    const finishPanelSwipe = (e) => {
      if (!panelSwipe || (e && e.pointerId !== panelSwipe.pointerId)) return;
      const dx = e ? (e.clientX - panelSwipe.x) : 0;
      const dir = panelSwipe.dir;
      panelSwipe = null;
      resetEdgeIndicator();
      resetRightIndicator();
      if (dir === 1 && dx >= 72) _navigateBack();
      else if (dir === -1 && dx <= -72) _navigateForward();
    };
    document.addEventListener('pointerup', finishPanelSwipe, true);
    document.addEventListener('pointercancel', () => {
      panelSwipe = null;
      resetEdgeIndicator();
      resetRightIndicator();
    }, true);
  }

  function _bind() {
    refresh();
    _installMobileTouchInteractions();
    document.addEventListener('meldex-cloud-mobile-viewport', refresh);
    window.addEventListener('resize', refresh, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(refresh, 80), { passive: true });
    // Support preview virtual keyboard simulation via postMessage (same-origin only)
    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin) return;
      const msg = e.data;
      if (!msg || msg.type !== 'mn-preview-keyboard') return;
      const open = !!msg.open;
      const kbH = Math.max(0, Number(msg.height) || 0);
      if (open && kbH > 0) {
        const visH = Math.max(120, (window.innerHeight || 390) - kbH);
        document.documentElement.style.setProperty('--cloud-visual-vh', `${visH}px`);
        document.body.dataset.cloudMobileKeyboard = '1';
      } else {
        document.documentElement.style.setProperty('--cloud-visual-vh', `${window.innerHeight || 844}px`);
        delete document.body.dataset.cloudMobileKeyboard;
      }
      _syncAll();
    });
    document.addEventListener('focusin', _syncFormatBar, true);
    document.addEventListener('focusout', () => setTimeout(_syncFormatBar, 80), true);
    document.addEventListener('click', (e) => {
      if (!e.target?.closest?.('#mn-tree-tools-menu, #mn-tree-tools-dropdown-btn')) {
        _closeTreeToolsMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        _closeTreeToolsMenu();
        if (_sheetOpen) closeSheet();
        else if (_rightOpen) _dismissRightDrawer();
      }
    });

    // ドロップの枠・カーソル右下の表示の位置の書き換え（ドラッグ中は毎フレーム）では、ヘッダーを作り直さない（M-027）
    // PCデスクトップ表示（!_isMobileActive()）ではsubtree全体のclass/style常時監視を切断し、モバイル時のみ接続する（M-040）。
    const mo = new MutationObserver(records => {
      if (!_isMobileActive()) return;
      if (records.every(record => record.target?.closest?.('#meldex-drop-indicator,#meldex-drop-hint,.meldex-drop-ghost'))) return;
      _scheduleSync();
    });
    let subtreeConnected = false;
    const syncSubtreeObserver = () => {
      const shouldConnect = _isMobileActive();
      if (shouldConnect === subtreeConnected) return;
      subtreeConnected = shouldConnect;
      if (shouldConnect) {
        mo.observe(document.body, {
          subtree: true,
          childList: false,
          attributes: true,
          attributeFilter: ['class', 'style', 'data-cloud-mobile', 'data-cloud-mobile-keyboard'],
        });
      } else {
        mo.disconnect();
      }
    };
    const bodyFlagMo = new MutationObserver(() => {
      syncSubtreeObserver();
      _scheduleSync();
    });
    bodyFlagMo.observe(document.body, {
      subtree: false,
      childList: false,
      attributes: true,
      attributeFilter: ['data-cloud-mobile', 'data-mobile-ui', 'data-single-window', 'data-cloud-mobile-keyboard'],
    });
    document.addEventListener('meldex-cloud-mobile-viewport', syncSubtreeObserver);
    window.addEventListener('resize', syncSubtreeObserver, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(syncSubtreeObserver, 80), { passive: true });
    syncSubtreeObserver();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bind, { once: true });
  else _bind();

  window.MeldexMobileNotionUi = {
    refresh,
    openHome,
    closeHome,
    openSearch,
    closeSearch,
    openCreateSheet,
    openNoteBlockSheet,
    openAppMenuSheet,
    openMoreSheet,
    openTabsSheet,
    openFolderLayoutSheet,
    openRightDrawer,
    closeRightDrawer,
    closeSheet,
    getLayoutMode() {
      return document.body?.dataset?.mnLayout || _computeLayoutMode();
    },
    setEnabled(enabled) {
      _disabledForThisPage = !enabled;
      refresh();
    },
  };
})();
