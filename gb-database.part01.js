/**
 * Meldex Database Views
 * DB/ピボット/ギャラリー/カンバン/タイムライン、数式、インライン編集
 */
/* 共通 helper は gb-db-core.js に分離 */

/* ==============================
   DB選択・エントリ選択
   ============================== */
// レイアウトツリー（GBLayout.root）には載らないが、正当な描画先である面かどうか。
// 埋め込みシート（制作管理）と右サイドバーのサブパネルが該当する。ここを1つの判定に
// まとめておかないと、3つ目の面が増えたときに「描画先が勝手にメインパネルへ
// 差し替わる」同じ事故が再発する（ボードのリンクカード計画 2026-08-13 Phase B-1）。
function _dbIsOffTreeRenderSurface(ctx) {
  if (!ctx) return false;
  if (ctx.embedded) return true;
  if (ctx.surface === 'subpanel') return true;
  if (!ctx.paneId || typeof GBLayout === 'undefined') return false;
  return GBLayout.paneMap?.[ctx.paneId]?.surface === 'subpanel';
}

function _resolveDatabasePaneContext(ctx, options) {
  const resolveOpts = options || {};
  const explicitCtx = !!ctx;
  if (explicitCtx && ctx.embedded
    && (ctx.destroyed || !ctx.containerEl)) {
    return null;
  }
  if (explicitCtx && ctx.embedded) {
    return ctx;
  }
  let candidate = ctx || _currentPaneState();
  let joinedLayoutContext = false;
  // Direct/legacy entry points can run before the layout bridge registers its
  // context. Join that same live pane so its deferred load coalesces instead
  // of replacing a cell editor with a second load into the global proxy.
  const joinLiveLayoutContext = () => {
    if (typeof _globalPaneState === 'function' && candidate === _globalPaneState()
      && typeof GBLayout !== 'undefined' && GBLayout.activePane
      && GBLayout.findNode?.(GBLayout.root, GBLayout.activePane)?.node) {
      const livePaneId = GBLayout.activePane;
      const liveContent = GBLayout.paneMap?.[livePaneId]?.contentEl;
      if (liveContent && typeof getPaneContext === 'function') {
        const liveContext = getPaneContext(livePaneId)
          || (typeof createPaneContext === 'function' ? createPaneContext(livePaneId) : null);
        if (liveContext) {
          liveContext.containerEl = liveContent;
          candidate = liveContext;
          joinedLayoutContext = true;
          if (typeof setActivePane === 'function') setActivePane(livePaneId);
        }
      }
    }
  };
  joinLiveLayoutContext();
  const containerDetached = !!(candidate?.containerEl && !document.body.contains(candidate.containerEl));
  // 埋め込みシート（MeldexProductionSheetEmbed 等）は GBLayout のレイアウトツリーへ
  // 意図的に未登録の専用 ctx を使う（グローバル副作用ゼロの設計）。そのため paneId は
  // 常に findNode で見つからず、以下の paneMissing 判定だけに頼ると埋め込み側の ctx が
  // 毎回メイン画面側の「現在アクティブなペイン」の ctx へ差し替えられ、描画先とデータ
  // 格納先がすれ違う（P0バグ）。ctx.embedded フラグが立っており、かつ containerEl が
  // document に接続されている間はこの差し替えをスキップする。containerEl が切断された
  // 場合（destroy 後の取り違え等）は従来どおり安全側（メイン画面ctx）へフォールバックする。
  // 埋め込みシートに加えて、右サイドバーのサブパネルも「ツリー外だが正当な描画先」
  // として扱う（Phase B-1）。containerEl が document から切り離された場合に安全側
  // （メイン画面ctx）へ戻す既存の挙動はそのまま残す。
  const isConnectedOffTreeCtx = !!(_dbIsOffTreeRenderSurface(candidate) && !containerDetached);
  const paneMissing = !isConnectedOffTreeCtx && !!(candidate?.paneId && typeof GBLayout !== 'undefined' && typeof GBLayout.findNode === 'function' && !GBLayout.findNode(GBLayout.root, candidate.paneId)?.node);
  const shouldUseActivePane = !isConnectedOffTreeCtx && !!resolveOpts.preferActivePane && !!candidate?.paneId && typeof GBLayout !== 'undefined' && !!GBLayout.activePane && candidate.paneId !== GBLayout.activePane;
  if (paneMissing || containerDetached || shouldUseActivePane) candidate = _currentPaneState();
  if (!explicitCtx && !joinedLayoutContext && candidate?.containerEl && !_dbPaneHasPivotTable(candidate) && typeof _globalPaneState === 'function') {
    candidate = _globalPaneState();
  }
  // A restored sidebar can fall back to the global proxy above after the
  // first join attempt. Resolve that fallback now, before async loading starts.
  joinLiveLayoutContext();
  return candidate;
}

function _dbPaneHasPivotTable(ctx) {
  if (!ctx?.containerEl) return true;
  if (typeof ctx.containerEl.querySelector !== 'function') return true;
  const tblId = ctx.tableId || 'pivot-table';
  try {
    const id = MeldexEscape.cssIdent(tblId);
    return !!ctx.containerEl.querySelector('#' + id);
  } catch {
    return false;
  }
}

function _normalizeDbRenderContext(ctx) {
  const candidate = ctx || _currentPaneState();
  // 埋め込みシートはカレンダー面などへ切り替えている間、一時的に document から
  // detach される。その間も明示的に渡された専用 ctx と専用 table が生存していれば
  // detached DOM へ描画してよい。destroy() は destroyed=true と table の破棄で判定する。
  if (ctx?.embedded && (ctx.destroyed || !ctx.containerEl)) return null;
  if (ctx?.embedded && !_dbPaneHasPivotTable(ctx)) return null;
  if (candidate?.containerEl && !_dbPaneHasPivotTable(candidate) && typeof _globalPaneState === 'function') {
    return ctx ? null : _globalPaneState();
  }
  return candidate;
}

function _renderDbViewTabsSafely(ctx) {
  if (typeof renderDbViewTabs !== 'function') return;
  try {
    renderDbViewTabs(ctx);
  } catch (error) {
    console.warn('[Meldex] シートビュータブの描画に失敗しました。シート本体の読み込みは続行します。', error);
  }
}

function _restoreDbViewScrollState(ctx, viewMode, scrollState) {
  if (!scrollState) return;
  // rAF単独待ちだと、フレームが生成されない状況（バックグラウンドタブ、
  // ヘッドレス実行等）で復元が一度も走らない。_nextFrame と同じ
  // 「rAF or タイムアウト」の競争で必ず1回だけ適用する。
  let applied = false;
  let waiting = false;
  const dbPath = ctx?.dbPath;
  const renderToken = ctx?._renderToken;
  const apply = () => {
    if (applied) return;
    if (ctx?.destroyed || ctx?.dbPath !== dbPath || ctx?._renderToken !== renderToken) return;
    // Chunked rows must finish before scroll offsets can be applied without clamping.
    if (ctx?._renderInProgress) {
      if (!waiting) { waiting = true; setTimeout(() => { waiting = false; apply(); }, 16); }
      return;
    }
    applied = true;
    const container = typeof _getDbViewScrollContainer === 'function'
      ? _getDbViewScrollContainer(ctx, viewMode)
      : null;
    if (!container) return;
    if (Number.isFinite(scrollState.scrollLeft)) container.scrollLeft = scrollState.scrollLeft;
    if (Number.isFinite(scrollState.scrollTop)) container.scrollTop = scrollState.scrollTop;
    for (const item of (scrollState.nestedScrolls || [])) {
      if (!['.kanban-column-body', '.cal-week-grid', '.cal-day-grid'].includes(item.selector)) continue;
      const nested = container.querySelectorAll(item.selector)[item.index];
      if (!nested) continue;
      if (Number.isFinite(item.scrollLeft)) nested.scrollLeft = item.scrollLeft;
      if (Number.isFinite(item.scrollTop)) nested.scrollTop = item.scrollTop;
    }
    const focusedEntity = String(scrollState.focusedEntity || '').trim();
    if (!focusedEntity) return;
    const escaped = MeldexEscape.cssIdent(focusedEntity);
    const target = container.querySelector(`[data-entity-name="${escaped}"], [data-entity="${escaped}"]`);
    if (!target) return;
    target.classList.add('db-view-focused-entity');
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    setTimeout(() => target.classList.remove('db-view-focused-entity'), 1600);
  };
  requestAnimationFrame(apply);
  setTimeout(apply, 120);
}

function _restoreDbNavigationViewSnapshot(dbPath, snapshot) {
  if (!snapshot?.savedView) return false;
  const cfg = getDbViewConfig(dbPath);
  if (!Array.isArray(cfg.savedViews)) return false;
  const id = String(snapshot.savedView.id || '');
  const idx = id ? cfg.savedViews.findIndex(view => String(view?.id || '') === id)
    : (Number.isInteger(snapshot.viewIdx) ? snapshot.viewIdx : -1);
  const current = cfg.savedViews[idx];
  if (!current || (!id && (current.name !== snapshot.savedView.name || current.viewMode !== snapshot.savedView.viewMode))) return false;
  try {
    cfg.savedViews[idx] = {
      ...JSON.parse(JSON.stringify(snapshot.savedView)),
      id: current.id,
      name: current.name,
      viewMode: current.viewMode,
    };
  } catch {
    return false;
  }
  cfg.currentViewIdx = idx;
  saveDbViewConfig(dbPath, cfg, { skipHistory: true, skipBackend: true });
  return true;
}

function _resolveDbOpenViewMode(dbPath, ctx, requestedViewMode) {
  if (requestedViewMode) {
    const cfg = getDbViewConfig(dbPath);
    const views = Array.isArray(cfg.savedViews) ? cfg.savedViews : [];
    const modeOf = view => view?.viewMode === 'calendar' ? 'timeline' : (view?.viewMode || 'pivot');
    const currentIdx = typeof _getCurrentDbViewIndexFromConfig === 'function'
      ? _getCurrentDbViewIndexFromConfig(cfg, { ctx }) : cfg.currentViewIdx;
    const idx = views[currentIdx] && modeOf(views[currentIdx]) === requestedViewMode
      ? currentIdx : views.findIndex(view => modeOf(view) === requestedViewMode);
    if (idx >= 0 && ctx) {
      ctx.currentViewIdx = idx;
      ctx.currentViewId = String(views[idx].id || '');
    }
    return requestedViewMode;
  }
  return getCurrentViewMode(dbPath, { ctx });
}

