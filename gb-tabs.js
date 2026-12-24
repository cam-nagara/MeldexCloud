/* ==============================
   gb-tabs.js: ペイン内タブ管理（v5.0）
   ============================== */

const GBTabs = (() => {
  let _tabIdCounter = 0;

  const TAB_ICONS = {
    pivot: 'db', tree: 'listTree', gallery: 'db', blog: 'db', kanban: 'db', timeline: 'db',
    media: 'galleryThumbnails', html: 'globe',
    chart: 'db', graph: 'db', compare: 'columns',
    search: 'search', scriptnote: 'bookOpenText', 'form-app': 'clipboardList', map: 'map', version: 'gitBranch',
  };
  const SINGLETON_TOOL_TYPES = new Set(['chat', 'annotation', 'history', 'detail', 'outliner', 'search']);

  function tabIcon(type) {
    if (typeof uiTypeIconName === 'function') {
      const shared = uiTypeIconName(type);
      if (shared) return shared;
    }
    return TAB_ICONS[type] || 'page';
  }

  function createTab(label, type, path, state) {
    return {
      id: 'tab-' + (++_tabIdCounter),
      type: type || 'page',
      label: label || '(無題)',
      path: path || '',
      icon: tabIcon(type),
      state: state || {},
      // タブごとの戻る/進む履歴（②タブ別ナビ履歴、2026-07-21）。
      // 旧版は pane.navHistory/pane.navIndex を使用していたが、タブ複数時に
      // 履歴が混線するため廃止し、タブ単位で保持する。
      navHistory: [],
      navIndex: -1,
    };
  }

  function _ensurePaneVisible(paneId) {
    if (!paneId || typeof GBLayout === 'undefined') return false;
    if (typeof GBLayout.revealPane === 'function') {
      // フォーカス変更は各操作のsetActivePaneで行う。revealPaneの返値に
      // フォーカス変更が混ざると、表示寸法が同じでも全画面再描画してしまう。
      return !!GBLayout.revealPane(paneId, { deferRender: true, activate: false });
    }
    const paneInfo = GBLayout.findNode?.(GBLayout.root, paneId);
    if (paneInfo?.node?.collapsed) {
      paneInfo.node.collapsed = false;
      return true;
    }
    return false;
  }

  function _updatePaneTabDom(paneId, tabId) {
    const paneEl = GBLayout.paneMap?.[paneId]?.el;
    if (!paneEl) return false;
    const tabs = paneEl.querySelectorAll(':scope > .gb-pane-tabs .gb-tab[data-tab-id]');
    if (!tabs.length) return false;
    tabs.forEach(el => el.classList.toggle('active', el.dataset.tabId === tabId));
    return true;
  }

  function _activateTabFast(paneId, tabId, revealed) {
    if (revealed) return false;
    if (typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.refreshPaneAfterTabSwitch !== 'function') return false;
    if (!GBLayout.paneMap?.[paneId]?.contentEl) return false;
    if (typeof GBLayout.isMobileLayout === 'function' && GBLayout.isMobileLayout()) return false;
    return _updatePaneTabDom(paneId, tabId);
  }

  function _refreshPaneTabsFast(paneIds, { allowActiveMobilePane = false } = {}) {
    if (typeof GBLayout.refreshPaneTabs !== 'function') return false;
    if (GBLayout.isMobileLayout?.() && (!allowActiveMobilePane || paneIds !== GBLayout.activePane)) return false;
    const ids = Array.isArray(paneIds) ? paneIds : [paneIds];
    for (const id of ids) {
      if (!GBLayout.paneMap?.[id]?.contentEl) return false;
    }
    for (const id of ids) {
      if (!GBLayout.refreshPaneTabs(id)) return false;
    }
    return true;
  }

  function _visiblePanes() {
    if (typeof GBLayout.getAllPanes !== 'function') return [];
    try { return GBLayout.getAllPanes(GBLayout.root, { activeOnly: true }); } catch {}
    return GBLayout.getAllPanes(GBLayout.root);
  }

  function _findVisibleTab(predicate) {
    const allPanes = _visiblePanes();
    for (const p of allPanes) {
      const ex = (p.tabs || []).find(predicate);
      if (ex) return { paneId: p.id, tab: ex };
    }
    return null;
  }

  function _cleanTreePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function _pathTailLabel(path, fallback) {
    const clean = _cleanTreePath(path);
    return clean.split('/').filter(Boolean).pop() || fallback || 'フォルダ';
  }

  function _parentFolderPath(path) {
    const clean = _cleanTreePath(path);
    const index = clean.lastIndexOf('/');
    return index > 0 ? clean.slice(0, index) : '';
  }

  function _selectedOutlinerNodeData() {
    if (typeof document === 'undefined') return null;
    const activeSelector = '#outliner-tree .tree-node-row.active, #body-home .tree-node-row.active, #body-workspaces .tree-node-row.active';
    const selectedSelector = '#outliner-tree .tree-node-row.selected, #body-home .tree-node-row.selected, #body-workspaces .tree-node-row.selected';
    const rows = Array.from(document.querySelectorAll(activeSelector));
    const fallbackRows = rows.length ? rows : Array.from(document.querySelectorAll(selectedSelector));
    const row = fallbackRows[fallbackRows.length - 1] || null;
    const node = row?.closest?.('.tree-node') || null;
    return node?._nodeData || null;
  }

  function _folderFallbackTargetFromSelection() {
    const data = _selectedOutlinerNodeData();
    const path = _cleanTreePath(data?.path || '');
    if (!path) return null;
    const type = data?.type || '';
    if (data?._isRoot || type === 'folder' || type === 'database') {
      return {
        label: data?.name || _pathTailLabel(path, 'フォルダ'),
        path,
        selectedPath: path,
      };
    }
    const parentPath = _parentFolderPath(path);
    if (!parentPath) return null;
    return {
      label: _pathTailLabel(parentPath, 'フォルダ'),
      path: parentPath,
      selectedPath: path,
    };
  }

  function _isMainWorkPane(pane, allPanes) {
    if (!pane) return false;
    if ((allPanes || []).length <= 1) return true;
    return pane.meldexRole === 'main' || pane.id === 'pane-main';
  }

  function _restoreFolderFallbackTab(pane) {
    if (!pane || (pane.tabs || []).length > 0) return false;
    const target = _folderFallbackTargetFromSelection();
    const tab = createTab(
      target?.label || 'フォルダ',
      'folder',
      target?.path || '',
      target ? { folderPath: target.path, selectedPath: target.selectedPath } : { initialFolderPrompt: true }
    );
    pane.tabs = [tab];
    pane.activeTabIndex = 0;
    return true;
  }

  // ペインにタブを追加
  function addTab(paneId, label, type, path, state, options) {
    const opts = options || {};
    const initialPaneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!initialPaneInfo) return null;
    const initialPane = initialPaneInfo.node;
    const preferTargetPane = !!opts.preferTargetPane;
    // 「メインパネルで開く」昇格専用（2026-07-31計画）。true の場合、既存タブや
    // 他ペインの同一ファイル・同種タブを一切再利用せず、必ず新しいタブを作る。
    const forceNewTab = !!opts.forceNewTab;

    // メインパネル固定など、呼び出し元が明示したパネルを優先する場合は、
    // 他パネルに残った同種タブで開き先が横取りされないよう対象パネル内だけ再利用する。
    // forceNewTab指定時はこの再利用もスキップする。
    if (preferTargetPane && !forceNewTab) {
      const existingTargetTab = (initialPane.tabs || []).find(t => {
        if (path) return t.path === path && t.type === type;
        return !t.path && t.type === type;
      });
      if (existingTargetTab) {
        if (state && typeof state === 'object' && Object.keys(state).length) {
          existingTargetTab.state = { ...(existingTargetTab.state || {}), ...state };
        }
        activateTab(paneId, existingTargetTab.id, opts);
        return existingTargetTab.id;
      }
    }

    // 同じpath+typeのタブがあればそちらをアクティブに（全ペイン横断）
    if (path && !forceNewTab) {
      const existing = preferTargetPane ? null : _findVisibleTab(t => t.path === path && t.type === type);
      if (existing) {
        if (state && typeof state === 'object' && Object.keys(state).length) {
          existing.tab.state = { ...(existing.tab.state || {}), ...state };
        }
        activateTab(existing.paneId, existing.tab.id, opts);
        return existing.tab.id;
      }
    }
    if (!path && SINGLETON_TOOL_TYPES.has(type) && !opts.forceNewToolTab && !forceNewTab) {
      const existing = preferTargetPane ? null : _findVisibleTab(t => !t.path && t.type === type);
      if (existing) {
        activateTab(existing.paneId, existing.tab.id, opts);
        return existing.tab.id;
      }
    }

    let targetPaneId = paneId;
    if (typeof GBLayout.isPaneLocked === 'function' && GBLayout.isPaneLocked(targetPaneId)) {
      const fallbackPane = typeof GBLayout.findFirstUnlockedPane === 'function' ? GBLayout.findFirstUnlockedPane(targetPaneId) : null;
      if (fallbackPane?.id) {
        targetPaneId = fallbackPane.id;
      } else {
        if (typeof showStatus === 'function') showStatus('ロック中のパネルには新しいタブを追加できません', true);
        return null;
      }
    }

    const paneInfo = GBLayout.findNode(GBLayout.root, targetPaneId);
    if (!paneInfo) return null;
    const pane = paneInfo.node;

    if (!path && targetPaneId !== paneId && !forceNewTab) {
      const existingToolTab = (pane.tabs || []).find(t => t.type === type && !t.path);
      if (existingToolTab) {
        activateTab(targetPaneId, existingToolTab.id, opts);
        return existingToolTab.id;
      }
    }

    const tab = createTab(label, type, path, state);
    if (type === 'folder' && opts.folderSurface) {
      Object.defineProperty(tab, '_folderSurface', { value: opts.folderSurface, configurable: true });
    }
    // 新規フォームだけ、画面の取り付け前に自身の読込を開始する。既存タブの
    // 再利用・ロック拒否は上で処理済み。Promiseや本文は保存するタブ状態へ含めない。
    if (type === 'form-app' && path && typeof FormAppComponent !== 'undefined'
        && typeof FormAppComponent.prepareOpenRead === 'function') {
      const supplied = opts.formOpenRead;
      const read = supplied?.path === path && FormAppComponent._preparedOpenReads?.has(supplied)
        ? supplied : FormAppComponent.prepareOpenRead(path);
      if (read) Object.defineProperty(tab, '_formOpenRead', { value: read, configurable: true });
    }
    pane.tabs.push(tab);
    pane.activeTabIndex = pane.tabs.length - 1;
    // 移したフォルダはタブ列を描く前に並べる。従来の並べ替え履歴は残す。
    const insert = opts.folderSurface && Number.isInteger(opts.folderInsertIndex)
      && opts.folderInsertIndex >= 0 && opts.folderInsertIndex < pane.activeTabIndex;
    const orderBefore = insert ? GBLayout.captureLayoutSnapshot?.() : null;
    if (insert) {
      pane.tabs.pop();
      pane.tabs.splice(opts.folderInsertIndex, 0, tab);
      pane.activeTabIndex = opts.folderInsertIndex;
    }
    const previousActivePane = GBLayout.activePane;
    const revealed = _ensurePaneVisible(targetPaneId);
    const fastAdded = !revealed && _refreshPaneTabsFast(targetPaneId);
    if (!fastAdded) GBLayout.render();
    GBLayout.saveLayout({ immediate: true });
    if (!opts.preserveActivePane) GBLayout.setActivePane(targetPaneId, fastAdded ? { skipCallback: true } : undefined);
    if (fastAdded && typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
      GBPaneBridge.refreshPaneAfterTabSwitch(targetPaneId, {
        previousActivePane: opts.preserveActivePane ? null : previousActivePane,
      });
    }

    if (orderBefore) {
      orderBefore.activePaneId = GBLayout.activePane;
      GBLayout.pushLayoutHistory?.('レイアウト: タブ移動', orderBefore, GBLayout.captureLayoutSnapshot(), tab.label || tab.path || '');
    }
    return tab.id;
  }

  function _retargetChangesContent(tab, patch) {
    const p = patch || {};
    const has = key => Object.prototype.hasOwnProperty.call(p, key);
    const nextType = has('type') ? (p.type || 'page') : tab.type;
    const nextPath = has('path') ? (p.path || '') : (tab.path || '');
    // 作成直後の空のタブへファイルを割り当てるだけの更新は開き替えではない。
    return nextType !== tab.type || (!!tab.path && nextPath !== tab.path);
  }

  function _releaseComponentForRetarget(tab, patch, opts) {
    if (opts.keepComponent === true || !_retargetChangesContent(tab, patch)) return true;
    if (typeof getComponentInstance !== 'function' || !getComponentInstance(tab.id)) return true;
    if (typeof removeComponentInstance !== 'function') return true;
    return removeComponentInstance(tab.id, { skipFlush: opts.componentFlushed === true }) !== false;
  }

  // 開き替えの前に前の部品の未保存分を保存する。保存できなければ false（タブは元のまま）。
  async function flushTabBeforeRetarget(paneId, tabId, patch) {
    const pane = GBLayout.findNode(GBLayout.root, paneId)?.node;
    const tab = (pane?.tabs || []).find(t => t.id === tabId);
    if (!tab || !_retargetChangesContent(tab, patch)) return true;
    if (typeof getComponentInstance !== 'function' || !getComponentInstance(tabId)) return true;
    if (typeof flushComponentInstancesBeforeRemoval !== 'function') return true;
    return await flushComponentInstancesBeforeRemoval([tabId]);
  }

  function updateTab(paneId, tabId, patch, options) {
    const opts = options || {};
    const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!paneInfo) return false;
    const pane = paneInfo.node;
    const tab = (pane.tabs || []).find(t => t.id === tabId);
    if (!tab) return false;
    // 同じタブで別の種類・別のファイルへ開き替える時は、前の画面部品をここで片付ける。
    // 部品はタブIDごとに1つ保持されるため、残すと前のアプリの画面・ツールバーが重なり、
    // 同じ種類なら前のファイルを持ったまま再利用される（M-018）。保存の確認が要る部品は
    // 呼出元が flushTabBeforeRetarget を待ってから componentFlushed で渡す。
    // 確認なしで破棄できない部品（未保存あり等）が残る時は、タブを切り替えない。
    if (!_releaseComponentForRetarget(tab, patch, opts)) return false;
    if (tab._folderSurface && Object.hasOwn(patch || {}, 'type') && patch.type !== 'folder') {
      _folderReleaseTransferredGrid(tab._folderSurface.root);
      delete tab._folderSurface;
    }

    if (Object.prototype.hasOwnProperty.call(patch || {}, 'label')) tab.label = patch.label || '(無題)';
    if (Object.prototype.hasOwnProperty.call(patch || {}, 'type')) {
      tab.type = patch.type || 'page';
      tab.icon = tabIcon(tab.type);
    }
    if (Object.prototype.hasOwnProperty.call(patch || {}, 'path')) tab.path = patch.path || '';
    if (Object.prototype.hasOwnProperty.call(patch || {}, 'state')) {
      tab.state = patch.state && typeof patch.state === 'object' ? patch.state : {};
    }
    if (Object.prototype.hasOwnProperty.call(patch || {}, 'icon')) tab.icon = patch.icon || tabIcon(tab.type);

    const idx = pane.tabs.indexOf(tab);
    if (opts.activate && idx >= 0) pane.activeTabIndex = idx;
    const revealed = opts.activate && _ensurePaneVisible(paneId);
    // 作業ペインのタブ更新で、別に開いている右ドロワーのDOMを閉じない。
    const openDrawer = GBLayout.isMobileLayout?.() && document.getElementById('mn-right-drawer')?.classList.contains('open');
    const fastUpdated = !revealed && _refreshPaneTabsFast(paneId, { allowActiveMobilePane: !!openDrawer });
    if (!fastUpdated) GBLayout.render();
    else if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
      GBPaneBridge.refreshPaneAfterTabSwitch(paneId);
    }
    GBLayout.saveLayout({ immediate: true });
    return true;
  }

  // タブをアクティブ化
  function activateTab(paneId, tabId, options) {
    const opts = options || {};
    const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!paneInfo) return;
    const pane = paneInfo.node;

    const idx = pane.tabs.findIndex(t => t.id === tabId);
    if (idx < 0) return;
    const alreadyActive = pane.activeTabIndex === idx;
    if (!alreadyActive && typeof GBPanelSet?.recordRightRailSwitch === 'function') {
      GBPanelSet.recordRightRailSwitch(paneId, tabId);
    }
    // 狭い画面ではチャットの親ドックを開くだけでは中央パネルが残る。
    // open() が旧タブと実表示の違いを検出できるよう、先にactiveTabIndexを変更しない。
    if (pane.tabs[idx]?.type === 'chat' && pane.meldexRole === 'chat-sidebar' && GBLayout.isMobileLayout?.()
        && window.GBChatSidebar?.open()) return;
    pane.activeTabIndex = idx;
    const revealed = _ensurePaneVisible(paneId);
    const previousActivePane = GBLayout.activePane;

    // 非表示グループから開く場合は、目的のタブとフォーカスを確定してから
    // 1回だけ取り付ける。先にグループを描くと旧タブも含めて再取り付けしてしまう。
    if (opts.forceRender) {
      if (!opts.preserveActivePane) GBLayout.setActivePane(paneId, { skipCallback: true });
      GBLayout.render();
      GBLayout.saveLayout({ immediate: true });
      return;
    }

    if (alreadyActive) {
      if (revealed) GBLayout.render();
      if (!opts.preserveActivePane && previousActivePane !== paneId) {
        const fastFocused = _activateTabFast(paneId, tabId, revealed);
        if (fastFocused) {
          GBLayout.setActivePane(paneId, { skipCallback: true });
          GBPaneBridge.refreshPaneAfterTabSwitch(paneId, { previousActivePane });
        } else {
          GBLayout.setActivePane(paneId);
        }
      }
      GBLayout.saveLayout({ immediate: true });
      return;
    }

    const fastActivated = _activateTabFast(paneId, tabId, revealed);
    if (fastActivated) {
      if (!opts.preserveActivePane) GBLayout.setActivePane(paneId, { skipCallback: true });
      GBPaneBridge.refreshPaneAfterTabSwitch(paneId, {
        previousActivePane: opts.preserveActivePane ? null : previousActivePane,
      });
    } else {
      GBLayout.render();
      if (!opts.preserveActivePane) GBLayout.setActivePane(paneId);
    }
    GBLayout.saveLayout({ immediate: true });
  }

  // タブを閉じる
  async function closeTab(paneId, tabId, options) {
    const opts = options || {};
    const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!paneInfo) return;
    if (typeof GBLayout.isPaneLocked === 'function' && GBLayout.isPaneLocked(paneId)) {
      if (typeof showStatus === 'function') showStatus('ロック中のパネルではタブを閉じられません', true);
      return false;
    }
    // 左右サイドバー（固定レール）のパネルは 1 パネル = 1 タブ 構成のため、
    // タブを閉じるとパネルごと消えてレールのアイコンも失われる。
    // タブ操作メニュー・ショートカット・窓外ドロップのどの経路でも
    // ここで止める（サイドバー自体はレール先頭のボタンで開閉する）。
    const fixedRail = typeof GBLayout.isFixedRailTab === 'function'
      ? GBLayout.isFixedRailTab(paneId, tabId)
      : (typeof GBLayout.isFixedRailPane === 'function' && GBLayout.isFixedRailPane(paneId));
    if (fixedRail) {
      if (typeof showStatus === 'function') showStatus('サイドバーのパネルは閉じられません（レールのボタンで開閉できます）', true);
      return false;
    }
    const pane = paneInfo.node;

    let idx = pane.tabs.findIndex(t => t.id === tabId);
    if (idx < 0) return false;
    let closedTab = pane.tabs[idx];
    // シナリオはDOM入力・autosave・回復用下書きの確定を待ってから破棄する。
    // 競合中でも端末への下書き保管が完了したシナリオは閉じられる。
    if (['scriptnote', 'form-app', 'map'].includes(closedTab?.type) && typeof getComponentInstance === 'function') {
      const component = getComponentInstance(tabId);
      if (component && typeof component.flush === 'function') {
        let flushed = false;
        try {
          const prepare = closedTab.type === 'scriptnote' && typeof component.prepareForClose === 'function'
            ? component.prepareForClose : component.flush;
          flushed = (await prepare.call(component)) !== false;
        } catch (_) {
          flushed = false;
        }
        if (!flushed) {
          if (typeof showStatus === 'function') {
            showStatus('保存または入力の確認が完了しなかったため、タブを閉じませんでした', true);
          }
          return false;
        }
        // await中に別操作でタブ構成が変わっていないか、破棄直前に再確認する。
        idx = pane.tabs.findIndex(t => t.id === tabId);
        if (idx < 0) return true;
        closedTab = pane.tabs[idx];
      }
    }
    const before = (!opts.skipHistory && typeof GBLayout.captureLayoutSnapshot === 'function')
      ? GBLayout.captureLayoutSnapshot()
      : null;
    pane.tabs.splice(idx, 1);
    if (closedTab._folderSurface && !opts.transferFolderSurface) {
      _folderReleaseTransferredGrid(closedTab._folderSurface.root);
    }

    // コンポーネントインスタンスを破棄（メモリリーク防止）
    if (typeof removeComponentInstance === 'function') {
      // scriptnoteは上でflush済み。destroy側のfail-closed境界へ明示する。
      if (removeComponentInstance(tabId, { skipFlush: true }) === false) return false;
    }

    if (idx < pane.activeTabIndex) {
      // 閉じたタブがアクティブタブより前なら、インデックスを1つ前に補正
      pane.activeTabIndex--;
    } else if (idx === pane.activeTabIndex) {
      // アクティブタブ自体を閉じた場合
      if (pane.activeTabIndex >= pane.tabs.length) {
        pane.activeTabIndex = pane.tabs.length - 1;
      }
    }

    // ペインが空になった場合
    if (pane.tabs.length === 0) {
      const allPanes = GBLayout.getAllPanes(GBLayout.root);
      if (!_isMainWorkPane(pane, allPanes) && allPanes.length > 1) {
        // 複数ペインがある場合、空ペインを除去
        GBLayout.removePane(paneId, { skipHistory: true });
        if (before && typeof GBLayout.pushLayoutHistory === 'function') {
          GBLayout.pushLayoutHistory(
            'レイアウト: タブを閉じる',
            before,
            GBLayout.captureLayoutSnapshot(),
            closedTab?.label || closedTab?.path || ''
          );
        }
        return true;
      }
      if (!_restoreFolderFallbackTab(pane)) {
        // 最後の1ペインなら空のまま維持
        pane.activeTabIndex = -1;
      }
    }

    const fastClosed = _refreshPaneTabsFast(paneId);
    if (!fastClosed) GBLayout.render();
    else if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
      GBPaneBridge.refreshPaneAfterTabSwitch(paneId);
    }
    GBLayout.saveLayout({ immediate: true });
    if (before && typeof GBLayout.pushLayoutHistory === 'function') {
      GBLayout.pushLayoutHistory(
        'レイアウト: タブを閉じる',
        before,
        GBLayout.captureLayoutSnapshot(),
        closedTab?.label || closedTab?.path || ''
      );
    }
    return true;
  }

  // タブを別ペインに移動（同ペイン内の並べ替えにも対応）
  function moveTab(fromPaneId, tabId, toPaneId, insertIndex) {
    const fromInfo = GBLayout.findNode(GBLayout.root, fromPaneId);
    const toInfo = GBLayout.findNode(GBLayout.root, toPaneId);
    if (!fromInfo || !toInfo) return;

    const fromPane = fromInfo.node;
    const toPane = toInfo.node;

    const idx = fromPane.tabs.findIndex(t => t.id === tabId);
    if (idx < 0) return;

    const fromLocked = typeof GBLayout.isPaneLocked === 'function' && GBLayout.isPaneLocked(fromPaneId);
    const toLocked = typeof GBLayout.isPaneLocked === 'function' && GBLayout.isPaneLocked(toPaneId);
    if (fromLocked || toLocked) {
      if (typeof showStatus === 'function') showStatus('ロック中のパネルとの間でタブは移動できません', true);
      return;
    }

    // 同ペイン内の並べ替え
    if (fromPaneId === toPaneId) {
      if (insertIndex == null || insertIndex === idx) return; // 移動なし
      const before = typeof GBLayout.captureLayoutSnapshot === 'function' ? GBLayout.captureLayoutSnapshot() : null;
      const activeTab = fromPane.tabs[fromPane.activeTabIndex] || null;
      const [tab] = fromPane.tabs.splice(idx, 1);
      // splice後のインデックス調整
      const adjustedIdx = idx < insertIndex ? insertIndex - 1 : insertIndex;
      fromPane.tabs.splice(adjustedIdx, 0, tab);
      if (activeTab) {
        fromPane.activeTabIndex = fromPane.tabs.indexOf(activeTab);
      } else {
        fromPane.activeTabIndex = fromPane.tabs.indexOf(tab);
      }
      const fastMoved = _refreshPaneTabsFast(fromPaneId);
      if (!fastMoved) GBLayout.render();
      GBLayout.saveLayout({ immediate: true });
      if (before && typeof GBLayout.pushLayoutHistory === 'function') {
        GBLayout.pushLayoutHistory('レイアウト: タブ移動', before, GBLayout.captureLayoutSnapshot(), tab.label || tab.path || '');
      }
      return;
    }

    const before = typeof GBLayout.captureLayoutSnapshot === 'function' ? GBLayout.captureLayoutSnapshot() : null;
    const movedWasActive = idx === fromPane.activeTabIndex;
    const [tab] = fromPane.tabs.splice(idx, 1);
    // 移動元の activeTabIndex を補正：移動タブがアクティブタブより前にあった場合はデクリメント
    if (idx < fromPane.activeTabIndex) {
      fromPane.activeTabIndex--;
    }
    if (insertIndex != null && insertIndex >= 0) {
      toPane.tabs.splice(insertIndex, 0, tab);
    } else {
      toPane.tabs.push(tab);
    }

    // 移動先でアクティブに
    toPane.activeTabIndex = toPane.tabs.indexOf(tab);
    const previousActivePane = GBLayout.activePane;
    const revealed = _ensurePaneVisible(toPaneId);

    // 移動元が空になった場合
    if (fromPane.tabs.length === 0) {
      if (fromPane.activeTabIndex >= 0) fromPane.activeTabIndex = -1;
      const allPanes = GBLayout.getAllPanes(GBLayout.root);
      if (allPanes.length > 1) {
        GBLayout.removePane(fromPaneId, { skipHistory: true });
        GBLayout.setActivePane(toPaneId);
        if (before && typeof GBLayout.pushLayoutHistory === 'function') {
          GBLayout.pushLayoutHistory('レイアウト: タブ移動', before, GBLayout.captureLayoutSnapshot(), tab.label || tab.path || '');
        }
        return;
      }
    } else {
      if (fromPane.activeTabIndex >= fromPane.tabs.length) {
        fromPane.activeTabIndex = fromPane.tabs.length - 1;
      }
    }

    // 展開時は親splitの寸法も変わるため、タブバーだけの更新では反映できない。
    const fastMoved = !revealed && _refreshPaneTabsFast([fromPaneId, toPaneId]);
    GBLayout.setActivePane(toPaneId, fastMoved ? { skipCallback: true } : undefined);
    if (!fastMoved) GBLayout.render();
    else if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
      const sourcePaneStillPresent = fromPane.tabs.length > 0 && !!GBLayout.findNode(GBLayout.root, fromPaneId);
      if (movedWasActive && sourcePaneStillPresent) {
        GBPaneBridge.refreshPaneAfterTabSwitch(fromPaneId, { previousActivePane: toPaneId });
      }
      GBPaneBridge.refreshPaneAfterTabSwitch(toPaneId, {
        previousActivePane: previousActivePane && previousActivePane !== toPaneId ? previousActivePane : fromPaneId,
      });
    }
    GBLayout.saveLayout({ immediate: true });
    if (before && typeof GBLayout.pushLayoutHistory === 'function') {
      GBLayout.pushLayoutHistory('レイアウト: タブ移動', before, GBLayout.captureLayoutSnapshot(), tab.label || tab.path || '');
    }
  }

  // アクティブペインにタブを追加（ショートカット）
  function addToActivePane(label, type, path) {
    let paneId = '';
    let preferTargetPane = false;
    if ((path || !SINGLETON_TOOL_TYPES.has(type)) && typeof GBPaneDefaultLayout !== 'undefined' && typeof GBPaneDefaultLayout.resolveMainPaneId === 'function') {
      paneId = GBPaneDefaultLayout.resolveMainPaneId({ contentOnly: true });
      preferTargetPane = !!paneId;
    }
    if (!paneId) paneId = GBLayout.activePane;
    if (!paneId) {
      const firstPane = GBLayout.findFirstPane(GBLayout.root);
      if (firstPane) paneId = firstPane.id;
    }
    if (!paneId) return null;
    return addTab(paneId, label, type, path, null, { preferTargetPane });
  }

  // 指定のタブを持つペインを検索
  // panelset 非アクティブグループのペインは検索対象外にする
  // （paneMap に載っていない = DOM 未生成のペインに activateTab しても何も起きない）
  function findPaneWithTab(type, path) {
    const allPanes = GBLayout.getAllPanes(GBLayout.root, { activeOnly: true });
    for (const pane of allPanes) {
      const tab = pane.tabs.find(t => t.path === path && t.type === type);
      if (tab) return { paneId: pane.id, tabId: tab.id };
    }
    return null;
  }

  // addTab() は指定ペインがロック中の場合、別の未ロックペインへ追加することがある。
  // 呼び出し側が返されたtabIdから実際の追加先を安全に解決するための公開ヘルパー。
  function findPaneIdForTab(tabId) {
    if (!tabId || typeof GBLayout === 'undefined' || typeof GBLayout.getAllPanes !== 'function') return null;
    let allPanes = [];
    try {
      allPanes = GBLayout.getAllPanes(GBLayout.root) || [];
    } catch {
      return null;
    }
    for (const pane of allPanes) {
      if ((pane?.tabs || []).some(tab => tab?.id === tabId)) return pane.id || null;
    }
    return null;
  }

  // アクティブタブの情報取得
  function getActiveTab(paneId) {
    paneId = paneId || GBLayout.activePane;
    const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!paneInfo) return null;
    const pane = paneInfo.node;
    if (pane.activeTabIndex < 0 || pane.activeTabIndex >= pane.tabs.length) return null;
    return pane.tabs[pane.activeTabIndex];
  }

  // ペインのタブ配列を取得（shortcuts の nextTab/prevTab 用）
  function getTabs(paneId) {
    paneId = paneId || GBLayout.activePane;
    const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
    if (!paneInfo) return [];
    return (paneInfo.node.tabs || []).slice();
  }

  // カウンター復元（レイアウト復元時のID衝突防止）
  function _restoreCounter(maxId) {
    if (maxId > _tabIdCounter) _tabIdCounter = maxId;
  }

  return {
    createTab,
    addTab,
    updateTab,
    flushTabBeforeRetarget,
    activateTab,
    closeTab,
    moveTab,
    addToActivePane,
    findPaneWithTab,
    findPaneIdForTab,
    getActiveTab,
    getTabs,
    tabIcon,
    _restoreCounter,
  };
})();
