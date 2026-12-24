    "toggleRightPanelTab('preview')": 'preview',
    "openCurrentVersionsTab()":       'version',
  };
  function _syncToolButtonStates() {
    for (const [action, type] of Object.entries(_toolActionToType)) {
      document.querySelectorAll('button[data-action="' + action + '"]').forEach(btn => {
        let exists = false;
        if (type === 'version' && typeof GBLayout.getAllPanes === 'function') {
          exists = GBLayout.getAllPanes(GBLayout.root).some((pane) => (pane.tabs || []).some((tab) => tab.type === 'version'));
        } else {
          exists = !!GBTabs.findPaneWithTab(type, '');
        }
        btn.classList.toggle('active', exists);
      });
    }
  }

  function _paneHasVisibleManagedView(type) {
    if (!type) return false;
    const containerId = LEGACY_CONTAINERS[type];
    if (containerId) {
      const paneId = _containerPane[containerId] || '';
      return !!(paneId && typeof _isPaneActuallyVisible === 'function' && _isPaneActuallyVisible(paneId));
    }
    if (!COMPONENT_TYPES.has(type) || typeof GBLayout?.getAllPanes !== 'function') return false;
    return GBLayout.getAllPanes(GBLayout.root).some(pane => {
      const tab = pane?.tabs?.[pane.activeTabIndex];
      return tab?.type === type && (typeof _isPaneActuallyVisible !== 'function' || _isPaneActuallyVisible(pane.id));
    });
  }

  // アクティブペインのアクティブタブのtypeをstate.viewに同期する
  function _syncStateView() {
    let newView = null;
    const isPaneManagedType = (type) => !!(type && (LEGACY_CONTAINERS[type] || COMPONENT_TYPES.has(type)));
    const isWorkManagedType = (type) => isPaneManagedType(type) && !_isToolbarUtilityView(type);
    const resolvedTabView = (tab) => {
      const rawType = tab?.type || '';
      if (!DB_SUB_VIEWS[rawType] || typeof _resolveDbPaneDisplayView !== 'function') return rawType;
      return _resolveDbPaneDisplayView(rawType, tab);
    };
    // まずアクティブペインのタブをチェック
    const paneId = GBLayout.activePane;
    if (paneId) {
      const paneInfo = GBLayout.findNode(GBLayout.root, paneId);
      if (paneInfo) {
        const activeTab = paneInfo.node.tabs?.[paneInfo.node.activeTabIndex];
        if (isWorkManagedType(activeTab?.type)) {
          newView = resolvedTabView(activeTab);
        }
      }
    }
    // ツールペイン等の場合: 全ペインからメインコンテンツを探す
    if (!newView && isWorkManagedType(state.view) && _paneHasVisibleManagedView(state.view)) {
      newView = state.view;
    }
    if (!newView) {
      for (const p of GBLayout.getAllPanes(GBLayout.root)) {
        const tab = p.tabs?.[p.activeTabIndex];
        if (isWorkManagedType(tab?.type)) { newView = resolvedTabView(tab); break; }
      }
    }
    if (newView) {
      if (newView !== state.view) state.view = newView;
      _updateToolbars(newView);
    } else if (!newView) {
      _updateToolbars('');
    }
  }

  // ペインのアクティブ切替時にstate.viewを同期
  function _onActivePaneChange(paneId, prevPaneId) {
    if (_bridgeUpdating) return;
    _mountAllPanes({ claimPaneId: paneId });
    _syncStateView();
    // 表示中の別シートをクリックするだけではタブ切替も再描画も起きない。
    // 表示先と同時に取り消し先も合わせる。埋め込みの入力先は既存の解決処理に従う。
    if (typeof _meldexSyncActiveTabHistoryScope === 'function'
        && _DETAIL_DB_VIEW_TYPES.has(_detailNormalizeTabType(_detailPaneActiveTab(paneId)))) {
      _meldexSyncActiveTabHistoryScope();
    }
    _mountFloatingAnnotationUi();
    if (typeof navNavigating !== 'undefined' && navNavigating) return;
    _syncDetailForActivePane(paneId);
    _syncFollowingVersionTabs();
  }

  // アクティブペインに応じて詳細パネル・ビューワーを同期
  // サイドバー・詳細・ビューワー・右パネルツール等のユーティリティペインは同期対象外
  const _DETAIL_SYNC_SKIP_TYPES = new Set(Object.keys(PANEL_CONTAINERS).concat(Object.keys(RP_CONTAINERS)));
  const _DETAIL_SYNC_SKIP_COMPONENT_TYPES = new Set(['version', 'search']);
  const _DETAIL_DB_VIEW_TYPES = new Set(['database', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']);
  const _DETAIL_FILE_INFO_TYPES = new Set(['media', 'html', 'csv']);
  const _DETAIL_GLOBAL_TYPES = new Set(['page', 'entity', 'folder', 'board']);
  let _lastDetailContentPaneId = null;
  let _detailClearJob = 0;

  function _detailPaneActiveTab(paneId) {
    if (!paneId) return null;
    const paneInfo = GBLayout.findNode?.(GBLayout.root, paneId);
    const pane = paneInfo?.node || null;
    return pane?.tabs?.[pane.activeTabIndex] || null;
  }

  function _detailNormalizeTabType(tab) {
    const raw = tab?.type || '';
    return (typeof _normalizeDbPaneView === 'function') ? _normalizeDbPaneView(raw) : raw;
  }

  function _detailFileStyleContextForTab(tab) {
    const type = _detailNormalizeTabType(tab);
    if (type === 'page') return 'page';
    if (type === 'folder') return 'folder';
    if (_DETAIL_DB_VIEW_TYPES.has(type)) return 'db';
    if (type === 'board') return 'board';
    if (type === 'scriptnote') return 'scriptnote';
    if (type === 'calendar') return 'calendar';
    return '';
  }

  function _detailTabMatchesState(tab) {
    const st = (typeof state !== 'undefined') ? state : null;
    if (!st || !tab) return false;
    const type = _detailNormalizeTabType(tab);
    const view = (typeof _normalizeDbPaneView === 'function') ? _normalizeDbPaneView(st.view || '') : (st.view || '');
    const path = tab.path || '';
    if (path) {
      if (type === 'page' && path === st.currentPagePath) return true;
      if (type === 'entity' && path === st.currentEntityPath) return true;
      if (type === 'board' && path === st.currentBoardPath) return true;
      if (_DETAIL_DB_VIEW_TYPES.has(type) && path === st.currentDbPath) return true;
    }
    return !!view && type === view;
  }

  function _detailPaneHasVisibleTab(detailPane, selector) {
    return [...(detailPane?.querySelectorAll?.(selector) || [])].some(t => !t.hidden);
  }

  function _detailPaneLooksStaleForTab(tab) {
    const detailPane = document.getElementById('rp-detail');
    if (!detailPane || !detailPane.closest('.gb-pane-content')) return false;
    const type = _detailNormalizeTabType(tab);
    const expectedCtx = _detailFileStyleContextForTab(tab);
    const styleBody = detailPane.querySelector('#detail-tab-file-style');
    const currentCtx = styleBody?.dataset?.fileStyleContext || '';
    const activeDetailTab = detailPane.querySelector('#detail-tab-bar .gb-inner-tab-active, #detail-tab-bar .active')?.dataset?.detailTab || '';
    const fileStyleVisible = _detailPaneHasVisibleTab(detailPane, '.detail-tab-file-style');
    const calendarVisible = _detailPaneHasVisibleTab(detailPane, '.detail-tab-calendar');
    const scriptnoteVisible = _detailPaneHasVisibleTab(detailPane, '.detail-tab-scriptnote');
    const boardVisible = _detailPaneHasVisibleTab(detailPane, '.detail-tab-board, .detail-tab-board-note, .detail-tab-board-style');
    const publishVisible = _detailPaneHasVisibleTab(detailPane, '.detail-tab-publish');
    const publishAllowed = new Set(['page', 'calendar', 'csv']).has(type) || _DETAIL_DB_VIEW_TYPES.has(type);
    if (type !== 'calendar' && calendarVisible) return true;
    if (type !== 'scriptnote' && scriptnoteVisible) return true;
    if (type !== 'board' && boardVisible) return true;
    if (!publishAllowed && publishVisible) return true;
    if (expectedCtx && activeDetailTab === 'file-style' && currentCtx !== expectedCtx) return true;
    if (expectedCtx && fileStyleVisible && currentCtx !== expectedCtx) return true;
    if (!expectedCtx && fileStyleVisible) return true;
    return false;
  }

  function _isDetailSyncSourcePane(paneId) {
    const tab = _detailPaneActiveTab(paneId);
    return !!tab && !_shouldSkipDetailSyncForTab(tab);
  }

  function _shouldSkipDetailSyncForTab(tab) {
    if (!tab) return true;
    if (_DETAIL_SYNC_SKIP_TYPES.has(tab.type)) return true;
    if (_DETAIL_SYNC_SKIP_COMPONENT_TYPES.has(tab.type)) return true;
    return false;
  }

  function _findDetailSyncSourcePane(excludePaneId) {
    if (typeof GBLayout === 'undefined' || !GBLayout.root) return null;
    const panes = GBLayout.getAllPanes(GBLayout.root, { activeOnly: true }) || [];
    const visibleSources = panes.filter(pane => {
      if (!pane || pane.id === excludePaneId) return false;
      if (typeof _isPaneActuallyVisible === 'function' && !_isPaneActuallyVisible(pane.id)) return false;
      return _isDetailSyncSourcePane(pane.id);
    });
    const stateMatch = visibleSources.find(pane => _detailTabMatchesState(_detailPaneActiveTab(pane.id)));
    if (stateMatch) return stateMatch.id;
    const last = visibleSources.find(pane => pane.id === _lastDetailContentPaneId);
    if (last) return last.id;
    return visibleSources[0]?.id || null;
  }

  function _clearDetailPaneShell() {
    return _clearDetailPaneShellAfterSave(null);
  }

  function _cancelDetailPaneClearJob() {
    _detailClearJob += 1;
  }

  function _clearDetailPaneShellAfterSave(afterClear) {
    const detailPane = document.getElementById('rp-detail');
    if (!detailPane || !detailPane.closest('.gb-pane-content')) return true;
    const jobId = ++_detailClearJob;
    const clearNow = () => {
      if (jobId !== _detailClearJob) return false;
      if (typeof _ensureDetailTabShell === 'function') _ensureDetailTabShell(detailPane);
      if (typeof showNoteTabs === 'function') showNoteTabs(false);
      if (typeof showDbTabs === 'function') showDbTabs(false);
      if (typeof showBoardTabs === 'function') showBoardTabs(false);
      if (typeof showCalendarDetailTabs === 'function') showCalendarDetailTabs(false);
      if (typeof showFileStyleTab === 'function') showFileStyleTab(false);
      if (typeof showPublishDetailTab === 'function') showPublishDetailTab(false);
      if (typeof showNoteRubyDetailTab === 'function') showNoteRubyDetailTab(false);
      if (typeof hideBoardNoteTab === 'function') hideBoardNoteTab();
      if (typeof hideScriptnoteDetailTabs === 'function') hideScriptnoteDetailTabs();
      if (typeof switchDetailTab === 'function') switchDetailTab(null);
      if (typeof _removeStaleDpEditables === 'function') _removeStaleDpEditables(detailPane);
      else detailPane.querySelectorAll('#dp-editable').forEach(n => n.remove());
      ['#detail-tab-note-editor', '#detail-tab-db-property-settings', '#detail-tab-file-style', '#detail-tab-calendar-today', '#detail-tab-calendar-settings', '#detail-tab-calendar-production', '#detail-tab-publish'].forEach(selector => {
        const el = detailPane.querySelector(selector);
        if (el) el.innerHTML = '';
      });
      const titleEl = detailPane.querySelector('#split-right-title');
      if (titleEl) titleEl.textContent = '';
      if (typeof afterClear === 'function') afterClear();
      return true;
    };
    if (typeof _ensureDetailTabShell === 'function') _ensureDetailTabShell(detailPane);
    if (typeof _dpSavePending === 'function') {
      const saveResult = _dpSavePending();
      if (saveResult && typeof saveResult.then === 'function') {
        saveResult.then(ok => { if (ok !== false) clearNow(); }).catch(() => {});
        return false;
      }
      if (saveResult === false) return false;
    }
    return clearNow();
  }

  function _syncDetailForActivePane(paneId, options) {
    if (window.GBEditorHost?.get()) { window.GBEditorHost.sync(); return; }
    if (!paneId) return;
    const paneInfo = GBLayout.findNode?.(GBLayout.root, paneId);
    if (!paneInfo) return;
    const activeTab = paneInfo.node.tabs?.[paneInfo.node.activeTabIndex];
    if (!activeTab) return;
    // ユーティリティペイン（詳細パネル、ビューワー、チャット等）のアクティブ化では
    // 既存の詳細パネル内容を保持する（ユーザーが作業コンテンツを見ながら
    // オプションを参照できる状態を壊さない）
    if (_shouldSkipDetailSyncForTab(activeTab)) {
      if (options?.fromUtilityPane) return;
      const sourcePaneId = _findDetailSyncSourcePane(paneId);
      const sourceTab = _detailPaneActiveTab(sourcePaneId);
      if (sourcePaneId && _detailPaneLooksStaleForTab(sourceTab)) {
        _syncDetailForActivePane(sourcePaneId, { fromUtilityPane: true });
      }
      return;
    }
    _cancelDetailPaneClearJob();
    _lastDetailContentPaneId = paneId;
    // ToolComponent型: コンポーネントの _syncDetailPanel を呼ぶ
    if (COMPONENT_TYPES.has(activeTab.type)) {
      const comp = getComponentInstance(activeTab.id);
      if (comp && typeof comp._syncDetailPanel === 'function') comp._syncDetailPanel();
      else _clearDetailPaneShell();
      // ユーティリティペイン（検索欄フォーカス等）へ焦点が移っただけで詳細パネルの
      // 追いつき同期（fromUtilityPane）が走った場合、対象コンテンツペイン自体は
      // 変わっていないためビューワーパネルは対象外にする（不具合A対策。詳細は
      // 下のコメント参照）。
      if (!options?.fromUtilityPane) _updatePreviewPane(false);
      return;
    }
    // 非scriptnote型: グローバル _syncDetailPanel 経由で詳細パネルを同期
    const type = activeTab.type;
    const label = activeTab.label || '';
    const path = activeTab.path || '';
    if (_DETAIL_DB_VIEW_TYPES.has(type)) {
      if (typeof _syncDetailPanel === 'function') _syncDetailPanel(label, path, 'database', { fileInfoType: type });
    } else if (_DETAIL_GLOBAL_TYPES.has(type)) {
      if (typeof _syncDetailPanel === 'function') _syncDetailPanel(label, path, type);
    } else if (_DETAIL_FILE_INFO_TYPES.has(type) && path && typeof _showFileInfoInDetailPanel === 'function') {
      // 保存失敗・拒否で clearNow が走らなかった場合でも file-info は必ず描画する
      // オプションの対象の種類はタブの種類に合わせる（CSVを「ファイル」とすると公開が対象の不一致で止まる）。
      const fileInfoOpts = type === 'csv' ? { kind: 'csv' } : undefined;
      const cleared = _clearDetailPaneShellAfterSave(() => _showFileInfoInDetailPanel(path, undefined, fileInfoOpts));
      if (cleared === false) {
        // save の Promise が解決して afterClear が走るのを待つ余地を与えてから、
        // それでも描画されていない場合のみフォールバック描画する（二重 fetch 防止）
        setTimeout(() => {
          const detailPane = document.getElementById('rp-detail');
          if (!detailPane) return;
          // file-info が描画済みかどうかは hydrate ターゲット属性で判定
          const already = detailPane.querySelector('[data-global-tags-target-path]');
          if (already) return;
          try { _showFileInfoInDetailPanel(path, undefined, fileInfoOpts); } catch {}
        }, 150);
      }
    } else {
      // welcome / compare / search 等: 前のアプリ固有オプションを残さない
      _clearDetailPaneShell();
    }
    // ビューワーも同期。
    // ただし options.fromUtilityPane（このタブは変わっていないが、検索欄等の
    // ユーティリティペインへ焦点が移ったことをきっかけに詳細パネルだけを
    // 追いつかせる再帰呼び出し）の場合は対象外にする。
    //
    // 不具合A: ビューワーパネル（gb-preview-pane、showFolderPreview で <iframe> 等の
    // リッチな内容を表示中）に画像を表示している状態でフォルダツリーの検索欄を
    // クリックすると、_syncDetailForActivePane が「検索欄のペイン→_shouldSkipDetailSyncForTab
    // → _findDetailSyncSourcePane で元のコンテンツペインを特定 → _detailPaneLooksStaleForTab
    // で詳細パネルの陳腐化を検知 → fromUtilityPane:true で自分自身を再帰呼び出し」という
    // 経路を通り、末尾で無条件に _updatePreviewPane(false) を実行していた。
    // _updatePreviewPane は imgExts の狭い許可リストのみ対応する簡易描画で、対象を
    // 特定できない/画像として解決できない場合はファイル名テキストだけを描画するため、
    // showFolderPreview が既に描画したリッチな <iframe> を上書き破壊していた。
    // 実際にはこの再帰は「詳細パネルの内容合わせ」だけが目的で、対象コンテンツペイン
    // 自体（画像を表示しているペイン）は何も変わっていない＝ビューワーパネルは既に
    // 正しい内容のはずなので、fromUtilityPane 経由ではビューワーパネルへ触れない。
    if (!options?.fromUtilityPane) _updatePreviewPane(false);
  }

  // ================================================================
  // バージョン管理タブの追従同期
  // 対象未指定（またはコマンドパレット等）で開いた version タブには versionFollow=true が
  // 付き、メインパネル側で表示中のファイルが変わるたびにここで追従させる。
  // openVersionTab(path, type) のように対象を明示して開いたタブ（versionFollow なし/false）は
  // 従来通りピン留めのままで、ここでは一切書き換えない。
  // ================================================================
  let _versionFollowSyncing = false;

  function _collectFollowingVersionTabs() {
    const out = [];
    if (typeof GBLayout === 'undefined' || typeof GBLayout.getAllPanes !== 'function') return out;
    const allPanes = GBLayout.getAllPanes(GBLayout.root);
    for (const pane of allPanes) {
      for (const tab of (pane.tabs || [])) {
        if (tab.type === 'version' && tab.state && tab.state.versionFollow) out.push({ pane, tab });
      }
    }
    return out;
  }

  function _versionFollowLabel(path) {
    return path ? 'バージョン: ' + (path.replace(/\\/g, '/').split('/').pop() || path) : 'バージョン管理';
  }

  // 1タブ分の追従先を確定する。
  // 対象が解決できない（newPath が空）場合は直前の表示を維持し、空表示へは切り替えない。
  // 対象に変化が無い場合は _loadVersions を呼ばず、重複ロードを抑止する。
  function _applyVersionFollowTarget(pane, tab, target) {
    const newPath = target?.path || '';
    const newType = target?.type || 'file';
    if (!newPath) return false;
    const curPath = tab.state?.versionPath || tab.path || '';
    const curType = tab.state?.versionType || 'file';
    // 同じファイルの間は、利用者が選んだ種類（注釈の保存点など）を保つ。種類だけを既定へ戻すと、
    // 注釈の保存点を開いて保存した直後に「ファイルの版」の表示へ切り替わっていた（2026-11-24）。
    // PDFの注釈は「ファイル#page=N」を対象にするため、ページ指定を除いたファイルで比べる。
    const fileOf = value => String(value || '').replace(/#page=\d+$/i, '');
    const samePath = fileOf(newPath) === fileOf(curPath);
    const folderTypeChanged = (newType === 'folder') !== (curType === 'folder');
    if (samePath && !folderTypeChanged) return false;
    tab.label = _versionFollowLabel(newPath);
    tab.path = newPath;
    tab.state = { ...(tab.state || {}), versionType: newType, versionPath: newPath, versionFollow: true };
    if (typeof GBTabs !== 'undefined' && typeof GBTabs.tabIcon === 'function') tab.icon = GBTabs.tabIcon('version');
    const comp = typeof getComponentInstance === 'function' ? getComponentInstance(tab.id) : null;
    if (comp && typeof comp._loadVersions === 'function') comp._loadVersions(newPath, newType);
    // タブバーのラベルのみ軽量更新（ペイン本体の再マウントやアクティブペイン変更はしない）。
    // pane-bridge の他の同期呼び出しから再入される想定のため、ここから
    // refreshPaneAfterTabSwitch 等の重い経路へは戻さない。
    if (typeof GBLayout !== 'undefined' && typeof GBLayout.refreshPaneTabs === 'function') {
      try { GBLayout.refreshPaneTabs(pane.id); } catch (_) {}
    }
    return true;
  }

  // 追従タブ（versionFollow=true）をすべて現在の版管理対象へ合わせる。
  // 追従タブが1つも無ければ即return。対象に変化が無ければ何もしない（重複ロード抑止）。
  // 再入防止フラグを持つため、複数の呼び出し元（アクティブペイン変更・タブ切替後の
  // リフレッシュ・navPush の同一タブ内ファイル切替）から気軽に重複して呼んでよい。
  function _syncFollowingVersionTabs() {
    if (_versionFollowSyncing) return;
    // A pinned version is a utility view, not a new content target to follow.
    if (GBTabs.getActiveTab?.(GBLayout.activePane)?.type === 'version') return;
    if (typeof _getCurrentVersionTarget !== 'function') return;
    const followers = _collectFollowingVersionTabs();
    if (!followers.length) return;
    _versionFollowSyncing = true;
    try {
      const target = _getCurrentVersionTarget();
      followers.forEach(({ pane, tab }) => _applyVersionFollowTarget(pane, tab, target));
    } finally {
      _versionFollowSyncing = false;
    }
  }

  // ================================================================
  // 全ペインにコンテンツをマウント
  // ================================================================
  function _mountAllPanes(options) {
    const claimPaneId = options?.claimPaneId || '';
    const layoutPanes = GBLayout.getAllPanes(GBLayout.root, { activeOnly: true }).slice();
    const layoutPaneIds = new Set(layoutPanes.map(pane => pane.id));
    const virtualPanes = Object.values(GBLayout.paneMap || {})
      .filter(info => info?.node?.id && !layoutPaneIds.has(info.node.id)
        && info.surface === 'subpanel')
      .map(info => ({ pane: info.node, surface: info.surface }));
    const allPanes = layoutPanes.map(pane => ({ pane, surface: '' })).concat(virtualPanes).sort((a, b) => {