function _renderDbLoadError(ctx, error) {
  ctx = _normalizeDbRenderContext(ctx);
  if (!ctx) return;
  clearPivot(ctx);
  const detail = /timeout|タイムアウト/i.test(error?.message || '')
    ? '読み込みに時間がかかっています。再読み込みしてください。'
    : (error?.userMessage || error?.message || error || '不明なエラー');
  const message = 'シートを読み込めませんでした: ' + detail;
  const safeMessage = MeldexEscape.html(message);
  const targetPath = ctx.dbPath;
  const width = Math.max(160, Math.min(480, (ctx.containerEl?.clientWidth || 528) - 48));
  const errorHtml = `<div class="db-load-error" role="alert" style="max-width:${width}px;padding:24px;white-space:normal;overflow-wrap:anywhere;color:var(--fg2);">${safeMessage}<div style="margin-top:12px;"><button type="button" class="db-load-retry gb-btn" aria-label="シートの読み込みを再試行">再読み込み</button></div></div>`;
  const bindRetry = container => {
    const button = container?.querySelector('.db-load-retry');
    button?.addEventListener('click', async () => {
      if (ctx.destroyed || ctx.dbPath !== targetPath) return;
      button.disabled = true;
      try { await selectDatabase(targetPath, ctx, { forceReload: true }); }
      catch (retryError) { _renderDbLoadError(ctx, retryError); }
      finally { if (button.isConnected) button.disabled = false; }
    });
  };
  const tblId = ctx?.tableId || 'pivot-table';
  const tbody = _paneEl(ctx, '#' + tblId + ' tbody');
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="999">${errorHtml}</td></tr>`;
    bindRetry(tbody);
  }
  ['.tree-view', '.gallery-view', '.kanban-view', '.timeline-view', '.chart-view', '.graph-view', '.form-view'].forEach(selector => {
    const container = _paneEl(ctx, selector);
    if (container) { container.innerHTML = errorHtml; bindRetry(container); }
  });
}

function _isBackendDbViewConfigObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _hasBackendDbViewConfigData(value) {
  return _isBackendDbViewConfigObject(value) && Object.keys(value).length > 0;
}

function _normalizeBackendDbViewConfig(dbPath, viewConfig) {
  if (!_isBackendDbViewConfigObject(viewConfig)) return null;
  const cloned = typeof _cloneDbViewObject === 'function'
    ? _cloneDbViewObject(viewConfig)
    : JSON.parse(JSON.stringify(viewConfig || {}));
  if (typeof _migrateLegacyViewConfig === 'function') {
    const migrated = _migrateLegacyViewConfig(dbPath, cloned);
    const normalized = migrated.cfg || cloned;
    const productionRepaired = typeof repairProductionManagementDbViewConfig === 'function'
      && repairProductionManagementDbViewConfig(dbPath, normalized);
    return { cfg: normalized, changed: migrated.changed === true || productionRepaired };
  }
  const productionRepaired = typeof repairProductionManagementDbViewConfig === 'function'
    && repairProductionManagementDbViewConfig(dbPath, cloned);
  return { cfg: cloned, changed: productionRepaired };
}

function _captureDbViewConfigReadState(dbPath) {
  return {
    snapshot: JSON.stringify(getDbViewConfig(dbPath) || {}),
    pending: typeof _hasPendingDbViewConfigBackendSave === 'function'
      && _hasPendingDbViewConfigBackendSave(dbPath),
  };
}

function _canApplyDbViewConfigRead(dbPath, readState) {
  if (!readState || readState.pending) return false;
  if (typeof _hasPendingDbViewConfigBackendSave === 'function'
      && _hasPendingDbViewConfigBackendSave(dbPath)) return false;
  return readState.snapshot === JSON.stringify(getDbViewConfig(dbPath) || {});
}

function _applyBackendDbViewConfig(dbPath, viewConfig, ctx) {
  const normalizedResult = _normalizeBackendDbViewConfig(dbPath, viewConfig);
  if (!normalizedResult) return false;
  if (typeof _hasPendingDbViewConfigBackendSave === 'function' && _hasPendingDbViewConfigBackendSave(dbPath)) return false;
  const normalized = normalizedResult.cfg || {};
  const current = typeof getDbViewConfig === 'function' ? (getDbViewConfig(dbPath) || {}) : {};
  let changed = false;
  try { changed = JSON.stringify(current || {}) !== JSON.stringify(normalized || {}); } catch { changed = true; }
  if (typeof saveDbViewConfig === 'function') {
    saveDbViewConfig(dbPath, normalized, { skipHistory: true, skipBackend: true });
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem('dbViewConfig:' + (dbPath || ''), JSON.stringify(normalized));
  }
  if (normalizedResult.changed && typeof _persistDbViewConfigToBackend === 'function') {
    _persistDbViewConfigToBackend(dbPath, normalized, { ctx });
  }
  return changed;
}

async function _migrateDbViewConfigToBackend(dbPath, options = {}) {
  if (!dbPath || typeof getDbViewConfig !== 'function' || typeof apiPut !== 'function') return null;
  if (typeof isProductionManagementWriteBlocked === 'function'
      && isProductionManagementWriteBlocked(dbPath, options.ctx)) return null;
  if (options.requireExistingLocalCache === true && options.hadLocalCache !== true) return null;
  const localConfig = getDbViewConfig(dbPath) || {};
  const payload = typeof _sanitizeDbViewConfigForBackend === 'function'
    ? _sanitizeDbViewConfigForBackend(localConfig)
    : localConfig;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length === 0) return null;
  try {
    await apiPut('/db-metadata?path=' + encodeURIComponent(dbPath), { view_config: payload });
    return payload;
  } catch (error) {
    console.warn('[Meldex] シート表示設定の移行に失敗しました', error);
    return null;
  }
}

async function selectDatabase(dbPath, ctx, opts) {
  const historyProjection = window.MeldexChatManagementSheet?.isPath?.(dbPath) === true;
  const portableSheet = /\.mel-sheet$/i.test(String(dbPath || '')) && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
  const openOpts = historyProjection || portableSheet ? { ...opts, readOnly:true, skipAutoVersion:true, skipRecent:true } : (opts || {});
  const requestedViewMode = ['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']
    .includes(String(openOpts.requestedViewMode || '').trim())
    ? String(openOpts.requestedViewMode).trim()
    : '';
  const dbPerfStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
  const dbPerfTargetLabel = String(dbPath || '').split(/[\\/]/).filter(Boolean).pop() || String(dbPath || '');
  ctx = _resolveDatabasePaneContext(ctx);
  if (!ctx) return { ok: false, destroyed: true };
  // 背面の履歴復元だけは、フォーカスを奪わず、元のタブがある間だけ進める。
  const historyPane = typeof openOpts.isHistoryPaneCurrent === 'function' && openOpts.skipGlobalState === true
    && openOpts.skipShowView === true && openOpts.skipGlobalUi === true;
  if (historyPane && !openOpts.isHistoryPaneCurrent(ctx)) return { ok: false, stale: true };
  ctx._historyReadOnlyCleanup?.();
  ctx._historyReadOnlyCleanup = null;
  if (ctx._historyReadOnly) {ctx.writeBlocked=false;ctx.readOnly=false;ctx._historyReadOnly=false;}
  if (historyProjection || portableSheet) {
    ctx.readOnly = true; ctx._historyReadOnly = true;
    ctx._historyReadOnlyCleanup = window.MeldexProductionSheetEmbed?.bindReadOnly?.(ctx);
  }
  if (ctx.embedded && ctx.hostController && openOpts.embeddedHostDispatch !== true) {
    const opened = await ctx.hostController.open(dbPath, { ...openOpts, forceReload: true });
    return { ok: opened !== false, stale: opened === false, destroyed: !!ctx.destroyed, dbPath };
  }
  const syncGlobalState = !ctx.embedded && openOpts.skipGlobalState !== true;
  const isolatedContext = !!ctx.embedded;
  const loadGeneration = ctx.generation || 0;
  const inFlightLoad = ctx?._selectDatabaseInFlight;
  if (!openOpts.forceReload && inFlightLoad && inFlightLoad.dbPath === dbPath && inFlightLoad.promise) {
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('sheet.selectDatabase.coalesced', dbPerfStartedAt, {
        targetLabel: dbPerfTargetLabel,
        paneId: ctx?.paneId || '',
      });
    }
    return inFlightLoad.promise;
  }
  ctx._dbLoadAbortController?.abort();
  const dbLoadController = new AbortController();
  ctx._dbLoadAbortController = dbLoadController;
  let resolveInFlightLoad = null;
  let finalLoadResult = null;
  let dbLoadSurfaceMark = null;
  const completeLoad = result => {
    finalLoadResult = result;
    return result;
  };
  const inFlightPromise = new Promise(resolve => { resolveInFlightLoad = resolve; });
  if (ctx) ctx._selectDatabaseInFlight = { dbPath, promise: inFlightPromise };
  if (!isolatedContext && !openOpts.skipShowView && typeof deactivateCsvSheetMode === 'function') deactivateCsvSheetMode();
  const showOpenLoading = !openOpts.silent
    && !openOpts.skipGlobalUi
    && typeof showLoading === 'function'
    && typeof hideLoading === 'function';
  let loadingShown = false;
  let loading = null;
  let sheetTransitionToken = 0;
  const endLoading = () => { if (loadingShown) { hideLoading(loading); loadingShown = false; } };
  try {
    if (showOpenLoading) {
      loading = showLoading('シートを読み込み中...', { key: 'sheet:' + dbPath });
      loadingShown = true;
      dbLoadController.signal.addEventListener('abort', endLoading, { once: true });
    }
    const _isDbSwitch = (syncGlobalState ? state.currentDbPath : ctx.dbPath) !== dbPath;
    const _returningToSheet = !['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form', 'calendar', 'tasks', 'shifts']
      .includes(String(syncGlobalState ? state.view : ctx.viewMode || ''));
    if ((_isDbSwitch || _returningToSheet || !ctx.pivotData || openOpts.forceReload)
        && typeof _dbBeginSheetTransition === 'function') {
      sheetTransitionToken = _dbBeginSheetTransition(ctx, dbPath);
    }
    // 別DBへの切替時は一括編集バーを閉じる + 選択 Set をクリア (D-5)
    if (_isDbSwitch) {
      const _ctxClear = ctx || _currentPaneState();
      if (_ctxClear && _ctxClear._selectedEntities) _ctxClear._selectedEntities.clear();
      const paneIdClr = (_ctxClear && _ctxClear.paneId) || 'main';
      document.querySelectorAll(`.db-bulk-edit-bar[data-pane-id="${paneIdClr}"], .db-cell-bulk-bar[data-pane-id="${paneIdClr}"]`).forEach(existingBar => existingBar.remove());
    }
  ctx.dbPath = dbPath;
  ctx.entityPath = null;
  ctx.pivotData = null;
  // Unified Topic migration is additive and intentionally off the Sheet load
  // critical path. The unchanged legacy Sheet remains the fallback.
  if (!portableSheet) void window.GbTopicLiveBridge?.migrateOpenedSheet?.(dbPath, {
    owner: ctx,
    readOnly: openOpts.readOnly === true || !!(typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(dbPath)),
    reason: 'open',
  });
  // グローバルstate同期（非スコープ化コードの互換性）
  if (syncGlobalState) {
    state.currentDbPath = dbPath;
    state.currentEntityPath = null;
    state.pivotData = null;
  }
  const dbLoadSeq = (ctx._dbLoadSeq || 0) + 1;
  ctx._dbLoadSeq = dbLoadSeq;
  // 同じ表へ描く読込は、別の入れ物（ctx）から始まっていても、後から始めた方だけが描く。
  // 開いている途中の再読込では、パネルの取り付けが作る入れ物と、再読込を始めた側の入れ物が別になることがあり、
  // 番号（_dbLoadSeq）は入れ物ごとなので互いを古いと判定できず、同じ表を2回読んで2回描いていた
  // （2回目の描画が表を一度空にする）。背面の履歴復元は表の持ち主にならない。
  const dbLoadSurface = !isolatedContext && !historyPane ? (_paneEl(ctx, '#' + (ctx.tableId || 'pivot-table')) || null) : null;
  // ただし、パネル自身の入れ物（今そのパネルが使っている入れ物）が同じシートを読んでいる途中なら、
  // 後から来た別の入れ物の読込（パネルの取り付けが出す読込）は持ち主にならず、自分が退く。
  // 逆にすると、描かれた行は取り付け側の入れ物に結び付き、パネル自身の入れ物にはデータが入らないままになる
  // （チャット履歴の管理シートで、行の「既定パネルで開く」が会話を開かなくなった。2026-12-25）。
  const activeTabIdForLoad = (typeof GBTabs !== 'undefined' && ctx?.paneId && typeof GBTabs.getActiveTab === 'function')
    ? String(GBTabs.getActiveTab(ctx.paneId)?.id || '')
    : '';
  const dbLoadSurfaceOwner = {
    dbPath, active: true, tabId: activeTabIdForLoad,
    // パネル自身の入れ物、または取り付け（bridgeLoad）以外の明示的な読込（同じタブの showView が出す取り付け読込に奪わせない）。
    primary: openOpts.bridgeLoad !== true
      || ctx === (typeof _currentPaneState === 'function' ? _currentPaneState() : null)
      || ctx === (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null),
  };
  const dbLoadSurfacePrevious = dbLoadSurface ? dbLoadSurface._dbLoadOwner : null;
  const dbLoadYieldsToPaneLoad = !!dbLoadSurfacePrevious && dbLoadSurfacePrevious.active === true
    && dbLoadSurfacePrevious.primary === true && !dbLoadSurfaceOwner.primary
    && dbLoadSurfacePrevious.dbPath === dbPath && dbLoadSurfacePrevious.tabId === dbLoadSurfaceOwner.tabId;
  dbLoadSurfaceMark = dbLoadSurfaceOwner;
  if (dbLoadSurface && !dbLoadYieldsToPaneLoad) dbLoadSurface._dbLoadOwner = dbLoadSurfaceOwner;
  const isStaleDbLoad = () => (typeof openOpts.isLegacyLoadCurrent === 'function' && !openOpts.isLegacyLoadCurrent())
    || !!ctx.destroyed
    || (!!dbLoadSurface && !!dbLoadSurface._dbLoadOwner && dbLoadSurface._dbLoadOwner !== dbLoadSurfaceOwner)
    || (ctx.generation || 0) !== loadGeneration
    || ctx._dbLoadSeq !== dbLoadSeq
    || ctx.dbPath !== dbPath
    // タブ切替中の非同期読込が完了しても、既に非表示・撤去されたシート面へ
    // 描画しない。preferActivePane は通常ペインのアクティブ先を確認しつつ、
    // 埋め込み/サブパネルの正当なツリー外描画先は維持する。
    || (historyPane && !openOpts.isHistoryPaneCurrent(ctx))
    || _resolveDatabasePaneContext(ctx, { preferActivePane: !historyPane }) !== ctx
    || (!_dbIsOffTreeRenderSurface(ctx) && !!ctx?.containerEl && !document.body.contains(ctx.containerEl))
    || (!_dbIsOffTreeRenderSurface(ctx) && !_normalizeDbRenderContext(ctx));
  const hadLocalViewConfigBeforeOpen = typeof _hasLocalDbViewConfigCache === 'function'
    ? _hasLocalDbViewConfigCache(dbPath)
    : true;
  if (!openOpts.skipSaveLastView) saveLastView({type:'pivot', dbPath});
  if (!openOpts.skipNavPush) {
    const _navEntry = {type:'pivot', path: dbPath};
    navPush(_navEntry);
  }
  if (!openOpts.skipRecent) addRecent(dbPerfTargetLabel, dbPath, 'database');
  if (!openOpts.skipAutoVersion) startAutoVersion(dbPath, 'db');
  if (!openOpts.skipHistoryScope) {
    const historyScope = typeof _dbViewConfigHistoryScope === 'function'
      ? _dbViewConfigHistoryScope(dbPath)
      : 'db:' + dbPerfTargetLabel;
    historySetScope(historyScope);
  }

  // フォルダツリーで対応するノードをハイライト
  if (!openOpts.skipHighlight) highlightOutlinerNode(dbPath);

  // DBフォルダ名をカテゴリ名として表示
  const dbName = dbPerfTargetLabel;
  if (!openOpts.skipGlobalUi) {
    const toolbarCategoryEl = document.getElementById('toolbar-category');
    if (toolbarCategoryEl && !toolbarCategoryEl.querySelector('input')) {
      toolbarCategoryEl.textContent = dbName;
      toolbarCategoryEl.title = 'ダブルクリックでシート名を変更';
      // 古いハンドラがある場合は除去してから貼り直す（新しい ctx をクロージャに反映するため）
      if (toolbarCategoryEl._dbRenameHandler) {
        toolbarCategoryEl.removeEventListener('dblclick', toolbarCategoryEl._dbRenameHandler);
      }
      toolbarCategoryEl.style.cursor = 'text';
      const renameHandler = () => {
        const curName = toolbarCategoryEl.textContent;
        const input = document.createElement('input');
        input.type = 'text'; input.value = curName;
        input.style.cssText = 'font-size:inherit;font-weight:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--blue,#4a90d9);border-radius:3px;padding:0 4px;outline:none;width:' + Math.max(120, toolbarCategoryEl.offsetWidth) + 'px;';
        toolbarCategoryEl.textContent = '';
        toolbarCategoryEl.appendChild(input);
        input.focus(); input.select();
        const commit = async () => {
          const newName = input.value.trim() || curName;
          toolbarCategoryEl.textContent = newName;
          if (newName !== curName && state.currentDbPath) {
            const oldPath = state.currentDbPath;
            // 通信を待たずに、フォルダツリーとタブの名前を先に変える（失敗したら戻す）
            if (typeof applyOptimisticRenameLabel === 'function') applyOptimisticRenameLabel(oldPath, newName, 'database');
            // フォルダツリーでの名前の変更と同じ共通の履歴へ積む（枠は保存の前に取り、失敗したら取り除く）。
            const renameReservation = typeof historyReserve === 'function' && typeof _outlinerApplyRenameSuccess === 'function'
              ? historyReserve(`リネーム: ${curName} → ${newName}`, '', null, { preserveRedoOnCancel: true }) : null;
            let renameHistoryFilled = false;
            try {
              const res = await apiPost('/outliner/rename', { old_path: oldPath, new_name: newName, type: 'database' });
              const newPath = res?.new_path || oldPath.replace(/[^/]+$/, newName);
              if (renameReservation) {
                _outlinerApplyRenameSuccess(oldPath, newPath, newName, res?.file_id, { type: 'database', path: oldPath, name: curName }, curName,
                  { etag: res?.etag, titleOnly: res?.title_only, historyOnly: true, historyReservation: renameReservation });
                renameHistoryFilled = true;
              }
              // ツリー全体を読み直さず、該当する行のパスと名前だけを書き換える
              if (typeof _renameTreeNode === 'function') _renameTreeNode(oldPath, newPath, newName, res?.file_id);
              if (typeof renameAppPathReferences === 'function') {
                renameAppPathReferences(oldPath, newPath, { label: newName, fileId: res?.file_id, type: 'database', skipDbReload: true });
              }
              await selectDatabase(newPath, ctx, {
                silent: true,
                skipRecent: true,
                skipNavPush: true,
                skipSaveLastView: false,
              });
              showStatus('シート名を変更しました');
            } catch (err) {
              if (!renameHistoryFilled) renameReservation?.cancel();
              if (typeof applyOptimisticRenameLabel === 'function') applyOptimisticRenameLabel(oldPath, curName, 'database');
              toolbarCategoryEl.textContent = curName;
              showStatus('名前変更失敗: ' + err.message, true);
            }
          }
        };
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', (e) => {
          // Enter で確定して入力を終える（日本語変換中の Enter は変換の確定なので除外）
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
          if (e.key === 'Escape') { input.value = curName; input.blur(); }
        });
      };
      toolbarCategoryEl._dbRenameHandler = renameHandler;
      toolbarCategoryEl.addEventListener('dblclick', renameHandler);
    }
    window.MeldexFileLockBadge?.apply?.(toolbarCategoryEl, dbPath);
    const currentTitleEl = document.getElementById('current-title');
    if (currentTitleEl) currentTitleEl.textContent = dbName;
    window.GBStatusBar?.set(ctx?.containerEl || document.getElementById('db-view-container'), 'category', 'シート: ' + dbName);
  }

  // 現在のシートビュータイプ復元（カレンダーDBは timeline=カレンダーモード）
  if (openOpts.restoreViewSnapshot) _restoreDbNavigationViewSnapshot(dbPath, openOpts.restoreViewSnapshot);
  if (Number.isInteger(openOpts.restoreViewIdx)) {
    const cfgForRestore = getDbViewConfig(dbPath);
    if (Array.isArray(cfgForRestore.savedViews) && openOpts.restoreViewIdx >= 0 && openOpts.restoreViewIdx < cfgForRestore.savedViews.length) {
      // Restoration only primes the cache; metadata has not been read yet.
      setCurrentViewIdx(dbPath, openOpts.restoreViewIdx, { skipHistory: true, skipBackend: true });
    }
  }
  let dbViewMode = _resolveDbOpenViewMode(dbPath, ctx, requestedViewMode);
  ctx.viewMode = dbViewMode;
  if (!openOpts.skipShowView) showView(dbViewMode, ctx);

  // テーマ適用: クリア → DB自身のテーマ
  if (!openOpts.skipGlobalUi && typeof clearFileStyleForPanel === 'function') clearFileStyleForPanel('db-view-container');

  // DBメタデータ（actions/backlinks/theme）を取得
  ctx.dbMetadata = null;
  if (syncGlobalState) state.dbMetadata = null;
  const metadataPerfStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
  // M-026: リレーション列の参照先シートの番号を、行の読み込みと並行して1回で引く（描画の前に待つ）。
  let relationTargetIdsReady = null;
  try {
    const viewConfigReadState = _captureDbViewConfigReadState(dbPath);
    const dbMetadata = await apiFetch('/db-metadata?path=' + encodeURIComponent(dbPath), { signal: dbLoadController.signal, foreground: true, silentError: true });
    if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    ctx.dbMetadata = dbMetadata;
    if (typeof _dbPrimeRelationTargetIds === 'function' && dbMetadata?.property_types) {
      relationTargetIdsReady = _dbPrimeRelationTargetIds(dbPath, dbMetadata.property_types).catch(() => 0);
    }
    if (dbMetadata.display_title) {
      const titleEl = !openOpts.skipGlobalUi && document.getElementById("toolbar-category");
      if (titleEl && !titleEl.querySelector('input')) titleEl.textContent = dbMetadata.display_title;
      renameAppPathReferences(dbPath, dbPath, { label: dbMetadata.display_title, type: "database" });
    }
    if (syncGlobalState) state.dbMetadata = dbMetadata;
    const backendViewConfig = ctx.dbMetadata?.view_config;
    let backendViewConfigApplied = false;
    // A read can start before an edit and arrive after its save has completed.
    // Checking only the current pending flag would then restore the old view
    // and may persist that old configuration through normalization again.
    if (!portableSheet && _canApplyDbViewConfigRead(dbPath, viewConfigReadState)) {
      if (_hasBackendDbViewConfigData(backendViewConfig)) {
        backendViewConfigApplied = _applyBackendDbViewConfig(dbPath, backendViewConfig, ctx);
      } else {
        const migratedViewConfig = await _migrateDbViewConfigToBackend(dbPath, {
          requireExistingLocalCache: true,
          hadLocalCache: hadLocalViewConfigBeforeOpen,
          ctx,
        });
        if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
        if (migratedViewConfig && ctx.dbMetadata) ctx.dbMetadata.view_config = migratedViewConfig;
      }
    } else if (ctx.dbMetadata) {
      ctx.dbMetadata.view_config = getDbViewConfig(dbPath);
    }
    if (backendViewConfigApplied) {
      if (openOpts.restoreViewSnapshot) _restoreDbNavigationViewSnapshot(dbPath, openOpts.restoreViewSnapshot);
      const latestMode = _resolveDbOpenViewMode(dbPath, ctx, requestedViewMode);
      if (latestMode && latestMode !== dbViewMode) {
        dbViewMode = latestMode;
        ctx.viewMode = dbViewMode;
        if (!openOpts.skipShowView) showView(dbViewMode, ctx);
      }
    }
    // このシートの自動リンクの切り替え（表示設定 view_config.displayLayers に保存）を登録する。
    // セルの描画はこの値を見る。自動ルビはシートには無い。
    if (typeof globalThis.MeldexDisplayLayers?.registerApp === 'function') {
      if (typeof _registerSheetDisplayLayers === 'function') _registerSheetDisplayLayers();
      MeldexDisplayLayers.setFileState(dbPath, getDbViewConfig(dbPath)?.displayLayers, { supportsAutoRuby: false });
      MeldexDisplayLayers.refreshControls();
    }
    // DB自身のスタイル（style: 優先、旧 theme: も後方互換で読む）は DB パネルにのみ適用
    const _dbStyle = ctx.dbMetadata && (ctx.dbMetadata.style || ctx.dbMetadata.theme);
    if (!openOpts.skipGlobalUi && _dbStyle && typeof applyFileStyleToPanel === 'function') {
      applyFileStyleToPanel(_dbStyle, 'db-view-container');
    }
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('sheet.metadata.total', metadataPerfStartedAt, {
        targetLabel: dbPerfTargetLabel,
        hasBackendViewConfig: !!_hasBackendDbViewConfigData(backendViewConfig),
      });
    }
  } catch (error) {
    if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('sheet.metadata.error', metadataPerfStartedAt, { targetLabel: dbPerfTargetLabel });
    }
    // Never render a schema-less sheet as text after a failed metadata read.
    // Image arrays otherwise become [object Object], and edits use wrong types.
    // If only view/style application failed, keep the schema already received.
    if (!ctx.dbMetadata) {
      // A completed move can outlive its UI response (or a restored tab). Resolve
      // the same stable identity, never create/migrate a sheet at the old path.
      if (error?.status === 404 && !openOpts.recoveredMovedPath && typeof _pathToFileId === 'function') {
        const fileId = _pathToFileId(dbPath);
        if (fileId) {
          let resolved = null;
          try {
            resolved = await apiFetch('/file-path?id=' + encodeURIComponent(fileId), {
              signal: dbLoadController.signal, foreground: true, silentError: true,
            });
          } catch {}
          if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
          if (resolved?.path && resolved.path !== dbPath) {
            renameAppPathReferences(dbPath, resolved.path, { fileId, type: 'database', preserveMountedViews: true, skipDbReload: true });
            return completeLoad(await selectDatabase(resolved.path, ctx, {
              ...openOpts, forceReload: true, recoveredMovedPath: true,
            }));
          }
        }
      }
      _renderDbLoadError(ctx, error);
      if (!openOpts.skipGlobalUi && typeof showStatus === 'function') {
        showStatus('シート設定の読み込みエラー: ' + (error?.message || error), true);
      }
      return completeLoad({ ok: false, error });
    }
    console.warn('[Meldex] シート表示設定の適用に失敗しました', error);
  }

  // Web Clipper / Xアカウントの保存先には、利用者が指定したテンプレートを
  // 初回だけ加算適用する。失敗しても既存シートの表示は妨げない。
  if (ctx.dbMetadata && window.MeldexImportSheetTemplates?.ensureForOpenedSheet) {
    try {
      await window.MeldexImportSheetTemplates.ensureForOpenedSheet(dbPath, ctx.dbMetadata);
      if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    } catch (error) {
      console.warn('[Meldex] インポート先テンプレートの適用に失敗しました', error);
    }
  }

  // localStorage → バックエンドへの自動マイグレーション（property_types）
  // バックエンドの property_types が未設定（undefined/null）かつ localStorage に設定がある場合のみ
  if (ctx.dbMetadata && ctx.dbMetadata.property_types != null && Object.keys(ctx.dbMetadata.property_types).length === 0) {
    const localPt = getDbViewConfig(dbPath).propertyTypes;
    if (localPt && Object.keys(localPt).length > 0) {
      ctx.dbMetadata.property_types = localPt;
      if (!(typeof isProductionManagementWriteBlocked === 'function'
          && isProductionManagementWriteBlocked(dbPath, ctx))) _savePropertyTypesToBackend(dbPath, undefined, ctx);
    }
  }

  const pivotPerfStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
  try {
    const activeViewForFilter = typeof getCurrentDbViewConfigEntry === 'function'
      ? getCurrentDbViewConfigEntry(dbPath, { ctx })
      : null;
    if (activeViewForFilter && Object.prototype.hasOwnProperty.call(activeViewForFilter, 'filter')) {
      // 対象シートの保存済みビュー設定にフィルタがあれば、それを常に優先する。
      ctx.filter = activeViewForFilter.filter || 'disabled';
    } else if (_isDbSwitch) {
      // 別シートへの切替では前シートの ctx.filter / state.filter を継承しない。
      // 保存済みビュー設定にフィルタが無いシートへ切り替えた場合はフィルタ無しへ落とす
      // （前シートのフィルタが残ると status_filter が誤って適用される回帰防止）。
      ctx.filter = 'disabled';
    } else {
      // 同一シートの再描画（forceReload 等）では、直前にユーザーが選んだフィルタを維持する。
      ctx.filter = ctx.filter || (syncGlobalState ? state.filter : '') || 'disabled';
    }
    if (typeof _dbStatusFilterMode === 'function') ctx.filter = _dbStatusFilterMode(dbPath, ctx.filter);
    if (syncGlobalState) state.filter = ctx.filter;
    const filterParam = getFilterParam(ctx.filter);
    const url = '/pivot?path=' + encodeURIComponent(dbPath) + (filterParam ? '&status_filter=' + filterParam : '')
      + ((typeof _dbCanUseInitialPivotWindow === 'function' && _dbCanUseInitialPivotWindow(dbViewMode, activeViewForFilter))
        ? '&window_limit=240' : '');
    // 別パネルへ移った直後も、同じシートの確定済み入力が保存中ならその結果を読んでから描画する。
    if (typeof waitForPendingDbValueMutations === 'function') {
      await waitForPendingDbValueMutations(dbPath);
      if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    }
    const pivotData = await apiFetch(url, { signal: dbLoadController.signal, foreground: true });
    if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    if (pivotData?.windowed && typeof _dbExpandWindowedPivotStubs === 'function') {
      _dbExpandWindowedPivotStubs(pivotData);
    }
    if (!portableSheet) window.MeldexTopicPlacementUI?.projectSheetPivot?.(dbPath, pivotData);
    if (relationTargetIdsReady) {
      await relationTargetIdsReady;
      if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    }
    // 大きなシートでは、行ごとの準備（経路の付与、IDの登録）と、この後の関連マップの作成・表の準備を
    // 1回の処理に重ねない（3万行で合わせて70〜100msになり、1フレームが100msを超える）。段階の間で一度手を放す。
    const largeOpen = !!pivotData?.windowed && (pivotData._unhydratedCount || 0) > 1000;
    const yieldLargeOpen = async () => {
      if (!largeOpen) return false;
      await new Promise(resolve => setTimeout(resolve, 0));
      return isStaleDbLoad();
    };
    if (typeof _stampPivotValueEntityPaths === 'function') _stampPivotValueEntityPaths(dbPath, pivotData);
    if (await yieldLargeOpen()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    if (window.GbDbEntryIdentity) window.GbDbEntryIdentity.registerPivot(dbPath, pivotData);
    if (await yieldLargeOpen()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    // このシート自身の関連マップ（3万行で約30ms）は、表へ内容を渡す前に作って、もう一度手を放す。
    // 内容を渡した後（ctx.pivotData を入れた後）は、表を描き終えるまで手を放さない。渡した後に手を放すと、
    // その隙間に同じシートを別のタブで開いた時、後のタブは「読込済み」と見て読み直さず、こちらは
    // 古い読込として描かずに終わり、表が空のまま残る。
    if (largeOpen && typeof _setRelationMapCache === 'function') {
      // 上で経路を付け終えたばかりなので、付け直さない（直後の1回だけ有効な印）。
      if (typeof _stampPivotValueEntityPaths === 'function') pivotData._dbPathsStampedFor = dbPath;
      _setRelationMapCache(dbPath, pivotData);
      pivotData._dbRelationMapPrimedFor = dbPath;
      if (await yieldLargeOpen()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    }
    ctx.pivotData = pivotData;
    if (syncGlobalState) state.pivotData = ctx.pivotData; // グローバル同期
    if (pivotData?.windowed && typeof _dbStartBackgroundPivotHydration === 'function') {
      _dbStartBackgroundPivotHydration(ctx, dbPath, filterParam, dbLoadSeq);
    }
    // 中断した旧形式の列名の変更が残っていれば、元の状態に戻す（gb-db-property-types.part01.part01.js）。
    if (typeof _ptRecoverInterruptedLegacyRename === 'function') {
      _ptRecoverInterruptedLegacyRename(dbPath, ctx).catch(error => console.warn('中断した列名の変更の確認に失敗:', error));
    }
    const entityCountForPerf = Object.keys(ctx.pivotData.entities || {}).length;
    const propertyCountForPerf = Array.isArray(ctx.pivotData.properties) ? ctx.pivotData.properties.length : 0;
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('sheet.pivot.total', pivotPerfStartedAt, {
        targetLabel: dbPerfTargetLabel,
        entityCount: entityCountForPerf,
        propertyCount: propertyCountForPerf,
        backendPerf: ctx.pivotData?._backendPerf || null,
      });
    }
    if (typeof _preloadRelationMapsForDb === 'function') {
      // 先読みで参照先シートの欠落（リンク切れ）が判明した後、列見出しの警告アイコンを反映する。
      // 初回コールドロードは先読み完了後に付き、2回目以降はキャッシュ済みで renderPivot 直後に即出る。
      _preloadRelationMapsForDb(dbPath, ctx.pivotData, ctx)
        .then(() => { if (!isStaleDbLoad() && typeof _syncRelationWarningIcons === 'function') _syncRelationWarningIcons(ctx); })
        .catch(() => {});
    }
    // ロールアップ列を使う計算列があるシートだけ、その参照先を描く前に読む（並べ替え・グループ・集計が、
    // 読み込み前の計算できない値で決まらないように）。そういう計算列が無いシートでは何も読まず、待たない。
    if (typeof rollupPreloadFormulaInputs === 'function' && typeof _rollupFormulaReferencedRollups === 'function') {
      const formulaTypes = getPropertyTypes(dbPath, ctx) || {};
      if (_rollupFormulaReferencedRollups(formulaTypes).length) {
        await rollupPreloadFormulaInputs(formulaTypes, dbPath);
        if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
      }
    }
    const latestDbViewMode = getCurrentViewMode(dbPath);
    const effectiveLatestDbViewMode = _resolveDbOpenViewMode(dbPath, ctx, requestedViewMode) || latestDbViewMode;
    // 互換テスト用: if (latestDbViewMode && latestDbViewMode !== dbViewMode) {
    if (effectiveLatestDbViewMode && effectiveLatestDbViewMode !== dbViewMode) {
      // 互換テスト用: dbViewMode = latestDbViewMode;
      dbViewMode = effectiveLatestDbViewMode;
      ctx.viewMode = dbViewMode;
      if (!openOpts.skipShowView) showView(dbViewMode, ctx);
    }
    // カレンダーDBは初回表示時にカレンダービューに自動切替
    if (!requestedViewMode && ctx.pivotData.calendar_db && dbViewMode === 'pivot') {
      dbViewMode = 'calendar';
      ctx.viewMode = dbViewMode;
      const calendarCfg = getDbViewConfig(dbPath);
      const calendarView = typeof _getCurrentDbViewConfigEntryFromConfig === 'function'
        ? _getCurrentDbViewConfigEntryFromConfig(calendarCfg, { ctx })
        : null;
      if (calendarView && calendarView.viewMode !== 'calendar') {
        calendarView.viewMode = 'calendar';
        saveDbViewConfig(dbPath, calendarCfg, { skipHistory: true });
      }
      if (!openOpts.skipShowView) showView('timeline', ctx);
    }
    // 同じ同期区間で計測した件数を使う。描画待ちの後は改めて現在の件数を読む。
    const entityCountForLoading = entityCountForPerf;
    if (showOpenLoading && typeof showLoadingBeforeHeavyWork === 'function') {
      await showLoadingBeforeHeavyWork(entityCountForLoading, '大きいシートを描画中...', { threshold: 250, loading });
      if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    }
    // 押下・クリックの直後は、その結果（境界の移動・パネルの開閉）を先に描画する。
    // 入力が続く間は待ち、落ち着いた時点か最長3秒で再開する。再開時に読込世代を照合し、
    // 切替済みなら描画しない。
    if (typeof GBLayout !== 'undefined' && GBLayout.isInputBusy?.()) {
      await GBLayout.afterInputSettles(3000);
      if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed });
    }
    _renderDbViewTabsSafely(ctx);
    const hasDbViews = getSavedViews(dbPath).length > 0;
    const renderPerfStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
    let renderedViewMode = dbViewMode;
    if (!hasDbViews && typeof renderDbNoViewsGuide === 'function') renderDbNoViewsGuide(ctx);
    else if (dbViewMode === 'tree' && typeof renderDbTreeView === 'function') renderDbTreeView(ctx);
    else if (dbViewMode === 'gallery' || dbViewMode === 'blog') renderGallery(ctx);
    else if (dbViewMode === 'kanban') renderKanban(ctx);
    else if (dbViewMode === 'timeline' || dbViewMode === 'calendar' || dbViewMode === 'tasks' || dbViewMode === 'shifts') renderTimeline(ctx);
    else if (dbViewMode === 'gantt' && typeof renderGantt === 'function') renderGantt(ctx);
    else if (dbViewMode === 'chart' && typeof renderChart === 'function') renderChart(ctx);
    else if (dbViewMode === 'graph' && typeof renderGraph === 'function') renderGraph(ctx);
    else if (dbViewMode === 'form' && typeof renderDbFormView === 'function') renderDbFormView(ctx);
    else { renderedViewMode = 'pivot'; renderPivot(ctx); }
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('sheet.render.dispatch', renderPerfStartedAt, {
        targetLabel: dbPerfTargetLabel,
        viewMode: renderedViewMode,
        entityCount: entityCountForPerf,
        propertyCount: propertyCountForPerf,
      });
    }
    _restoreDbViewScrollState(ctx, dbViewMode, openOpts.restoreScrollState);
    if (sheetTransitionToken && typeof _dbEndSheetTransition === 'function') {
      _dbEndSheetTransition(ctx, sheetTransitionToken);
      sheetTransitionToken = 0;
    }
    window.MeldexViewerPrewarm?.schedule?.();

    if (!openOpts.skipGlobalUi) showStatus(`${Object.keys(ctx.pivotData.entities || {}).length} 件のトピック`);

    // マルチソースリレーション自動収集（fire-and-forget）
    if (hasDbViews && dbViewMode === 'pivot' && typeof _autoCollectAllMsrProps === 'function') {
      _autoCollectAllMsrProps(dbPath, ctx);
    }

    // テンプレートはメニュー/ツールバーから手動で適用
  } catch (e) {
    if (isStaleDbLoad()) return completeLoad({ ok: false, stale: true, destroyed: !!ctx.destroyed, error: e });
    // Keep the selected target and show its failure. Restoring the previous
    // sheet underneath the new tab lets subsequent edits target another file.
    ctx.pivotData = null;
    if (syncGlobalState) state.pivotData = null;
    _renderDbLoadError(ctx, e);
    if (!openOpts.skipGlobalUi && typeof showStatus === 'function') {
      showStatus('シート読み込みエラー: ' + (e?.message || e), true);
    }
    return completeLoad({ ok: false, error: e });
  }
  if (!openOpts.skipGlobalUi) {
    const dbHost = _paneElById(ctx, 'db-view-container') || document.getElementById('db-view-container');
    if (dbHost) dbHost.dataset.path = dbPath;
    _syncDetailPanel(dbName, dbPath, 'database');
  }
  // エンティティ追加/削除/リネーム後にリンク辞書を更新
  if (typeof MeldexAutoLink !== 'undefined') MeldexAutoLink.scheduleReload(3000);
  return completeLoad({ ok: true, stale: false, destroyed: false, dbPath });
  } finally {
    if (typeof _logPerfEvent === 'function') {
      const entityCount = Object.keys(ctx?.pivotData?.entities || {}).length;
      const propertyCount = Array.isArray(ctx?.pivotData?.properties) ? ctx.pivotData.properties.length : 0;
      _logPerfEvent('sheet.selectDatabase.total', dbPerfStartedAt, {
        targetLabel: dbPerfTargetLabel,
        viewMode: ctx?.viewMode || '',
        entityCount,
        propertyCount,
      });
    }
    if (dbLoadSurfaceMark) dbLoadSurfaceMark.active = false;
    dbLoadController.signal.removeEventListener('abort', endLoading);
    endLoading();
    if (sheetTransitionToken && typeof _dbEndSheetTransition === 'function') {
      _dbEndSheetTransition(ctx, sheetTransitionToken);
    }
    if (ctx._dbLoadAbortController === dbLoadController) delete ctx._dbLoadAbortController;
    if (ctx?._selectDatabaseInFlight?.promise === inFlightPromise) {
      delete ctx._selectDatabaseInFlight;
      if (!openOpts.skipGlobalUi && typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
    }
    if (typeof resolveInFlightLoad === 'function') {
      resolveInFlightLoad(finalLoadResult || {
        ok: false,
        stale: true,
        destroyed: !!ctx?.destroyed,
        dbPath,
      });
    }
  }
}

async function selectEntity(entityPath, opts) {
  if (window.MeldexChatManagementSheet?.isPath?.(entityPath)) return window.MeldexChatManagementSheet.openRow(entityPath);
  const openOpts = opts || {};
  const entityLoadSeq = (window._selectEntityLoadSeq || 0) + 1;
  window._selectEntityLoadSeq = entityLoadSeq;
  state.currentEntityPath = entityPath;
  // OptionTargetContext（計画書§11.1）: エントリ選択時に選択対象を更新する
  // （ファイル参照整合性計画 Phase 5、選択対象の取り違え解消の一環）。
  window.GBOptionTargetContext?.set({ path: entityPath, kind: 'entity' }, 'entity-select');
  if (!openOpts.skipStateView) state.view = 'entity';
  if (!openOpts.skipSaveLastView) saveLastView({type:'entity', entityPath});
  const _entityDisplayName = (entityPath.split('/').pop() || '').replace(/\.md$/, '');
  const currentTitleEl = document.getElementById('current-title');
  if (currentTitleEl && !openOpts.skipGlobalUi) currentTitleEl.textContent = _entityDisplayName;
  if (!openOpts.skipRecent) addRecent(_entityDisplayName, entityPath, 'entity');
  if (!openOpts.skipNavPush) {
    const _navEntry = {type:'entity', path: entityPath};
    navPush(_navEntry);
  }

  // フォルダツリーで対応するノードをハイライト
  if (!openOpts.skipHighlight) highlightOutlinerNode(entityPath);

  const entityFreeText = document.getElementById('entity-freetext');
  if (entityFreeText) entityFreeText.dataset.entityNoteCreated = '0';
  const entityRtToolbar = document.getElementById('entity-rt-toolbar');
  if (entityRtToolbar) entityRtToolbar.style.display = 'none';

  if (!openOpts.skipShowView) showView('entity');

  try {
    const data = typeof _dbFetchEntityForOpen === 'function'
      ? await _dbFetchEntityForOpen(entityPath)
      : await apiFetch('/entity?path=' + encodeURIComponent(entityPath));
    if (window._selectEntityLoadSeq !== entityLoadSeq || state.currentEntityPath !== entityPath) return;
    await renderEntityPage(data);
    const entityName = _entityDisplayName;
    if (!openOpts.skipGlobalUi) {
      showStatus(`トピック: ${entityName}`);
      _syncDetailPanel(entityName, entityPath, 'entity', { afterLoad: true });
    }
  } catch (e) {
    // error shown by apiFetch
    if (state.currentEntityPath === entityPath) {
      state.currentEntityPath = null;
      // 読み込み失敗時は、まだこのエントリが選択対象のままなら取り消す
      // （後続の別選択で既に上書きされていれば触らない）。
      const failedTarget = window.GBOptionTargetContext?.get();
      if (failedTarget?.targets?.length === 1 && failedTarget.targets[0].path === entityPath) {
        window.GBOptionTargetContext.clear('entity-select-failed');
      }
    }
    if (state.view === 'entity' && !openOpts.skipShowView) showView('welcome');
  }
}


/* ==============================
   フィルタ
   ============================== */
function setFilter(f, options = {}) {
  const ctx = options.ctx || null;
  const dbPath = options.dbPath || ctx?.dbPath || state.currentDbPath || '';
  const requestedFilter = f || 'disabled';
  const nextFilter = typeof _dbStatusFilterMode === 'function' ? _dbStatusFilterMode(dbPath, requestedFilter) : requestedFilter;
  if (ctx) ctx.filter = nextFilter;
  if (!ctx || dbPath === state.currentDbPath) state.filter = nextFilter;
  if (dbPath && typeof _saveCurrentDbViewField === 'function') {
    _saveCurrentDbViewField(dbPath, '', '', { skipHistory: true, ctx }, (v) => {
      v.filter = requestedFilter;
    });
  }
  _updateFilterBadge({ dbPath, filter: nextFilter, ctx });
  if (!options.skipReload && dbPath) selectDatabase(dbPath, ctx || undefined);
}

function filterValues(values, status, filterMode, dbPath) {
  if (!values) return [];
  // 第2引数 status 指定時は、その特定ステータスのみを返す（候補値書き換え時のガードレール用途）
  // status 未指定時は state.filter (adopted/nobotsu/all) に従ってステータスフィルタを適用
  if (status != null) {
    return values.filter(v => (v?.status || '採用') === status);
  }
  let result = values;
  const requestedMode = filterMode == null ? state.filter : filterMode;
  const mode = typeof _dbStatusFilterMode === 'function' ? _dbStatusFilterMode(dbPath, requestedMode) : requestedMode;
  // ステータスフィルタのみ適用（高度フィルタはプロパティ名が必要なためapplyAdvancedFiltersで適用）
  if (mode === 'adopted') result = result.filter(v => v.status === '採用' || v.status === '掲載済み');
  else if (mode === 'nobotsu') result = result.filter(v => v.status !== 'ボツ');
  return result;
}

// 候補値配列から「書き換え対象の採用値」を取得する標準ヘルパー。
// 候補値[0] を直接参照すると、先頭が案/ボツ候補だった場合にそれを破壊してしまうため、
// 候補値の書き換え前は必ず本関数で採用値を取得すること。
// 採用値が存在しない場合は null を返し、呼び出し側で新規追加（_apiPostValue）する責務。
function getAdoptedValueForWrite(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const adopted = [
    ...filterValues(values, '採用'),
    ...filterValues(values, '掲載済み'),
  ];
  return adopted.length ? adopted[0] : null;
}
window.getAdoptedValueForWrite = getAdoptedValueForWrite;

function getFilterParam(filterMode) {
  const mode = filterMode == null ? state.filter : filterMode;
  if (mode === 'adopted') return '採用,掲載済み';
  if (mode === 'nobotsu') return '採用,掲載済み,案';
  return '';
}

function _updateFilterBadge(options = {}) {
  const ctx = options.ctx || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const editorRoot = ctx?.containerEl?.closest?.('[data-editor-host]');
  const badge = editorRoot?.querySelector('[data-editor-local-id="filter-badge"]') || document.getElementById('filter-badge');
  if (!badge) return;
  const dbPath = options.dbPath || state.currentDbPath;
  const filterMode = options.filter == null ? state.filter : options.filter;
  const advCount = dbPath ? (getAdvancedFilters(dbPath, { ctx: options.ctx || null }) || []).length : 0;
  const valueFilterCount = dbPath && typeof getColumnValueFilters === 'function'
    ? Object.keys(getColumnValueFilters(dbPath, { ctx: options.ctx || null }) || {}).length
    : 0;
  const statusLabel = filterMode === 'adopted' ? '採用のみ' : filterMode === 'nobotsu' ? 'ボツ非表示' : filterMode === 'all' ? '全表示' : '';
  const labels = [];
  if (statusLabel) labels.push(statusLabel);
  if (advCount) labels.push(advCount + '件');
  if (valueFilterCount) labels.push(valueFilterCount + '列');
  badge.textContent = labels.join(' + ');
  badge.style.display = labels.length ? '' : 'none';
}

/* 統合フィルタUI → gb-db-table.js に分離 */

/* ==============================
   ピボットテーブル描画
   ============================== */
function clearPivot(ctx) {
  ctx = _normalizeDbRenderContext(ctx);
  if (!ctx) return;
  // Clearing a sheet also cancels its queued chunks and virtual scroll work.
  // Otherwise an idle callback can insert rows into the next sheet's tbody.
  ctx._renderToken = Symbol('clearPivot');
  ctx._renderInProgress = false;
  if (typeof _dbDisposeVirtualRows === 'function') _dbDisposeVirtualRows(ctx);
  const tblId = ctx.tableId || 'pivot-table';
  const thead = _paneEl(ctx, '#' + tblId + ' thead');
  const tbody = _paneEl(ctx, '#' + tblId + ' tbody');
  const tfoot = _paneEl(ctx, '#' + tblId + ' tfoot');
  const table = _paneEl(ctx, '#' + tblId);
  if (typeof _dbDisconnectPinnedColumnTracking === 'function') {
    _dbDisconnectPinnedColumnTracking(table);
  } else {
    table?._dbPinnedWidthObserver?.disconnect?.();
    if (table) table._dbPinnedWidthObserver = null;
  }
  if (thead) thead.innerHTML = '';
  if (tbody) tbody.innerHTML = '';
  if (tfoot) tfoot.innerHTML = '';
  window.GBStatusBar?.set(ctx?.containerEl || document.getElementById('db-view-container'), 'count', '0 件');
}

/* PROP_TYPE_ICON → gb-db-props.js に分離 */

/* ==============================
   D-4-a: tbody click イベント委譲 (Phase 0 D-4)
   ============================== */

// 新規エントリ行クリック → 新規作成 + 即リネーム
/* ピボット描画・委譲処理 → gb-db-table.js に分離 */

/* ==============================
   Notion風インライン編集ヘルパー
   ============================== */

// ヘッダーのインラインリネーム
/* インライン編集・キーボードナビゲーション → gb-db-inline-edit.js に分離 */

function _dbScope(dbPathOverride) {
  const dbPath = dbPathOverride || state.currentDbPath;
  if (!dbPath) return '';
  if (typeof _dbViewConfigHistoryScope === 'function') {
    return _dbViewConfigHistoryScope(dbPath);
  }
  return 'db:' + String(dbPath).replace(/\\/g, '/');
}

function _dbResolveUndoDbPath(val, options = {}) {
  if (options.dbPath) return options.dbPath;
  const entityPath = options.entityPath
    || (typeof _resolveEntityPathFromValObj === 'function' ? _resolveEntityPathFromValObj(val) : '')
    || state.currentEntityPath
    || '';
  if (entityPath && typeof _dbPathFromEntityPath === 'function') {
    const dbPath = _dbPathFromEntityPath(entityPath);
    if (dbPath) return dbPath;
  }
  return state.currentDbPath || '';
}

function _dbResolveUndoCtx(dbPath, options = {}) {
  if (options.ctx) return options.ctx;
  if (dbPath && typeof _dbFindPaneContextForPath === 'function') return _dbFindPaneContextForPath(dbPath);
  return undefined;
}

// 取り消し・やり直しの後の表示更新。変わったトピックだけを保存先から取り直し、その行のデータとセルだけ差し替える
// （以前は1回の取り消しごとにシート全体を読み直し、数万トピックで秒単位に止まっていた。M-041）。
// 差し替えで済ませられない場合（表以外の表示、並べ替え・グループ化・計算がその列に掛かる、読み込み中、
// 行が見つからない等。通常のセル編集がシート全体を読み直すのと同じ条件）は false を返し、呼び出し側が全体を読み直す。
async function _dbRefreshEntityAfterHistory(dbPath, ctx, entityPath, propName, expectedEntryId = '') {
  try {
    if (!dbPath || !entityPath || !propName || typeof apiPost !== 'function') return false;
    const liveCtx = _resolveDatabasePaneContext(ctx);
    if (!liveCtx || liveCtx.destroyed || liveCtx.embedded) return false;
    const target = _dbNormalizePath(dbPath);
    if (_dbNormalizePath(liveCtx.dbPath || '') !== target) return false;
    const pivotData = liveCtx.pivotData;
    if (!pivotData?.entities || pivotData.windowed_slice) return false;
    const mode = liveCtx.viewMode || (typeof getCurrentViewMode === 'function' ? getCurrentViewMode(dbPath, { ctx: liveCtx }) : '');
    if (mode !== 'pivot') return false;
    const table = typeof _currentPivotTable === 'function' ? _currentPivotTable(liveCtx) : null;
    if (!table?.isConnected) return false;
    const entityName = typeof _dbPivotEntityNameForPath === 'function' ? _dbPivotEntityNameForPath(entityPath, pivotData) : '';
    const current = entityName ? pivotData.entities[entityName] : null;
    if (!current || current._stub === true) return false;
    if (expectedEntryId && current._id !== expectedEntryId) return false;
    const ptc = (typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, liveCtx) : null)?.[propName];
    if (typeof _shouldReloadPivotAfterRelationChange !== 'function' || typeof _tryRefreshPivotCellLocal !== 'function') return false;
    if (_shouldReloadPivotAfterRelationChange(propName, ptc, [], { dbPath, ctx: liveCtx })) return false;
    if (ptc && ['formula', 'rollup', 'chat', 'multi-source-relation', 'button'].includes(ptc.type)) return false;
    const sortCfg = typeof getDbSortConfig === 'function' ? getDbSortConfig(dbPath, { ctx: liveCtx }) : null;
    if (sortCfg && sortCfg.key === propName) return false;
    const loadSeq = liveCtx._dbLoadSeq;
    const filterParam = typeof getFilterParam === 'function' ? getFilterParam(liveCtx.filter) : '';
    const slice = await apiPost('/pivot/window', { path: dbPath, status_filter: filterParam || null, entity_names: [entityName] });
    // 取り直しの間に別のシートへ切り替わった・読み直しが始まった場合は、そちらが最新を表示する。
    if (liveCtx.destroyed || _dbNormalizePath(liveCtx.dbPath || '') !== target || liveCtx._dbLoadSeq !== loadSeq
        || liveCtx.pivotData !== pivotData) return true;
    const fresh = slice?.entities?.[entityName];
    if (!fresh || typeof fresh !== 'object' || pivotData.entities[entityName] !== current) return false;
    // 同名の別トピックに差し替わっていればセル更新ではなく、行の再構築が必要。
    if (expectedEntryId && (fresh._id !== expectedEntryId || current._id !== expectedEntryId)) return false;
    // 差し替えるのは、取り消し・やり直しで変わった列の値と、行の管理情報（版・更新日時など）だけにする。
    // 同じ行の他のセルは、画面に出ている値・その値を持つ入力の持ち主・保存時の競合判定の基準を今のまま保つ。
    // 行の入れ物は替えないので、同じ行を参照している他の面（サブパネル等）にも届く。
    const single = { entities: { [entityName]: fresh } };
    if (typeof _stampPivotValueEntityPaths === 'function') _stampPivotValueEntityPaths(dbPath, single);
    window.GbDbEntryIdentity?.registerPivot?.(dbPath, single);
    Object.keys(fresh).forEach(key => { if (key.startsWith('_')) current[key] = fresh[key]; });
    if (Array.isArray(fresh[propName])) current[propName] = fresh[propName];
    else delete current[propName];
    if (current._dbLoadedCellBases && typeof _dbCellSnapshot === 'function') {
      current._dbLoadedCellBases[propName] = _dbCellSnapshot(current[propName]);
    } else if (typeof _dbRecordLoadedCellBases === 'function') {
      _dbRecordLoadedCellBases(current);
    }
    const row = table.querySelector('tbody tr[data-entity-name="' + _cssEscapeAttr(entityName) + '"]');
    const td = row?.querySelector?.('td[data-prop-name="' + _cssEscapeAttr(propName) + '"]');
    // 画面外（仮想スクロールで未描画）の行は、データの差し替えだけで足りる（次に描く時に新しい値で描かれる）。
    if (!td) return true;
    if (td.querySelector('.value-input,.cell-inline-input,.cell-inline-select,.cell-date-editor,[contenteditable="true"]')) return true;
    const rowPath = current._entry_path || entityPath;
    return _tryRefreshPivotCellLocal(td, rowPath, propName, { dbPath, ctx: liveCtx }) === true;
  } catch (_) {
    return false;
  }
}

async function _dbRefreshAfterValueHistory(dbPath, ctx, entityPath, propName) {
  if (!dbPath) return;
  if (await _dbRefreshEntityAfterHistory(dbPath, ctx, entityPath, propName)) return;
  await selectDatabase(dbPath, ctx, { silent: true });
}

function _dbUndoValue(label, val, oldValue, newValue, oldRichHtml, newRichHtml, options = {}) {
  const dbPath = _dbResolveUndoDbPath(val, options);
  const ctx = _dbResolveUndoCtx(dbPath, options);
  const scope = typeof options.historyScope === 'function' ? options.historyScope()
    : typeof options.historyScope === 'string' ? options.historyScope : _dbScope(dbPath);
  const refresh = async result => {
    if (typeof options.onHistoryChanged === 'function') {
      if (options.valueProperty) await options.onHistoryChanged({ property: options.valueProperty, entitySnapshot: result?.entity_snapshot });
      else await options.onHistoryChanged();
    }
    else if (dbPath) {
      const entityPath = options.entityPath || (typeof _resolveEntityPathFromValObj === 'function' ? _resolveEntityPathFromValObj(val) : '');
      const handled = typeof _dbRefreshEntityAfterHistory === 'function'
        && await _dbRefreshEntityAfterHistory(dbPath, ctx, entityPath, options.valueProperty || val?.property || '');
      if (!handled) await selectDatabase(dbPath, ctx, { silent: true });
    }
  };
  const undoUpdates = { new_value: oldValue };
  const redoUpdates = { new_value: newValue };
  if (oldRichHtml !== undefined || newRichHtml !== undefined) {
    undoUpdates.new_rich_html = oldRichHtml || '';
    redoUpdates.new_rich_html = newRichHtml || '';
  }
  if (options.oldUpdates && typeof options.oldUpdates === 'object') Object.assign(undoUpdates, options.oldUpdates);
  if (options.newUpdates && typeof options.newUpdates === 'object') Object.assign(redoUpdates, options.newUpdates);
  if (options.requestEntity) { undoUpdates._return_entity = true; redoUpdates._return_entity = true; }
  historyPush(label,
    async () => { await refresh(await _apiPutValue(val, undoUpdates)); },
    async () => { await refresh(await _apiPutValue(val, redoUpdates)); },
    scope
  );
}
// 空のセルへ新しく作った候補値の取り消し（取り消しで候補値を消し、やり直しで同じ値を作り直す）。
// created は _apiPostValue の応答（path / property / candidate_id / entry_id / candidate_index）。
function _dbUndoCreatedValue(label, entityPath, propName, value, created, options = {}) {
  if (typeof historyPush !== 'function' || !created) return;
  const dbPath = _dbResolveUndoDbPath(null, { ...options, entityPath });
  const ctx = _dbResolveUndoCtx(dbPath, options);
  const refOf = res => ({
    file: res?.path || res?.file || entityPath,
    property: res?.property || propName,
    candidate_id: res?.candidate_id, entry_id: res?.entry_id, candidate_index: res?.candidate_index,
  });
  let ref = refOf(created);
  historyPush(label,
    async () => { await _apiPutValue(ref, { _delete: true }); await _dbRefreshAfterValueHistory(dbPath, ctx, entityPath, propName); },
    async () => {
      const again = await _apiPostValue(entityPath, propName, value, options.status || '採用', options.note || '');
      ref = refOf(again);
      await _dbRefreshAfterValueHistory(dbPath, ctx, entityPath, propName);
    },
    _dbScope(dbPath)
  );
}
// ペアリレーション対応Undo（ペア側も自動で戻す）
function _dbUndoPairValue(label, val, oldValue, newValue, pairDbPath, targetId, pairProp, sourceId, wasAdding, oldTargetId, entityPath, cascadeClears, bidirectionalCtx, options = {}) {
  const dbPath = _dbResolveUndoDbPath(val, { ...options, entityPath });
  const ctx = _dbResolveUndoCtx(dbPath, options);
  const scope = _dbScope(dbPath);
  historyPush(label,
    async () => {
      await _apiPutValue(val, { new_value: oldValue });
      if (pairDbPath && pairProp && sourceId) {
        _relationCache[pairDbPath] = null;
        if (targetId) await _syncPairRelation(pairDbPath, targetId, pairProp, sourceId, !wasAdding);
        if (oldTargetId) await _syncPairRelation(pairDbPath, oldTargetId, pairProp, sourceId, true);
      }
      if (bidirectionalCtx && typeof _applyBidirectionalRelationSync === 'function') {
        await _applyBidirectionalRelationSync({
          sourceDbPath: dbPath,
          entityPath: bidirectionalCtx.entityPath,
          propName: bidirectionalCtx.propName,
          ptc: bidirectionalCtx.ptc,
          oldValue: newValue,
          newValue: oldValue,
        });
      }
      if (entityPath && cascadeClears?.length && typeof _restoreCascadeDependentValues === 'function') {
        await _restoreCascadeDependentValues(entityPath, cascadeClears, { dbPath, ctx });
      }
      if (dbPath) await selectDatabase(dbPath, ctx, { silent: true });
    },
    async () => {
      await _apiPutValue(val, { new_value: newValue });
      if (pairDbPath && pairProp && sourceId) {
        _relationCache[pairDbPath] = null;
        if (oldTargetId) await _syncPairRelation(pairDbPath, oldTargetId, pairProp, sourceId, false);
        if (targetId) await _syncPairRelation(pairDbPath, targetId, pairProp, sourceId, wasAdding);
      }
      if (bidirectionalCtx && typeof _applyBidirectionalRelationSync === 'function') {
        await _applyBidirectionalRelationSync({
          sourceDbPath: dbPath,
          entityPath: bidirectionalCtx.entityPath,
          propName: bidirectionalCtx.propName,
          ptc: bidirectionalCtx.ptc,
          oldValue,
          newValue,
        });
      }
      if (entityPath && cascadeClears?.length && typeof _redoCascadeDependentValues === 'function') {
        await _redoCascadeDependentValues(entityPath, cascadeClears, { dbPath, ctx });
      }
      if (dbPath) await selectDatabase(dbPath, ctx, { silent: true });
    },
    scope
  );
}

function _dbUndoStatus(val, oldStatus, newStatus, options = {}) {
  const dbPath = _dbResolveUndoDbPath(val, options);
  const ctx = _dbResolveUndoCtx(dbPath, options);
  const scope = _dbScope(dbPath);
  const refreshStatus = () => _dbRefreshAfterValueHistory(dbPath, ctx,
    options.entityPath || (typeof _resolveEntityPathFromValObj === 'function' ? _resolveEntityPathFromValObj(val) : ''), val?.property || '');
  historyPush('ステータス: ' + oldStatus + ' → ' + newStatus,
    async () => { await _apiPutValue(val, { new_status: oldStatus }); await refreshStatus(); },
    async () => { await _apiPutValue(val, { new_status: newStatus }); await refreshStatus(); },
    scope
  );
}
function _dbUndoManualOrder(dbPath, movedNames, oldOrder, oldSortConfig, newOrder, ctx) {
  const scope = _dbScope(dbPath);
  // movedNames は配列。後方互換のため文字列が来た場合は配列に正規化
  const names = Array.isArray(movedNames) ? movedNames : [movedNames];
  const firstName = names[0];
  // sortConfig === null は「未設定（既定の名前順）」を意味する。Undo時はこれを忠実に復元する必要がある
  const apply = (order, sortConfig) => {
    const c = getDbViewConfig(dbPath);
    const view = typeof _getCurrentDbViewConfigEntryFromConfig === 'function'
      ? _getCurrentDbViewConfigEntryFromConfig(c, { ctx })
      : null;
    const target = view || c;
    if (order) target.manualOrder = [...order]; else delete target.manualOrder;
    if (sortConfig === null) delete target.sortConfig;
    else target.sortConfig = { ...sortConfig };
    saveDbViewConfig(dbPath, c);
    renderPivot(ctx);
  };
  const label = names.length > 1 ? `行移動: ${firstName} 他 ${names.length - 1} 件` : `行移動: ${firstName}`;
  historyPush(label,
    () => apply(oldOrder, oldSortConfig),
    () => apply(newOrder, { key: 'manual', dir: 'asc' }),
    scope
  );
}
// リネーム時に view config 内のエントリ名参照（manualOrder 等）を差し替える
// マニュアルソート中に旧名のままだと新名が manualOrder に存在せず末尾に落ちるため必須
function _dbRenameLocalRefs(dbPath, oldName, newName) {
  const c = getDbViewConfig(dbPath);
  let dirty = false;
  const update = (target) => {
    if (!target || !Array.isArray(target.manualOrder)) return;
    const idx = target.manualOrder.indexOf(oldName);
    if (idx >= 0) { target.manualOrder[idx] = newName; dirty = true; }
  };
  update(c);
  (c.savedViews || []).forEach(update);
  if (dirty) saveDbViewConfig(dbPath, c);
}
function _dbUndoRename(dbPath, oldName, newName, ctx, ref = {}) {
  const scope = typeof ref?.historyScope === 'string' ? ref.historyScope : _dbScope(dbPath);
  const prepare = async () => {
    if (typeof ref?.beforeRestore === 'function' && await ref.beforeRestore() === false)
      throw new Error('回答の編集を保存できませんでした');
  };
  const refresh = async (from, to, result) => {
    if (typeof ref?.onRestored === 'function') await ref.onRestored();
    else if (typeof _dbRefreshTopicHistoryRow !== 'function'
        || !await _dbRefreshTopicHistoryRow(ctx, dbPath, to, result?.entry_id, from)) {
      if (!ctx?.destroyed && (!ctx?.dbPath || ctx.dbPath === dbPath)) await window.GbDbEntryIdentity.reload(ctx, dbPath);
    }
  };
  historyPush('名前を変更: ' + oldName + ' → ' + newName,
    async () => {
      await prepare();
      const result = await window.GbDbEntryIdentity.rename({ ...ref, dbPath, oldName: newName, newName: oldName, ctx });
      await refresh(newName, oldName, result);
    },
    async () => {
      await prepare();
      const result = await window.GbDbEntryIdentity.rename({ ...ref, dbPath, oldName, newName, ctx });
      await refresh(oldName, newName, result);
    },
    scope
  );
}

/* セル値D&D: エントリ名・候補値をドラッグして他ツールにリンク挿入
   D-9: 行生成ループ内 addEventListener 0 件にするため document 委譲に移行。
   per-element の addEventListener を廃し、data 属性で値を渡す。
*/
/* 値セルUI・ドロップダウン共通 → gb-db-cell-ui.js に分離 */

/* エントリページ描画 → gb-editor.js に移動 */

/* モーダル・メニュー系（値操作・エントリ操作・プロパティ操作） → gb-db-props.js に分離 */

/* 列設定・フィルタモーダル → gb-db-props.js に分離 */

/* プロパティ型システム → gb-db-property-types.js に分離 */

/* 条件付きカラー → gb-db-props.js に分離 */

/* 型別値エディタ・リレーション/選択ドロップダウン → gb-db-value-editors.js に分離 */


// ビュー管理・ギャラリー・カンバン・タイムラインは gb-db-views.js に分離

/* ==============================
   autoFill プレースホルダ評価（§15.4.2 / X4 確定）
   $today / $now / $currentUser / $version を実行時に評価。
   裸文字列は静的リテラルとして返す。
   ============================== */
function _resolveAutoFillPlaceholder(raw) {
  if (typeof raw !== 'string') return raw;
  if (!raw.startsWith('$')) return raw;
  const pad = n => String(n).padStart(2, '0');
  const d = new Date();
  const ymd = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  switch (raw) {
    case '$today':       return ymd;
    case '$now':         return `${ymd} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    case '$currentUser': return (typeof getUsername === 'function' ? getUsername() : '') || '';
    case '$version':     return (window.__meldexVersionCache && window.__meldexVersionCache.version) || '';
    default: return raw; // 未定義の $xxx は警告せず生のまま返す
  }
}

