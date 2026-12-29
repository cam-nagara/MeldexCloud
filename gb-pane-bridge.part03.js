      page: 'ノート', scriptnote: 'シナリオ', database: 'シート',
      board: 'ボード', map: 'マップ', 'form-app': 'フォーム', calendar: 'スケジュール',
      folder: 'フォルダ',
      };
      const containerId = LEGACY_CONTAINERS[toolType];
      if (!containerId) return;
      const el = document.getElementById(containerId);
      if (!el) return;
      const label = labels[toolType] || toolType;
      // 空状態オーバーレイを表示（既存コンテンツの上に）
      let emptyEl = el.querySelector('.gb-empty-state');
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'gb-empty-state';
        emptyEl.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;background:var(--bg);z-index:5;gap:12px;';
        el.style.position = 'relative';
        el.appendChild(emptyEl);
      }
      emptyEl.innerHTML = '<div style="font-size:36px;color:var(--fg2);">' + (typeof lucide === 'function' ? lucide(GBTabs.tabIcon(toolType), 48) : '') + '</div>'
        + '<div style="font-size:16px;color:var(--fg);">' + label + '</div>'
        + '<div style="font-size:13px;color:var(--fg2);">ファイルを開くか、新規作成してください</div>'
        + '<button class="gb-empty-create-btn" style="margin-top:8px;padding:6px 16px;background:var(--accent);color:var(--ui-accent-fg, var(--ui-fg-strong));border:none;border-radius:6px;cursor:pointer;font-size:13px;">+ 新規作成</button>';
      const createBtn = emptyEl.querySelector('.gb-empty-create-btn');
      createBtn.dataset.e2eId = `empty-create-${toolType}`;
      createBtn.addEventListener('click', () => {
        emptyEl.remove();
        if (typeof showAddOutlinerItem === 'function') showAddOutlinerItem(toolType);
      });
    }

    // サイドバートグル → フォルダツリーペインの開閉
    window.toggleSidebar = function() {
      if (window.MeldexCloudMobile?.toggleSidebarDrawer?.()) return;
      _openToolPane('outliner', { toggleExisting: true });
    };

    // オプションパネルトグル → 詳細タブとして開く
    window.toggleOptionPanel = function(source) {
      _openToolPane('detail', { toggleExisting: true, source });
    };
    window.toggleDetailPanel = window.toggleOptionPanel;
  }

  // ================================================================
  // 右パネル廃止 → ペインタブ化
  // ================================================================
  function _overrideRightPanel() {
    // 右パネルを非表示
    const rp = document.getElementById('right-panel');
    const rrh = document.getElementById('right-resize-handle');
    const rab = document.getElementById('activity-bar-right');
    if (rp) rp.style.display = 'none';
    if (rrh) rrh.style.display = 'none';
    // 右アクティビティバーは残す（ペインタブ開きのトリガーとして使う）

    function _syncLegacyRightPanelState(tabName) {
      const normalized = tabName === 'sticky' ? 'annotation' : tabName;
      document.querySelectorAll('#right-panel-tabs .rp-tab').forEach(tab => {
        const active = tab.dataset.rpTab === normalized;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('#right-panel .rp-content').forEach(content => {
        content.classList.toggle('active', content.id === 'rp-' + normalized);
      });
      if (typeof window._updateRabActiveState === 'function') {
        window._updateRabActiveState(normalized);
        return;
      }
      document.querySelectorAll('#activity-bar-right button').forEach(btn => {
        btn.classList.remove('active');
        btn.setAttribute('aria-pressed', 'false');
      });
      const rail = normalized ? document.getElementById('rab-' + normalized) : null;
      if (rail) {
        rail.classList.add('active');
        rail.setAttribute('aria-pressed', 'true');
      }
    }

    // toggleRightPanelTab → ペインにツールを開く
    window.toggleRightPanelTab = function(tabName, source) {
      if (!_guardRightSidebarTool(tabName, source)) return;
      _syncLegacyRightPanelState(tabName);
      _openToolPane(tabName, { toggleExisting: true, source });
    };
    window.openRightPanelTab = function(tabName, source) {
      if (!_guardRightSidebarTool(tabName, source)) return;
      _syncLegacyRightPanelState(tabName);
      _openToolPane(tabName, { source, userIntent: true });
    };
    window.toggleRightPanel = function(source) {
      if (!_guardRightSidebarTool('chat', source)) return;
      const rightPanelTypes = ['chat', 'calendar', 'history', 'annotation', 'detail'];
      let closed = 0;
      rightPanelTypes.forEach((type) => {
        for (let guard = 0; guard < 20; guard += 1) {
          const found = GBTabs.findPaneWithTab(type, '');
          if (!found) break;
          GBTabs.closeTab(found.paneId, found.tabId);
          closed += 1;
        }
      });
      if (!closed) {
        _openToolPane('chat', { source });
      }
    };

    // switchRightTab → ペインタブ切替
    window.switchRightTab = function(tabName, source) {
      if (!_guardRightSidebarTool(tabName, source)) return;
      _syncLegacyRightPanelState(tabName);
      _openToolPane(tabName, { source });
    };

    // 旧スプリットビュー → ペイン分割に置換
    let _legacySplitPair = null;
    function _nodeContainsPane(node, paneId) {
      if (!node || !paneId) return false;
      if (node.type === 'pane') return node.id === paneId;
      if (node.type === 'split') return (node.children || []).some(child => _nodeContainsPane(child, paneId));
      if (node.type === 'panelset' && Array.isArray(node.groups)) {
        return node.groups.some(group => _nodeContainsPane(group?.root, paneId));
      }
      return false;
    }
    function _findDirectParentSplit(root, paneId) {
      if (!root || !paneId) return null;
      if (root.type === 'split') {
        for (const child of (root.children || [])) {
          if (!child || !_nodeContainsPane(child, paneId)) continue;
          return _findDirectParentSplit(child, paneId) || root;
        }
        return null;
      }
      if (root.type === 'panelset' && Array.isArray(root.groups)) {
        for (const group of root.groups) {
          const found = _findDirectParentSplit(group?.root, paneId);
          if (found) return found;
        }
      }
      return null;
    }
    function _getLegacySplitPair() {
      if (!_legacySplitPair?.sourcePaneId || !_legacySplitPair?.splitPaneId) {
        _legacySplitPair = null;
        return null;
      }
      const sourcePane = GBLayout.findNode(GBLayout.root, _legacySplitPair.sourcePaneId)?.node;
      const splitPane = GBLayout.findNode(GBLayout.root, _legacySplitPair.splitPaneId)?.node;
      if (!sourcePane || !splitPane || sourcePane.type !== 'pane' || splitPane.type !== 'pane') {
        _legacySplitPair = null;
        return null;
      }
      const sourceParent = _findDirectParentSplit(GBLayout.root, sourcePane.id);
      const splitParent = _findDirectParentSplit(GBLayout.root, splitPane.id);
      if (!sourceParent || sourceParent !== splitParent) {
        _legacySplitPair = null;
        return null;
      }
      return { sourcePane, splitPane };
    }
    async function _disposePaneTabs(pane) {
      const ids = (pane?.tabs || []).map(t => t?.id).filter(Boolean);
      if (typeof flushComponentInstancesBeforeRemoval === 'function'
        && !await flushComponentInstancesBeforeRemoval(ids)) return false;
      ids.forEach(id => {
        if (typeof removeComponentInstance === 'function') {
          removeComponentInstance(id, { skipFlush: true });
        }
      });
      return true;
    }
    function _entryFromSplitArg(splitArg) {
      if (!splitArg) return null;
      if (typeof splitArg === 'object') {
        const path = splitArg.path || splitArg.dbPath || '';
        return {
          label: splitArg.label || path.split('/').pop() || '(無題)',
          type: splitArg.type || 'pivot',
          path,
        };
      }
      const path = String(splitArg || '');
      return { label: path.split('/').pop() || path || '(無題)', type: 'pivot', path };
    }
    async function _replacePaneWithEntry(pane, entry) {
      if (!pane || pane.type !== 'pane' || !entry) return false;
      if (!await _disposePaneTabs(pane)) return false;
      pane.tabs = [GBTabs.createTab(entry.label, entry.type, entry.path)];
      pane.activeTabIndex = 0;
      GBLayout.render();
      GBLayout.saveLayout();
      GBLayout.setActivePane(pane.id);
      return true;
    }
    async function _activateLegacySplitView(splitArg) {
      if (GBLayout.isMaximized()) { GBLayout.restoreMaximizedPane(); return false; }
      const requestedEntry = _entryFromSplitArg(splitArg);
      const existingPair = _getLegacySplitPair();
      if (existingPair) {
        if (requestedEntry && !await _replacePaneWithEntry(existingPair.splitPane, requestedEntry)) return false;
        return true;
      }
      const paneId = GBLayout.activePane;
      if (!paneId) return false;
      const activeTab = GBTabs.getActiveTab(paneId);
      const entry = requestedEntry || {
        label: activeTab ? activeTab.label : '(無題)',
        type: activeTab ? activeTab.type : 'welcome',
        path: activeTab ? activeTab.path : '',
      };
      const tab = GBTabs.createTab(entry.label, entry.type, entry.path);
      const newPane = GBLayout.createPaneNode(null, [tab], 0);
      const splitPaneId = GBLayout.splitPane(paneId, 'horizontal', 'right', newPane);
      if (!splitPaneId) return false;
      _legacySplitPair = { sourcePaneId: paneId, splitPaneId };
      GBLayout.setActivePane(splitPaneId);
      return true;
    }
    async function _deactivateLegacySplitView() {
      if (GBLayout.isMaximized()) { GBLayout.restoreMaximizedPane(); return false; }
      const pair = _getLegacySplitPair();
      if (!pair) return false;
      if (!await _disposePaneTabs(pair.splitPane)) return false;
      await GBLayout.removePane(pair.splitPane.id);
      _legacySplitPair = null;
      if (GBLayout.findNode(GBLayout.root, pair.sourcePane.id)?.node) {
        GBLayout.setActivePane(pair.sourcePane.id);
      }
      return true;
    }
    window.toggleSplitView = async function() {
      if (!await _deactivateLegacySplitView()) await _activateLegacySplitView();
    };
    window.activateSplitView = async function(splitArg) {
      return _activateLegacySplitView(splitArg);
    };
    window.deactivateSplitView = async function() {
      return _deactivateLegacySplitView();
    };
    window.isSplitActive = function() {
      return !!_getLegacySplitPair();
    };
    window.openInNewSplit = async function(dbPath) {
      return _activateLegacySplitView(_entryFromSplitArg(dbPath));
    };
    window.openDbInOtherPane = async function(dbPath) {
      const entry = _entryFromSplitArg(dbPath);
      const pair = _getLegacySplitPair();
      if (!pair) return _activateLegacySplitView(entry);
      const targetPane = GBLayout.activePane === pair.splitPane.id ? pair.sourcePane : pair.splitPane;
      return _replacePaneWithEntry(targetPane, entry);
    };
  }

  function _findToolPaneInAnyGroup(toolType) {
    const targetPath = '';
    function walk(node, panelsetNode, groupId) {
      if (!node) return null;
      if (node.type === 'pane') {
        const tab = (node.tabs || []).find(t => t.type === toolType && (t.path || '') === targetPath);
        return tab ? { paneId: node.id, tabId: tab.id, panelsetNode, groupId } : null;
      }
      if (node.type === 'split' && Array.isArray(node.children)) {
        for (const child of node.children) {
          const found = walk(child, panelsetNode, groupId);
          if (found) return found;
        }
      } else if (node.type === 'panelset' && Array.isArray(node.groups)) {
        for (const group of node.groups) {
          const found = walk(group?.root, node, group?.id || '');
          if (found) return found;
        }
      }
      return null;
    }
    return walk(GBLayout.root, null, '') || null;
  }

  // 右サイドバー（固定レール）にある補助パネルのタブを、表示中の対象に関係なく探す。
  // バージョン管理のように表示対象を追いかけるタブは path が空でなくなるため、path では探さない。
  function _findRightRailToolTab(toolType) {
    if (!toolType || typeof GBLayout === 'undefined' || !GBLayout.root) return null;
    function walk(node, panelsetNode, groupId, inRail) {
      if (!node) return null;
      if (node.type === 'pane') {
        if (!inRail && node.meldexRole !== 'right-sidebar') return null;
        const tab = (node.tabs || []).find(t => t.type === toolType);
        return tab ? { paneId: node.id, tabId: tab.id, panelsetNode, groupId } : null;
      }
      if (node.type === 'split' && Array.isArray(node.children)) {
        for (const child of node.children) {
          const found = walk(child, panelsetNode, groupId, inRail);
          if (found) return found;
        }
      } else if (node.type === 'panelset' && Array.isArray(node.groups)) {
        const rail = inRail || node.meldexRole === 'right-sidebar';
        for (const group of node.groups) {
          const found = walk(group?.root, node, group?.id || '', rail);
          if (found) return found;
        }
      }
      return null;
    }
    return walk(GBLayout.root, null, '', false);
  }

  function _findTabByIdInAnyGroup(tabId) {
    if (!tabId) return null;
    function walk(node, panelsetNode, groupId) {
      if (!node) return null;
      if (node.type === 'pane') {
        const tab = (node.tabs || []).find(t => t.id === tabId);
        return tab ? { paneId: node.id, tabId: tab.id, panelsetNode, groupId } : null;
      }
      if (node.type === 'split' && Array.isArray(node.children)) {
        for (const child of node.children) {
          const found = walk(child, panelsetNode, groupId);
          if (found) return found;
        }
      } else if (node.type === 'panelset' && Array.isArray(node.groups)) {
        for (const group of node.groups) {
          const found = walk(group?.root, node, group?.id || '');
          if (found) return found;
        }
      }
      return null;
    }
    return walk(GBLayout.root, null, '') || null;
  }

  function _findReusableToolHostPane() {
    const visiblePanes = typeof GBLayout.getAllPanes === 'function'
      ? GBLayout.getAllPanes(GBLayout.root, { activeOnly: true })
      : [];
    const allPanes = typeof GBLayout.getAllPanes === 'function'
      ? GBLayout.getAllPanes(GBLayout.root)
      : [];
    return visiblePanes.find(pane => pane?.id && !pane.locked && _isVersionHostPane(pane))
      || allPanes.find(pane => pane?.id && !pane.locked && _isVersionHostPane(pane))
      || null;
  }

  function _activateToolPaneMatch(match, options) {
    if (!match?.paneId || !match?.tabId) return;
    let groupChanged = false;
    if (match.panelsetNode && match.groupId && match.panelsetNode.activeGroupId !== match.groupId) {
      groupChanged = true;
      if (typeof GBPanelSet?.switchGroup === 'function') {
        GBPanelSet.switchGroup(match.panelsetNode, match.groupId, { deferRender: true });
      } else {
        match.panelsetNode.activeGroupId = match.groupId;
      }
    }
    GBTabs.activateTab(match.paneId, match.tabId, groupChanged ? { ...(options || {}), forceRender: true } : options);
  }

  const _pendingContentPaneRestores = new Map();
  function _scheduleContentPaneRestore(paneId) {
    if (!paneId || _pendingContentPaneRestores.has(paneId)) return;
    const job = { done: false, frame: null, timers: [] };
    _pendingContentPaneRestores.set(paneId, job);
    const finish = () => {
      job.done = true;
      if (_pendingContentPaneRestores.get(paneId) === job) _pendingContentPaneRestores.delete(paneId);
      if (job.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(job.frame);
      job.timers.forEach(clearTimeout);
    };
    const run = (lastAttempt = false) => {
      if (job.done) return;
      if (typeof GBLayout === 'undefined' || !GBLayout.root || !GBLayout.paneMap?.[paneId]) {
        if (lastAttempt) finish();
        return;
      }
      const paneInfo = _getPaneInfoById(paneId);
      if (!paneInfo || paneInfo.contentEl?.isConnected === false || _isToolbarUtilityView(paneInfo.activeTab?.type)) {
        if (lastAttempt) finish();
        return;
      }
      try {
        _refreshMountedPane(paneId);
        const toolbarView = _toolbarViewForTab(paneInfo.activeTab) || state.view || '';
        _ensureDbSubviewVisibleForPane(paneId, GBLayout.paneMap?.[paneId]?.contentEl || null, toolbarView, paneInfo.activeTab);
        _syncStateView();
        _mountFloatingAnnotationUi();
        if (toolbarView && typeof _updateToolbars === 'function') _updateToolbars(toolbarView);
        if (typeof replaceIcons === 'function') replaceIcons();
      } finally { finish(); }
    };
    queueMicrotask(() => run());
    if (typeof requestAnimationFrame === 'function') job.frame = requestAnimationFrame(() => run());
    job.timers.push(setTimeout(() => run(), 0), setTimeout(() => run(true), 80));
  }

  function _toolLabel(toolType) {
    return TOOL_LABELS[toolType] || toolType || '';
  }

  // ツール（chat/calendar/annotation/history等）をペインタブとして開く
  function _openToolPane(toolType, options) {
    const openOpts = options || {};
    if (toolType === 'subpanel' && window.GBIndependentSubpanel) return openOpts.toggleExisting ? window.GBIndependentSubpanel.toggle() : window.GBIndependentSubpanel.open();
    if (toolType === 'preview') {
      const paneId = window.GBPaneDefaultLayout?.resolveMainPaneId?.({ contentOnly: true });
      if (paneId) return window.openToolTab?.('preview', { paneId, preferTargetPane: true });
    }
    const operationSource = openOpts.source ?? openOpts.sourceEl ?? openOpts.sourcePaneId ?? openOpts.paneId ?? openOpts.surface;
    if (!_guardRightSidebarTool(toolType, operationSource)) return false;
    if (toolType === 'chat' && !window._gbSingleWindow && window.GBChatSidebar) {
      if (openOpts.toggleExisting && window.GBChatSidebar.isOpen?.()) {
        window.GBChatSidebar.close?.();
        return;
      }
      if (window.GBChatSidebar.open?.()) return;
    }
    const popupToolType = toolType === 'sticky' ? 'annotation' : toolType;
    const mobileSinglePane = typeof GBLayout?.isMobileLayout === 'function' && GBLayout.isMobileLayout();
    const preserveWorkActive = !mobileSinglePane && _isPassiveToolPaneTab(toolType, { type: toolType, path: '' });
    if (typeof GBDockPopup !== 'undefined') {
      if (mobileSinglePane && GBDockPopup.getCurrentPopupTarget?.()?.tabType === popupToolType) {
        if (openOpts.toggleExisting) GBDockPopup.close?.();
        else GBDockPopup.activateTabType?.(popupToolType, '');
        return;
      }
      if (openOpts.userIntent && typeof GBDockPopup.close === 'function') {
        // 明示的な表示コマンドは、一時ポップアップから本体へ戻して展開する。
        GBDockPopup.close();
      } else if (typeof GBDockPopup.activateTabType === 'function') {
        if (GBDockPopup.activateTabType(popupToolType, '')) return;
      }
    }

    // 既に開いているか確認（右サイドバーの固定パネルを最優先する）
    const existing = _findRightRailToolTab(toolType) || _findToolPaneInAnyGroup(toolType) || GBTabs.findPaneWithTab(toolType, '');
    if (existing) {
      const paneId = existing.paneId;
      const activePane = GBLayout.activePane;
      const paneElement = GBLayout.paneMap?.[paneId]?.el;
      if (mobileSinglePane && existing.panelsetNode && !paneElement?.getClientRects?.().length
          && typeof GBDockPopup !== 'undefined' && typeof GBDockPopup.open === 'function') {
        // Phone layout renders the work pane only. Reuse the existing dock
        // popup to mount this auxiliary pane without changing Desktop layout.
        const paneNode = GBLayout.findNode(GBLayout.root, paneId)?.node;
        const tabIdx = paneNode?.tabs?.findIndex(tab => tab.id === existing.tabId) ?? -1;
        if (tabIdx >= 0) {
          const contentPane = _getContentPane(activePane) || _getFileOpenPane(activePane);
          GBDockPopup.open({ panelsetNode: existing.panelsetNode, groupId: existing.groupId,
            paneNode, tab: paneNode.tabs[tabIdx], tabIdx,
            anchorEl: operationSource?.nodeType ? operationSource : document.activeElement });
          if (toolType === 'detail') _syncDetailForActivePane(contentPane || activePane);
          return existing.tabId;
        }
      }
      // toggleRightPanelTab() だけが同一ペイン時のクローズを許可する。
      // openRightPanelTab()/switchRightTab() は既存タブを必ずアクティブ化する。
      const existingVisible = typeof GBLayout.isPaneVisible === 'function'
        ? GBLayout.isPaneVisible(paneId)
        : paneId === activePane;
      // 閉じるのは「今見えている」時だけ。畳まれた右レールの中のペインがアクティブのまま残っていると、
      // 以前は「アクティブだから閉じる」になり、ツールバーの「オプションを開く」で二度と開けなかった
      // （2026-11-22 ノートの網羅テストで発見。右レールのアイコンで開き、ツールバーで閉じた後）。
      const closeExisting = openOpts.toggleExisting && existingVisible && (paneId === activePane || preserveWorkActive || !!existing.panelsetNode);
      if (!closeExisting) {
        const restorePaneId = _getContentPane(activePane) || _getFileOpenPane(activePane);
        _activateToolPaneMatch(existing, { preserveActivePane: preserveWorkActive });
        if ((openOpts.userIntent || (openOpts.toggleExisting && !existingVisible)) && typeof GBLayout?.revealPane === 'function') {
          GBLayout.revealPane(paneId, { userIntent: true, activate: !preserveWorkActive });
        }
        if (toolType === 'detail') _syncDetailForActivePane(restorePaneId || activePane);
        _scheduleContentPaneRestore(restorePaneId);
      } else if (existing.panelsetNode) {
        if (typeof GBLayout?.setNodeCollapsed === 'function') {
          GBLayout.setNodeCollapsed(existing.panelsetNode.id, true);
        } else {
          existing.panelsetNode.collapsed = true;
          if (typeof GBLayout?.render === 'function') GBLayout.render();
          if (typeof GBLayout?.saveLayout === 'function') GBLayout.saveLayout();
        }
      } else {
        GBTabs.closeTab(paneId, existing.tabId);
      }
      return;
    }

    // 新規作成
    const paneId = GBLayout.activePane;
    if (!paneId) return;
    const tab = GBTabs.createTab(_toolLabel(toolType), toolType, '');
    const newPane = GBLayout.createPaneNode(null, [tab], 0);

    if (NAV_PANE_TYPES.has(toolType)) {
      // ナビペインは常に左に配置
      const newPaneId = GBLayout.splitPane(paneId, 'horizontal', 'left', newPane);
      if (newPaneId) GBLayout.setActivePane(newPaneId);
    } else {
      // 通常ツールは右に配置
      const reusableToolPane = _findReusableToolHostPane();
      if (reusableToolPane) {
        const restorePaneId = _getContentPane(GBLayout.activePane) || _getFileOpenPane(GBLayout.activePane);
        const tabId = GBTabs.addTab(reusableToolPane.id, _toolLabel(toolType), toolType, '', null, { preserveActivePane: preserveWorkActive });
        const match = _findTabByIdInAnyGroup(tabId);
        if (match) _activateToolPaneMatch(match, { preserveActivePane: preserveWorkActive });
        if (openOpts.userIntent && typeof GBLayout?.revealPane === 'function') {
          GBLayout.revealPane(reusableToolPane.id, { userIntent: true, activate: !preserveWorkActive });
        }
        if (tabId && typeof _refreshPaneAfterTabSwitch === 'function') {
          _refreshPaneAfterTabSwitch(match?.paneId || reusableToolPane.id, {
            previousActivePane: preserveWorkActive ? null : restorePaneId,
          });
        }
        _scheduleContentPaneRestore(restorePaneId);
        return;
      }
      const sourcePaneId = _getContentPane(GBLayout.activePane) || paneId;
      const newPaneId = GBLayout.splitPane(sourcePaneId, 'horizontal', 'right', newPane);
      if (newPaneId) {
        if (!preserveWorkActive) GBLayout.setActivePane(newPaneId);
        if (openOpts.userIntent && typeof GBLayout?.revealPane === 'function') {
          GBLayout.revealPane(newPaneId, { userIntent: true, activate: !preserveWorkActive });
        }
        _refreshPaneAfterTabSwitch(newPaneId, { previousActivePane: preserveWorkActive ? null : sourcePaneId });
        _scheduleContentPaneRestore(sourcePaneId);
      }
    }
  }

  // ================================================================
  // 新規作成ドロップダウンメニュー
  // ================================================================
  function _toggleNewMenu(e) {
    const existing = document.querySelector('.gb-new-menu');
    if (existing) { existing.remove(); return; }

    const menu = document.createElement('div');
    menu.className = 'gb-new-menu gb-context-menu';
    const items = [
      ['ノート', 'page', () => openToolTab('page')],
      ['シナリオ', 'bookOpenText', () => openToolTab('scriptnote')],
      ['シート', 'db', () => openToolTab('database')],
      ['ボード', 'presentation', () => openToolTab('board')],
      ['フォーム', 'clipboardList', () => openToolTab('form-app')],
      ['マップ', 'map', () => openToolTab('map')],
      ['スケジュール', 'calendar', () => openToolTab('calendar')],
      ['---'],
      ['フォルダ', 'folder', () => openToolTab('folder')],
      ['XLSX取込', (typeof uiTransferIconName === 'function' ? uiTransferIconName('import') : 'download'), () => { if (typeof importXlsxToOutliner === 'function') importXlsxToOutliner(); }],
      ['ゴミ箱', 'trash2', () => { if (typeof showTrashModal === 'function') showTrashModal(); }],
    ];
    for (const item of items) {
      if (item[0] === '---') {
        const s = document.createElement('div');
        s.style.cssText = 'height:1px;background:var(--border);margin:4px 0;';
        menu.appendChild(s);
        continue;
      }
      const mi = document.createElement('div');
      mi.style.cssText = 'padding:5px 14px;cursor:pointer;font-size:13px;white-space:nowrap;display:flex;align-items:center;gap:6px;';
      mi.innerHTML = (typeof lucide === 'function' ? lucide(item[1], 14) : '') + ' ' + item[0];
      mi.onmouseenter = () => { mi.style.background = 'var(--bg4)'; };
      mi.onmouseleave = () => { mi.style.background = ''; };
      mi.addEventListener('click', () => { menu.remove(); item[2](); });
      menu.appendChild(mi);
    }

    document.body.appendChild(menu);
    const btn = (e && e.target) ? e.target.closest('button') || document.getElementById('btn-new-menu') : document.getElementById('btn-new-menu');
    const rect = btn.getBoundingClientRect();
    { const z = _getZoom(); menu.style.left = (rect.left / z) + 'px'; menu.style.top = (rect.bottom / z + 2) + 'px'; }
    requestAnimationFrame(() => {
      const z = _getZoom(); const mr = menu.getBoundingClientRect();
      if (mr.bottom > window.innerHeight) menu.style.top = ((window.innerHeight - mr.height - 4) / z) + 'px';
      if (mr.right > window.innerWidth) menu.style.left = ((window.innerWidth - mr.width - 4) / z) + 'px';
    });
    setTimeout(() => {
      document.addEventListener('pointerdown', function cl(ev) {
        if (!menu.contains(ev.target) && ev.target !== btn) { menu.remove(); document.removeEventListener('pointerdown', cl, true); }
      }, true);
    }, 0);
  }

  // ================================================================
  // キーボードルーティング
  // ================================================================
  function _setupKeyboardRouting() {
    // Ctrl+Shift+M, Ctrl+W → gb-shortcuts.js の中央ハンドラに移行済み
    // コンポーネントへのキー委譲のみ残存
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented) return;
      const activeTab = GBTabs.getActiveTab();
      if (activeTab) {
        const component = getComponentInstance(activeTab.id);
        if (component && component.handleKeyDown && component.handleKeyDown(e)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    });
  }

  function _capturePaneComponentStates(pane) {
    for (const tab of (pane?.tabs || [])) {
      const comp = getComponentInstance(tab.id);
      if (!comp || typeof comp.getState !== 'function') continue;
      // 種類が変わった後の古い部品の状態を、開き替え先のタブへ書き戻さない。
      if (!_componentMatchesTab(comp, tab)) continue;
      try {
        tab.state = comp.getState();
      } catch (e) {
        console.warn('[PaneBridge] getState failed:', tab.id, e);
      }
    }
  }

  function _refreshMountedPane(paneId, options) {
    if (typeof GBLayout === 'undefined' || !GBLayout.root || !paneId) return;
    const pane = GBLayout.findNode?.(GBLayout.root, paneId)?.node || null;
    if (!pane || pane.type !== 'pane') return;
    _capturePaneComponentStates(pane);
    _mountPaneContent(pane, options);
  }

  function _mountVirtualPane(pane, contentEl, options) {
    if (typeof GBLayout === 'undefined' || !pane?.id || !contentEl) return false;
    const paneMap = GBLayout.paneMap;
    if (!paneMap) return false;
    const surface = options?.surface || 'subpanel';
    paneMap[pane.id] = {
      node: pane,
      el: contentEl.closest?.('.gb-subpanel') || contentEl,
      contentEl,
      surface,
    };
    _mountPaneContent(pane, { ...(options || {}), surface });
    return true;
  }

  function _refreshPaneAfterTabSwitch(paneId, options) {
    if (typeof GBLayout === 'undefined' || !GBLayout.root) return;
    _refreshMountedPane(paneId, options);
    const previousActivePane = options?.previousActivePane || null;
    if (previousActivePane && previousActivePane !== paneId) {
      _refreshMountedPane(previousActivePane);
    }
    // タブ切替でアクティブタブが変わった分、戻る/進むボタンの表示もタブ単位の履歴へ
    // 追随させる（②タブ別ナビ履歴、2026-07-21）。activateTab の高速経路（タブDOM再構築を
    // 伴わない場合）・パネルセットのグループ切替・ペイン間 moveTab はいずれもここを
    // 通るため、この1箇所に集約する。
    if (typeof GBLayout.updatePaneNavButtons === 'function') {
      GBLayout.updatePaneNavButtons(paneId);
      if (previousActivePane && previousActivePane !== paneId) {
        GBLayout.updatePaneNavButtons(previousActivePane);
      }
    }
    _syncStateView();
    // 取り消し・やり直しの対象スコープをアクティブタブへ追随させる（パネル取り違え対策）
    if (typeof _meldexSyncActiveTabHistoryScope === 'function') _meldexSyncActiveTabHistoryScope();
    _mountFloatingAnnotationUi();
    const detailSourcePaneId = _isDetailSyncSourcePane(paneId) ? paneId : (GBLayout.activePane || paneId);
    _syncDetailForActivePane(detailSourcePaneId);
    window.MeldexTagManagement?.flushDeferredTargetSync?.();
    window._flushDeferredFileInfoPanel?.();
    document.dispatchEvent(new CustomEvent('meldex:right-rail-revealed'));
    _syncFollowingVersionTabs();
    _syncToolButtonStates();
    if (typeof GBAppLayouts !== 'undefined' && typeof GBAppLayouts.syncButtons === 'function') {
      GBAppLayouts.syncButtons();
    }
    if (typeof replaceIcons === 'function') replaceIcons();
  }

  function _retractPaneContent(paneId) {
    const contentEl = GBLayout?.paneMap?.[paneId]?.contentEl || null;
    if (!contentEl) return false;
    _retractLegacyFromPane(contentEl);
    return true;
  }

  async function _disposeLayoutTreeComponents(node) {
    const ids = [];
    (function collect(current) {
      if (!current) return;
      if (current.type === 'pane') {
        (current.tabs || []).forEach(tab => { if (tab?.id) ids.push(tab.id); });
      } else if (current.type === 'split') {
        (current.children || []).forEach(collect);
      } else if (current.type === 'panelset' && Array.isArray(current.groups)) {
        current.groups.forEach(group => collect(group?.root));
      }
    })(node);
    if (typeof flushComponentInstancesBeforeRemoval === 'function'
      && !await flushComponentInstancesBeforeRemoval(ids)) return false;
    ids.forEach(id => {
      if (typeof removeComponentInstance === 'function') {
        removeComponentInstance(id, { skipFlush: true });
      }
    });
    return true;
  }

  async function _resetDefaultLayout(options) {
    const before = !options?.skipHistory && typeof GBLayout.captureLayoutSnapshot === 'function'
      ? GBLayout.captureLayoutSnapshot()
      : null;
    if (!await _disposeLayoutTreeComponents(GBLayout.root)) return false;
    _buildDefaultLayout(GBLayout.createPaneNode('pane-main', [], -1));
    if (before && typeof GBLayout.pushLayoutHistory === 'function') {
      GBLayout.pushLayoutHistory('レイアウト: 初期化', before, GBLayout.captureLayoutSnapshot(), '標準レイアウトへ戻す');
    }
    return true;
  }

  // ================================================================
  // 右サイドバー補助操作の制限（サブパネル内）
  //
  // 計画書「右サイドバー操作の制限」節: オプション・ビューワー・バージョン管理・
  // チャット・ヒストリー・アノテート・タグ・別サブパネルを開く操作は、
  // サブパネル内では使用できない。メインパネルからは従来どおり。
  // ================================================================
  const RIGHT_SIDEBAR_RESTRICTED_TOOLS = new Set([
    'detail', 'preview', 'version', 'chat', 'history',
    'annotation', 'sticky', 'tags', 'subpanel',
  ]);

  function _surfaceOfElement(el) {
    if (!el || typeof el.closest !== 'function') return 'main';
    if (el.closest('.gb-subpanel')) return 'subpanel';
    return 'main';
  }

  function _surfaceOfPaneId(paneId) {
    const info = GBLayout?.paneMap?.[paneId];
    if (!info) return 'main';
    if (info.surface === 'subpanel') return info.surface;
    return _surfaceOfElement(info.contentEl || info.el);
  }

  // source は DOM要素／paneId文字列／surface文字列／それらを持つoptions風オブジェクト／
  // 省略のいずれかを受け付ける。
  // 省略時は現在のフォーカス位置（document.activeElement）で判定する
  // （計画書「判定はフォーカス位置 or 操作対象paneのsurface」に対応）。
  function _surfaceOf(source) {
    if (source == null) {
      return _surfaceOfElement(typeof document !== 'undefined' ? document.activeElement : null);
    }
    if (typeof source === 'string') {
      if (source === 'main' || source === 'subpanel') return source;
      return _surfaceOfPaneId(source);
    }
    if (source.nodeType) return _surfaceOfElement(source);
    if (typeof source === 'object') {
      if (source.surface === 'main' || source.surface === 'subpanel') {
        return source.surface;
      }
      const nestedSource = source.source ?? source.sourceEl ?? source.sourcePaneId
        ?? source.paneId ?? source.target;
      if (nestedSource != null && nestedSource !== source) return _surfaceOf(nestedSource);
    }
    return 'main';
  }

  function _canUseRightSidebarTools(surface) {
    return surface !== 'subpanel' || (typeof window !== 'undefined' && !!window.GBIndependentSubpanel);
  }

  function _isRightSidebarRestrictedTool(toolType) {
    return RIGHT_SIDEBAR_RESTRICTED_TOOLS.has(toolType);
  }

  function _surfaceStatusLabel(surface) {
    return surface === 'subpanel' ? 'サブパネル' : '作業領域';
  }

  // 右サイドバー補助操作（オプション/ビューワー/バージョン管理/チャット/タイマー/
  // ヒストリー/アノテート/タグ/サブパネルを開く）の可否を判定する。制限対象で、かつ
  // サブパネル内からの呼び出しであれば false を返し、短いステータス
  // 通知を出す。呼び出し側はこの戻り値が true の場合のみ処理を継続すること。
  function _guardRightSidebarTool(toolType, source) {
    if (!RIGHT_SIDEBAR_RESTRICTED_TOOLS.has(toolType)) return true;
    const surface = _surfaceOf(source);
    if (_canUseRightSidebarTools(surface)) return true;
    if (typeof showStatus === 'function') {
      showStatus(_surfaceStatusLabel(surface) + '内では使えません', true);
    }
    return false;
  }

  // ================================================================
  // Public API
  // ================================================================
  return {
    init,
    rememberDetailTab: _rememberDetailTab,
    rememberFolderViewport() {
      const id = _getTabContainerId('folder');
      _captureLiveScrollState(id, document.getElementById(id));
    },
    rememberChatViewport() {
      const id = _getTabContainerId('chat');
      _captureLiveScrollState(id, document.getElementById(id));
    },
    restoreChatViewport() {
      const id = _getTabContainerId('chat');
      const binding = _legacyLiveBindings.get(id);
      const tab = binding && _findTabById(binding.tabId);
      const saved = tab && _getLegacyUiState(tab);
      const root = document.getElementById(id);
      const messages = root?.querySelector('#chat-messages');
      if (!messages?.getClientRects().length || saved?.chatContextKey !== _chatViewportContextKey()) return false;
      const position = saved.scrolls?.find(item => item.selector === '#chat-messages');
      if (!position) return false;
      messages.scrollTop = position.top;
      messages.scrollLeft = position.left;
      // スマホ幅では、開いた直後に入力欄の上の編集バーが出て本文の高さが縮む。
      // 縮む前は保存した位置まで届かず手前で止まるので、高さが変わった時に一度だけ戻し直す。
      // 監視はチャット本文だけ・1回だけで、利用者が動かした後や1秒後には何もしない。
      if (messages.scrollTop < position.top - 0.5 && typeof ResizeObserver === 'function') {
        const clamped = messages.scrollTop;
        let observer = null;
        const stop = () => { observer?.disconnect(); observer = null; };
        observer = new ResizeObserver(() => {
          if (!messages.isConnected || Math.abs(messages.scrollTop - clamped) > 0.5) { stop(); return; }
          messages.scrollTop = position.top;
          if (messages.scrollTop >= position.top - 0.5) stop();
        });
        observer.observe(messages);
        setTimeout(stop, 1000);
      }
      return true;
    },
    sheetHistorySnapshot: _sheetHistorySnapshot,
    mountAllPanes: _mountAllPanes,
    mountFloatingAnnotationUi: _mountFloatingAnnotationUi,
    mountVirtualPane: _mountVirtualPane,
    activateFileOpenPane: _activateFileOpenPane,
    activateAnnotationFabForPane: _activateAnnotationFabForPane,
    getAnnotationContentPaneInfo: _getAnnotationContentPaneInfo,
    getCurrentAnnotationTarget: _getCurrentAnnotationTarget,
    getCurrentOpenTargetInfo: _getAnnotationContentPaneInfo,
    getCurrentOpenTarget: _getCurrentAnnotationTarget,
    rememberAnnotationTargetForPane: _rememberAnnotationTargetForPane,
    refreshPaneAfterTabSwitch: _refreshPaneAfterTabSwitch,
    syncFollowingVersionTabs: _syncFollowingVersionTabs,
    retractPaneContent: _retractPaneContent,
    invalidateLegacyRenderState: _invalidateLegacyRenderState,
    toolLabel: _toolLabel,
    toggleNewMenu: _toggleNewMenu,
    clearDetailPaneShell: _clearDetailPaneShell,
    resetDefaultLayout: _resetDefaultLayout,
    surfaceOf: _surfaceOf,
    canUseRightSidebarTools: _canUseRightSidebarTools,
    isRightSidebarRestrictedTool: _isRightSidebarRestrictedTool,
    guardRightSidebarTool: _guardRightSidebarTool,
    // レイアウト初回マウントの完了を待つ。後続の他面操作と初回読込を混同しない。
    holdLiveScrollStatesForModeSwitch: _holdLiveScrollStatesForModeSwitch,
    async whenSettled() {
      while (_legacyLoadJobs.size) await Promise.all([..._legacyLoadJobs.values()].map(job => job.promise));
    },
    get initialized() { return _initialized; },
  };
})();
