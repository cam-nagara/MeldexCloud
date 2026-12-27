(function () {
  if (window.__MeldexCloudMobileInstalled) return;
  window.__MeldexCloudMobileInstalled = true;

  const MOBILE_QUERY = '(max-width: 1024px), (pointer: coarse)';
  const KEYBOARD_THRESHOLD = 120;
  const EDGE_SWIPE_ZONE = 28;
  const EDGE_SWIPE_MIN_X = 72;
  const EDGE_SWIPE_MAX_Y = 64;
  const MOBILE_DISMISS_MIN_X = 78;
  const MOBILE_DISMISS_MAX_Y = 72;
  // 右サイドバー（#mn-right-drawer）の transition と同じ長さ・加減速。片方だけ変えない。
  const DRAWER_SLIDE = { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
  const LOCAL_MOBILE_UI_STORAGE_KEY = 'meldex-local-mobile-ui';
  const media = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
  let _desktopToggleSidebar = null;
  let _layoutHookInstalled = false;
  let _layoutSaveHookInstalled = false;
  let _sanitizingLayout = false;
  let _lastTreeOpenAt = 0;
  let _sidebarOpenGeneration = 0;
  let _paneBackObserverInstalled = false;
  let _sidebarDrawerReturnSlot = null;
  let _suppressNextSidebarOpen = false;
  let _sidebarSlide = null;
  let _watchDrawerTouch = null;
  const _mobileCollapsedColumns = new Map();

  function _isDropboxMode() {
    return window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      || document.body?.dataset?.cloudMode === 'dropbox'
      || document.body?.dataset?.cloudMode === 'browser';
  }

  function _isLocalMobileUiAllowed() {
    try {
      return localStorage.getItem(LOCAL_MOBILE_UI_STORAGE_KEY) !== '0';
    } catch {
      return true;
    }
  }

  function _isMobileUiAllowed() {
    return _isDropboxMode() || _isLocalMobileUiAllowed();
  }

  function _isMobileViewport() {
    if (document.body?.dataset?.e2eCloudMobileForce === '1' || window.__MeldexE2ECloudMobileForce === true) return true;
    return media ? media.matches : window.innerWidth <= 1024;
  }

  function _isSingleWindow() {
    return !!window._gbSingleWindow || document.documentElement?.dataset?.singleWindow === '1';
  }

  function _isFocusedTextInput() {
    const active = document.activeElement;
    return !!active?.matches?.('input, textarea, [contenteditable="true"]');
  }

  let _switchingViewportMode = false;
  let _layoutRenderCount = 0;

  function _setDatasetFlag(name, enabled) {
    if (!document.body) return;
    if (enabled) {
      if (document.body.dataset[name] !== '1') document.body.dataset[name] = '1';
    } else if (name in document.body.dataset) delete document.body.dataset[name];
  }

  function isMobileEditingUiEnabled() {
    return _isMobileUiAllowed() && _isMobileViewport() && !_isSingleWindow();
  }

  function shouldUseSidebarDrawer() {
    return _isMobileUiAllowed() && _isMobileViewport() && !_isSingleWindow();
  }

  function _sidebarElements() {
    return {
      sidebar: document.getElementById('sidebar'),
      backdrop: document.getElementById('sidebar-backdrop'),
    };
  }

  function _isTreeScreenOpen() {
    return document.getElementById('sidebar')?.classList?.contains('cloud-mobile-tree-screen-open');
  }

  function _isSidebarDismissBlockedTarget(target) {
    // ツリーの見出し（お気に入り・最近など）は幅いっぱいの開閉ボタンなので、ここから払っても閉じられるようにする。
    // タップは横に動かないので、見出しの開閉とは混ざらない。見出しの中の小さなボタンは従来どおり除く。
    const control = target?.closest?.('button, a, input, select, textarea, [contenteditable="true"], [role="button"]');
    if (control && !control.classList.contains('sidebar-section-header')) return true;
    return !!target?.closest?.('[role="menu"], [role="dialog"], .tree-toggle, .tree-hover-btns, .tree-hover-btn');
  }

  function _iconHtml(name, size, fallback) {
    return typeof lucide === 'function'
      ? lucide(name, size || 18)
      : `<span aria-hidden="true">${fallback || ''}</span>`;
  }

  function _ensureSidebarDismissHandle(sidebar) {
    if (!sidebar || !shouldUseSidebarDrawer()) return null;
    let handle = sidebar.querySelector('.cloud-mobile-left-drawer-handle');
    if (!handle) {
      handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'cloud-mobile-drawer-handle cloud-mobile-left-drawer-handle';
      handle.dataset.e2eId = 'cloud-mobile-tree-dismiss';
      handle.title = 'フォルダツリーを左へ閉じる';
      handle.setAttribute('aria-label', 'フォルダツリーを左へ閉じる');
      handle.innerHTML = _iconHtml('chevronsLeft', 20, '‹');
      handle.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeSidebarDrawer({ reason: 'handle' });
      });
      sidebar.appendChild(handle);
    }
    return handle;
  }

  // 位置は translate だけで動かす。transform は開閉状態の指定（!important）が使っているため重ならない。
  function _setDrawerDragOffset(parts, offsetX) {
    parts.forEach((part) => { part.style.translate = `${Math.round(offsetX)}px 0`; });
  }

  // 指で動かした分を、閉じる動き（または元の位置へ戻る動き）へ滑らかにつなぐ。
  function _releaseDrawerDragOffset(parts) {
    parts.forEach((part) => {
      const from = part.style.translate;
      part.style.removeProperty('translate');
      if (from) part.animate?.([{ translate: from }, { translate: '0 0' }], DRAWER_SLIDE);
    });
  }

  function _cancelSidebarSlide() {
    const slide = _sidebarSlide;
    _sidebarSlide = null;
    if (!slide) return;
    clearTimeout(slide.timer);
    slide.animation?.cancel();
    slide.cleanup?.();
  }

  function _slideSidebarIn(sidebar) {
    const distance = sidebar.offsetLeft + sidebar.offsetWidth;
    if (!sidebar.animate || distance <= 0) return;
    const animation = sidebar.animate([{ translate: `${-distance}px 0` }, { translate: '0 0' }], DRAWER_SLIDE);
    _sidebarSlide = { animation };
  }

  // 閉じた状態への切り替えは呼び出し時に済ませ、見た目だけを左へ滑らせてから元の場所へ戻す。
  function _slideSidebarOut(sidebar, finish) {
    const distance = sidebar.offsetLeft + sidebar.offsetWidth;
    const from = sidebar.style.translate || '0 0';
    sidebar.style.removeProperty('translate');
    if (!sidebar.animate || !sidebar.offsetWidth || distance <= 0) return finish();
    const computed = getComputedStyle(sidebar);
    const pinned = { left: computed.left, width: computed.width, 'max-width': computed.width, 'pointer-events': 'none' };
    Object.entries(pinned).forEach(([name, value]) => sidebar.style.setProperty(name, value, 'important'));
    const animation = sidebar.animate([{ translate: from }, { translate: `${-distance}px 0` }], { ...DRAWER_SLIDE, fill: 'forwards' });
    const cleanup = () => {
      // 元の場所へ戻す時に、閉じた位置への transform の動きを画面に出さない。
      sidebar.style.setProperty('transition', 'none', 'important');
      Object.keys(pinned).forEach((name) => sidebar.style.removeProperty(name));
      finish();
      void sidebar.offsetWidth;
      sidebar.style.removeProperty('transition');
    };
    // 裏に回った画面では animation の完了通知が来ないため、時間で必ず片付ける。
    _sidebarSlide = { animation, cleanup, timer: setTimeout(_cancelSidebarSlide, DRAWER_SLIDE.duration + 20) };
  }

  function _openSidebarFromMobileControl(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const now = Date.now();
    if (now - _lastTreeOpenAt < 300) return false;
    _lastTreeOpenAt = now;
    return openSidebarDrawer(true);
  }

  function _openMobileMenuSheet(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (_isTreeScreenOpen()) closeSidebarDrawer({ reason: 'mobile-menu' });
    if (window.MeldexCloudMobileEditBar?.openMenu) {
      window.MeldexCloudMobileEditBar.openMenu();
      return true;
    }
    if (typeof showStatus === 'function') showStatus('スマホ用メニューを読み込み中です', true);
    return false;
  }

  function _bindMobileControlActivation(button, action) {
    let lastRunAt = 0;
    const run = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const now = Date.now();
      if (now - lastRunAt < 300) return;
      lastRunAt = now;
      action(event);
    };
    button.addEventListener('pointerup', run);
    button.addEventListener('click', run);
  }

  function closeSidebarDrawer(options = {}) {
    if (
      options.openGeneration != null
      && Number(options.openGeneration) !== _sidebarOpenGeneration
    ) {
      return false;
    }
    const { sidebar, backdrop } = _sidebarElements();
    if (!sidebar) return false;
    const mobile = shouldUseSidebarDrawer();
    const wasOpen = sidebar.classList.contains('cloud-mobile-tree-screen-open');
    // 閉じる動きの途中でもう一度呼ばれても、動きを打ち切らない。
    if (mobile && !wasOpen && _sidebarSlide?.cleanup) return true;
    _cancelSidebarSlide();
    sidebar.classList.remove('open', 'cloud-mobile-tree-screen-open');
    if (mobile) sidebar.setAttribute('aria-hidden', 'true');
    else sidebar.removeAttribute('aria-hidden');
    document.body?.classList?.remove('cloud-mobile-tree-screen-active');
    if (!mobile) sidebar.style.removeProperty('display');
    if (backdrop) {
      backdrop.classList.remove('open');
      backdrop.style.setProperty('display', 'none', 'important');
    }
    const finish = () => {
      sidebar.classList.remove('cloud-mobile-tree-screen-visible');
      _restoreSidebarDrawerHost(sidebar);
    };
    if (mobile && wasOpen) _slideSidebarOut(sidebar, finish);
    else {
      sidebar.style.removeProperty('translate');
      finish();
    }
    return true;
  }

  function _consumeSuppressedSidebarOpen() {
    if (!_suppressNextSidebarOpen) return false;
    _suppressNextSidebarOpen = false;
    return true;
  }

  function suppressNextSidebarOpen() {
    // フォルダ/シートをメインパネルへ直接開いた直後、旧来の
    // fromExplorer 経由 openFolder() 呼び出し（gb-folder.js、編集禁止）が
    // 後追いで openSidebar(false) を呼んでもドロワーを再び開かせないための
    // 一回限りの抑制フラグ。同期的に消費されなければ次tickで自動解除する。
    _suppressNextSidebarOpen = true;
    setTimeout(() => { _suppressNextSidebarOpen = false; }, 0);
  }

  function openSidebarDrawer(withFolderView) {
    if (_consumeSuppressedSidebarOpen()) return false;
    const { sidebar, backdrop } = _sidebarElements();
    if (!sidebar) return false;
    // レイアウトによる付け直しは、利用者が改めて開いた操作として扱わない。
    if (!_sanitizingLayout) _sidebarOpenGeneration += 1;
    _ensureTreeScreenHeader();
    // 画面の再計算でも呼ばれるため、すでに開いている時は動かし直さない。
    const alreadyOpen = sidebar.classList.contains('cloud-mobile-tree-screen-open');
    if (!alreadyOpen) _cancelSidebarSlide();
    _dockSidebarForDrawer(sidebar);
    sidebar.style.setProperty('display', 'flex', 'important');
    sidebar.setAttribute('aria-hidden', 'false');
    sidebar.classList.add('open', 'cloud-mobile-tree-screen-open', 'cloud-mobile-tree-screen-visible');
    document.body?.classList?.add('cloud-mobile-tree-screen-active');
    if (backdrop) {
      backdrop.style.setProperty('display', 'block', 'important');
      backdrop.classList.add('open');
    }
    window.MeldexCloudMobileExplorer?.ensure?.();
    // withFolderView は一体化UI廃止後は使用しない（フォルダツリー専用ドロワー）。
    // 引数は既存呼び出し元との互換のため残す。
    window.MeldexCloudMobileExplorer?.setMode?.('tree', { syncFromTree: true });
    if (!alreadyOpen && shouldUseSidebarDrawer()) _slideSidebarIn(sidebar);
    return true;
  }

  function _dockSidebarForDrawer(sidebar) {
    if (!shouldUseSidebarDrawer() || !document.body || !sidebar) return;
    if (sidebar.parentNode === document.body) return;
    _sidebarDrawerReturnSlot = {
      parent: sidebar.parentNode,
      nextSibling: sidebar.nextSibling,
    };
    sidebar.dataset.cloudMobileDrawerDocked = '1';
    document.body.appendChild(sidebar);
  }

  function _restoreSidebarDrawerHost(sidebar) {
    if (!sidebar || sidebar.dataset.cloudMobileDrawerDocked !== '1') return;
    const slot = _sidebarDrawerReturnSlot;
    _sidebarDrawerReturnSlot = null;
    delete sidebar.dataset.cloudMobileDrawerDocked;
    if (!slot?.parent?.isConnected || sidebar.parentNode !== document.body) return;
    if (slot.nextSibling && slot.nextSibling.parentNode === slot.parent) {
      slot.parent.insertBefore(sidebar, slot.nextSibling);
    } else {
      slot.parent.appendChild(sidebar);
    }
  }

  function toggleSidebarDrawer(withFolderView) {
    if (!shouldUseSidebarDrawer()) return false;
    const { sidebar } = _sidebarElements();
    if (sidebar?.classList?.contains('cloud-mobile-tree-screen-open') || sidebar?.classList?.contains('open')) closeSidebarDrawer({ reason: 'toggle' });
    else openSidebarDrawer(withFolderView);
    return true;
  }

  function _ensureTreeScreenHeader() {
    const sidebar = document.getElementById('sidebar');
    if (!shouldUseSidebarDrawer()) return;
    if (!sidebar) return;
    let header = sidebar.querySelector('.cloud-mobile-tree-screen-header');
    if (!header) {
      header = document.createElement('div');
      header.className = 'cloud-mobile-tree-screen-header';
      sidebar.prepend(header);
    }
    if (header.dataset.cloudMobileHeaderVersion !== '7') {
      header.dataset.cloudMobileHeaderVersion = '7';
      header.replaceChildren();

      const menuButton = document.createElement('button');
      menuButton.type = 'button';
      menuButton.className = 'cloud-mobile-tree-menu';
      menuButton.dataset.e2eId = 'cloud-mobile-tree-menu';
      menuButton.title = 'メニュー';
      menuButton.setAttribute('aria-label', 'メニューを開く');
      menuButton.innerHTML = _iconHtml('menu', 20, '≡');
      _bindMobileControlActivation(menuButton, _openMobileMenuSheet);

      const title = document.createElement('strong');
      title.className = 'cloud-mobile-tree-screen-title';
      title.textContent = 'フォルダ';

      const actions = document.createElement('div');
      actions.className = 'cloud-mobile-tree-actions';

      const addButton = document.createElement('button');
      addButton.type = 'button';
      addButton.className = 'cloud-mobile-tree-add';
      addButton.dataset.e2eId = 'cloud-mobile-tree-add';
      addButton.title = '新規作成';
      addButton.setAttribute('aria-label', '新規作成');
      addButton.innerHTML = _iconHtml('plus', 20, '+');
      _bindMobileControlActivation(addButton, (event) => {
        if (window.MeldexCloudMobileExplorer?.openCreateSheet?.(addButton)) return;
        _openMobileTreeCreateMenu(event, addButton);
      });

      const refreshButton = document.createElement('button');
      refreshButton.type = 'button';
      refreshButton.className = 'cloud-mobile-tree-refresh';
      refreshButton.dataset.e2eId = 'cloud-mobile-tree-refresh';
      refreshButton.title = 'フォルダツリーを更新';
      refreshButton.setAttribute('aria-label', 'フォルダツリーを更新');
      refreshButton.innerHTML = _iconHtml('refreshCw', 20, '↻');
      _bindMobileControlActivation(refreshButton, (event) => {
        if (typeof refreshOutlinerFromButton === 'function') return refreshOutlinerFromButton(event);
        if (typeof refreshOutliner === 'function') return refreshOutliner();
      });

      actions.appendChild(addButton);
      actions.appendChild(refreshButton);
      header.appendChild(menuButton);
      header.appendChild(title);
      header.appendChild(actions);
    }
    _ensureSidebarDismissHandle(sidebar);
  }

  function _activeTreeNodeData() {
    const selectors = [
      '#sidebar .tree-node-row.active',
      '#sidebar .tree-node-row.selected',
      '#sidebar .tree-node-row[data-active-workspace="true"]',
    ];
    for (const selector of selectors) {
      const row = document.querySelector(selector);
      const node = row?.closest?.('.tree-node');
      if (node?._nodeData) return { node, data: node._nodeData };
    }
    const firstRoot = document.querySelector('#outliner-tree > .tree-node');
    return firstRoot?._nodeData ? { node: firstRoot, data: firstRoot._nodeData } : null;
  }

  function _treeNodeCanActAsContainer(data, includeDatabase = false) {
    const type = String(data?.type || '').toLowerCase();
    return !!data?.path && (data._isRoot || type === 'folder' || (includeDatabase && type === 'database'));
  }

  function _treeNodeTargetFromData(data) {
    return { path: data.path, name: data.name || data.path.split(/[\\/]/).pop() || 'フォルダ' };
  }

  function _selectedFolderPathForTreeAction(options = {}) {
    const includeDatabase = options.includeDatabase === true;
    const active = _activeTreeNodeData();
    const data = active?.data || null;
    if (_treeNodeCanActAsContainer(data, includeDatabase)) {
      return _treeNodeTargetFromData(data);
    }
    let parent = active?.node?.parentElement?.closest?.('.tree-node') || null;
    while (parent) {
      const parentData = parent._nodeData || null;
      if (_treeNodeCanActAsContainer(parentData, includeDatabase)) {
        return _treeNodeTargetFromData(parentData);
      }
      parent = parent.parentElement?.closest?.('.tree-node') || null;
    }
    try {
      if (typeof _folderPath !== 'undefined' && _folderPath) {
        return { path: _folderPath, name: _folderPath.split(/[\\/]/).pop() || 'フォルダ' };
      }
    } catch {}
    const firstRoot = document.querySelector('#outliner-tree > .tree-node');
    if (firstRoot?._nodeData?.path) {
      const rootData = firstRoot._nodeData;
      return { path: rootData.path, name: rootData.name || rootData.path.split(/[\\/]/).pop() || 'フォルダ' };
    }
    return { path: '', name: '' };
  }

  function _openMobileTreeCreateMenu(event, anchor) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    document.querySelectorAll('.cloud-mobile-tree-create-menu').forEach(menu => menu.remove());
    const target = _selectedFolderPathForTreeAction({ includeDatabase: true });
    if (!target.path) {
      if (typeof showStatus === 'function') showStatus('作成先フォルダを選択してください', true);
      return false;
    }
    const items = [
      ['フォルダ', 'folder', 'folder'],
      ['ノート', 'page', 'fileText'],
      ['シナリオ', 'scriptnote', 'bookOpenText'],
      ['シート', 'database', 'table2'],
      ['ボード', 'board', 'presentation'],
    ];
    const filtered = window.MeldexCloudBootstrap?.filterPhase1CreateItems?.(items) || items;
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu cloud-mobile-tree-create-menu';
    menu.setAttribute('role', 'menu');
    filtered.forEach(([label, type, icon]) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gb-context-menu-item cloud-mobile-tree-create-item';
      item.setAttribute('role', 'menuitem');
      item.innerHTML = '<span class="menu-icon">' + _iconHtml(icon, 14, '') + '</span><span>' + label + '</span>';
      item.addEventListener('click', async () => {
        menu.remove();
        if (typeof addItemAt === 'function') await addItemAt(target.path, type);
      });
      menu.appendChild(item);
    });
    document.body.appendChild(menu);
    const rect = anchor?.getBoundingClientRect?.() || { left: 12, bottom: 54 };
    const z = parseFloat(document.documentElement.style.zoom) || 1;
    menu.style.left = (rect.left / z) + 'px';
    menu.style.top = (rect.bottom / z + 4) + 'px';
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    setTimeout(() => {
      const closer = (ev) => {
        if (!menu.contains(ev.target) && ev.target !== anchor) {
          menu.remove();
          document.removeEventListener('pointerdown', closer, true);
        }
      };
      document.addEventListener('pointerdown', closer, true);
    }, 0);
    return true;
  }

  function _ensurePaneTreeBackButtons() {
    if (!document.body) return;
    document.querySelectorAll('.gb-pane-tabs').forEach((tabBar) => {
      if (tabBar.closest('.settings-theme-preview-shell')) return;
      // パネル自身のタブバーだけが対象。トピックのリンク一覧など、パネル内の部品が
      // 同じ見た目のクラスを使っても戻るボタンを重複させない（安定IDが衝突する）。
      if (!tabBar.parentElement?.classList?.contains('gb-pane')) {
        Array.from(tabBar.children)
          .filter(el => el.classList?.contains('cloud-mobile-pane-tree-back'))
          .forEach(el => el.remove());
        return;
      }
      let button = Array.from(tabBar.children).find(el => el.classList?.contains('cloud-mobile-pane-tree-back'));
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'cloud-mobile-pane-tree-back';
        button.title = 'フォルダツリーへ戻る';
        button.setAttribute('aria-label', 'フォルダツリーへ戻る');
        button.innerHTML = _iconHtml('chevronLeft', 20, '＜');
        button.addEventListener('pointerdown', (event) => {
          event.stopPropagation();
        });
        _bindMobileControlActivation(button, _openSidebarFromMobileControl);
        tabBar.insertBefore(button, tabBar.firstChild);
      }
      const paneEl = tabBar.closest?.('.gb-pane');
      const paneId = paneEl?.dataset?.paneId || 'pane';
      button.dataset.e2eId = `cloud-mobile-pane-tree-back-${paneId}`;
      button.hidden = !shouldUseSidebarDrawer();

      if (paneEl && (paneEl.classList.contains('gb-pane-role-main') || paneEl.dataset.meldexRole === 'main' || paneEl.id === 'pane-main')) {
        const isMobile = document.body?.dataset?.cloudMobile === '1' || (typeof isMobileViewport === 'function' && isMobileViewport());
        let ctrls = tabBar.querySelector('.gb-pane-ctrls');
        if (isMobile) {
          if (!ctrls) {
            ctrls = document.createElement('span');
            ctrls.className = 'gb-pane-ctrls';
            tabBar.appendChild(ctrls);
          }
          let moreBtn = ctrls.querySelector('.gb-pane-more');
          if (!moreBtn) {
            moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'gb-pane-btn gb-pane-more';
            moreBtn.dataset.e2eId = `pane-${paneId}-actions`;
            moreBtn.innerHTML = typeof lucide === 'function' ? lucide('list', 12) : '操作';
            moreBtn.addEventListener('pointerdown', (e) => {
              e.stopPropagation();
              e.preventDefault();
              const node = typeof GBLayout !== 'undefined' ? GBLayout.findNode?.(GBLayout.root, paneId)?.node : null;
              if (node && typeof GBLayout._showPaneMoreButtonMenu === 'function') {
                GBLayout._showPaneMoreButtonMenu(e, node);
              }
            });
            ctrls.appendChild(moreBtn);
          }
          ctrls.classList.add('gb-pane-mobile-main-tab-ctrls');
          moreBtn.classList.add('gb-pane-mobile-tab-more');
          moreBtn.setAttribute('aria-label', 'タブ操作');
          if (!moreBtn.getAttribute('aria-haspopup')) moreBtn.setAttribute('aria-haspopup', 'menu');
        } else {
          const mobileMoreBtn = ctrls?.querySelector('.gb-pane-more.gb-pane-mobile-tab-more');
          if (mobileMoreBtn) mobileMoreBtn.remove();
        }
      }
    });
    _syncPaneSafeTopBars();
  }

  function _syncPaneSafeTopBars() {
    // 並びの切り替えの途中では測らない。作り直す前の画面をまるごと配置し直すことになる。切り替えの最後に1回そろえる。
    if (_switchingViewportMode) return;
    const tabBars = Array.from(document.querySelectorAll('#gb-layout-root .gb-pane-tabs'));
    const mobile = shouldUseSidebarDrawer();
    // PCでは上端補正を外すだけ。タブ追加直後に visualViewport を読むと
    // 表示中の本文まで同期レイアウトが必要になる。
    const visualTop = mobile ? Math.max(0, Math.round(window.visualViewport?.offsetTop || 0)) : 0;
    // Batch reads before writes, and keep an unchanged safe-area class intact.
    // MAP marker edits otherwise force full layout through every pane header.
    const updates = tabBars.map((tabBar) => {
      if (!mobile) return { tabBar, safe: false };
      const rect = tabBar.getBoundingClientRect();
      const hasTreeBack = !!tabBar.querySelector('.cloud-mobile-pane-tree-back:not([hidden])');
      return { tabBar, safe: rect.width > 0 && rect.height > 0 && (hasTreeBack || rect.top <= visualTop + 2) };
    });
    updates.forEach(({ tabBar, safe }) => {
      if (tabBar.classList.contains('cloud-mobile-safe-top-bar') === safe) return;
      if (safe) {
        tabBar.classList.add('cloud-mobile-safe-top-bar');
      } else tabBar.classList.remove('cloud-mobile-safe-top-bar');
    });
  }

  function _installPaneBackButtonObserver() {
    if (_paneBackObserverInstalled) return;
    _paneBackObserverInstalled = true;
    const root = document.getElementById('gb-layout-root') || document.body;
    if (!root) return;
    new MutationObserver(records => {
      if (!shouldUseSidebarDrawer()) return;
      // Pane chrome changes require controls; edits inside a MAP/canvas do not.
      const changed = records.some(record => record.target.closest?.('.gb-pane-tabs')
        || [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1
          && (node.matches?.('.gb-pane-tabs') || node.querySelector?.('.gb-pane-tabs'))));
      if (changed) _ensurePaneTreeBackButtons();
    }).observe(root, { childList: true, subtree: true });
  }

  function _installEdgeSwipeBack() {
    if (document.__MeldexCloudMobileEdgeSwipeInstalled) return;
    document.__MeldexCloudMobileEdgeSwipeInstalled = true;
    let swipe = null;

    const reset = () => { swipe = null; };
    const isAnnotationInteraction = (target) => {
      if (target?.closest?.('#ann-overlay, .ann-note, .cloud-mobile-annotationbar')) return true;
      try { return typeof ann !== 'undefined' && !!(ann.active || ann.drawing); } catch { return false; }
    };
    const isBlockedTarget = (target) => !!target?.closest?.('.modal-overlay, .gb-modal-overlay, .gb-cal-modal-overlay, .link-modal-overlay, .cloud-mobile-menu-overlay, .cloud-mobile-overflow-overlay, .cloud-conflict-resolver-overlay, [role="dialog"]')
      || isAnnotationInteraction(target);

    document.addEventListener('pointerdown', (event) => {
      // スマホUIでは左右の端を gb-mobile-notion-ui.js がまとめて受け持つ（二重に反応させない）。
      if (document.body?.dataset?.mobileNotionUi === '1') return;
      if (!shouldUseSidebarDrawer() || _isTreeScreenOpen() || isBlockedTarget(event.target)) return;
      if (event.pointerType === 'mouse') return;
      if (event.clientX > EDGE_SWIPE_ZONE) return;
      swipe = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        tracking: true,
      };
    }, { capture: true });

    document.addEventListener('pointermove', (event) => {
      if (!swipe || event.pointerId !== swipe.id) return;
      const dx = event.clientX - swipe.x;
      const dy = event.clientY - swipe.y;
      if (dx > 16 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        event.preventDefault();
      }
    }, { capture: true });

    document.addEventListener('pointerup', (event) => {
      if (!swipe || event.pointerId !== swipe.id) return;
      const dx = event.clientX - swipe.x;
      const dy = event.clientY - swipe.y;
      const shouldOpen = dx >= EDGE_SWIPE_MIN_X && Math.abs(dy) <= EDGE_SWIPE_MAX_Y;
      reset();
      if (shouldOpen) _openSidebarFromMobileControl(event);
    }, { capture: true });

    document.addEventListener('pointercancel', reset, { capture: true });
  }

  // 開いているドロワーと、指に付いて動く部品・閉じる向き。左右で同じ判定を使うため、ここへまとめる。
  function _openDrawerForDismiss(target) {
    const sidebar = document.getElementById('sidebar');
    const leftRail = document.getElementById('mn-left-rail');
    if (_isTreeScreenOpen() && (sidebar.contains(target) || leftRail?.contains(target))) {
      return {
        direction: -1,
        root: sidebar.contains(target) ? sidebar : leftRail,
        parts: [sidebar, leftRail].filter(Boolean),
        close: () => closeSidebarDrawer({ reason: 'gesture' }),
      };
    }
    const right = document.getElementById('mn-right-drawer');
    if (right?.classList?.contains('open') && right.contains(target)) {
      return {
        direction: 1,
        root: right,
        parts: [right],
        close: () => window.MeldexMobileNotionUi?.closeRightDrawer?.({ keepContents: true }),
      };
    }
    return null;
  }

  // 中の部品が自分で横方向の操作（横スクロール・つまみ・文字選択）を使う所では、閉じる動きを始めない。
  function _usesHorizontalGesture(target, root) {
    if (!window.getSelection?.()?.isCollapsed && String(window.getSelection?.() || '')) return true;
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (node.matches?.('canvas, [role="slider"], [draggable="true"]:not(.tree-node-row)')) return true;
      const style = getComputedStyle(node);
      if (style.touchAction === 'none') return true;
      if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(style.overflowX)) return true;
    }
    return false;
  }

  function _installSidebarDismissGesture() {
    if (document.__MeldexCloudMobileSidebarDismissInstalled) return;
    document.__MeldexCloudMobileSidebarDismissInstalled = true;
    let drag = null;

    const reset = () => {
      if (drag?.active) _releaseDrawerDragOffset(drag.drawer.parts);
      drag = null;
    };

    // 縦スクロールに指を取られると横の動きが途中で打ち切られる。開いているドロワーの中だけで、横の動きと分かった時に止める。
    const holdHorizontalTouch = (event) => {
      if (!drag || event.touches?.length !== 1 || !event.cancelable) return;
      const dx = event.touches[0].clientX - drag.x;
      const dy = event.touches[0].clientY - drag.y;
      if (drag.active || (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy) * 1.2)) event.preventDefault();
    };
    const watchTouch = (element) => {
      if (!element || element.__meldexDrawerTouchWatched) return;
      element.__meldexDrawerTouchWatched = true;
      element.addEventListener('touchmove', holdHorizontalTouch, { passive: false });
    };

    document.addEventListener('pointerdown', (event) => {
      if (!shouldUseSidebarDrawer() || !event.isPrimary) return;
      if (drag) reset();
      const drawer = _openDrawerForDismiss(event.target);
      if (!drawer) return;
      const handle = event.target?.closest?.('.cloud-mobile-left-drawer-handle');
      if (!handle) {
        if (event.pointerType === 'mouse') return;
        if (_isSidebarDismissBlockedTarget(event.target) || _usesHorizontalGesture(event.target, drawer.root)) return;
      }
      drag = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        lastX: event.clientX,
        lastTime: performance.now(),
        velocityX: 0,
        active: false,
        drawer,
      };
      if (handle) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, { capture: true });

    document.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastTime);
      drag.velocityX = (event.clientX - drag.lastX) / dt;
      drag.lastX = event.clientX;
      drag.lastTime = now;
      if (!drag.active && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) drag.active = true;
      if (!drag.active) return;
      event.preventDefault();
      event.stopPropagation();
      const { direction, parts } = drag.drawer;
      _setDrawerDragOffset(parts, direction * Math.max(0, dx * direction));
    }, { capture: true });

    document.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const current = drag;
      drag = null;
      if (!current.active) return;
      const { direction, parts, close } = current.drawer;
      // 閉じる向きへ動いた量を正にそろえる（フォルダツリーは左、右サイドバーは右）。
      const moved = (event.clientX - current.x) * direction;
      const dy = Math.abs(event.clientY - current.y);
      const dragged = moved >= MOBILE_DISMISS_MIN_X && moved > dy && dy <= MOBILE_DISMISS_MAX_Y;
      const flicked = current.velocityX * direction > 0.55 && moved > 32 && moved > dy;
      event.preventDefault();
      event.stopPropagation();
      if (!dragged && !flicked) return _releaseDrawerDragOffset(parts);
      const sidebar = document.getElementById('sidebar');
      close();
      _releaseDrawerDragOffset(parts.filter(part => part !== sidebar));
    }, { capture: true });

    document.addEventListener('pointercancel', (event) => {
      if (drag && event.pointerId === drag.id) reset();
    }, { capture: true });

    watchTouch(document.getElementById('sidebar'));
    watchTouch(document.getElementById('mn-right-drawer'));
    _watchDrawerTouch = watchTouch;
  }

  function _activePaneType(pane) {
    return pane?.tabs?.[pane.activeTabIndex]?.type || '';
  }

  function _isOutlinerPane(pane) {
    const tabs = pane?.tabs || [];
    return _activePaneType(pane) === 'outliner' || (tabs.length > 0 && tabs.every(tab => tab?.type === 'outliner'));
  }

  function _findMobileContentPane() {
    if (typeof GBLayout === 'undefined' || !GBLayout.root || typeof GBLayout.getAllPanes !== 'function') return null;
    const panes = GBLayout.getAllPanes(GBLayout.root, { activeOnly: true });
    const contentPanes = panes.filter(pane => pane.meldexRole !== 'subpanel-workspace');
    return contentPanes.find(pane => !_isOutlinerPane(pane)) || contentPanes[0] || null;
  }

  function _rememberMobileCollapsedTarget(target) {
    if (!target?.id || _mobileCollapsedColumns.has(target.id)) return;
    _mobileCollapsedColumns.set(target.id, { collapsed: !!target.collapsed });
  }

  function _setRememberedMobileCollapsedTargets(collapsed) {
    if (!_mobileCollapsedColumns.size || typeof GBLayout === 'undefined' || !GBLayout.root) return false;
    let changed = false;
    _mobileCollapsedColumns.forEach((state, id) => {
      const node = GBLayout.findNode?.(GBLayout.root, id)?.node || null;
      if (!node) return;
      const next = collapsed ? true : !!state.collapsed;
      if (node.collapsed !== next) {
        node.collapsed = next;
        changed = true;
      }
    });
    return changed;
  }

  function _restoreMobileCollapsedColumns(options = {}) {
    const changed = _setRememberedMobileCollapsedTargets(false);
    if (options.clear !== false) _mobileCollapsedColumns.clear();
    if (changed && !options.skipRender && typeof GBLayout !== 'undefined') GBLayout.render?.();
    return changed;
  }

  function _reapplyMobileCollapsedColumns() {
    if (!shouldUseSidebarDrawer()) return false;
    return _setRememberedMobileCollapsedTargets(true);
  }

  function _collapseOutlinerColumns() {
    if (!shouldUseSidebarDrawer()) return { changed: false, nextActivePaneId: '' };
    if (typeof GBLayout === 'undefined' || !GBLayout.root || typeof GBLayout.getAllPanes !== 'function') {
      return { changed: false, nextActivePaneId: '' };
    }
    const panes = GBLayout.getAllPanes(GBLayout.root);
    let changed = false;
    for (const pane of panes) {
      if (!_isOutlinerPane(pane)) continue;
      const columnId = typeof GBLayout._findColumnAncestorId === 'function'
        ? GBLayout._findColumnAncestorId(pane.id)
        : '';
      const targetInfo = columnId
        ? GBLayout.findNode?.(GBLayout.root, columnId)
        : GBLayout.findNode?.(GBLayout.root, pane.id);
      const target = targetInfo?.node;
      if (target && !target.collapsed) {
        _rememberMobileCollapsedTarget(target);
        target.collapsed = true;
        changed = true;
      }
    }
    let nextActivePaneId = '';
    const activeInfo = GBLayout.activePane ? GBLayout.findNode?.(GBLayout.root, GBLayout.activePane) : null;
    if (activeInfo?.node && (_isOutlinerPane(activeInfo.node) || activeInfo.node.meldexRole === 'subpanel-workspace')) {
      const nextPane = _findMobileContentPane();
      if (nextPane && nextPane.id !== GBLayout.activePane) {
        nextActivePaneId = nextPane.id;
      }
    }
    return { changed, nextActivePaneId };
  }

  function sanitizeLayoutForMobile() {
    if (!shouldUseSidebarDrawer()) return;
    if (_sanitizingLayout) return;
    _sanitizingLayout = true;
    try {
      const sidebar = document.getElementById('sidebar');
      const keepSidebarOpen = sidebar?.classList?.contains('open');
      const currentExplorerMode = sidebar?.dataset?.cloudMobileExplorerMode || window.MeldexCloudMobileExplorer?.getMode?.() || '';
      const keepFolderView = currentExplorerMode === 'list' || currentExplorerMode === 'panel';
      const result = _collapseOutlinerColumns();
      if (
        result.nextActivePaneId &&
        typeof GBLayout !== 'undefined' &&
        typeof GBLayout.exportLayout === 'function' &&
        typeof GBLayout.applyLayoutTree === 'function'
      ) {
        GBLayout.applyLayoutTree(GBLayout.exportLayout(), { activePaneId: result.nextActivePaneId, skipSave: true });
      } else if (result.changed && typeof GBLayout !== 'undefined') {
        GBLayout.render?.();
      }
      if (keepSidebarOpen) openSidebarDrawer(keepFolderView);
    } finally {
      _sanitizingLayout = false;
    }
  }

  function _scheduleLayoutSanitize() {
    if (!shouldUseSidebarDrawer()) return;
    setTimeout(sanitizeLayoutForMobile, 0);
    setTimeout(sanitizeLayoutForMobile, 80);
  }

  function _installSidebarOverride() {
    if (window.toggleSidebar?.__cloudMobileSidebarWrapped) return;
    _desktopToggleSidebar = window.toggleSidebar || _desktopToggleSidebar;
    const wrapped = function (withFolderView) {
      if (toggleSidebarDrawer(withFolderView)) return;
      return _desktopToggleSidebar?.apply(this, arguments);
    };
    wrapped.__cloudMobileSidebarWrapped = true;
    window.toggleSidebar = wrapped;

    const backdrop = document.getElementById('sidebar-backdrop');
    backdrop?.addEventListener('click', (event) => {
      if (!shouldUseSidebarDrawer()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      closeSidebarDrawer({ reason: 'backdrop' });
    }, true);
  }

  function _installLayoutSaveHook() {
    if (_layoutSaveHookInstalled || typeof GBLayout === 'undefined' || typeof GBLayout.saveLayout !== 'function') return;
    _layoutSaveHookInstalled = true;
    const originalSaveLayout = GBLayout.saveLayout;
    GBLayout.saveLayout = function (options) {
      if (_mobileCollapsedColumns.size && shouldUseSidebarDrawer()) {
        const restored = _restoreMobileCollapsedColumns({ skipRender: true, clear: false });
        try {
          return originalSaveLayout.call(this, { ...(options || {}), immediate: true });
        } finally {
          if (restored) _reapplyMobileCollapsedColumns();
        }
      }
      return originalSaveLayout.apply(this, arguments);
    };
  }

  function _installLayoutRenderHook() {
    if (_layoutHookInstalled || typeof GBLayout === 'undefined' || typeof GBLayout.render !== 'function') return;
    _layoutHookInstalled = true;
    const originalRender = GBLayout.render;
    GBLayout.render = function () {
      _layoutRenderCount++;
      const result = originalRender.apply(this, arguments);
      _ensurePaneTreeBackButtons();
      if (!_sanitizingLayout) setTimeout(sanitizeLayoutForMobile, 0);
      return result;
    };
  }

  function _installTreeScreenAutoClose() {
    if (document.__MeldexCloudMobileTreeAutoCloseInstalled) return;
    document.__MeldexCloudMobileTreeAutoCloseInstalled = true;
    document.addEventListener('click', (event) => {
      if (!shouldUseSidebarDrawer()) return;
      const sidebar = document.getElementById('sidebar');
      if (!sidebar?.classList?.contains('cloud-mobile-tree-screen-open')) return;
      if (event.target?.closest?.('.tree-toggle, .tree-hover-btn, .tree-hover-btns, button, input, select, textarea')) return;
      const row = event.target?.closest?.('.tree-node-row, .fav-item, .sidebar-item');
      if (!row || !sidebar.contains(row)) return;
      const node = row.closest?.('.tree-node');
      const data = node?._nodeData || row._nodeData || null;
      if (!data && !row.matches?.('.fav-item, .sidebar-item')) return;
      if (node && (event.ctrlKey || event.metaKey || event.shiftKey)) {
        // 選択を続ける入力は、直前の行タップで予約した終了より新しい意図。
        _sidebarOpenGeneration++;
        return;
      }
      // フォルダ/シート行も含め、ツリー行タップは常にドロワーを閉じる
      // （フォルダ/シートは selectFolderFromTree が主経路で即時クローズするが、
      // これは取りこぼし時の安全網として機能する）。
      const generation = _sidebarOpenGeneration;
      setTimeout(() => closeSidebarDrawer({ reason: 'tree-auto-close', openGeneration: generation }), 180);
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (document.getElementById('sidebar')?.classList?.contains('cloud-mobile-tree-screen-open')) {
        closeSidebarDrawer({ reason: 'escape' });
      }
    });
  }

  function _setRootViewportVar(name, value) {
    if (typeof setMeldexRootHeightVar === 'function') setMeldexRootHeightVar(name, value, { whileResizing: true });
    else if (document.documentElement.style.getPropertyValue(name) !== value) document.documentElement.style.setProperty(name, value);
  }

  function refreshCloudMobileViewport() {
    if (!document.body) return;
    const visualViewport = window.visualViewport || null;
    const visibleHeight = Math.max(1, Math.round(visualViewport?.height || window.innerHeight || 1));
    const offsetTop = Math.max(0, Math.round(visualViewport?.offsetTop || 0));
    const innerHeight = Math.max(1, Math.round(window.innerHeight || visibleHeight));
    const keyboardGap = visualViewport
      ? Math.max(0, Math.round(innerHeight - visibleHeight - offsetTop))
      : 0;
    // 編集バーの下端の位置（キーボードぶん）。並びの印を付ける前に読んでおき、通知と一緒に渡す。
    // 印を付けた後で読むと、その場で文書全体のスタイルを計算し直すことになる。
    const visualBottomGap = visualViewport
      ? Math.max(0, Math.round((window.innerHeight || innerHeight || visualViewport.height) - visualViewport.height - (visualViewport.offsetTop || 0)))
      : 0;

    const dropboxMode = _isDropboxMode();
    const localMobileMode = !dropboxMode && _isLocalMobileUiAllowed();
    const mobile = (dropboxMode || localMobileMode) && _isMobileViewport() && !_isSingleWindow();
    const browserLocalMode = !!window.MeldexRuntimeAdapter?.isBrowserMode?.();
    const editingUiEnabled = isMobileEditingUiEnabled();
    // スマホ向け⇔PC向けの並びが切り替わる回だけ、画面の作り直しと配置の読み取りを1回ずつにまとめる。
    // 以前は切り替えのたびに作り直しが2〜3回、画面全体の配置が3〜4回走り、ウィンドウの枠の動きが約1秒止まっていた
    // （300行のシナリオ。2026-12-24 実測）。
    const switching = (document.body.dataset.cloudMobile === '1') !== mobile && typeof GBLayout !== 'undefined' && !!GBLayout.root;
    const rendersBefore = _layoutRenderCount;
    let collapsedForSwitch = null;
    if (switching) {
      GBLayout.holdScrollSnapshotForModeSwitch?.();
      if (typeof GBPaneBridge !== 'undefined') GBPaneBridge.holdLiveScrollStatesForModeSwitch?.();
      _switchingViewportMode = true;
    }
    try {
    _setDatasetFlag('cloudMobile', mobile);
    _setDatasetFlag('cloudMobileEditingUi', editingUiEnabled);
    _setDatasetFlag('mobileUi', mobile);
    _setDatasetFlag('mobileUiLocal', mobile && (localMobileMode || browserLocalMode));
    _setDatasetFlag('mobileEditingUi', editingUiEnabled);
    if (switching && mobile && !_sanitizingLayout) {
      // フォルダツリーの列は、この後の作り直しより前にたたんでおく（たたんだ後でもう一度作り直さない）。
      const result = _collapseOutlinerColumns();
      if (result.changed && !result.nextActivePaneId) collapsedForSwitch = result;
    }
    _ensurePaneTreeBackButtons();
    const keyboardOpen = mobile && (
      visualViewport
        ? (keyboardGap > KEYBOARD_THRESHOLD || (_isFocusedTextInput() && keyboardGap > 40))
        : _isFocusedTextInput()
    );
    _setDatasetFlag('cloudMobileKeyboard', keyboardOpen);
    // 高さの変数は、電話用の表示の印を付け終えてから書く（使われていない時は動きが止まるまで見送られる）。
    _setRootViewportVar('--cloud-visual-vh', `${visibleHeight}px`);
    _setRootViewportVar('--cloud-visual-offset-top', `${offsetTop}px`);
    const detail = {
      mobile,
      editingUiEnabled,
      keyboardOpen,
      visualHeight: visibleHeight,
      offsetTop,
      innerHeight,
      keyboardGap,
      visualBottomGap,
      singleWindow: _isSingleWindow(),
      dropboxMode,
      browserLocalMode,
      localMobileMode,
    };
    window.MeldexCloudMobileState = detail;
    document.dispatchEvent(new CustomEvent('meldex-cloud-mobile-viewport', { detail }));
    if (mobile) {
      if (collapsedForSwitch && _layoutRenderCount === rendersBefore) GBLayout.render?.();
      _scheduleLayoutSanitize();
    } else {
      closeSidebarDrawer({ reason: 'viewport-disabled' });
      _restoreMobileCollapsedColumns();
    }
    } finally {
      if (switching) {
        _switchingViewportMode = false;
        _syncPaneSafeTopBars();
      }
    }
  }

  function _bind() {
    _ensureTreeScreenHeader();
    // 戻るボタンは下の refreshCloudMobileViewport がモード確定後に揃える。
    _installSidebarOverride();
    _installLayoutSaveHook();
    _installLayoutRenderHook();
    _installTreeScreenAutoClose();
    _installPaneBackButtonObserver();
    _installEdgeSwipeBack();
    _installSidebarDismissGesture();
    refreshCloudMobileViewport();
    window.addEventListener('resize', refreshCloudMobileViewport, { passive: true });
    window.addEventListener('orientationchange', refreshCloudMobileViewport, { passive: true });
    window.visualViewport?.addEventListener('resize', refreshCloudMobileViewport, { passive: true });
    window.visualViewport?.addEventListener('scroll', refreshCloudMobileViewport, { passive: true });
    if (media?.addEventListener) media.addEventListener('change', refreshCloudMobileViewport);
    else media?.addListener?.(refreshCloudMobileViewport);
    new MutationObserver(refreshCloudMobileViewport).observe(document.body, {
      attributes: true,
      attributeFilter: ['data-cloud-mode'],
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bind, { once: true });
  else _bind();

  window.MeldexCloudMobile = {
    refresh: refreshCloudMobileViewport,
    shouldUseSidebarDrawer,
    isMobileEditingUiEnabled,
    isSingleWindow: _isSingleWindow,
    getState: () => ({ ...(window.MeldexCloudMobileState || {}) }),
    openSidebar: openSidebarDrawer,
    closeSidebar: closeSidebarDrawer,
    suppressNextSidebarOpen,
    getSidebarOpenGeneration: () => _sidebarOpenGeneration,
    toggleSidebarDrawer,
    // 右サイドバーは後から作られるため、作った側から登録する。
    watchDrawerTouch: (element) => _watchDrawerTouch?.(element),
    afterLayoutApplied: _scheduleLayoutSanitize,
  };
})();