/* シート自動入力・変更ログ → gb-db-autofill.js に分離 */

/* 複数エントリの一括編集 → gb-db-bulk-edit.js に分離 */

/* ==============================
   数万トピック向けSQLite窓クエリ段階ハイドレーション（M-041）
   ============================== */
// 数万トピックのシートで先頭の窓だけを先に読めるか。値で並べ替え・絞り込み・グループ化する
// ビューや表以外のビュー、Dropbox/Cloudでは従来どおり全件を読む。
function _dbCanUseInitialPivotWindow(viewMode, activeView) {
  // Cloud（Dropbox）も同じ経路を使う。分割保管の大きいシートだけが先頭表示で返り、それ以外は従来どおり全体が返る。
  if (!['pivot', 'gallery', 'blog'].includes(String(viewMode || 'pivot'))) return false;
  if (Array.isArray(activeView?.filters) && activeView.filters.length > 0) return false;
  if (activeView?.groupByProp) return false;
  const sortKey = activeView?.sortConfig?.key;
  return !sortKey || ['manual', '__entity__', 'name'].includes(String(sortKey));
}

const _DB_COMPACT_SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const _dbCompactUtf8 = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const _dbCompactSha256W = new Uint32Array(64);

function _dbSha256Hex32(text) {
  const data = _dbCompactUtf8.encode(text);
  const bitLen = data.length * 8;
  const totalLen = ((data.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(totalLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const W = _dbCompactSha256W;
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i += 1) W[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const w15 = W[i - 15], w2 = W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + _DB_COMPACT_SHA256_K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return (
    h0.toString(16).padStart(8, '0') +
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0')
  );
}

function _dbComputeCompactCandidateId(entryId, propName, idx, mode, value, created) {
  const j = JSON.stringify;
  const candJson = mode === 1
    ? `{"created": ${j(created)}, "note": "", "status": "採用", "value": ${j(value)}}`
    : `{"status": "採用", "value": ${j(value)}}`;
  return 'cand_' + _dbSha256Hex32(`[${j(entryId)}, ${j(propName)}, ${idx}, ${candJson}]`);
}

function _dbMakeCompactCandidate(value, entryPath, relations, created, propName, idx, entryId, revision, mode) {
  const cand = {
    value,
    status: '採用',
    note: '',
    file: entryPath,
    body: '',
    relations,
    created,
    property: propName,
    candidate_index: idx,
    entry_id: entryId,
    entry_revision: revision,
  };
  Object.defineProperty(cand, 'candidate_id', {
    get() {
      const id = _dbComputeCompactCandidateId(entryId, propName, idx, mode, value, created);
      Object.defineProperty(this, 'candidate_id', { value: id, writable: true, enumerable: true, configurable: true });
      return id;
    },
    set(nextId) {
      Object.defineProperty(this, 'candidate_id', { value: nextId, writable: true, enumerable: true, configurable: true });
    },
    enumerable: true,
    configurable: true,
  });
  return cand;
}

function _dbUnpackCompactPivotSlice(rows, start, end, props, prefix, entities) {
  for (let i = start; i < end; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const entityName = String(row[0] ?? '');
    if (!entityName) continue;
    const relFile = row[1];
    const entryPath = Array.isArray(relFile) ? String(relFile[0] || '') : (prefix + String(relFile || ''));
    const revision = row[2];
    const entryId = String(row[3] || '');
    const created = String(row[4] || '');
    const createdBy = String(row[5] || '');
    const modified = String(row[6] || '');
    const modifiedBy = String(row[7] || '');
    const rowRels = Array.isArray(row[8]) ? row[8] : [];
    const extraMeta = row[9];
    const cells = Array.isArray(row[10]) ? row[10] : [];

    const entity = { _revision: revision, _entry_path: entryPath };
    if (extraMeta && typeof extraMeta === 'object') {
      if (Object.prototype.hasOwnProperty.call(extraMeta, '_quick_memo_title')) entity._quick_memo_title = extraMeta._quick_memo_title;
      if (Object.prototype.hasOwnProperty.call(extraMeta, '_entry_attachments')) entity._entry_attachments = extraMeta._entry_attachments;
      if (Object.prototype.hasOwnProperty.call(extraMeta, '_display_icon')) entity._display_icon = extraMeta._display_icon;
    }
    if (entryId) entity._id = entryId;
    if (created) entity._created = created;
    if (createdBy) entity._created_by = createdBy;
    if (modified) entity._modified = modified;
    if (modifiedBy) entity._modified_by = modifiedBy;
    if (extraMeta && typeof extraMeta === 'object') {
      const extraKeys = Object.keys(extraMeta);
      for (let k = 0; k < extraKeys.length; k += 1) {
        const ek = extraKeys[k];
        if (ek !== '_quick_memo_title' && ek !== '_entry_attachments' && ek !== '_display_icon') {
          entity[ek] = extraMeta[ek];
        }
      }
    }
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c];
      const propName = props[cell[0]];
      if (!propName) continue;
      const tag = cell[1];
      if (tag === 1) {
        const cCreated = cell[3] === 0 ? created : String(cell[3] || '');
        entity[propName] = [_dbMakeCompactCandidate(cell[2], entryPath, rowRels, cCreated, propName, 0, entryId, revision, 1)];
      } else if (tag === 2) {
        entity[propName] = [_dbMakeCompactCandidate(cell[2], entryPath, rowRels, '', propName, 0, entryId, revision, 2)];
      } else if (tag === 3) {
        const items = cell[2];
        const list = new Array(items.length);
        for (let idx = 0; idx < items.length; idx += 1) {
          const it = items[idx];
          const m = it[0];
          const cc = m === 1 ? (it[2] === 0 ? created : String(it[2] || '')) : '';
          list[idx] = _dbMakeCompactCandidate(it[1], entryPath, rowRels, cc, propName, idx, entryId, revision, m);
        }
        entity[propName] = list;
      } else if (tag === 4) {
        const cCreated = cell[4] === 0 ? created : String(cell[4] || '');
        entity[propName] = [{
          value: cell[2], status: '採用', note: '', file: entryPath, body: '', relations: rowRels,
          created: cCreated, property: propName, candidate_index: 0, candidate_id: cell[3],
          entry_id: entryId, entry_revision: revision,
        }];
      } else {
        entity[propName] = cell[2];
      }
    }
    if (entityName === '__proto__') {
      Object.defineProperty(entities, entityName, { value: entity, writable: true, enumerable: true, configurable: true });
    } else {
      entities[entityName] = entity;
    }
  }
}

function _dbUnpackCompactPivotSync(data) {
  if (!data || !Array.isArray(data.compact_rows)) return data;
  const rows = data.compact_rows;
  const props = Array.isArray(data.properties) ? data.properties : [];
  const prefix = typeof data.compact_prefix === 'string' ? data.compact_prefix : '';
  const entities = (data.entities && typeof data.entities === 'object') ? data.entities : {};
  delete data.compact_rows;
  delete data.compact_v;
  delete data.compact_prefix;
  _dbUnpackCompactPivotSlice(rows, 0, rows.length, props, prefix, entities);
  data.entities = entities;
  data._freshEntities = true;
  return data;
}

async function _dbUnpackCompactPivot(data, signal) {
  if (!data || !Array.isArray(data.compact_rows)) return data;
  const rows = data.compact_rows;
  const SLICE = 250;
  if (rows.length <= SLICE) return _dbUnpackCompactPivotSync(data);
  const props = Array.isArray(data.properties) ? data.properties : [];
  const prefix = typeof data.compact_prefix === 'string' ? data.compact_prefix : '';
  const entities = (data.entities && typeof data.entities === 'object') ? data.entities : {};
  delete data.compact_rows;
  delete data.compact_v;
  delete data.compact_prefix;
  const yieldTurn = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted?.();
  };
  await yieldTurn();
  let deadline = performance.now() + 12;
  for (let start = 0; start < rows.length; start += SLICE) {
    if (start > 0 && performance.now() >= deadline) {
      await yieldTurn();
      deadline = performance.now() + 12;
    }
    _dbUnpackCompactPivotSlice(rows, start, Math.min(rows.length, start + SLICE), props, prefix, entities);
  }
  data.entities = entities;
  data._freshEntities = true;
  await yieldTurn();
  return data;
}

function _dbExpandWindowedPivotStubs(pivotData) {
  if (pivotData?.compact_rows) _dbUnpackCompactPivotSync(pivotData);
  if (!pivotData || !Array.isArray(pivotData.entity_stubs)) return pivotData;
  const entities = pivotData.entities || (pivotData.entities = {});
  const stubs = pivotData.entity_stubs;
  const stubNames = [];
  for (let i = 0; i < stubs.length; i += 1) {
    const item = stubs[i];
    if (!Array.isArray(item) || !item[0]) continue;
    const name = String(item[0]);
    if (!Object.prototype.hasOwnProperty.call(entities, name)) {
      entities[name] = {
        _id: String(item[1] || ''),
        _entry_path: String(item[2] || ''),
        _stub: true,
      };
      stubNames.push(name);
    }
  }
  delete pivotData.entity_stubs;
  pivotData._stubQueue = stubNames;
  pivotData._unhydratedCount = stubNames.length;
  return pivotData;
}

function _dbMergeHydratedPivotSlice(ctx, dbPath, sliceData) {
  if (sliceData?.compact_rows) _dbUnpackCompactPivotSync(sliceData);
  const pivotData = ctx?.pivotData;
  if (!pivotData || !sliceData?.entities || ctx?.dbPath !== dbPath) return 0;
  const targetEntities = pivotData.entities || (pivotData.entities = {});
  const propSet = new Set(Array.isArray(pivotData.properties) ? pivotData.properties : []);
  let addedProps = false;
  if (Array.isArray(sliceData.properties)) {
    for (let i = 0; i < sliceData.properties.length; i += 1) {
      const p = sliceData.properties[i];
      if (p && !propSet.has(p)) {
        propSet.add(p);
        pivotData.properties.push(p);
        addedProps = true;
      }
    }
  }
  const incoming = sliceData.entities;
  const reuseIncoming = sliceData._freshEntities === true;
  if (reuseIncoming) delete sliceData._freshEntities;
  const hydratedNames = Object.keys(incoming);
  let mergedCount = 0;
  for (let i = 0; i < hydratedNames.length; i += 1) {
    const name = hydratedNames[i];
    const current = targetEntities[name];
    // 既にローカル編集等で実データ化されている行は上書きしない
    if (current && current._stub !== true) continue;
    const inc = incoming[name];
    const merged = (inc && typeof inc === 'object') ? (reuseIncoming ? inc : { ...inc }) : {};
    // 読込前の行へ手元で書いた列があれば、その値を優先する（保存応答より古い読込で戻さない）
    if (current) {
      const curKeys = Object.keys(current);
      for (let k = 0; k < curKeys.length; k += 1) {
        const key = curKeys[k];
        if (key !== '_stub' && key !== '_id' && key !== '_entry_path') merged[key] = current[key];
      }
    }
    targetEntities[name] = merged;
    mergedCount += 1;
  }
  if (mergedCount > 0) {
    if (typeof _stampPivotValueEntityPaths === 'function') {
      _stampPivotValueEntityPaths(dbPath, { entities: incoming });
    }
    if (window.GbDbEntryIdentity?.registerPivot) {
      window.GbDbEntryIdentity.registerPivot(dbPath, { entities: incoming });
    }
    pivotData._unhydratedCount = Math.max(0, (pivotData._unhydratedCount || 0) - mergedCount);
    if (pivotData._unhydratedCount === 0) {
      pivotData._fullyHydrated = true;
    }
  }
  if (addedProps && ctx?._dbVirtualRows && typeof renderPivot === 'function') {
    // 新規列が見つかった場合のみヘッダごと再構成
    renderPivot(pivotData, dbPath, ctx);
  }
  return mergedCount;
}

// 同じパネルを再利用しても前のシートの要求を混ぜない。
function _dbHydrationQueues(ctx, pivotData) {
  if (ctx._windowHydration?.pivot?.deref() !== pivotData || ctx._windowHydration.seq !== ctx._dbLoadSeq) {
    ctx._windowHydration = { pivot: new WeakRef(pivotData), seq: ctx._dbLoadSeq, pending: new Set(), inflight: new Set(), raf: 0 };
  }
  return ctx._windowHydration;
}

// 要求後にスクロールしていることがある。応答時点の窓で、まだ未読込の行だけを差し替える。
function _dbApplyPivotWindowSlice(ctx, dbPath, slice, foreground) {
  const v = ctx._dbVirtualRows;
  const indexes = [];
  if (v && slice?.entities) {
    for (let i = Math.max(0, v.start); i < v.end; i++) {
      const name = v.rowTasks[i]?.entityName;
      if (name && ctx.pivotData.entities[name]?._stub === true && Object.hasOwn(slice.entities, name)) {
        indexes.push(i);
      }
    }
  }
  if (!_dbMergeHydratedPivotSlice(ctx, dbPath, slice)) return;
  // 新しい列を検出して表ごと組み直した場合は、古い窓に触れない。
  if (v !== ctx._dbVirtualRows) return;
  if (v) {
    if (!indexes.length) return;
    if (v.refreshRowsAt?.(indexes)) return;
    v.renderNow?.(true, false);
  } else if (foreground && typeof _renderCurrentDbView === 'function') {
    _renderCurrentDbView(ctx, dbPath);
  }
}

function _dbRequestPivotWindowHydration(ctx, dbPath, entityNames) {
  if (!ctx || !dbPath || !Array.isArray(entityNames) || !entityNames.length) return;
  const pivotData = ctx.pivotData;
  if (!pivotData?.entities) return;
  const queues = _dbHydrationQueues(ctx, pivotData);
  const { pending, inflight } = queues;
  for (let i = 0; i < entityNames.length; i += 1) {
    const nm = entityNames[i];
    if (nm && pivotData.entities[nm]?._stub === true && !inflight.has(nm)) {
      pending.add(nm);
    }
  }
  if (!pending.size || queues.raf) return;
  const loadSeq = ctx._dbLoadSeq;
  const filterParam = typeof getFilterParam === 'function' ? getFilterParam(ctx.filter) : '';
  queues.raf = requestAnimationFrame(async () => {
    queues.raf = 0;
    if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq) return;
    if (ctx.pivotData !== pivotData) return;
    const batch = [];
    for (const name of pending) {
      pending.delete(name);
      if (!inflight.has(name) && pivotData.entities[name]?._stub === true) batch.push(name);
      if (batch.length === 260) break;
    }
    batch.forEach(nm => {
      inflight.add(nm);
    });
    if (!batch.length) return;
    try {
      const slice = await apiPost('/pivot/window', {
        path: dbPath,
        status_filter: filterParam || null,
        entity_names: batch,
      });
      if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq || ctx.pivotData !== pivotData) return;
      _dbApplyPivotWindowSlice(ctx, dbPath, slice, true);
    } catch (_) {
      // ネットワーク中断・シート切替時は無視
    } finally {
      batch.forEach(nm => inflight?.delete(nm));
      if (pending.size && !ctx.destroyed && ctx.dbPath === dbPath && ctx._windowHydration === queues) {
        _dbRequestPivotWindowHydration(ctx, dbPath, Array.from(pending));
      }
    }
  });
}

function _dbStartBackgroundPivotHydration(ctx, dbPath, filterParam, loadSeq) {
  if (!ctx || !dbPath) return;
  const pivotData = ctx.pivotData;
  const queue = Array.isArray(pivotData?._stubQueue) ? pivotData._stubQueue : [];
  if (!queue.length) return;
  let cursor = 0;
  let activeWorkers = 0;
  const { pending, inflight } = _dbHydrationQueues(ctx, pivotData);
  const CHUNK_SIZE = 2000;
  const MERGE_SUBSLICE = 700;
  const WORKER_COUNT = 2;
  const finish = () => {
    // 前景で読み込み中・欠落・失敗した行を完了扱いしない。
    const remaining = queue.filter(name => pivotData.entities[name]?._stub === true);
    pivotData._stubQueue = remaining;
    pivotData._unhydratedCount = remaining.length;
    pivotData._fullyHydrated = remaining.length === 0;
  };
  const pump = async () => {
    if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq || ctx.pivotData !== pivotData) return;
    const batch = [];
    while (cursor < queue.length && batch.length < CHUNK_SIZE) {
      const nm = queue[cursor++];
      if (nm && pivotData.entities?.[nm]?._stub === true && !inflight.has(nm) && !pending.has(nm)) {
        batch.push(nm);
      }
    }
    if (!batch.length) {
      if (activeWorkers === 0) finish();
      return;
    }
    activeWorkers += 1;
    batch.forEach(name => inflight.add(name));
    try {
      const slice = await apiPost('/pivot/window', {
        path: dbPath,
        status_filter: filterParam || null,
        entity_names: batch,
      });
      if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq || ctx.pivotData !== pivotData) return;
      const incoming = slice?.entities;
      const names = incoming && typeof incoming === 'object' ? Object.keys(incoming) : [];
      if (names.length > MERGE_SUBSLICE) {
        const reuse = slice._freshEntities === true;
        for (let s = 0; s < names.length; s += MERGE_SUBSLICE) {
          if (s > 0) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq || ctx.pivotData !== pivotData) return;
          }
          const subEntities = {};
          const end = Math.min(names.length, s + MERGE_SUBSLICE);
          for (let j = s; j < end; j += 1) {
            const k = names[j];
            subEntities[k] = incoming[k];
          }
          _dbApplyPivotWindowSlice(
            ctx,
            dbPath,
            { properties: s === 0 ? slice.properties : [], entities: subEntities, _freshEntities: reuse },
            false,
          );
        }
      } else {
        _dbApplyPivotWindowSlice(ctx, dbPath, slice, false);
      }
    } catch (_) {
      return;
    } finally {
      batch.forEach(name => inflight.delete(name));
      activeWorkers -= 1;
    }
    if (cursor < queue.length) {
      setTimeout(pump, 12);
    } else if (activeWorkers === 0) {
      finish();
    }
  };
  setTimeout(() => {
    const workers = Math.min(WORKER_COUNT, Math.ceil(queue.length / CHUNK_SIZE));
    for (let w = 0; w < workers; w += 1) {
      if (w === 0) pump();
      else setTimeout(pump, w * 16);
    }
  }, 25);
}

async function _dbEnsureFullPivotHydrated(ctx, dbPath) {
  if (!ctx || !dbPath || !(ctx.pivotData?._unhydratedCount > 0)) return false;
  if (ctx._fullPivotHydratingPromise) return ctx._fullPivotHydratingPromise;
  const loadSeq = ctx._dbLoadSeq;
  const filterParam = typeof getFilterParam === 'function' ? getFilterParam(ctx.filter) : '';
  const url = '/pivot?path=' + encodeURIComponent(dbPath) + (filterParam ? '&status_filter=' + filterParam : '');
  ctx._fullPivotHydratingPromise = (async () => {
    try {
      const fullData = await apiFetch(url, { foreground: true, silentError: true });
      if (ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq || !fullData?.entities) return false;
      _dbMergeHydratedPivotSlice(ctx, dbPath, fullData);
      if (ctx.pivotData) {
        ctx.pivotData._stubQueue = [];
        ctx.pivotData._unhydratedCount = 0;
        ctx.pivotData._fullyHydrated = true;
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      delete ctx._fullPivotHydratingPromise;
    }
  })();
  return ctx._fullPivotHydratingPromise;
}

// 値を見て並べ替え・絞り込み・グループ化・集計する表示は、未読込の行があると結果が欠ける。
// 全件を読み込んでから現在のビューを描き直す（読込中は手元の行だけで仮表示する）。
function _dbScheduleFullHydrationRender(ctx, dbPath) {
  if (!ctx || !dbPath || !(ctx.pivotData?._unhydratedCount > 0)) return false;
  if (ctx._fullPivotHydratingPromise) return true;
  _dbEnsureFullPivotHydrated(ctx, dbPath).then(ok => {
    if (!ok || ctx.destroyed || ctx.dbPath !== dbPath) return;
    if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
    else if (typeof renderPivot === 'function') renderPivot(ctx);
  });
  return true;
}

// 検索・置換・一括編集のようにシート全体の値を前提にする操作の前に呼ぶ。
async function _dbAwaitFullPivotValues(ctx, dbPath) {
  if (!ctx || !dbPath || !(ctx.pivotData?._unhydratedCount > 0)) return true;
  await _dbEnsureFullPivotHydrated(ctx, dbPath);
  return !(ctx.pivotData?._unhydratedCount > 0);
}

function _dbPivotHasUnhydratedRows(ctx) {
  return !!(ctx?.pivotData?._unhydratedCount > 0);
}

if (typeof window !== 'undefined') {
  window._dbUnpackCompactPivot = _dbUnpackCompactPivot;
  window._dbUnpackCompactPivotSync = _dbUnpackCompactPivotSync;
  window._dbScheduleFullHydrationRender = _dbScheduleFullHydrationRender;
  window._dbAwaitFullPivotValues = _dbAwaitFullPivotValues;
  window._dbPivotHasUnhydratedRows = _dbPivotHasUnhydratedRows;
  window._dbExpandWindowedPivotStubs = _dbExpandWindowedPivotStubs;
  window._dbRequestPivotWindowHydration = _dbRequestPivotWindowHydration;
  window._dbStartBackgroundPivotHydration = _dbStartBackgroundPivotHydration;
  window._dbEnsureFullPivotHydrated = _dbEnsureFullPivotHydrated;
}
