/**
 * Meldex Folder View
 * フォルダビュー、プレビュー、パネル管理
 */

/* ==============================
   フォルダビュー
   ============================== */
// ファイルタイプアイコン（Lucide SVG）
// fileTypeIcon は meldex-core.js で定義済み
// FILE_TYPE_LABELS は meldex-core.js で定義済み
// NATIVE_TYPES は meldex-core.js で定義済み

function _isFolderFreeLayoutUiEnabled() {
  if (typeof GBLayout === 'undefined') return true;
  return typeof GBLayout.isFreeLayoutUiEnabled === 'function'
    ? !!GBLayout.isFreeLayoutUiEnabled()
    : true;
}

function _openFolderInMobileExplorer(label, path, openOpts) {
  if (!path || !openOpts?.fromExplorer || openOpts.skipShowView || openOpts.skipMobileExplorer) return false;
  if (!window.MeldexCloudMobile?.shouldUseSidebarDrawer?.()) return false;
  const explorer = window.MeldexCloudMobileExplorer;
  if (!explorer?.selectFolderFromTree) return false;
  const name = label || String(path).split(/[\\/]/).filter(Boolean).pop() || 'フォルダ';
  explorer.selectFolderFromTree({ name, label: name, path, type: 'folder' }, {
    renderList: true,
    force: true,
  });
  window.MeldexCloudMobile?.openSidebar?.(false);
  explorer.setMode?.('list', { syncFromTree: false, force: true });
  explorer.renderCurrent?.({ force: true });
  return true;
}

// 描画先の解決を1か所へ集約する（ボードのリンクカード計画 Phase B-2）。override
// （サブパネル等の専用DOM）があればそれ、無ければ共有の#folder-gridを返す。
// 判定をここ以外に増やさない（増やすと3つ目の面が出たときに同じ事故が再発する）。
// 例外: 起動時に一度だけ実グリッドへ結線する永続リスナー（ラッソ/空域クリック/
// Ctrl+ホイールズーム）と、メイン画面をリセットする renderFolderInitialPrompt() は
// 意図的にこのヘルパーを経由せず常に実グリッドを指す（overrideが有効な間でも
// メイン画面固有の操作は必ずメイン画面のグリッドへ作用させるため）。
// サブパネルを閉じると専用DOMは切り離される（GBSubPanel._retractCurrentContent）。
// overrideが切り離されたDOMを指したまま残ると、以降のメイン画面側の再描画
// （並べ替え・絞り込み・レイアウト変更・削除など）が画面のどこにも現れなくなる。
// 参照の生死をここで自己修復し、切り離されていれば共有グリッドへ戻す。
function _folderResolveRenderOverride() {
  if (_folderRenderContainerOverride && !_folderRenderContainerOverride.isConnected) {
    _folderRenderContainerOverride = null;
  }
  return _folderRenderContainerOverride;
}

function _folderGridEl() {
  return _folderResolveRenderOverride() || document.getElementById('folder-grid');
}

function _folderIsIndependentSurface() {
  const grid = _folderResolveRenderOverride();
  return !!grid && grid !== _folderMainTransferredGrid;
}

// Pointer capture on an input is browser-dependent when the pointer crosses
// another row. Keep a document-level fallback so checkbox drag selection does
// not accidentally become item movement D&D.
let _folderCheckboxDragOwner = null;
function _folderHandleCheckboxDragMove(event) {
  const chk = _folderCheckboxDragOwner;
  const drag = chk?._folderCheckboxDrag;
  if (!drag || drag.pointerId !== event.pointerId || !chk.isConnected) return;
  if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.fv-item');
  const update = targetRow => {
    const item = targetRow?._folderItem;
    const check = targetRow?.querySelector('.fv-check');
    if (!item?.path || !check || check.disabled || check.checked === drag.checked
        || targetRow.inert || item.contained_reference || !drag.grid?.contains(targetRow)
        || (typeof isItemLocked === 'function' && isItemLocked(item.path))) return false;
    if (globalThis.MeldexFolderLarge?.active?.()) {
      globalThis.MeldexFolderLarge.cardCheck(item, targetRow, drag.checked);
    } else {
      targetRow.classList.toggle('selected', drag.checked);
      if (drag.checked) {
        if (!_folderSelectedItems.some(selected => selected?.path === item.path)) _folderSelectedItems.push(item);
      } else {
        _folderSelectedItems = _folderSelectedItems.filter(selected => selected?.path !== item.path);
      }
    }
    return true;
  };
  _folderOnSurface(drag.surface, () => {
    const first = !drag.moved && update(drag.card);
    drag.moved = true;
    const changed = row !== drag.card && update(row);
    if ((first || changed) && !globalThis.MeldexFolderLarge?.active?.()) {
      _folderSelected = _folderSelectedItems.at(-1) || null;
      _syncFolderCheckboxes();
      _updateFolderBulkBar();
    }
  });
  event.preventDefault();
  event.stopPropagation();
}
document.addEventListener('pointermove', _folderHandleCheckboxDragMove, true);
document.addEventListener('pointerup', event => {
  const owner = _folderCheckboxDragOwner;
  if (owner?._folderCheckboxDrag?.pointerId === event.pointerId) {
    setTimeout(() => { if (_folderCheckboxDragOwner === owner) _folderCheckboxDragOwner = null; }, 0);
  }
}, true);

function _folderUpdateStatusCounts(items) {
  // ステータスバーの件数は、利用者が操作している面のものだけを出す（他の面の裏の読み直しでは書き換えない）
  if (typeof _folderInteractionSurface !== 'undefined'
      && (_folderRenderContainerOverride || null) !== (_folderInteractionSurface || null)) return;
  const list = Array.isArray(items) ? items : [];
  const folderCount = list.reduce((count, item) => count + (item?.type === 'folder' ? 1 : 0), 0);
  const fileCount = list.length - folderCount;
  const countText = `フォルダ ${folderCount} / ファイル ${fileCount}`;
  if (window.GBStatusBar) window.GBStatusBar.set(_folderRenderContainerOverride || document.getElementById('folder-view'), 'count', countText);
  else { const countEl = document.getElementById('sb-count'); if (countEl) countEl.textContent = countText; }
}

// スクロール位置の決まり: 同じフォルダの描き直し（再読み込み・貼り付けの後など）は位置を保ち、
// 子フォルダから上のフォルダへ戻った時は離れた時の位置へ戻す。通信・描き直しは増やさない。
function _folderTakeReturnScroll(container, fromPath, toPath) {
  if (!container) return null;
  const key = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const from = key(fromPath), to = key(toPath);
  const memory = container._folderLeftScroll || (container._folderLeftScroll = new Map());
  if (from) {
    const position = _folderScrollPosition(container);
    memory.delete(from);
    if (position) memory.set(from, position);
    if (memory.size > 50) memory.delete(memory.keys().next().value);
  }
  if (!to || !from.startsWith(to + '/')) return null;
  const kept = memory.get(to) || null;
  memory.delete(to);
  return kept;
}

async function openFolder(label, path, opts) {
  const openOpts = opts || {};
  // レイアウトの描画し直しで、サブパネルが明示的に開いたフォルダから共有状態を奪わない。
  if (openOpts.isLegacyLoadCurrent && !openOpts.containerEl && _folderIsIndependentSurface()
      && !_folderMainTransferredGrid) return true;
  if (window.MeldexArchiveBrowser) window.MeldexArchiveBrowser.clear();
  if (_openFolderInMobileExplorer(label, path, openOpts)) return true;
  const showOpenLoading = !openOpts.silent
    && !openOpts.skipGlobalUi
    && typeof showLoading === 'function'
    && typeof hideLoading === 'function';
  let loadingShown = false;
  let loading = null;
  const displayLabel = _folderDisplayLabel(label, path);
  const folderLoadSeq = (window._openFolderLoadSeq || 0) + 1;
  window._openFolderLoadSeq = folderLoadSeq;
  const isStaleFolderLoad = () => (typeof openOpts.isLegacyLoadCurrent === 'function' && !openOpts.isLegacyLoadCurrent())
    || !enterFolderSurface()
    || _folderPath !== path;
  // 面（メイン／サブパネル等の独立した描画先）ごとに状態を持つ（gb-folder.part01.part00.js）。containerEl 指定時は
  // その描画先の面、無ければメインの面をつないでから読み込む。別の面が表示しているフォルダは奪わない。
  // 読み込みの続き（待った後）は、毎回 isStaleFolderLoad() が自分の面をつなぎ直してから進む。
  const nextRenderOverride = openOpts.containerEl || _folderMainTransferredGrid || null;
  const surfaceAware = typeof _folderBindSurface === 'function';
  const surfaceKey = nextRenderOverride || 'main';
  if (surfaceAware) {
    _folderSurfaceLoadSeq.set(surfaceKey, folderLoadSeq);
    // 開いた面を操作対象にする（他の面の読み直し等、利用者の操作でない読み込みは操作対象を変えない）
    if (!openOpts.keepInteractionSurface) _folderActivateSurface(nextRenderOverride);
  } else _folderRenderContainerOverride = nextRenderOverride;
  function enterFolderSurface() {
    if (!surfaceAware) return window._openFolderLoadSeq === folderLoadSeq;
    return _folderSurfaceLoadSeq.get(surfaceKey) === folderLoadSeq && _folderEnterSurface(nextRenderOverride);
  }
  if (!enterFolderSurface()) return false;
  // 読み込みを始めた時点の操作対象。読み込みの間に利用者が別の物を開いて対象が進んだら、
  // 最後に右パネルをこのフォルダへ戻さない（下の folderStillShown）。
  const targetRevisionAtStart = window.GBOptionTargetContext?.get?.()?.selectionRevision;
  // 戻る・進む等で、この面がすでに同じフォルダを描き終えて保っている時は、一覧を取り直さず・カードを
  // 作り直さずに表示だけ戻す（M-025: ビューワーから戻るたびにフォルダパネルを読み直していた）。
  // 離れている間の外部変更は、表示中フォルダの監視（約2秒ごと）が差分で反映する。
  if (openOpts.reuseRendered && !openOpts.forceRefresh && !Array.isArray(openOpts.items) && _folderPath === path
      && !_folderBrowseIncomplete && !openOpts.renamePath && !openOpts.selectedPath && !Array.isArray(openOpts.selectedPaths)) {
    const shownGrid = _folderGridEl();
    const large = globalThis.MeldexFolderLarge;
    const shownLarge = large?.active?.() && large.state?.()?.path === path;
    if (shownGrid && (shownLarge || (shownGrid._folderRenderedPath === path && shownGrid.querySelector('.fv-item, .fv-empty-state')))) {
      // 先に始まった同じフォルダの読み込みは、この読み込みに追い越されると「読み込み中」の印を外さずに終わる。
      // 描き終えた表示をそのまま使うので、ここで外す（外さないとテーマ等の右パネルが「読み込み中...」のまま止まる）。
      if (shownGrid.getAttribute('aria-busy') === 'true') {
        shownGrid.removeAttribute('aria-busy');
        if (typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
      }
      if (!openOpts.skipShowView) showView('folder');
      if (!openOpts.skipGlobalUi || _folderIsIndependentSurface()) {
        const folderTitleEl = folderToolbarElement('folder-title');
        if (folderTitleEl) folderTitleEl.textContent = displayLabel;
      }
      const currentTitleEl = document.getElementById('current-title');
      if (currentTitleEl && !openOpts.skipGlobalUi) currentTitleEl.textContent = displayLabel;
      if (!openOpts.skipSaveLastView) saveLastView({type:'folder', label: displayLabel, path});
      if (!openOpts.skipNavPush) navPush({type:'folder', label: displayLabel, path});
      if (shownGrid._folderWatchToken) window.watchDesktopFolderChanges?.(path, shownGrid._folderWatchToken, shownGrid, nextRenderOverride);
      if (!openOpts.skipGlobalUi) {
        showStatus('フォルダ: ' + displayLabel);
        _syncDetailPanel(displayLabel, path, 'folder');
      }
      return true;
    }
  }
  const switchingFolder = _folderPath !== path;
  const folderLoadingGrid = _folderGridEl();
  if (folderLoadingGrid) folderLoadingGrid.setAttribute('aria-busy', 'true');
  // 別のフォルダへ切り替える時は、読み込みが終わるまで前のフォルダの中身（空なら「このフォルダは空です」）を
  // 残さず「読み込み中...」にする。大きなフォルダ（数千件）では読み込みに数秒かかり、その間「空です」と
  // 前のフォルダの表示が出ていた（2026-11-22 M-014 フォルダの横断の検査: 三千件のフォルダ）。
  const returnScroll = switchingFolder ? _folderTakeReturnScroll(folderLoadingGrid, _folderPath, path) : null;
  if (switchingFolder && !Array.isArray(openOpts.items)) {
    const loadingGrid = _folderGridEl();
    if (loadingGrid) {
      loadingGrid.innerHTML = '';
      const loadingState = document.createElement('div');
      loadingState.className = 'fv-loading-state';
      loadingState.style.cssText = 'padding:24px;color:var(--fg2);';
      loadingState.setAttribute('role', 'status');
      loadingState.textContent = '読み込み中...';
      loadingGrid.appendChild(loadingState);
    }
    _folderItems = [];
    _folderVisibleItems = [];
  }
  let hadError = false;
  let headState = null;
  window.MeldexDocumentSnapshots?._setLastInputAt?.(Date.now());
  try {
    if (showOpenLoading) { loading = showLoading('フォルダを読み込み中...', { key: 'folder:' + path }); loadingShown = true; }
    if (typeof _primeFileLockCacheFromStorage === 'function') _primeFileLockCacheFromStorage();
    if (!openOpts.skipGlobalUi && typeof clearFileStyleForPanel === 'function') clearFileStyleForPanel('folder-view');
    _folderPath = path;
    // 先頭だけ描いて残りを待っている同じフォルダを、別の経路（パネルの並べ直し等）がもう一度開いた時は、
    // 先に描いたカードを引き継いで続きを足す（先の読み込みはこの読み込みに追い越されて終わる）。
    const pendingHead = !switchingFolder && !Array.isArray(openOpts.items) ? _folderBrowseIncomplete?.head : null;
    if (pendingHead && !pendingHead.done && !pendingHead.cancelled && pendingHead.path === path) headState = pendingHead;
    else _folderBrowseIncomplete = null;
    clearTimeout(_folderUnifiedSearchTimer);
    _folderUnifiedSearchTimer = 0;
    ++_folderUnifiedSearchSeq;
    _folderUnifiedSearchPaths = new Set();
    if (switchingFolder) {
      // 選択後すぐ別フォルダへ移動すると、予約したプレビューが切り取り元を開いてしまう。
      // メイン画面の予約だけを取り消し、サブパネル自身のフォルダ移動とは切り離す。
      if (!_folderIsIndependentSurface() && typeof _folderCancelSelectionSubpanel === 'function') {
        _folderCancelSelectionSubpanel();
      }
      _folderSelected = null;
      _folderSelectedItems = [];
    }
    // 表示形式・表示設定はフォルダごと（gb-folder-display-settings.js）。画面の切り替えより先に要求を送り、待ち時間を重ねる。
    const folderDisplayReady = window.MeldexFolderDisplaySettings?.activate?.(path, { isCurrent: () => !isStaleFolderLoad() });
    const listingStartedAt = Date.now();
    // 大きなフォルダ（項目数がしきい値を超える）は、一覧をページごとに取り、見えている範囲だけ描く（gb-folder-large.js）。
    // 小さなフォルダは同じ応答の一覧で描く。
    let initialItems, folderWatchToken, listingProbe, headNames;
    const smallItemsWanted = !!globalThis.MeldexFolderLarge && !Array.isArray(openOpts.items) && !openOpts.forceRefresh && !isFolderSubfolderContentsEnabled() && !_folderHasSmallListing(path);
    const openedLargePromise = !Array.isArray(openOpts.items) && globalThis.MeldexFolderLarge
      ? globalThis.MeldexFolderLarge.open(path, {
        isCurrent: () => !isStaleFolderLoad(), displayReady: folderDisplayReady, resetScroll: switchingFolder,
        restoreScrollTop: returnScroll?.top || 0,
        forceRefresh: openOpts.forceRefresh, onSmallFolder: items => { initialItems = items; },
        onWatchToken: token => { folderWatchToken = token; },
        onSmallProbe: probe => { listingProbe = probe; },
        // 手元に写しが無い時だけ、小さなフォルダの詳細つき一覧を件数確認と同じ要求で受け取る
        wantSmallFolderItems: smallItemsWanted,
        // 初めて開く小さなフォルダは、見える範囲だけ先に描く（残りは届いてから足す）
        wantHead: smallItemsWanted && switchingFolder && !openOpts.renamePath && openOpts.selectedPath === undefined
          && !Array.isArray(openOpts.selectedPaths) && !(returnScroll?.top > 0),
        onSmallNames: probe => { headNames = probe; },
        selectedPaths: Array.isArray(openOpts.selectedPaths) || openOpts.selectedPath !== undefined
          ? [...(Array.isArray(openOpts.selectedPaths) ? openOpts.selectedPaths : []), openOpts.selectedPath].filter(Boolean) : undefined,
      })
      : (globalThis.MeldexFolderLarge?.deactivate?.(), Promise.resolve(false));

    if (!openOpts.skipShowView) showView('folder');
    if (!openOpts.skipGlobalUi && typeof applyFolderFileStyle === 'function') applyFolderFileStyle(path);
    if (!openOpts.skipGlobalUi || _folderIsIndependentSurface()) {
      const folderTitleEl = folderToolbarElement('folder-title');
      if (folderTitleEl) folderTitleEl.textContent = displayLabel;
      window.MeldexFileLockBadge?.apply?.(folderTitleEl, path);
      if (_folderIsIndependentSurface()) {
        const icon = folderToolbarElement('toolbar-file-icon-folder');
        if (icon) icon.dataset.fileIconPath = path;
        window.MeldexFileIcons?.scheduleToolbarSync?.();
      }
    }
    const currentTitleEl = document.getElementById('current-title');
    if (currentTitleEl && !openOpts.skipGlobalUi) currentTitleEl.textContent = displayLabel;
    if (!openOpts.skipSaveLastView) saveLastView({type:'folder', label: displayLabel, path});
    if (!openOpts.skipNavPush) {
      const _navEntry = {type:'folder', label: displayLabel, path};
      navPush(_navEntry);
    }
    // フォルダパネルを開くだけではツリーの展開・全祖先探索を行わない。
    // 明示的な「フォルダツリーで表示」は gb-current-reveal.js が担当する。
    if (openOpts.revealInTree) _syncFolderPanelPathToOutliner(path, { noScroll: !!openOpts.noScrollHighlight });

    const openedLarge = await openedLargePromise;
    if (isStaleFolderLoad()) return;
    if (!openedLarge) {
    let previewing = !!headState;
    let listingPending = true;
    if (headNames && !headState) {
      const opened = await _folderOpenHead(path, headNames, { isStale: isStaleFolderLoad, displayReady: folderDisplayReady, listingStartedAt });
      if (isStaleFolderLoad()) return;
      headState = opened.head || null;
      previewing = !!headState;
      if (opened.items) { initialItems = opened.items; listingProbe = opened.probe; }
    }
    const canPreview = switchingFolder && !openOpts.renamePath && !openOpts.selectedPath
      && !Array.isArray(openOpts.selectedPaths) && window.MeldexRuntimeAdapter?.isDropboxMode?.();
    const onBrowsePreview = canPreview
      ? items => {
        if (!listingPending || isStaleFolderLoad()) return;
        const config = getFolderDisplayConfig();
        if (config.filterText || _folderSearchRowHasTagCondition()) return;
        const visible = _folderApplyPathChangesSince(items, listingStartedAt)
          .filter(item => typeof isOutlinerDeletePendingPath !== 'function' || !isOutlinerDeletePendingPath(item.path));
        if (!visible.length) return;
        previewing = true;
        _folderItems = visible;
        _folderBrowseIncomplete = { loading: true };
        renderFolderGrid({ preserveSelectedPaths: [], restoreScroll: returnScroll });
      } : undefined;
    let fetchedItems;
    try {
      fetchedItems = Array.isArray(openOpts.items)
        ? openOpts.items.slice()
        : (typeof _folderFetchBrowseItems === 'function'
          ? await _folderFetchBrowseItems(path, { isCurrent: () => !isStaleFolderLoad(), forceRefresh: openOpts.forceRefresh, onBrowsePreview, initialItems, listingProbe })
          : await apiFetch('/browse?path=' + encodeURIComponent(path) + '&detail=true&all_files=true&form_hierarchy=true'
            + (window.MeldexFolderListingPrefs?.browseParam?.() || '')));
    } finally {
      listingPending = false;
    }
    const browseIncomplete = fetchedItems._folderBrowseIncomplete || null;
    const reusedSnapshotItems = fetchedItems._folderSnapshotItems || null;
    if (typeof isOutlinerDeletePendingPath === 'function') {
      fetchedItems = fetchedItems.filter(item => !isOutlinerDeletePendingPath(item?.path));
    }
    if (folderDisplayReady) await folderDisplayReady;
    if (isStaleFolderLoad()) return;
    // 一覧の取得中に名前の変更・移動が確定していたら、届いた一覧は古い。古い名前のまま描くと、
    // そのカードへのドロップが存在しない場所への移動になる（2026-11-24 利用者の報告）。
    if (!Array.isArray(openOpts.items)) fetchedItems = _folderApplyPathChangesSince(fetchedItems, listingStartedAt);
    // 先に描いた項目は、同じ中身ならその項目をそのまま使う（カード・選択とのつながりを保つ）
    if (headState && !headState.cancelled) fetchedItems = _folderHeadKeepShownItems(headState, fetchedItems);
    const verifiedDesktopSelection = openOpts.reconcileDesktopSelection
      ? new Map((_folderSelectedItems || []).map(item => [item.path, item])) : null;
    _folderItems = fetchedItems;
    _folderBrowseIncomplete = browseIncomplete;
    _folderUpdateStatusCounts(_folderItems);
    if (typeof _registerFileIds === 'function') _registerFileIds(_folderItems);
    // 描画の前に「大きいフォルダを描画中...」を出して2フレーム待つ処理は置かない。この描き方は先頭の80件だけを
    // すぐ置き、残りは画面外で組み立てるので、待つと先頭を選べるまでが毎回約40ms遅れるだけだった（M-025）。
    // 読み込み中の表示（フォルダを読み込み中...）は描画が終わるまで残る。
    registerFileTypes(_folderItems);
    const requestedSelectedPaths = [
      ...(Array.isArray(openOpts.selectedPaths) ? openOpts.selectedPaths : []),
      openOpts.selectedPath,
    ].filter(Boolean);
    let openSelectedPaths = Array.isArray(openOpts.selectedPaths) || openOpts.selectedPath !== undefined
      ? requestedSelectedPaths : switchingFolder && !previewing ? [] : (_folderSelectedItems || []).map(item => item?.path).filter(Boolean);
    if (verifiedDesktopSelection) {
      openSelectedPaths = fetchedItems.filter(item => _folderSameDesktopWatchItem(verifiedDesktopSelection.get(item.path), item)).map(item => item.path);
    }
    await renderFolderGrid({ preserveSelectedPaths: openOpts.renamePath ? [openOpts.renamePath] : openSelectedPaths, renamePath: openOpts.renamePath,
      restoreScroll: _folderGridEl()?.scrollTop > 0 ? null : returnScroll, headExtend: headState || undefined });
    if (headState) _folderHeadSettle(headState);
    // 手元の写しで描いた時は、裏で最新の一覧と比べ、違えば描き直す（先頭を選べるまでを待たせない）
    if (reusedSnapshotItems && !isStaleFolderLoad()) {
      void _folderRevalidateSmallListing(path, listingProbe, reusedSnapshotItems, () => !isStaleFolderLoad(), listingStartedAt);
    }
    }
    if (isStaleFolderLoad()) return;
    if (folderWatchToken) {
      const watchedGrid = _folderGridEl();
      if (watchedGrid) watchedGrid._folderWatchToken = folderWatchToken;
      window.watchDesktopFolderChanges?.(path, folderWatchToken, watchedGrid, nextRenderOverride);
    }
    // 直接フォルダを開いた経路も、実際に描画済みの対象を記録する。
    // 他の面の開閉でpane-bridgeが未描画と誤認し、一覧を作り直さないため。
    const liveFolderView = _folderGridEl()?.closest('#folder-view');
    if (liveFolderView && !openOpts.containerEl) {
      liveFolderView.dataset.path = path;
      liveFolderView.dataset.gbLegacyView = 'folder';
      liveFolderView.dataset.gbLegacyPath = path;
    }
    const searchConfig = getFolderDisplayConfig();
    if (!openedLarge && (searchConfig.filterText || _folderSearchRowHasTagCondition())) {
      _refreshFolderUnifiedSearch(searchConfig.filterText || '');
    }
    if (!openOpts.skipGlobalUi) showStatus('フォルダ: ' + displayLabel);
    if (typeof _scheduleFileLockRefreshForOutliner === 'function') _scheduleFileLockRefreshForOutliner();
  } catch (e) {
    if (isStaleFolderLoad()) return;
    hadError = true;
    globalThis.MeldexFolderLarge?.deactivate?.();
    ++_folderRenderSeq;
    _folderItems = [];
    _folderBrowseIncomplete = null;
    _folderUpdateStatusCounts(_folderItems);
    _folderSelected = null;
    _folderSelectedItems = [];
    const folderGridEl = _folderGridEl();
    if (folderGridEl) folderGridEl.innerHTML = '<div style="padding:24px;color:var(--fg2);">読み込みに失敗しました</div>';
    const folderCountEl = folderToolbarElement('folder-item-count');
    if (folderCountEl) folderCountEl.textContent = '0 項目';
    if ((!openOpts.skipGlobalUi || openOpts.reportError) && typeof showStatus === 'function') {
      showStatus('フォルダ読み込みエラー: ' + (e?.message || e), true);
    }
  } finally {
    window.MeldexDocumentSnapshots?._setLastInputAt?.(Date.now());
    if (headState && !headState.done && !isStaleFolderLoad()) _folderHeadAbandon(headState);
    if (folderLoadingGrid && (!isStaleFolderLoad() || _folderGridEl() !== folderLoadingGrid)) {
      folderLoadingGrid.removeAttribute('aria-busy');
      // 読み込み中に描かれたテーマ等の右パネルは「読み込み中...」のまま。対象が同じだと対象の変更通知が
      // 出ないので、読み込みの完了でここから描き直す（負荷時に右パネルが止まって見えた: 2026-12-07）。
      if (typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
    }
    if (loadingShown) {
      hideLoading(loading);
    }
  }
  // 読み込みの間に利用者が別のフォルダやノート等を開いた時は、右パネル（情報・テーマの対象）を
  // このフォルダへ戻さない。Cloudの起動時に裏で開くホームフォルダが遅れて完了し、先に開いた
  // ノートの表示中にテーマの対象だけホームへ奪っていた（2026-12-07 M-014 テーマ）。
  // 対象が進んでいても、進んだ先がこのフォルダ自身（ツリーでの選択等）なら右パネルは同期する。
  const targetNow = window.GBOptionTargetContext?.get?.();
  const samePath = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '') === String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const folderStillShown = !isStaleFolderLoad()
    && (openOpts.skipShowView || !!nextRenderOverride || typeof state === 'undefined' || !state.view || state.view === 'folder')
    && (targetRevisionAtStart === undefined || nextRenderOverride
      || targetNow?.selectionRevision === targetRevisionAtStart
      || (targetNow?.targets || []).some(target => samePath(target.contextPath || target.path)));
  if (!openOpts.skipGlobalUi && folderStillShown) _syncDetailPanel(displayLabel, path, 'folder');
  if (!openOpts.skipGlobalUi && !hadError && folderStillShown) {
    // 一覧の読込でフォルダIDが確定した後、早い段階で作った設定欄を接続し直す。
    if (typeof applyFolderFileStyle === 'function') applyFolderFileStyle(path);
    if (typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
  }
  // サブパネル（_mountFolder）が読み込み失敗を検知して再読み込みボタン付きの
  // エラー表示へ切り替えられるよう、CSV/ノートと同じくfalseを返す（成功時はtrue）。
  // 既存の呼び出し元は戻り値を使っていない（folderVisiblePromiseは _waitForBrowseItemVisible
  // 経由でfulfilled/rejected双方をtrueへ丸めるため、値そのものは参照されない）。
  return !hadError;
}

function renderFolderInitialPrompt() {
  // メインのフォルダパネルを初期表示へ戻す。サブパネル等の面をつないでいる間は、メインの面へつないで行う。
  if (typeof _folderOnSurface === 'function' && _folderIsIndependentSurface()) { _folderOnSurface(_folderMainTransferredGrid, renderFolderInitialPrompt); return; }
  globalThis.MeldexFolderLarge?.deactivate?.();
  _folderPath = '';
  _folderItems = [];
  _folderBrowseIncomplete = null;
  _folderVisibleItems = [];
  _folderSelected = null;
  _folderSelectedItems = [];
  _folderUpdateStatusCounts(_folderItems);
  const titleEl = document.getElementById('folder-title');
  if (titleEl) titleEl.textContent = 'フォルダ';
  window.MeldexFileLockBadge?.apply?.(titleEl, '');
  const currentTitleEl = document.getElementById('current-title');
  if (currentTitleEl) currentTitleEl.textContent = 'フォルダ';
  const countEl = document.getElementById('folder-item-count');
  if (countEl) countEl.textContent = '0 項目';
  if (typeof _updateFolderBulkBar === 'function') _updateFolderBulkBar();

  const grid = document.getElementById('folder-grid');
  if (!grid) return;
  // 同じ空表示の再接続ではDOMと配置を保持する。別の内容に変わった場合だけ初期化する。
  if (grid._folderInitialPromptNode && grid.firstElementChild === grid._folderInitialPromptNode && grid.childElementCount === 1) return;
  if (typeof applyFvPanelLayout === 'function') applyFvPanelLayout();
  grid.className = FOLDER_LAYOUT_CLASSES[_folderLayout] || 'grid-layout';
  grid.innerHTML = '';
  grid.scrollTop = 0;

  const empty = document.createElement('div');
  empty.className = 'gb-empty-state';
  empty.style.cssText = 'min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:var(--fg2);gap:10px;padding:32px;';
  const icon = document.createElement('div');
  icon.className = 'gb-empty-icon';
  icon.style.color = 'var(--fg2)';
  icon.innerHTML = typeof lucide === 'function' ? lucide('folderOpen', 48) : '';
  const message = document.createElement('div');
  message.className = 'gb-empty-message';
  message.style.cssText = 'color:var(--fg);font-size:15px;';
  message.textContent = 'フォルダツリーでフォルダかファイルを選択してください';
  const hint = document.createElement('div');
  hint.className = 'gb-empty-hint';
  hint.style.cssText = 'font-size:13px;line-height:1.6;';
  hint.textContent = '選択したフォルダ、または選択したファイルのあるフォルダをここに表示します。';
  empty.appendChild(icon);
  empty.appendChild(message);
  empty.appendChild(hint);
  grid.appendChild(empty);
  grid._folderInitialPromptNode = empty;
}

function setFolderLayout(mode) {
  _folderLayout = mode;
  // 表示形式は開いているフォルダに保存する。フォルダを開いていない時だけ全体の初期値を変える。
  if (!window.MeldexFolderDisplaySettings?.update?.({ layout: mode })) localStorage.setItem('folder-layout', mode);
  const select = folderToolbarElement('folder-layout-select');
  if (select) select.value = mode;
  if (!_folderIsIndependentSurface()) window.MeldexCloudMobileExplorer?.syncLayoutFromFolder?.(mode);
  // 表示形式を変えても選択は残す（以前は描き直しで選択が消えていた: 2026-11-22 M-014 フォルダパネル網羅テスト）
  const keepSelected = (Array.isArray(_folderSelectedItems) ? _folderSelectedItems : []).map(item => item?.path).filter(Boolean);
  renderFolderGrid(keepSelected.length ? { preserveSelectedPaths: keepSelected } : undefined);
}

function toggleFolderPreview() {
  // 新パネルシステムのプレビュー＋詳細をまとめてトグル
  const cfg = _getFvPanelCfg();
  const anyVisible = (cfg.previewVisible ?? false) || (cfg.detailVisible ?? false);
  cfg.previewVisible = !anyVisible;
  cfg.detailVisible = !anyVisible;
  _saveFvPanelCfg(cfg);
  if (!anyVisible && _folderSelected) showFolderPreview(_folderSelected, { restoreOnly: true });
  else applyFvPanelLayout();
}

// ウォーターフォール: JSで位置計算（Pinterest風）
// ウォーターフォールのリサイズ監視
let _waterfallResizeOb = null;
let _waterfallLayoutRaf = 0;
let _waterfallObservedWidth = 0;

function _disconnectWaterfallResizeObserver() {
  if (_waterfallResizeOb) {
    _waterfallResizeOb.disconnect();
    _waterfallResizeOb = null;
  }
  _waterfallObservedWidth = 0;
}

function _scheduleWaterfallLayout() {
  if (_waterfallLayoutRaf) return;
  const surface = _folderResolveRenderOverride() || null;
  const run = () => {
    // 予約した面（メイン／サブパネル）をつないでから配置する
    if (!_folderEnterSurface(surface)) return;
    _waterfallLayoutRaf = 0;
    applyWaterfallLayout();
  };
  if (typeof requestAnimationFrame === 'function') {
    _waterfallLayoutRaf = requestAnimationFrame(run);
  } else {
    _waterfallLayoutRaf = setTimeout(run, 0);
  }
}

function _ensureWaterfallResizeObserver() {
  const grid = _folderGridEl();
  if (!grid) return;
  _disconnectWaterfallResizeObserver();
  if (grid.classList.contains('waterfall-layout')) {
    const target = grid.parentElement || grid;
    _waterfallObservedWidth = _waterfallElementWidth(target) || _waterfallElementWidth(grid);
    const observedSurface = _folderResolveRenderOverride() || null;
    _waterfallResizeOb = new ResizeObserver(entries => {
      if (!_folderEnterSurface(observedSurface)) return;
      const width = _waterfallElementWidth(target) || _waterfallElementWidth(grid);
      // 描画対象から外した・戻しただけのカード（高さが前回の配置と同じ）は、配置のやり直しの理由にしない。
      const cardsChanged = entries.some(entry => entry.target !== target && !entry.target._folderParked
        && Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight) !== entry.target._folderWfHeight);
      if (width === _waterfallObservedWidth && !cardsChanged) return;
      _waterfallObservedWidth = width;
      // サムネイルの後挿入、文字の折返し・フォント、付加情報もカード全体の寸法で検知する。
      // 描画前の通知内で配置を確定し、次のフレームまで重なった状態を見せない。
      applyWaterfallLayout();
    });
    _waterfallResizeOb.observe(target);
    grid.querySelectorAll('.fv-item').forEach(item => _waterfallResizeOb.observe(item));
  }
}

function _setStyleIfChanged(el, property, value) {
  if (!el || el.style[property] === value) return;
  el.style[property] = value;
}

function _waterfallElementWidth(el) {
  const rect = el?.getBoundingClientRect?.();
  return Math.round(rect?.width || el?.offsetWidth || el?.clientWidth || 0);
}

function applyWaterfallLayout() {
  const grid = _folderGridEl();
  if (!grid || !grid.classList.contains('waterfall-layout')) return;
  const items = Array.from(grid.querySelectorAll('.fv-item'));
  if (items.length === 0) return;
  // 別の面が全画面になって幅が0の間は、最後の配置とスクロール範囲を維持する。
  // 表示へ戻った時のResizeObserver通知で、実寸を使って再配置する。
  const gridWidth = _waterfallElementWidth(grid);
  if (gridWidth <= 0) return;
  const gap = 3;
  const gridStyle = getComputedStyle(grid);
  const colW = parseInt(gridStyle.getPropertyValue('--fv-card-w')) || 120;
  // 位置で並べるカードも、他の表示形式（グリッド・高さ揃え）と同じ枠の内側余白の内側に置く。
  // 以前は余白の分を列数の計算でだけ引き、位置は左上の角（0,0）から並べていたため、左右・上の余白が無かった（2026-12-03）。
  const padLeft = parseFloat(gridStyle.paddingLeft) || 0;
  const padTop = parseFloat(gridStyle.paddingTop) || 0;
  const padRight = parseFloat(gridStyle.paddingRight) || 0;
  const containerW = gridWidth - padLeft - padRight;
  const cols = Math.max(1, Math.floor((containerW + gap) / (colW + gap)));
  const warning = grid.querySelector('.fv-browse-warning');
  if (warning) { _setStyleIfChanged(warning, 'left', padLeft + 'px'); _setStyleIfChanged(warning, 'top', padTop + 'px'); _setStyleIfChanged(warning, 'width', containerW + 'px'); }
  const colHeights = new Array(cols).fill(warning ? warning.offsetHeight + gap : 0);

  // 書き込みと読み取りを分ける（幅をすべて書く→高さをまとめて読む→位置を書く）。以前はカードごとに位置を書いた直後に
  // 高さを読み、カードの数だけ配置の計算をやり直していた（三千件で約9秒: 2026-11-22 M-014 フォルダパネル網羅テスト）。
  items.forEach(el => {
    if (el.classList.contains('fv-staged-document')) el.classList.remove('fv-staged-document');
    _setStyleIfChanged(el, 'width', colW + 'px');
  });
  // 複製から戻った要素などで、印（fv-parked）だけが残り配置の値を持たないカードは、描画対象へ戻して測る。
  for (const el of items) if (!el._folderParked && el.classList.contains('fv-parked')) el.classList.remove('fv-parked');
  // 描画対象から外しているカード（fv-parked）は高さを測れないので、外す前に測った高さを使う。
  const heights = items.map(el => (el._folderParked ? el._folderWfHeight : el.offsetHeight) || 0);
  if (grid.classList.contains('vflow-layout')) {
    // 幅揃え: 先頭の段から上から下へ順に積み、各段の高さがそろうところで次の段へ移る（縦方向の段組み）
    const start = colHeights[0];
    const total = heights.reduce((sum, height) => sum + height + gap, 0);
    const target = total / cols;
    let column = 0;
    let stacked = 0;
    items.forEach((el, index) => {
      const size = heights[index] + gap;
      // 半分以上が今の段の目安を超えるなら次の段へ（最後の段は残りをすべて受け持つ）
      if (column < cols - 1 && stacked > 0 && stacked + size / 2 > target) { column += 1; stacked = 0; }
      _setStyleIfChanged(el, 'left', (padLeft + column * (colW + gap)) + 'px');
      _setStyleIfChanged(el, 'top', (padTop + start + stacked) + 'px');
      el._folderWfTop = padTop + start + stacked; el._folderWfHeight = heights[index];
      stacked += size;
      colHeights[column] = start + stacked;
    });
  } else items.forEach((el, index) => {
    const minH = Math.min(...colHeights);
    const colIdx = colHeights.indexOf(minH);
    _setStyleIfChanged(el, 'left', (padLeft + colIdx * (colW + gap)) + 'px');
    _setStyleIfChanged(el, 'top', (padTop + minH) + 'px');
    el._folderWfTop = padTop + minH; el._folderWfHeight = heights[index];
    colHeights[colIdx] = minH + heights[index] + gap;
  });
  // 内部の高さスペーサーでスクロール可能にする（grid自体のheightは変えない）
  let spacer = grid.querySelector('.wf-spacer');
  if (!spacer) {
    spacer = document.createElement('div');
    spacer.className = 'wf-spacer';
    spacer.style.position = 'relative';
    spacer.style.width = '1px';
    spacer.style.pointerEvents = 'none';
    grid.appendChild(spacer);
  }
  _setStyleIfChanged(spacer, 'height', Math.max(...colHeights) + 'px');
  _folderParkOffscreenCards(grid, items);
}

// 項目の多い一覧（位置で並べる表示形式）は、見えている範囲と前後の余白のカードだけを描画の対象にする。
// カードの要素は一覧に残す（選択・全選択・並び順・データとの対応は今までどおり要素で扱える）。外したカードは
// 配置・当たり判定・描画・見えているかの監視の対象にならない（2,000項目で長いフレームの主因だった）。
const FOLDER_PARK_MIN_ITEMS = FOLDER_PANEL_RENDER_CHUNK_SIZE * 4;
// カードの画面上の位置。描画対象から外しているカードは、配置した時の位置から求める（外す前と同じ値になる）。
function _folderCardRect(el, grid, gridRect) {
  if (!el?._folderParked) return el.getBoundingClientRect();
  const base = gridRect || grid.getBoundingClientRect();
  const left = base.left + grid.clientLeft + (parseFloat(el.style.left) || 0) - grid.scrollLeft;
  const top = base.top + grid.clientTop + el._folderWfTop - grid.scrollTop;
  const width = parseFloat(el.style.width) || 0, height = el._folderWfHeight;
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
}
// 外しているカードを描画対象へ戻す（スクロールして見せる・名前を変える・フォーカスを置く前に呼ぶ）。
function _folderRevealCard(el) {
  if (el?._folderFlowParked) {
    el._folderFlowParked = false;
    el._folderFlowProvisional = false;
    el.classList.remove('fv-flow-parked');
    el.style.removeProperty('contain-intrinsic-size');
  }
  if (!el?._folderParked) return;
  el._folderParked = false;
  el.classList.remove('fv-parked');
}
function _folderFlowBasisOf(grid) {
  return [grid.classList.contains('hflow-layout') ? 'hflow' : grid.classList.contains('list-small-layout') ? 'list-small' : 'list',
    grid.style.getPropertyValue('--fv-card-w'), grid.style.getPropertyValue('--fv-card-h'),
    grid.style.getPropertyValue('--fv-list-grid-columns'), grid.clientWidth].join('|');
}
// リストで項目が多い時: 後からまとめて入れるカードを、入れる前から「中身を描かない」状態にしておく。
// 入れた直後に全カードの中身の配置を計算すると、2,000項目で1回0.7秒以上止まる。
// 大きさは、先に出ている行がすべて同じ大きさの時だけ、その大きさを仮に持たせる（揃っていなければ何もしない）。
// 仮の大きさは _folderVerifyFlowCards が少しずつ実際に測って確かめ、違っていれば実際の大きさへ直す。
function _folderStampStagedFlowCards(grid, staged) {
  if (!grid?.classList.contains('list-layout') || !(grid.clientHeight > 0)) return;
  const shown = Array.from(grid.querySelectorAll(':scope > .fv-item[data-path]'));
  const fresh = Array.from(staged.children).filter(el => el.classList?.contains('fv-item') && el.dataset.path);
  if (shown.length < 2 || shown.length + fresh.length <= FOLDER_PARK_MIN_ITEMS) return;
  const first = shown[0].getBoundingClientRect();
  if (!(first.width > 0 && first.height > 0)) return;
  for (const el of shown) {
    const rect = el.getBoundingClientRect();
    if (rect.width !== first.width || rect.height !== first.height) return;
  }
  const style = getComputedStyle(shown[0]);
  const width = Math.max(0, first.width - (parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)));
  const height = Math.max(0, first.height - (parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)));
  const size = width + 'px ' + height + 'px';
  for (const el of fresh) {
    el._folderFlowParked = true;
    el._folderFlowProvisional = true;
    el.style.setProperty('contain-intrinsic-size', size);
    el.classList.add('fv-flow-parked');
  }
  grid._folderFlowParking = true;
  grid._folderFlowBasis = _folderFlowBasisOf(grid);
  grid._folderFlowProvisionalQueue = fresh;
}
// マウスのボタン・指が押されている間（ドラッグの始まりを含む）は、裏の測り直しを休む。
let _folderPointerHeld = false;
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('pointerdown', () => { _folderPointerHeld = true; }, { capture: true, passive: true });
  for (const type of ['pointerup', 'pointercancel', 'dragend', 'blur']) {
    window.addEventListener(type, () => { _folderPointerHeld = false; }, { capture: true, passive: true });
  }
}
// 1回の測り直しは、行数によらず一覧全体の配置の計算がかかる（2,000項目で約20ms）。
// 少しずつに分けすぎると回数だけ増えるので、1回にまとめる行数は多めにする。
const FOLDER_FLOW_VERIFY_BATCH = 32;
// 測り終えた行へ実際の大きさを持たせ、中身を描かない状態へ戻す。
function _folderFlushVerifiedFlowCards(grid) {
  const measured = grid?._folderFlowVerifyMeasured;
  if (!measured) return;
  grid._folderFlowVerifyMeasured = null;
  for (const [el, width, height] of measured) {
    if (!el._folderFlowProvisional) continue;
    el._folderFlowProvisional = false;
    if (!el._folderFlowParked || el.parentElement !== grid) continue;
    el.style.setProperty('contain-intrinsic-size', width + 'px ' + height + 'px');
    el.classList.add('fv-flow-parked');
  }
}
// 仮の大きさを持たせたカードを、少しずつ実際に描いて測り、実際の大きさを持たせ直す。ドラッグ中・ボタンを押している間は休む。
// 前の回に測った行の書き戻しと、次の行の読み取りを同じ回にまとめる（一覧全体の配置の計算を1回で済ませる）。
function _folderVerifyFlowCards(grid) {
  if (!grid || grid._folderFlowVerifyTimer || !(grid._folderFlowProvisionalQueue?.length || grid._folderFlowVerifyMeasured)) return;
  grid._folderFlowVerifyTimer = setTimeout(() => {
    grid._folderFlowVerifyTimer = 0;
    const queue = grid._folderFlowProvisionalQueue;
    if (!grid.isConnected || !grid._folderFlowParking) {
      _folderFlushVerifiedFlowCards(grid);
      grid._folderFlowProvisionalQueue = null;
      return;
    }
    if (_folderDragInProgress || _folderPointerHeld || !(grid.clientHeight > 0)) { _folderVerifyFlowCards(grid); return; }
    _folderFlushVerifiedFlowCards(grid);
    if (!queue?.length) { grid._folderFlowParkWatch?.(); return; }
    const batch = [];
    while (queue.length && batch.length < FOLDER_FLOW_VERIFY_BATCH) {
      const el = queue.pop();
      if (el._folderFlowProvisional && el._folderFlowParked && el.parentElement === grid) batch.push(el);
    }
    for (const el of batch) el.classList.remove('fv-flow-parked');
    const rects = batch.map(el => el.getBoundingClientRect());
    let inset = null;
    grid._folderFlowVerifyMeasured = batch.map((el, index) => {
      if (!inset) {
        const style = getComputedStyle(el);
        inset = {
          x: parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth),
          y: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth),
        };
      }
      return [el, Math.max(0, rects[index].width - inset.x), Math.max(0, rects[index].height - inset.y)];
    });
    _folderVerifyFlowCards(grid);
  }, 40);
}
// 高さ揃え・リストで項目が多い時: 見えている範囲と前後1画面分の外のカードは、大きさを保ったまま中身だけ描かない。
// 位置は流し込みで決まるので要素は外さず、測った大きさをそのカードの大きさとして持たせる（スタイルの fv-flow-parked）。
// 見えているカードには何も付けない。
function _folderParkFlowCards(grid) {
  if (!grid) return;
  const flow = grid.classList.contains('hflow-layout') || grid.classList.contains('list-layout');
  const cards = flow || grid._folderFlowParking ? Array.from(grid.querySelectorAll(':scope > .fv-item[data-path]')) : [];
  const enabled = flow && cards.length > FOLDER_PARK_MIN_ITEMS;
  if (!enabled && !grid._folderFlowParking) return;
  grid._folderFlowParking = enabled;
  const view = grid.clientHeight || 0;
  // 別の面が全画面になって高さが0の間は、今の状態を保つ。
  if (enabled && view <= 0) return;
  // カードの大きさの基準（拡大率・列の設定）が変わったら、持たせた大きさは古い。一度すべて戻して測り直す。
  const basis = enabled ? _folderFlowBasisOf(grid) : '';
  if (!enabled || grid._folderFlowBasis !== basis) {
    grid._folderFlowBasis = basis;
    grid._folderFlowProvisionalQueue = null;
    for (const el of cards) _folderRevealCard(el);
    if (!enabled) return;
  }
  // 先に全カードの位置を読み、後からまとめて書く（読み書きを交互にして配置計算を繰り返さない）。
  const base = grid.getBoundingClientRect();
  const top = -view, bottom = view * 2;
  let inset = null;
  const changes = [];
  for (const el of cards) {
    const rect = el.getBoundingClientRect();
    const park = (rect.bottom - base.top < top || rect.top - base.top > bottom)
      && !el.classList.contains('dragging') && !el.contains(document.activeElement);
    if (!!el._folderFlowParked === park) continue;
    if (park && !inset) {
      const style = getComputedStyle(el);
      inset = {
        x: parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth),
        y: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth),
      };
    }
    // 小数点以下の大きさも保つ（丸めると、1行に入るカードの数が変わることがある）
    changes.push([el, park, park ? Math.max(0, rect.width - inset.x) : 0, park ? Math.max(0, rect.height - inset.y) : 0]);
  }
  for (const [el, park, width, height] of changes) {
    if (!park) { _folderRevealCard(el); continue; }
    el._folderFlowParked = true;
    el.style.setProperty('contain-intrinsic-size', width + 'px ' + height + 'px');
    el.classList.add('fv-flow-parked');
  }
  if (!grid._folderFlowParkWatch) {
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; _folderParkFlowCards(grid); });
    };
    grid._folderFlowParkWatch = schedule;
    grid.addEventListener('scroll', schedule, { passive: true });
    new ResizeObserver(schedule).observe(grid);
  }
  _folderVerifyFlowCards(grid);
}
function _folderParkOffscreenCards(grid, items) {
  if (!grid) return;
  const cards = items || Array.from(grid.querySelectorAll('.fv-item'));
  // 列の幅が変わるとカードの高さも変わる。外していたカードの高さは古いので、一度すべて戻して測り直す。
  const colW = cards[0]?.style.width || '';
  if (items && grid._folderParking && grid._folderParkColW && grid._folderParkColW !== colW
      && cards.some(el => el._folderParked)) {
    grid._folderParkColW = colW;
    cards.forEach(_folderRevealCard);
    applyWaterfallLayout();
    return;
  }
  grid._folderParkColW = colW;
  const enabled = cards.length > FOLDER_PARK_MIN_ITEMS && grid.classList.contains('waterfall-layout')
    && !grid.classList.contains('vflow-layout');
  if (!enabled && !grid._folderParking) return;
  grid._folderParking = enabled;
  const view = grid.clientHeight || 0;
  // 別の面が全画面になって高さが0の間は、今の状態を保つ（表示へ戻った時の配置で決め直す）。
  if (enabled && view <= 0) return;
  const top = grid.scrollTop - view, bottom = grid.scrollTop + view * 2;
  for (const el of cards) {
    const park = enabled && view > 0 && el._folderWfHeight > 0
      && (el._folderWfTop + el._folderWfHeight < top || el._folderWfTop > bottom)
      && !el.classList.contains('dragging') && !el.contains(document.activeElement);
    if (!!el._folderParked === park && el.classList.contains('fv-parked') === park) continue;
    if (park && !el._folderParked) {
      const thumb = el.querySelector(':scope > .fv-thumb');
      const img = thumb?.querySelector('img[data-content-thumbnail], img:not(.fv-format-icon-img):not(.fv-folder-preview-image):not(.fv-document-shot)');
      el._folderLoadedThumbH = (img && img.complete && img.naturalWidth > 0) ? thumb.getBoundingClientRect().height : 0;
    }
    el._folderParked = park;
    el.classList.toggle('fv-parked', park);
  }
  if (enabled && !grid._folderParkScroll) {
    let frame = 0;
    grid._folderParkScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; _folderParkOffscreenCards(grid); });
    };
    grid.addEventListener('scroll', grid._folderParkScroll, { passive: true });
  }
}

function applyFolderZoom() {
  const grid = _folderGridEl();
  if (!grid) return;
  const size = Math.max(48, Math.min(1000, Math.round(120 * _folderZoom)));
  const prevW = grid.style.getPropertyValue('--fv-card-w');
  grid.style.setProperty('--fv-card-w', size + 'px');
  grid.style.setProperty('--fv-card-h', size + 'px');
  if (prevW && prevW !== size + 'px') {
    grid.querySelectorAll(':scope > .fv-item > .fv-thumb[data-kept-thumb-h]').forEach(thumb => {
      delete thumb.dataset.keptThumbH;
      thumb.style.removeProperty('height');
      thumb.style.removeProperty('overflow');
    });
  }
  if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.relayout(); return; }
  if (_folderIsColumnLayout()) _scheduleWaterfallLayout();
  else grid._folderFlowParkWatch?.();
}

function _folderFilterArray(value) {
  return Array.isArray(value) ? value.map(v => String(v || '').trim()).filter(Boolean) : [];
}

function _folderItemExt(item) {
  const explicit = String(item?.ext || '').trim().toLowerCase();
  if (explicit) return explicit.startsWith('.') ? explicit : '.' + explicit;
  const path = String(item?.path || item?.name || '').split(/[?#]/)[0].toLowerCase();
  const name = path.split(/[\\/]/).pop() || '';
  if (name.endsWith('.mel-board')) return '.mel-board';
  if (name.endsWith('.mel-form')) return '.mel-form';
  if (name.endsWith('.mel-sheet')) return '.mel-sheet';
  if (name.endsWith('.mel-scenario')) return '.mel-scenario';
  if (name.endsWith('.mel-timer')) return '.mel-timer';
  if (name.endsWith('.scriptnote.json')) return '.scriptnote.json';
  if (name.endsWith('.timer.json')) return '.timer.json';
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index) : '';
}

function _folderItemTypeKey(item) {
  return String(item?.type || 'unknown');
}

function _folderItemTypeKeys(item) {
  const type = _folderItemTypeKey(item);
  if (type === 'scriptnote') return ['scriptnote', 'scenario'];
  if (type === 'scenario') return ['scenario', 'scriptnote'];
  return [type];
}

function _folderItemTypeLabel(type) {
  return FILE_TYPE_LABELS?.[type] || type || 'unknown';
}

function _folderItemModifiedTime(item) {
  const raw = item?.modified || item?.mtime || '';
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? time : 0;
}

function _folderLocalDateStart(value) {
  if (!value) return 0;
  const time = Date.parse(String(value) + 'T00:00:00');
  return Number.isFinite(time) ? time : 0;
}

function _folderLocalDateEnd(value) {
  const start = _folderLocalDateStart(value);
  return start ? start + 24 * 60 * 60 * 1000 - 1 : 0;
}

function _folderModifiedLowerBound(preset) {
  const now = Date.now();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (preset === 'today') return today.getTime();
  if (preset === '7d') return now - 7 * 24 * 60 * 60 * 1000;
  if (preset === '30d') return now - 30 * 24 * 60 * 60 * 1000;
  if (preset === '90d') return now - 90 * 24 * 60 * 60 * 1000;
  return 0;
}

function _folderMatchesModifiedFilter(item, cfg) {
  const preset = cfg.filterModifiedPreset || 'all';
  if (preset === 'all') return true;
  const modified = _folderItemModifiedTime(item);
  if (!modified) return false;
  if (preset === 'custom') {
    const from = _folderLocalDateStart(cfg.filterModifiedFrom);
    const to = _folderLocalDateEnd(cfg.filterModifiedTo);
    if (from && modified < from) return false;
    if (to && modified > to) return false;
    return true;
  }
  const lower = _folderModifiedLowerBound(preset);
  return lower ? modified >= lower : true;
}

function _folderHasActiveFilters(cfg) {
  return !!String(cfg.filterText || '').trim()
    || _folderFilterArray(cfg.filterTypes).length > 0
    || _folderFilterArray(cfg.filterExts).length > 0
    || _folderHasActiveFolderFilter(cfg)
    || _folderHasActiveTagFilter(cfg)
    || (cfg.filterModifiedPreset && cfg.filterModifiedPreset !== 'all');
}

function _getFolderFilteredItems() {
  const cfg = typeof getFolderDisplayConfig === 'function' ? getFolderDisplayConfig() : {};
  const text = String(cfg.filterText || '').trim().toLowerCase();
  const includeName = window.MeldexUnifiedSearch?.read?.().name !== false;
  const types = new Set(_folderFilterArray(cfg.filterTypes));
  const exts = new Set(_folderFilterArray(cfg.filterExts).map(ext => ext.toLowerCase()));
  const folders = new Set(_folderFilterFolderKeys(cfg));
  const tags = new Set(_folderFilterTagKeys(cfg));
  const tagMode = _folderTagFilterMode(cfg);
  // 検索欄のタグ条件（search側。フィルタの filterTags とは別物）。
  // 検索文字列が空でもタグ条件だけで絞り込めるようにする（2-F）。
  const hasSearchTagCondition = (window.MeldexUnifiedSearch?.readTagCondition?.().tagIds || []).length > 0;
  return _folderItems.filter(function matches(item) {
    if (item.type === 'form-app' && item.children?.some(matches)) return true;
    if (typeof isOutlinerDeletePendingPath === 'function' && isOutlinerDeletePendingPath(item?.path)) return false;
    const unifiedMatch = _folderUnifiedSearchPaths.has(String(item.path || '').replace(/\\/g, '/').toLowerCase());
    if (hasSearchTagCondition && !unifiedMatch) return false;
    if (text) {
      const haystack = [item.name, item.path, item.ext, _folderItemTypeLabel(item.type)].join('\n').toLowerCase();
      if (!(includeName && haystack.includes(text)) && !unifiedMatch) return false;
    }
    if (types.size > 0 && !_folderItemTypeKeys(item).some(type => types.has(type))) return false;
    if (exts.size > 0 && !exts.has(_folderItemExt(item))) return false;
    if (!_folderMatchesFolderFilter(item, folders)) return false;
    if (!_folderMatchesTagFilter(item, tags, tagMode)) return false;
    return _folderMatchesModifiedFilter(item, cfg);
  });
}

function _folderFilterChoices() {
  const cfg = typeof getFolderDisplayConfig === 'function' ? getFolderDisplayConfig() : {};
  const selectedTypes = _folderFilterArray(cfg.filterTypes);
  const selectedExts = _folderFilterArray(cfg.filterExts).map(ext => ext.toLowerCase());
  const selectedFolders = _folderFilterFolderKeys(cfg);
  const selectedTags = _folderFilterTagKeys(cfg);
  const typeMap = new Map();
  const extMap = new Map();
  const folderMap = new Map();
  const tagMap = new Map();
  _folderItems.flatMap(item => [item, ...(item.type === 'form-app' ? item.children || [] : [])]).forEach(item => {
    const type = _folderItemTypeKey(item);
    if (type && !typeMap.has(type)) typeMap.set(type, _folderItemTypeLabel(type));
    const ext = _folderItemExt(item);
    if (ext && !extMap.has(ext)) extMap.set(ext, ext);
    const memberships = _folderItemMemberships(item);
    if (memberships.length > 1 || memberships.some(row => row.type === 'link')) {
      memberships.forEach(row => {
        const folder = _folderMembershipKey(row.folder);
        if (folder && !folderMap.has(folder)) folderMap.set(folder, _folderMembershipFolderLabel(folder));
      });
    }
    _folderItemTags(item).forEach(tag => {
      const key = String(tag.id || tag.name || '').toLowerCase();
      if (key && !tagMap.has(key)) tagMap.set(key, tag.name || key);
    });
  });
  selectedTypes.forEach(type => { if (!typeMap.has(type)) typeMap.set(type, _folderItemTypeLabel(type)); });
  selectedExts.forEach(ext => { if (ext && !extMap.has(ext)) extMap.set(ext, ext); });
  selectedFolders.forEach(folder => { if (folder && !folderMap.has(folder)) folderMap.set(folder, _folderMembershipFolderLabel(folder)); });
  selectedTags.forEach(tag => { if (tag && !tagMap.has(tag)) tagMap.set(tag, _folderTagLabel(tag)); });
  return {
    types: Array.from(typeMap.entries()).sort((a, b) => a[1].localeCompare(b[1], 'ja')),
    exts: Array.from(extMap.entries()).sort((a, b) => a[1].localeCompare(b[1], 'ja')),
    folders: Array.from(folderMap.entries()).sort((a, b) => a[1].localeCompare(b[1], 'ja')),
    tags: Array.from(tagMap.entries()).sort((a, b) => a[1].localeCompare(b[1], 'ja')),
  };
}

function _saveFolderDisplayConfigPatch(patch) {
  const cfg = typeof getFolderDisplayConfig === 'function' ? getFolderDisplayConfig() : {};
  Object.assign(cfg, patch || {});
  if (typeof saveFolderDisplayConfig === 'function') saveFolderDisplayConfig(cfg);
  return cfg;
}

function _clearFolderFilters() {
  const cfg = _saveFolderDisplayConfigPatch({
    filterText: '',
    filterTypes: [],
    filterExts: [],
    filterFolders: [],
    filterTags: [],
    filterModifiedPreset: 'all',
    filterModifiedFrom: '',
    filterModifiedTo: '',
  });
  return cfg;
}

function applyFolderTagFilter(tag) {
  if (!_folderPath || !Array.isArray(_folderItems)) {
    if (typeof showStatus === 'function') showStatus('フォルダを開いてからタグで絞り込んでください', true);
    return false;
  }
  const tagKey = String(tag?.id || tag?.name || tag || '').trim();
  if (!tagKey) return false;
  const cfg = _saveFolderDisplayConfigPatch({ filterTags: [tagKey] });
  if (typeof _folderEnsureTags === 'function') _folderEnsureTags(_folderItems, { rerender: true });
  renderFolderGrid({ resetScrollTop: true });
  _updateFolderDisplayFilterButton(cfg);
  return true;
}

function _updateFolderDisplayFilterButton(cfg) {
  const current = cfg || (typeof getFolderDisplayConfig === 'function' ? getFolderDisplayConfig() : {});
  const displayBtn = folderToolbarElement('folder-display-btn');
  const displayIcon = folderToolbarElement('folder-display-icon');
  const filterBtn = folderToolbarElement('folder-filter-btn');
  const filterCount = folderToolbarElement('folder-filter-count');
  const icon = FOLDER_LAYOUT_ICONS[_folderLayout] || 'layoutGrid';
  if (displayIcon) {
    displayIcon.className = 'ico';
    displayIcon.innerHTML = lucide(icon, 16);
  }
  const select = folderToolbarElement('folder-layout-select');
  if (select) select.value = _folderLayout;
  window.syncFolderLayoutControl?.();
  if (displayBtn) {
    const thumbOff = current.showThumb === false;
    displayBtn.dataset.layout = _folderLayout || 'grid';
    displayBtn.dataset.thumbOff = thumbOff ? 'true' : 'false';
    displayBtn.title = '表示設定: ' + (FOLDER_LAYOUT_LABELS[_folderLayout] || 'グリッド') + (thumbOff ? '（サムネイル非表示）' : '');
  }
  if (!filterBtn) return;
  const active = _folderHasActiveFilters(current);
  const count = [
    String(current.filterText || '').trim() ? 1 : 0,
    ...(Array.isArray(current.filterTypes) ? current.filterTypes : []),
    ...(Array.isArray(current.filterExts) ? current.filterExts : []),
    ...(Array.isArray(current.filterFolders) ? current.filterFolders : []),
    ...(Array.isArray(current.filterTags) ? current.filterTags : []),
    current.filterModifiedPreset && current.filterModifiedPreset !== 'all' ? 1 : 0,
  ].filter(Boolean).length;
  filterBtn.dataset.filterActive = active ? 'true' : 'false';
  filterBtn.style.borderColor = active ? 'var(--accent)' : 'var(--border)';
  filterBtn.style.color = active ? 'var(--accent)' : 'var(--fg2)';
  filterBtn.title = active ? `フィルタ（${count}件の条件を適用中）` : 'フィルタ';
  if (filterCount) {
    filterCount.hidden = !active;
    filterCount.textContent = active ? ` ${count}` : '';
  }
}

const _folderPreviewCache = new Map();
const _folderPreviewInflight = new Map();
// 「中に見本にできる画像が無い」という結果も覚える。以前は捨てていたため、画像の無いフォルダのカードは
// 描き直すたびにそのフォルダ（Cloudでは中の各フォルダの種類判定まで）をDropboxで読み直し、移動を
// 続けるほど通信が積み上がっていた（2026-12-05 利用者の報告）。外部の変更に備えて一定時間で取り直す。
const _folderPreviewNoneAt = new Map();
const FOLDER_PREVIEW_NONE_TTL_MS = 10 * 60 * 1000;
// 取得中に中身の変更が知らされたフォルダ。結果はそのカードに出すが、覚えない。
const _folderPreviewStaleInflight = new Set();
function _folderPreviewRememberNone(cacheKey) {
  _folderPreviewCache.set(cacheKey, null);
  _folderPreviewNoneAt.set(cacheKey, Date.now());
}
function _folderPreviewForget(cacheKey) {
  _folderPreviewCache.delete(cacheKey);
  _folderPreviewNoneAt.delete(cacheKey);
}
function _folderPreviewCached(cacheKey) {
  if (!_folderPreviewCache.has(cacheKey)) return false;
  const noneAt = _folderPreviewNoneAt.get(cacheKey);
  if (noneAt != null && Date.now() - noneAt > FOLDER_PREVIEW_NONE_TTL_MS) {
    _folderPreviewForget(cacheKey);
    return false;
  }
  return true;
}
// 書き込み・移動・外部変更のあった場所に関係するフォルダのカードの見本を捨てる（ノート等のカードも同時に）。
// 見本はフォルダ直下の画像なので、変わった項目の親フォルダと、移動・改名されたフォルダ自身とその中が当たる。
function _folderPreviewInvalidate(paths, renamed) {
  const norm = path => String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  const list = (Array.isArray(paths) ? paths : [paths]).map(norm).filter(Boolean);
  const renamedList = (Array.isArray(renamed) ? renamed : [])
    .flatMap(pair => typeof pair === 'string' ? [pair] : [pair?.from, pair?.to])
    .map(norm)
    .filter(Boolean);
  if (!list.length && !renamedList.length) return;
  window.MeldexFolderDocumentThumbnails?.invalidate?.(list, renamed);
  if (!_folderPreviewCache.size && !_folderPreviewInflight.size) return;
  const same = (a, b) => a === b || (!!a && !!b && (a.endsWith('/' + b) || b.endsWith('/' + a)));
  const parentOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const affected = cacheKey => {
    const folder = norm(cacheKey.split('\n')[0] || '');
    if (list.some(path => same(folder, path) || same(folder, parentOf(path)))) return true;
    return renamedList.some(path => same(folder, path) || same(folder, parentOf(path))
      || folder.startsWith(path + '/') || folder.includes('/' + path + '/'));
  };
  for (const cacheKey of [..._folderPreviewCache.keys()]) if (affected(cacheKey)) _folderPreviewForget(cacheKey);
  for (const cacheKey of _folderPreviewInflight.keys()) if (affected(cacheKey)) _folderPreviewStaleInflight.add(cacheKey);
}
function _folderPreviewClear() {
  for (const cacheKey of _folderPreviewInflight.keys()) _folderPreviewStaleInflight.add(cacheKey);
  _folderPreviewCache.clear();
  _folderPreviewNoneAt.clear();
  window.MeldexFolderDocumentThumbnails?.clear?.();
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window.__gbFolderPreviewWriteListener) {
  window.__gbFolderPreviewWriteListener = true;
  window.addEventListener('meldex:paths-written', event => {
    const detail = event?.detail || {};
    const paths = Array.isArray(detail.paths) ? detail.paths : [];
    const renamed = Array.isArray(detail.renamed) ? detail.renamed : [];
    if (paths.length || renamed.length) _folderPreviewInvalidate(paths, renamed);
  });
}
const _folderPreviewObserved = new Set();
const _folderPreviewObserver = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver(entries => entries.forEach(entry => {
    if (!entry.isIntersecting) return;
    const target = entry.target;
    _folderPreviewObserver.unobserve(target);
    _folderPreviewObserved.delete(target);
    const request = target._folderPreviewRequest;
    if (typeof request === 'function') request();
  }), { rootMargin: '240px' })
  : null;

function _folderObservePreview(thumb) {
  if (_folderPreviewObserver) {
    _folderPreviewObserved.add(thumb);
    _folderPreviewObserver.observe(thumb);
    return;
  }
  setTimeout(() => { if (thumb.isConnected) thumb._folderPreviewRequest(); }, 0);
}

function _folderCreateItemCard(item, idx, context) {
  const { container, filteredItems, preserveSelectedPaths, showThumbForLayout, showDocumentThumb, isListLayout, compactList, showName, showSize, showDate, showType, showDimensions, showRating, showTags } = context;
    const el = document.createElement('div');
    el.className = 'fv-item';
    if (item.type === 'folder' || item.type === 'database') el.classList.add('fv-folder-list-item');
    el._folderItem = item;
    el.dataset.idx = idx;
    el.dataset.itemType = item.type || '';
    el.dataset.itemName = item.name || '';
    if (item.path) el.dataset.path = item.path;
    // 「隠しファイルを表示」で出した隠し項目は薄く表示する（2026-12-07）
    if (item.path && window.MeldexFolderListingPrefs?.isHiddenPath?.(item.path)) el.dataset.hiddenFile = 'true';
    if (typeof _folderPasteMovePending === 'function' && _folderPasteMovePending(item.path)) {
      el.inert = true;
      el.setAttribute('aria-busy', 'true');
      el.style.opacity = '0.62';
    }
    if (typeof isOutlinerCopyPendingPath === 'function' && isOutlinerCopyPendingPath(item.path)) {
      _outlinerSetCopyPendingNode(el, true);
    }
    const fileLocked = item.path && typeof isItemLocked === 'function' && isItemLocked(item.path);
    const itemLocked = !!item.contained_reference || fileLocked;
    el.draggable = !itemLocked;
    if (preserveSelectedPaths.has(item.path) && !el.inert) {
      el.classList.add('selected');
      _folderSelectedItems.push(item);
      _folderSelected = item;
    }
    const isFolderItem = item.type === 'folder' || item.type === 'database';
    const folderCardTile = isFolderItem && !isListLayout;
    if (folderCardTile) el.classList.add('fv-folder-card-tile');

    // チェックボックス（カーソルを重ねた項目と選択中の項目にだけ表示）
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'fv-check';
    chk.dataset.e2eId = `folder-item-select-${item.path || idx}`;
    chk.setAttribute('aria-label', `フォルダ項目を選択: ${item.name || item.path || idx + 1}`);
    // チェック欄上のドラッグは、始点が未選択なら選択、選択済みなら解除する。
    // これにより選択操作だけで「移動できる項目がありません」を出さない。
    chk.draggable = false;
    chk.addEventListener('dragstart', (e) => { e.preventDefault(); e.stopPropagation(); });
    chk.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      chk.setPointerCapture?.(e.pointerId);
      const card = chk.closest?.('.fv-item');
      chk._folderSuppressClickAfterDrag = false;
      _folderCheckboxDragOwner = chk;
      chk._folderCheckboxDrag = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        checked: !chk.checked,
        surface: _folderResolveRenderOverride(),
        grid: _folderGridEl(),
        moved: false,
        card,
        cardDraggable: card ? card.draggable : null,
      };
      // チェック欄からの選択ドラッグ中だけ親カードのHTML D&Dを止める。
      // 通常のカード本体から始める実ファイル移動は、pointerup/cancel後に
      // 元のdraggable値へ戻るため影響しない。
      if (card) card.draggable = false;
    });
    const endCheckboxDrag = (e) => {
      const drag = chk._folderCheckboxDrag;
      if (!drag || drag.pointerId !== e.pointerId) return;
      chk._folderCheckboxDrag = null;
      if (_folderCheckboxDragOwner === chk) _folderCheckboxDragOwner = null;
      if (drag.card) drag.card.draggable = drag.cardDraggable;
      try { chk.releasePointerCapture?.(e.pointerId); } catch {}
      if (drag.moved) {
        chk._folderSuppressClickAfterDrag = true;
        e.preventDefault(); e.stopPropagation();
      }
    };
    chk.addEventListener('pointerup', endCheckboxDrag);
    chk.addEventListener('pointercancel', endCheckboxDrag);
    chk.addEventListener('lostpointercapture', endCheckboxDrag);
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      if (chk._folderSuppressClickAfterDrag) {
        chk._folderSuppressClickAfterDrag = false;
        e.preventDefault();
        return;
      }
      if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.cardCheck(item, el, chk.checked); return; }
      if (chk.checked) {
        el.classList.add('selected');
        if (!_folderSelectedItems.includes(item)) _folderSelectedItems.push(item);
      } else {
        el.classList.remove('selected');
        _folderSelectedItems = _folderSelectedItems.filter(i => i !== item);
      }
      _folderSelected = _folderSelectedItems.length > 0 ? _folderSelectedItems[_folderSelectedItems.length - 1] : null;
      _updateFolderBulkBar();
      _syncFolderCheckboxes();
      if (_folderSelectedItems.length > 1) showStatus(_folderSelectedItems.length + ' 件選択中', false, { progress: false, keepProgress: true });
    });
    el.appendChild(chk);
    // 項目右上のメニューボタンは置かない（2026-12-05 利用者判断。項目のメニューは右クリック・長押しで開く）。

    if (fileLocked) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'fv-lock-badge';
      lockBadge.innerHTML = lucide('lock', 12);
      const lockReason = typeof getItemLockReason === 'function' ? getItemLockReason(item.path) : '';
      lockBadge.title = getItemDropboxProtectionLabel(item.path) || (typeof isSystemLockedItem === 'function' && isSystemLockedItem(item.path)
        ? 'システム保護中です'
        : ('編集ロック中' + (lockReason ? ': ' + lockReason : '')));
      lockBadge.dataset.gbTooltip = lockBadge.title;
      el.appendChild(lockBadge);
    }

    let folderCardThumb = null;
    let folderPreviewImage = null;
    if (showThumbForLayout || (isFolderItem && !isListLayout)) {
      const thumb = document.createElement('div');
      folderCardThumb = thumb;
      thumb.className = 'fv-thumb';
      if (isListLayout) {
        thumb.style.gridColumn = '1';
        thumb.style.gridRow = '1';
      }
      const THUMB_TYPES = new Set(['image','video']);
      const attachFolderPreview = (targetThumb) => {
        if (!item.path || typeof apiFetch !== 'function') return;
        const rawSort = typeof getSortForFolder === 'function'
          ? getSortForFolder(item.path)
          : (typeof _folderReadListSort === 'function' ? _folderReadListSort() : null);
        const sort = {
          key: rawSort?.key || rawSort?.sort || 'name',
          order: rawSort?.order === 'desc' ? 'desc' : 'asc',
        };
        // 日時順はサーバーの先頭1件、名前順とその他はページ畳み込みで
        // 現在のフォルダ順と同じ先頭を求める。全項目は保持しない。
        const apiSort = ['name', 'modified', 'created'].includes(sort.key) ? sort.key : 'name';
        const canPreviewThumb = candidate => !!(candidate && candidate.path
          && (THUMB_TYPES.has(candidate.type) || /\.blend$/i.test(String(candidate.path))));
        const query = (after, at, limit, detail) => '/browse-page?path=' + encodeURIComponent(item.path)
          + '&sort=' + encodeURIComponent(apiSort)
          + '&order=' + encodeURIComponent(sort.order === 'desc' ? 'desc' : 'asc')
          + '&kinds=image,video,other&limit=' + limit + '&at=' + at
          + (after ? '&after=' + encodeURIComponent(after) : '') + '&all_files=true'
          + (detail ? '&detail=true' : '');
        const cacheKey = [item.path, sort.key, sort.order].join('\n');
        const cloudPreview = window.MeldexRuntimeAdapter?.isDropboxMode?.() === true
          && typeof window.MeldexPwaFileUrl?.ensureDisplayUrl === 'function';
        const consumeFirst = (first, remember = true) => {
          if (!first) return;
          // 先に覚える。Cloudは先行表示の後に一覧を描き直すため、取得を始めたカードが
          // 結果の届く前に置き換わる。覚えずに捨てると、新しいカードにも中身が出なかった。
          if (remember) {
            _folderPreviewCache.set(cacheKey, first);
            _folderPreviewNoneAt.delete(cacheKey);
          }
          if (!el.isConnected) return;
          const image = document.createElement('img');
          image.className = 'fv-folder-preview-image';
          image.alt = '';
          // 起動は IntersectionObserver で可視範囲に限定済み。開始後まで
          // lazy を重ねると、実ブラウザで自然幅が確定しないままカード検査が
          // 終わるため、フォルダ先頭画像はここから通常ロードにする。
          image.loading = 'eager';
          image.onload = () => {
            if (!el.isConnected) return;
            el.classList.add('fv-folder-card-with-preview');
            targetThumb.classList.add('fv-folder-thumb-with-preview');
            targetThumb.appendChild(image);
          };
          // Cloud版には /api/thumbnail の応答元が無い。Dropboxの縮小表示を取り、得られた画像だけを置く。
          if (cloudPreview) {
            window.MeldexPwaFileUrl.ensureDisplayUrl(_folderItemThumbnailUrl(first, 256))
              .then(info => { if (info?.url && el.isConnected) image.src = info.url; })
              .catch(() => { _folderPreviewForget(cacheKey); });
            return;
          }
          image.src = _folderItemThumbnailUrl(first, 256);
        };
        const consume = result => {
          if (!result || result.pending || !Array.isArray(result.items)) return;
          consumeFirst(result.items.find(canPreviewThumb));
        };
        if (_folderPreviewCached(cacheKey)) {
          const cached = _folderPreviewCache.get(cacheKey);
          if (cached) consumeFirst(cached, false);
          return;
        }
        const eligible = result => (result?.items || []).filter(canPreviewThumb);
        const manualOrder = sort.key === 'manual' && typeof getManualOrder === 'function'
          ? getManualOrder(item.path) : [];
        const manualRanks = new Map(manualOrder.map((name, index) => [String(name), index]));
        const manualRank = candidate => {
          if (sort.key !== 'manual') return Number.MAX_SAFE_INTEGER;
          const pathKey = String(candidate?.path || '');
          const nameKey = String(candidate?.name || '');
          return manualRanks.has(pathKey)
            ? manualRanks.get(pathKey)
            : (manualRanks.has(nameKey) ? manualRanks.get(nameKey) : Number.MAX_SAFE_INTEGER);
        };
        const better = (candidate, best) => {
          if (!best) return true;
          if (sort.key === 'manual') {
            const candidateRank = manualRank(candidate);
            const bestRank = manualRank(best);
            if (candidateRank !== bestRank) return candidateRank < bestRank;
          }
          return typeof compareItemsForFolderSort === 'function'
            ? compareItemsForFolderSort(candidate, best, sort.key, sort.order) < 0
            : String(candidate.name || '').localeCompare(String(best.name || ''), 'ja') < 0;
        };
        const load = async () => {
          // Cloud版は /browse-page を持たず、毎回「見つからない」で終わっていたため、フォルダのカードに
          // 中身が一度も出なかった（2026-12-01 利用者報告）。Cloudではフォルダの一覧（Dropbox 1回）から、
          // Dropboxで縮小表示を作れる画像だけを候補にして先頭を選ぶ。
          if (cloudPreview) {
            const listed = await apiFetch('/browse?path=' + encodeURIComponent(item.path)
              + '&sort=' + encodeURIComponent(apiSort) + '&order=' + encodeURIComponent(sort.order)
              + '&all_files=true', { silentError: true, background: true });
            if (!listed) { _folderPreviewForget(cacheKey); return; }
            const rows = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : []);
            const images = rows.filter(candidate => candidate && candidate.type === 'image' && candidate.path
              && !candidate.archive_path && !candidate.external_reference
              && /\.(?:jpe?g|png|gif|webp|bmp|tiff?|ppm)$/i.test(String(candidate.path)));
            let best = null;
            if (['modified', 'created'].includes(sort.key)) best = images[0] || null;
            else for (const candidate of images) if (better(candidate, best)) best = candidate;
            if (best) consumeFirst(best);
            else _folderPreviewRememberNone(cacheKey);
            return;
          }
          // name は /browse-page の辞書順と通常一覧の numeric Collator が異なるため、
          // 通常一覧と同じ比較関数で全ページから先頭を確定する。
          if (['modified', 'created'].includes(sort.key)) {
            consume(await apiFetch(query('', 0, 1, false), { silentError: true, background: true }));
            return;
          }
          let after = '';
          let at = 0;
          let best = null;
          let completed = false;
          for (let page = 0; page < 10000; page++) {
            const result = await apiFetch(query(after, at, 200, true), { silentError: true, background: true });
            if (!result || result.pending || !Array.isArray(result.items)) break;
            for (const candidate of eligible(result)) if (better(candidate, best)) best = candidate;
            if (sort.key === 'manual' && best && manualRank(best) === 0) {
              completed = true;
              break;
            }
            if (result.at_end || !result.items.length || result.end <= at) {
              completed = true;
              break;
            }
            at = Number(result.end) || (at + result.items.length);
            after = String(result.next_cursor || '');
            if (!after && result.total != null && at >= Number(result.total)) {
              completed = true;
              break;
            }
          }
          if (completed && best) consumeFirst(best);
          else if (completed) _folderPreviewRememberNone(cacheKey);
          else _folderPreviewForget(cacheKey);
        };
        if (_folderPreviewInflight.has(cacheKey)) {
          // 同じフォルダの取得中に描き直されたカードは、その結果を待って自分にも出す。
          _folderPreviewInflight.get(cacheKey).then(found => {
            if (found) consumeFirst(found, false);
          });
          return;
        }
        _folderPreviewStaleInflight.delete(cacheKey);
        _folderPreviewInflight.set(cacheKey, load().then(() => {
          const found = _folderPreviewCache.get(cacheKey) || null;
          // 取得中に中身の変更が知らされた時は、古いかもしれない結果を覚えない（このカードには出す）。
          if (_folderPreviewStaleInflight.has(cacheKey)) _folderPreviewForget(cacheKey);
          return found;
        }, () => {
          _folderPreviewForget(cacheKey);
          return null;
        }).finally(() => {
          _folderPreviewInflight.delete(cacheKey);
          _folderPreviewStaleInflight.delete(cacheKey);
        }));
      };
      const appendIconThumb = () => {
        const icon = document.createElement('span');
        icon.className = 'fv-icon';
        icon.innerHTML = typeof _outlinerIconMarkup === 'function'
          ? _outlinerIconMarkup(item, compactList ? 18 : 36)
          : fileTypeIcon(item.type);
        thumb.appendChild(icon);
        if (!item.display_icon) window.GBOutlinerThumbnails?.attachFormatIcon?.(icon, item);
        return icon;
      };
      const documents = window.MeldexFolderDocumentThumbnails;
      if (compactList) {
        appendIconThumb();
      } else if (showDocumentThumb && documents?.supports(item)) {
        const icon = appendIconThumb();
        thumb.classList.add('fv-document-thumb');
        if (context.stagedPreviews) el.classList.add('fv-staged-document');
        thumb._folderPreviewRequest = () => documents.request(thumb, item, icon);
      } else if (isFolderItem) {
        appendIconThumb();
        if (folderCardTile && item.type === 'folder' && showThumbForLayout) {
          thumb._folderPreviewRequest = () => attachFolderPreview(thumb);
        }
      } else if (window.GBOutlinerThumbnails?.canLoadThumbnail?.(item) && !item.display_icon) {
        appendIconThumb();
        window.GBOutlinerThumbnails.attachToElement(thumb, item, thumb.firstElementChild, 256);
      } else if (THUMB_TYPES.has(item.type) && !item.display_icon) {
        const img = document.createElement('img');
        const generatedThumbnail = item.type === 'video';
        // M-028 段階2: Cloudの動画も、場所を img に入れず（届かない /api/thumbnail の要求が先に失敗してアイコンへ
        // 置き換わるため）、先頭付近から作ったサムネイルを直接入れる。
        const cloudThumbnail = (item.type === 'image'
          || (generatedThumbnail && window.MeldexRuntimeAdapter?.isBrowserDataMode?.()))
          && window.MeldexRuntimeAdapter?.isDropboxMode?.()
          && window.MeldexPwaFileUrl?.applyToElement
          && !item.archive_path && !item.external_reference;
        folderPreviewImage = img;
        if (!cloudThumbnail) img.src = generatedThumbnail ? _folderItemThumbnailUrl(item) : _folderItemRawUrl(item);
        const loadCloudImage = source => window.MeldexPwaFileUrl.applyToElement(img, source).then(info => {
          if (!info?.url) img.onerror();
        });
        img.loading = 'lazy';
        img.onerror = () => {
          // 動画の本体は img に入れない（全体を取得するうえ表示できない）。アイコンのままにする。
          if (cloudThumbnail && !generatedThumbnail && img.getAttribute('src')?.startsWith('blob:') && !img.dataset.rawFallback) {
            img.dataset.rawFallback = '1';
            loadCloudImage(_folderItemRawUrl(item));
            return;
          }
          if (!cloudThumbnail && !generatedThumbnail && !img.dataset.thumbFallback && !item?.external_reference) {
            img.dataset.thumbFallback = '1';
            img.src = _folderItemThumbnailUrl(item);
            return;
          }
          const sp = document.createElement('span');
          sp.className = 'fv-icon';
          sp.innerHTML = fileTypeIcon(item.type);
          img.replaceWith(sp);
        };
        thumb.appendChild(img);
        if (cloudThumbnail) loadCloudImage(_folderItemThumbnailUrl(item));
        window.MeldexImageLoading?.track?.(img, { host: thumb, errorMode: 'silent' });
      } else {
        appendIconThumb();
      }
      // リンクファイル・添付ファイル（参照）の印（元ファイルの種類・サムネイルはそのまま、印だけ重ねる: M-024）
      const linkMark = window.MeldexLinkMarks?.linkMarkFor?.(item);
      if (linkMark) {
        const badge = window.MeldexLinkMarks.createMarkElement(linkMark, { className: 'fv-link-badge', size: 10 });
        badge.style.cssText = 'position:absolute;top:4px;right:4px;background:rgba(0,0,0,0.6);border-radius:50%;width:18px;height:18px;display:flex;align-items:center;justify-content:center;color:var(--accent);';
        thumb.style.position = 'relative';
        thumb.appendChild(badge);
      }
      el.appendChild(thumb);
      if (thumb._folderPreviewRequest) {
        // 表示範囲は共通の監視で判定する。カードごとのタイマーと強制レイアウトを避ける。
        if (context.stagedPreviews) context.stagedPreviews.push(thumb);
        else _folderObservePreview(thumb);
      }
    }

    let folderMetaHost = null;
    if (isListLayout) {
      const nameCell = _folderAppendListCells(el, item);
      const listMark = nameCell && !showThumbForLayout ? window.MeldexLinkMarks?.linkMarkFor?.(item) : null;
      if (listMark) nameCell.appendChild(window.MeldexLinkMarks.createMarkElement(listMark, { className: 'fv-link-file-mark', size: 11 }));
      if (nameCell && ((item.type === 'image' && (showDimensions || showRating)) || showTags)) {
        folderMetaHost = document.createElement('div');
        folderMetaHost.className = 'fv-list-extra-meta';
        nameCell.appendChild(folderMetaHost);
      }
    } else if (showName) {
      const name = document.createElement('div');
      name.className = 'fv-name';
      const syncIcon = window.GBOutlinerThumbnails?.createDropboxStatusIcon?.(item);
      const nameText = document.createElement('span');
      nameText.className = 'fv-name-text';
      nameText.textContent = item.name;
      if (syncIcon) name.appendChild(syncIcon);
      name.appendChild(nameText);
      if (item.linked && !showThumbForLayout) {
        const linkMark = document.createElement('span');
        linkMark.className = 'fv-link-file-mark';
        linkMark.style.marginLeft = '4px';
        linkMark.innerHTML = lucide('externalLink', 11);
        name.appendChild(linkMark);
      }
      el.appendChild(name);
    }

    if (!isListLayout) {
      const meta = document.createElement('div');
      meta.className = 'fv-meta';
      if (showSize && item.size != null) meta.appendChild(Object.assign(document.createElement('span'), {className: 'fv-meta-item', textContent: formatFileSize(item.size)}));
      if (showDate && item.modified) meta.appendChild(Object.assign(document.createElement('span'), {className: 'fv-meta-item', textContent: item.modified.substring(0, 16).replace('T', ' ')}));
      if (showType) meta.appendChild(Object.assign(document.createElement('span'), {className: 'fv-meta-item', textContent: FILE_TYPE_LABELS[item.type] || item.ext || ''}));
      if (meta.childNodes.length > 0 || (item.type === 'image' && (showDimensions || showRating)) || showTags) {
        folderMetaHost = meta;
        el.appendChild(meta);
      }
    }

    if (folderMetaHost) {
      window.MeldexEmbeddedMetadata?.attachFolderCard?.(folderCardThumb, item, folderPreviewImage, {
        metaHost: folderMetaHost,
        showDimensions,
        showRating,
      });
      if (showTags) window.MeldexEmbeddedMetadata?.attachFolderTags?.(folderMetaHost, item);
    }
    _bindFolderItemTooltip(el, item, () => Array.from(folderMetaHost?.children || [])
      .filter(node => !node.classList.contains('fv-meta-item') || node.matches('.fv-image-dimensions, .fv-image-rating-host'))
      .map(node => node.getAttribute('aria-label') || node.querySelector('[aria-label]')?.getAttribute('aria-label')
        || node.title || node.textContent.trim()));

    // クリック: 選択（Ctrl=トグル追加、Shift=範囲選択）
    // 押し始めの時点で「この項目だけを選んでいた」かを控える。再クリックで選択を外すのはこの時だけ
    // （パネルの切り替えなどで、1回の押下の中で選択処理が続けて走っても、選んだ直後に外さない）
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) { el._fvSoleSelectedAtDown = false; return; }
      const large = globalThis.MeldexFolderLarge;
      el._fvSoleSelectedAtDown = large?.active?.()
        ? !!large.isSoleSelected?.(item.path)
        : (el.classList.contains('selected') && _folderSelectedItems.length === 1 && _folderSelectedItems[0]?.path === item.path);
    }, true);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const soleSelectedAtDown = el._fvSoleSelectedAtDown === true;
      el._fvSoleSelectedAtDown = false;
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.detail < 2
          && e.target.closest('.fv-name') && el.classList.contains('selected')
          && _folderStartRename(item, el)) return;
      // 大きなフォルダの表示では、選択を位置とパスで持つ（まだ取っていないページをまたぐ範囲も選べる）
      if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.cardClick(e, item, el, { soleSelectedAtDown }); return; }
      if (e.ctrlKey || e.metaKey) {
        // Ctrl+クリック: トグル
        el.classList.toggle('selected');
        if (el.classList.contains('selected')) {
          _folderSelectedItems.push(item);
        } else {
          _folderSelectedItems = _folderSelectedItems.filter(i => i !== item);
        }
      } else if (e.shiftKey && _folderSelected) {
        // Shift+クリック: 範囲選択
        const allItems = [...container.querySelectorAll('.fv-item')];
        const anchorPath = _folderSelected?.path || '';
        const startIdx = filteredItems.findIndex(it => it === _folderSelected || (anchorPath && it?.path === anchorPath));
        const endIdx = allItems.indexOf(el);
        if (startIdx >= 0 && endIdx >= 0) {
          const [from, to] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          allItems.forEach((el2, i) => {
            if (i >= from && i <= to) {
              el2.classList.add('selected');
              const it = filteredItems[parseInt(el2.dataset.idx)];
              if (it && !_folderSelectedItems.includes(it)) _folderSelectedItems.push(it);
            }
          });
        }
      } else if (soleSelectedAtDown && e.detail < 2 && el.classList.contains('selected') && _folderSelectedItems.length === 1
          && _folderSelectedItems[0]?.path === item.path) {
        // 1件だけ選んでいる項目をもう一度押すと、選択を外す（2026-12-02 利用者要望）。
        // ダブルクリックの2回目（detail=2）は外さない（開いた項目の選択が消えないように）
        el.classList.remove('selected');
        _folderSelectedItems = [];
        _folderSelected = null;
        _syncFolderCheckboxes();
        _updateFolderBulkBar();
        return;
      } else {
        // 通常クリック: 単一選択
        (_folderGridEl() || document).querySelectorAll('.fv-item.selected').forEach(s => s.classList.remove('selected'));
        el.classList.add('selected');
        _folderSelectedItems = [item];
      }
      _folderSelected = item;
      _syncFolderCheckboxes();
      _updateFolderBulkBar();
      { const _pc = _getFvPanelCfg(); if ((_pc.previewVisible ?? true) || (_pc.detailVisible ?? true)) showFolderPreview(item); }
      // 選択件数表示
      if (_folderSelectedItems.length > 1) {
        showStatus(_folderSelectedItems.length + ' 件選択中', false, { progress: false, keepProgress: true });
      }
    });

    el.ondblclick = (e) => { e.stopPropagation(); openFolderItem(item, { sourceEl: el }); };

    // D&D開始対応（エクスプローラからキャンバス・ノート等へドラッグ）
    el.addEventListener('dragstart', (e) => {
      if (item.path && typeof isItemLocked === 'function' && isItemLocked(item.path)) {
        e.preventDefault();
        showStatus('編集ロック中の項目はドラッグできません', true);
        return;
      }
      e.stopPropagation();
      const largeFolder = globalThis.MeldexFolderLarge?.active?.() ? globalThis.MeldexFolderLarge : null;
      const draggedIsSelected = largeFolder ? largeFolder.isSelectedItem(item)
        : _folderSelectedItems.some(selected => selected?.path === item.path);
      const largeDragItems = largeFolder && draggedIsSelected ? largeFolder.dragItems(item) : null;
      if (largeFolder && draggedIsSelected && !largeDragItems) {
        e.preventDefault();
        showStatus('選択した項目を確認しています。少し待ってからドラッグしてください', true);
        return;
      }
      if (!draggedIsSelected && largeFolder) {
        const sourceSurface = _folderSurfaceOfTarget(el);
        largeFolder.selectOnly(item, el, {
          deferDragEffects: true,
          onSurface: callback => _folderOnSurface(sourceSurface, callback),
        });
      }
      else if (!draggedIsSelected) {
        _folderSelected = item;
        _folderSelectedItems = [item];
        (_folderGridEl() || document).querySelectorAll('.fv-item.selected').forEach(selected => selected.classList.remove('selected'));
        el.classList.add('selected');
        const sourceSurface = _folderSurfaceOfTarget(el);
        MeldexDnD.afterDrag(() => _folderOnSurface(sourceSurface, () => {
          _syncFolderCheckboxes();
          _updateFolderBulkBar();
        }));
      }
      // 大きなフォルダの選択は同じフォルダの直下だけなので、親子の重なりの確認（件数の2乗）は要らない
      const dragItems = (largeDragItems || _folderDragItemsForStart(
        item,
        draggedIsSelected ? _folderSelectedItems : [item]
      ))
        .map(selected => ({
          name: selected.name || '',
          path: selected.path,
          type: selected.type || 'file',
          linked: !!selected.linked,
          file_id: selected.file_id || '',
          provider_id: selected.provider_id || '',
          sourceSurface: 'folder-panel',
        }));
      const primary = dragItems.find(selected => selected.path === item.path) || dragItems[0];
      const payload = { ...primary, items: dragItems, sourceSurface: 'folder-panel' };
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'all';
      e.dataTransfer.setData('text/plain', dragItems.map(selected => selected.name).filter(Boolean).join(', '));
      e.dataTransfer.setData('application/x-meldex-node', JSON.stringify(payload));
      // text/uri-list を併用することで OS シェル側の赤い禁止カーソルを軽減
      try {
        if (item.path && typeof buildSingleTabWindowUrl === 'function') {
          const uri = new URL(
            buildSingleTabWindowUrl({ name: item.name, path: item.path, type: item.type || 'file' }),
            location.origin
          ).toString();
          e.dataTransfer.setData('text/uri-list', uri);
        }
      } catch {}
      window._gbFolderViewDragNonce = typeof MeldexDnD !== 'undefined'
        ? MeldexDnD.beginCrossWindowDrag(e.dataTransfer, payload, 'node') : '';
      window._gbFolderViewDragPayload = payload;
      MeldexDnD.setExternalFileTransfer?.(e, dragItems);
      // ドロップインジケータが隠れないよう、プレビュー画像を低不透明度 + カーソルから離す
      if (!e.defaultPrevented && typeof setLowOpacityDragImage === 'function') setLowOpacityDragImage(e, el, 0.35);
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      if (typeof clearDragIndicators === 'function') clearDragIndicators();
      if (window._gbFolderViewDragNonce && typeof MeldexDnD !== 'undefined') {
        MeldexDnD.finishNodeDrag(window._gbFolderViewDragNonce);
      }
      window._gbFolderViewDragPayload = null;
      window._gbFolderViewDragNonce = '';
    });
    // dragover は一覧が el._folderItem を使って受ける。実際の drop はここで改めて判定する。
    el.addEventListener('dragleave', (e) => {
      // カードの中の画像・名前へ移っただけなら外さない（外して次の dragover で付け直すと書き込みが増える）
      if (e.relatedTarget && el.contains(e.relatedTarget)) return;
      _folderClearCardDropMark(el);
    });
    el.addEventListener('drop', async (e) => {
      const routedNode = typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(e, 'node');
      if (routedNode && MeldexDnD.resolveTargetRoute?.(e)?.kind !== 'topic-placement') return;
      const osDrop = _folderCanAcceptOsDrop(e, item);
      const nodeDrag = routedNode || (typeof MeldexDnD === 'undefined'
        && Array.from(e.dataTransfer?.types || []).includes('application/x-meldex-node'));
      if (!osDrop && !nodeDrag && !window._gbOutlinerDragPayload && !window._gbFolderViewDragPayload) return;
      const manualSort = typeof getSortForFolder === 'function' && getSortForFolder(_folderPath || '').sort === 'manual';
      const manualDrop = !osDrop && manualSort ? _folderManualDropIntent(e, el, item) : null;
      const decision = osDrop || manualDrop ? null : nodeDrag ? _folderDropDecision(e, item) : null;
      if (!osDrop && !manualDrop && !decision) return;
      e.preventDefault();
      e.stopPropagation();
      _folderClearManualDropIndicators();
      if (typeof MeldexDnD !== 'undefined') MeldexDnD.hideDropIndicator();
      if (osDrop) { await _folderImportOsDrop(e, item); return; }
      if (manualDrop) { _folderApplyManualDrop(manualDrop, item); return; }
      if (decision.blocked) { showStatus(decision.reason, true); return; }
      const linkDrop = decision.operation === 'link';
      const surface = _folderResolveRenderOverride();
      const resolved = typeof MeldexDnD !== 'undefined' ? await MeldexDnD.resolveDropData(e, 'node') : null;
      if (routedNode && !resolved) return;
      const completed = await _folderOnSurface(surface, () => linkDrop
        ? _folderCreateLinksFromDrop(e, item, resolved?.payload)
        : _folderMoveItemsFromDrop(e, item, resolved?.payload));
      if (resolved && completed > 0) MeldexDnD.completeDrop(resolved);
      else if (resolved) MeldexDnD.failDrop(resolved);
    });

    // 右クリックメニュー
    el.oncontextmenu = (e) => {
      e.preventDefault();
      showFolderItemContextMenu(e, item);
    };
    if (typeof addLongPressHandler === 'function') {
      addLongPressHandler(el, (e) => {
        e.preventDefault?.();
        showFolderItemContextMenu(e, item, { selectTarget: true });
      });
    }

    if (item.type === 'form-app' && Array.isArray(item.children)) {
      const children = document.createElement('div'); children.className = 'fv-form-sheets';
      children.style.cssText = 'grid-column:1/-1;padding-left:8px;min-width:0;';
      children.setAttribute('aria-label', 'フォーム内のシート');
      for (const sheet of item.children) {
        const open = document.createElement('button'); open.type = 'button'; open.className = 'gb-btn';
        open.style.cssText = 'display:block;max-width:100%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        open.dataset.gbTooltip = sheet.name || sheet.path;
        open.textContent = '↳ ' + (sheet.name || sheet.path); open.setAttribute('aria-label', 'シートを開く: ' + (sheet.name || sheet.path));
        open.addEventListener('click', event => {
          event.stopPropagation();
          openFolderItem({ ...sheet, type: 'database' }, { sourceEl: open });
        });
        open.addEventListener('dblclick', event => event.stopPropagation()); children.appendChild(open);
      }
      el.appendChild(children);
    }
  return el;
}

// 作成した項目だけを追加する。既存カードと選択・スクロール・プレビューを保持する。
function _folderApplyCreatedItems(items, options = {}) {
  if (!options.skipNotify && typeof _folderNotifyFoldersChanged === 'function' && Array.isArray(items) && items.length) {
    _folderNotifyFoldersChanged([...new Set(items.map(item => _folderDirectParentKey(item?.path || '')))]);
  }
  if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.refresh(); return 0; }
  const container = _folderGridEl();
  if (!container || !Array.isArray(_folderItems)) return 0;
  const normalize = typeof options.pathKey === 'function' ? options.pathKey : path => String(path || '').replace(/\\/g, '/').toLowerCase();
  const known = new Set(_folderItems.map(item => normalize(item.path)));
  const added = (items || []).filter(item => item?.path && !known.has(normalize(item.path)));
  if (!added.length) return 0;
  _folderItems.push(...added);
  const ordered = _folderSortVisibleItems(_getFolderFilteredItems()).filter(item => !_folderPendingMovePaths.has(_folderMembershipKey(item.path)));
  // カードの範囲選択が参照する配列そのものは替えない。
  const filteredItems = _folderVisibleItems;
  filteredItems.splice(0, filteredItems.length, ...ordered);
  const existing = new Map(Array.from(container.querySelectorAll('.fv-item'), card => [normalize(card.dataset.path), card]));
  const dcfg = getFolderDisplayConfig();
  const isListLayout = _folderIsListLayout();
  const context = { container, filteredItems, preserveSelectedPaths: new Set(), isListLayout,
    compactList: _folderLayout === 'list-small',
    showDocumentThumb: dcfg.showThumb !== false,
    showThumbForLayout: isListLayout || dcfg.showThumb !== false,
    showName: dcfg.showName !== false, showSize: dcfg.showSize !== false, showDate: dcfg.showDate !== false,
    showType: dcfg.showType !== false, showDimensions: dcfg.showDimensions !== false,
    showRating: dcfg.showRating !== false, showTags: dcfg.showTags !== false };
  const scroll = [container.scrollLeft, container.scrollTop];
  if (filteredItems.length) container.querySelectorAll('.fv-empty-state').forEach(node => node.remove());
  // Existing cards stay in their current order. Find each insertion point in
  // one reverse pass rather than searching the remaining rows for every copy.
  const insertionPoints = new Array(filteredItems.length);
  let nextExisting = null;
  for (let index = filteredItems.length - 1; index >= 0; index -= 1) {
    insertionPoints[index] = nextExisting;
    nextExisting = existing.get(normalize(filteredItems[index].path)) || nextExisting;
  }
  filteredItems.forEach((item, index) => {
    const key = normalize(item.path);
    const card = existing.get(key);
    if (card) {
      if (card.dataset.idx !== String(index)) card.dataset.idx = index;
      return;
    }
    const created = _folderCreateItemCard(item, index, context);
    container.insertBefore(created, insertionPoints[index]);
    if (_folderIsColumnLayout()) _waterfallResizeOb?.observe(created);
    existing.set(key, created);
  });
  // 先頭位置は追加後も0のまま。不要な書戻しでカード追加直後の配置計算を強制しない。
  if (scroll[0] !== 0) container.scrollLeft = scroll[0];
  if (scroll[1] !== 0) container.scrollTop = scroll[1];
  _folderUpdateStatusCounts(_folderItems);
  const count = folderToolbarElement('folder-item-count');
  if (count) count.textContent = filteredItems.length + (_folderItems.length !== filteredItems.length ? ' / ' + _folderItems.length : '') + ' 項目';
  if (typeof registerFileTypes === 'function') registerFileTypes(added);
  _syncFolderCheckboxes(); _updateFolderBulkBar();
  if (_folderIsColumnLayout()) _scheduleWaterfallLayout();
  return added.length;
}

// 一覧の取得を始めた後に確定した名前の変更・移動を、届いた一覧へ当てはめる（出て行った項目は除く）。
function _folderApplyPathChangesSince(items, since) {
  if (!Array.isArray(items) || typeof resolveCurrentAppPath !== 'function') return items;
  const base = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '';
  const stem = value => value.replace(/\.[^./]+$/, '');
  const lower = value => String(value || '').replace(/\\/g, '/').toLowerCase();
  const remapped = new Map();
  const kept = [];
  let changed = false;
  for (const item of items) {
    const current = item?.path ? resolveCurrentAppPath(item.path, { since }) : '';
    if (!current || current === item.path) { kept.push(item); continue; }
    changed = true;
    if (!_folderIsDirectChildOfCurrent(current)) continue;
    const oldBase = base(item.path), newBase = base(current);
    const name = item.name === oldBase ? newBase : item.name === stem(oldBase) ? stem(newBase) : item.name;
    remapped.set(lower(current), { ...item, path: current, name });
  }
  if (!changed) return items;
  const keptPaths = new Set(kept.map(item => lower(item?.path)));
  const out = [...kept, ...[...remapped].filter(([key]) => !keptPaths.has(key)).map(([, item]) => item)];
  if (items._folderBrowseIncomplete) out._folderBrowseIncomplete = items._folderBrowseIncomplete;
  return out;
}

// ドラッグ中は一覧を描き直さない。描き直すと行の並びが変わり、マウスの下に別の項目が来て、
// 狙ったフォルダではなく隣のシートの中へ落ちてしまう（2026-11-24 利用者の報告: 4件が別のシートの中へ移動した）。
// ドラッグが終わった直後に、最後に頼まれた描き直しを1回だけ行う。
let _folderDragInProgress = false;
let _folderDragGeneration = 0;
let _folderDeferredRenderOpts = null;
function _folderFlushDeferredRender() {
  _folderDragInProgress = false;
  const pending = _folderDeferredRenderOpts;
  _folderDeferredRenderOpts = null;
  // 描き直しは、頼まれた面（メイン／サブパネル）ごとに1回ずつ行う
  const deferred = Array.isArray(pending) ? pending : (pending ? [{ opts: pending.opts, surface: null }] : []);
  deferred.forEach(entry => (typeof _folderOnSurface === 'function'
    ? _folderOnSurface(entry.surface, () => renderFolderGrid(entry.opts))
    : renderFolderGrid(entry.opts)));
}
if (typeof document !== 'undefined' && !window.__gbFolderDragRenderGuard) {
  window.__gbFolderDragRenderGuard = true;
  document.addEventListener('dragstart', () => {
    _folderDragGeneration += 1;
    _folderDragInProgress = true;
  }, true);
  // ドロップでは、受け取る処理がドロップ先のカードを調べ終わってから描き直す（ドロップの最中にカードを
  // 入れ替えると、受け取る処理がドロップ先を見失って何も起きない）。終わりの知らせは2つとも来ることがある。
  const flushSoon = () => {
    if (!_folderDragInProgress && !_folderDeferredRenderOpts) return;
    const generation = _folderDragGeneration;
    setTimeout(() => {
      // 前のドラッグの後始末で、すでに始まっている次のドラッグの一覧を描き直さない。
      if (generation === _folderDragGeneration) _folderFlushDeferredRender();
    }, 0);
  };
  document.addEventListener('drop', flushSoon, true);
  document.addEventListener('dragend', flushSoon, true);
  // ドラッグの終わりの知らせが来なかった時の保険（ドラッグ中はマウスの移動の知らせが来ない）
  ['pointermove', 'pointerdown', 'keydown'].forEach(type => document.addEventListener(type, () => {
    if (_folderDragInProgress) _folderFlushDeferredRender();
  }, true));
}

// 表示形式ごとの描画先のclass。「リスト・小」はリストの仕組みをそのまま使い、行の寸法だけフォルダツリーと同じにする
// （list-small-layout が付いている時だけ gb-tools.part01.part01.css の寸法の上書きが効く）。
const FOLDER_LAYOUT_CLASSES = { grid: 'grid-layout', list: 'list-layout', 'list-small': 'list-layout list-small-layout',
  waterfall: 'waterfall-layout', hflow: 'hflow-layout', vflow: 'waterfall-layout vflow-layout' };
const FOLDER_LAYOUT_LABELS = { grid: 'グリッド', waterfall: 'ウォーターフォール', hflow: '高さ揃え', vflow: '幅揃え', list: 'リスト', 'list-small': 'リスト・小' };
const FOLDER_LAYOUT_ICONS = { grid: 'layoutGrid', waterfall: 'layoutDashboard', hflow: 'layoutMatchHeight', vflow: 'layoutMatchWidth', list: 'list', 'list-small': 'listCompact' };
// 段（列）に積む表示形式。ウォーターフォールは一番低い段へ順に、幅揃えは先頭の段から上から下へ順に積む。
// 幅揃え（vflow）はウォーターフォールと同じ仕組み（位置の計算・寸法の監視）を使い、積む順だけを変える。
function _folderIsColumnLayout(mode) {
  const value = mode === undefined ? _folderLayout : mode;
  return value === 'waterfall' || value === 'vflow';
}
// リストの行の形で描く表示形式（リスト・リスト・小）
function _folderIsListLayout(mode) {
  const value = mode === undefined ? _folderLayout : mode;
  return value === 'list' || value === 'list-small';
}

// 並べ替えの設定だけが変わった時、表示中のカードを作り直さずに並べ替える（M-025: フォルダツリーの並べ替えで
// メイン・サブパネルのフォルダパネルまで一覧を作り直していた）。項目の顔ぶれが違う・まだ描き終えていない時だけ描き直す。
function _folderResortInPlace() {
  if (globalThis.MeldexFolderLarge?.active?.()) return globalThis.MeldexFolderLarge.render();
  const container = _folderGridEl();
  if (!container || !_folderPath) return null;
  const keepSelected = (_folderSelectedItems || []).map(item => item?.path).filter(Boolean);
  const cards = Array.from(container.querySelectorAll(':scope > .fv-item[data-path]'));
  const filtered = _folderSortVisibleItems(_getFolderFilteredItems())
    .filter(item => !_folderPendingMovePaths.has(_folderMembershipKey(item.path)));
  const byPath = new Map(cards.map(card => [card.dataset.path, card]));
  if (container._folderRenderedPath !== _folderPath || cards.length !== filtered.length
      || filtered.some(item => !byPath.has(item.path))) {
    return renderFolderGrid({ preserveSelectedPaths: keepSelected });
  }
  const unchanged = filtered.every((item, index) => cards[index].dataset.path === item.path);
  if (!unchanged) {
    const after = cards[cards.length - 1].nextSibling;
    const frag = document.createDocumentFragment();
    filtered.forEach((item, index) => {
      const card = byPath.get(item.path);
      card.dataset.idx = String(index);
      frag.appendChild(card);
    });
    container.insertBefore(frag, after);
  }
  _folderVisibleItems = filtered;
  // リストの見出しは並べ替えの印を持つので、見出しだけ作り直す
  const header = container.querySelector(':scope > .fv-list-header');
  if (header && typeof _folderRenderListHeader === 'function') {
    _folderRenderListHeader(container);
    const fresh = Array.from(container.querySelectorAll(':scope > .fv-list-header')).find(node => node !== header);
    if (fresh) { container.insertBefore(fresh, header); header.remove(); }
  }
  if (!unchanged && _folderIsColumnLayout()) _scheduleWaterfallLayout();
  else if (!unchanged) container._folderFlowParkWatch?.();
  return null;
}

// 開いているすべての面（メイン・サブパネル等）で、並べ替えだけをやり直す
async function _folderResortAllSurfaces() {
  const jobs = [];
  _folderForEachSurface(() => { if (_folderPath) jobs.push(Promise.resolve(_folderResortInPlace())); });
  await Promise.allSettled(jobs);
}

function _folderObserveGridRows(container) {
  const allCards = Array.from(container.querySelectorAll(':scope > .fv-item[data-path]'));
  if (!allCards.length) return;
  let cards = allCards;
  if (allCards.length > 140) {
    const picked = new Set(allCards.slice(0, 80));
    const byTextLen = allCards
      .slice(80)
      .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0));
    for (let i = 0; i < Math.min(48, byTextLen.length); i++) picked.add(byTextLen[i]);
    cards = Array.from(picked);
  }
  const rowHeightProperty = '--fv-grid-row-height';
  // 項目が多い時は、見えている範囲の外のカードの描画を省く（指定はスタイル側。位置は変わらない）。
  container.classList.toggle('fv-many-items', allCards.length > FOLDER_PARK_MIN_ITEMS);
  const dirtyCards = new Set(cards);
  const heights = new Map();
  let frame = null;
  let previousWidth = -1;
  let previousHeight = 0;
  const isContentChild = (child) => {
    const cls = child.classList;
    return cls && (cls.contains('fv-thumb') || cls.contains('fv-name') || cls.contains('fv-meta'));
  };
  const update = () => {
    frame = null;
    const width = container.clientWidth;
    if (!container.isConnected || !width || !container.classList.contains('grid-layout')) return;
    if (width !== previousWidth) {
      cards.forEach(card => dirtyCards.add(card));
      previousWidth = width;
    }
    if (!dirtyCards.size) return;
    let sharedInset = null;
    const marginByClass = { 'fv-thumb': null, 'fv-name': null, 'fv-meta': null };
    // 描画を省いている画面外のカードは、測る間だけまとめて描く。1枚ずつ測ると、そのたびに一覧全体の配置をやり直す
    // （2,000項目で1回約1秒）。印は測り終えたら外す。
    const measuring = container.classList.contains('fv-many-items') ? Array.from(dirtyCards).filter(card => card.isConnected) : [];
    for (const card of measuring) card.classList.add('fv-measuring');
    // Only measure the content. The uniform track may already make the card itself taller.
    for (const card of dirtyCards) {
      if (!card.isConnected || !card.getClientRects().length) {
        heights.delete(card);
        continue;
      }
      const bounds = card.getBoundingClientRect();
      const scale = card.offsetWidth ? bounds.width / card.offsetWidth : 1;
      if (sharedInset === null) {
        const style = getComputedStyle(card);
        sharedInset = (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.borderBottomWidth) || 0);
      }
      let contentBottom = bounds.top;
      for (const child of card.children) {
        const cls = child.classList;
        const kind = cls.contains('fv-thumb') ? 'fv-thumb' : cls.contains('fv-name') ? 'fv-name' : cls.contains('fv-meta') ? 'fv-meta' : '';
        if (!kind) continue;
        const rect = child.getBoundingClientRect();
        if (rect.height) {
          if (marginByClass[kind] === null) {
            marginByClass[kind] = parseFloat(getComputedStyle(child).marginBottom) || 0;
          }
          contentBottom = Math.max(contentBottom, rect.bottom + marginByClass[kind] * scale);
        }
      }
      heights.set(card, (contentBottom - bounds.top) / (scale || 1) + (sharedInset || 0));
    }
    for (const card of measuring) card.classList.remove('fv-measuring');
    dirtyCards.clear();
    let maxHeight = 0;
    for (const height of heights.values()) maxHeight = Math.max(maxHeight, height);
    const rowHeight = Math.ceil(maxHeight);
    if (rowHeight === previousHeight) return;
    previousHeight = rowHeight;
    if (rowHeight) container.style.setProperty(rowHeightProperty, rowHeight + 'px');
    else container.style.removeProperty(rowHeightProperty);
  };
  const schedule = () => { if (frame === null) frame = requestAnimationFrame(update); };
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target !== container && target.parentElement?.parentElement === container) dirtyCards.add(target.parentElement);
    }
    schedule();
  });
  observer.observe(container);
  cards.forEach(card => {
    for (const child of card.children) if (isContentChild(child)) observer.observe(child);
  });
  container._folderGridRowsCleanup = () => {
    observer.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    container.style.removeProperty(rowHeightProperty);
    container.classList.remove('fv-many-items');
  };
  schedule();
}

// 今の位置と、そこまでを覆うカードの番号（位置を保つ描き直しと、戻った時の復元で使う）
function _folderScrollPosition(container) {
  const top = container?.scrollTop || 0;
  if (!(top > 0)) return null;
  // 下端の余白ぶんを含めて覆う（足りないと位置が手前で止まる）
  const limit = top + container.clientHeight * 1.5;
  let cover = 0;
  for (const card of container.children) {
    if (!card.classList.contains('fv-item')) continue;
    const cardTop = card._folderParked && Number.isFinite(card._folderWfTop) ? card._folderWfTop : card.offsetTop;
    if (cardTop >= limit) continue;
    const index = Number(card.dataset.idx);
    if (index > cover) cover = index;
  }
  return { top, cover };
}

function renderFolderGrid(opts) {
  if (_folderDragInProgress) {
    const deferSurface = _folderResolveRenderOverride() || null;
    _folderDeferredRenderOpts = (Array.isArray(_folderDeferredRenderOpts) ? _folderDeferredRenderOpts : []).filter(entry => entry.surface !== deferSurface);
    _folderDeferredRenderOpts.push({ opts, surface: deferSurface });
    return;
  }
  if (globalThis.MeldexFolderLarge?.active?.()) return globalThis.MeldexFolderLarge.render(opts);
  // 従来の描き方で描く時は、前に開いていた大きなフォルダの表示の後始末をする
  globalThis.MeldexFolderLarge?.deactivate?.();
  const renderOpts = opts || {};
  const selectedBeforeRender = _folderSelected;
  const preserveSelectedPaths = new Set((renderOpts.preserveSelectedPaths
    ?? (_folderSelectedItems || []).map(item => item?.path)).filter(Boolean));
  const resetScrollTop = !!renderOpts.resetScrollTop;
  const container = _folderGridEl();
  if (!container) return;
  // 描画の続き（分割して置くカード・タグの読み込み後）は、この面をつなぎ直してから進める
  const renderSurface = _folderResolveRenderOverride() || null;
  const renderedFolderPath = _folderPath;
  const renderStillCurrent = () => _folderEnterSurface(renderSurface) && renderSeq === _folderRenderSeq;
  // 先頭の画面だけ先に描く開き方（_folderOpenHead）: headPreview = 先頭を描く、headExtend = 残りを足す。
  const headPreview = renderOpts.headPreview || null;
  let headExtend = renderOpts.headExtend || null;
  const headShown = container._folderHead || null;
  if (headShown && !headPreview && headShown !== headExtend) {
    // 残りを待つ間の別の描き直し（絞り込み・並べ替え・表示形式の変更など）は、欠けた一覧で行わない。
    // 先に描いた分をやめて「読み込み中...」に戻し、全項目が届いてから通常どおり描く。
    headShown.cancelled = true;
    container._folderHead = null;
    if (_folderBrowseIncomplete?.head === headShown) {
      ++_folderRenderSeq;
      container.innerHTML = '';
      const waiting = document.createElement('div');
      waiting.className = 'fv-loading-state';
      waiting.style.cssText = 'padding:24px;color:var(--fg2);';
      waiting.setAttribute('role', 'status');
      waiting.textContent = '読み込み中...';
      container.appendChild(waiting);
      return Promise.resolve(false);
    }
  }
  let extendList = null;
  if (headExtend) {
    // 先に描いたカードが、全項目での並びの先頭と同じ時だけ、そのまま残して続きを足す。違えば通常どおり描き直す。
    const shown = headExtend.visible;
    if (!headExtend.cancelled && headShown === headExtend && Array.isArray(shown)
        && container.querySelectorAll(':scope > .fv-item').length === shown.length) {
      extendList = _folderSortVisibleItems(_getFolderFilteredItems())
        .filter(item => !_folderPendingMovePaths.has(_folderMembershipKey(item.path)));
      if (extendList.length < shown.length || shown.some((item, index) => extendList[index] !== item)) extendList = null;
    }
    if (!extendList) { headExtend.replaced = true; headExtend = null; }
    container._folderHead = null;
  }
  if (!headPreview) _folderUpdateStatusCounts(_folderItems);
  const renderSeq = ++_folderRenderSeq;
  container._folderRenderedPath = null;
  if (!headExtend) {
    window.GBOutlinerThumbnails?.detachWithin?.(container);
    for (const thumb of _folderPreviewObserved) {
      if (thumb.isConnected && !container.contains(thumb)) continue;
      _folderPreviewObserver.unobserve(thumb);
      _folderPreviewObserved.delete(thumb);
    }
  }
  // 位置を保つ描き直しは、見えていた所までのカードを最初のひとまとまりで置き、同じ描画の中で位置を戻す。
  let keepScroll = resetScrollTop || headExtend ? null : (renderOpts.restoreScroll || _folderScrollPosition(container));
  // ウォーターフォール・幅揃えで位置を保つ描き直しでは、読み込み済みの画像サムネイル枠の高さを新しい画像の到着まで保ち、
  // 再読込の一瞬の高さ変化による位置ずれを防ぐ。
  let keptThumbHeights = null;
  if (keepScroll && !headExtend && _folderIsColumnLayout() && container.classList.contains('waterfall-layout')) {
    keptThumbHeights = new Map();
    for (const card of container.children) {
      if (!card.classList.contains('fv-item')) continue;
      let th = 0;
      if (card._folderParked) {
        th = card._folderLoadedThumbH || 0;
      } else {
        const thumb = card.querySelector(':scope > .fv-thumb');
        const img = thumb?.querySelector('img[data-content-thumbnail], img:not(.fv-format-icon-img):not(.fv-folder-preview-image):not(.fv-document-shot)');
        if (img && img.complete && img.naturalWidth > 0) th = thumb.getBoundingClientRect().height;
      }
      if (th > 0) {
        if (card.dataset.path) keptThumbHeights.set(card.dataset.path, th);
        const fid = card._folderItem?.file_id;
        if (fid) keptThumbHeights.set('id:' + fid, th);
      }
    }
    if (!keptThumbHeights.size) keptThumbHeights = null;
  }
  if (!headExtend) container.innerHTML = '';
  // グリッドの片付け（画面外の描画を省く指定を外す）は、古いカードを消した後に行う。
  // 先に外すと、消す直前の2,000枚をすべて描く配置計算が1回走る（約0.4秒）。
  // 位置を保つ描き直しでは、グリッドの行の高さ（そろえた高さ）を引き継ぐ。片付けで外したままだと、最初のカードが
  // 仮の高さの行で並び、その座標で位置を戻した後に行の高さが決まって、見えている位置が数pxずれる（2026-12-25）。
  const keptGridRowHeight = keepScroll && container.classList.contains('grid-layout')
    ? container.style.getPropertyValue('--fv-grid-row-height') : '';
  container._folderGridRowsCleanup?.();
  container._folderGridRowsCleanup = null;
  if (resetScrollTop && !headExtend) container.scrollTop = 0;
  const layoutClass = FOLDER_LAYOUT_CLASSES[_folderLayout] || 'grid-layout';
  if (keptGridRowHeight && layoutClass === 'grid-layout') container.style.setProperty('--fv-grid-row-height', keptGridRowHeight);
  // レイアウトモードclassをまるごと差し替える（containerが#folder-gridの場合は
  // 元々classを持たないため問題ない）。独立した描画先（サブパネル等）は自身の
  // 識別class（gb-subpanel-folder-root。gb-subpanel.cssの対応スタイルが参照する）
  // を残す必要があるため、置き換えではなく保持したうえでレイアウトmode classを付ける。
  container.className = _folderResolveRenderOverride()
    ? ('gb-subpanel-folder-root ' + layoutClass)
    : layoutClass;
  _installFolderGridInteractions(container);
  applyFolderZoom();

  if (!headExtend) {
    _folderSelectedItems = [];
    _folderSelected = null;
  }
  _updateFolderBulkBar();
  // パネルレイアウトを適用
  applyFvPanelLayout();
  // ウォーターフォール以外: 高さリセット
  if (!_folderIsColumnLayout()) {
    _disconnectWaterfallResizeObserver();
    container.style.height = '';
    const oldSpacer = container.querySelector('.wf-spacer');
    if (oldSpacer) oldSpacer.remove();
  }

  const dcfg = getFolderDisplayConfig();
  const showThumb = dcfg.showThumb !== false;
  const showName = dcfg.showName !== false;
  const showSize = dcfg.showSize !== false;
  const showDate = dcfg.showDate !== false;
  const showType = dcfg.showType !== false;
  const showDimensions = dcfg.showDimensions !== false;
  const showRating = dcfg.showRating !== false;
  const showTags = dcfg.showTags !== false;
  if (_folderHasActiveFolderFilter(dcfg)) _folderEnsureMemberships(_folderItems, { rerender: true });
  const activeTagFilter = _folderHasActiveTagFilter(dcfg);
  const tagLoadPromise = (showTags || activeTagFilter)
    ? _folderEnsureTags(_folderItems, { rerender: activeTagFilter })
    : null;
  let filteredItems = extendList || _folderSortVisibleItems(_getFolderFilteredItems())
    .filter(item => !_folderPendingMovePaths.has(_folderMembershipKey(item.path)));
  const renameItem = renderOpts.renamePath && _folderItems.find(item => item.path === renderOpts.renamePath);
  if (renameItem && !filteredItems.includes(renameItem)) filteredItems.unshift(renameItem);
  const headCount = headExtend ? headExtend.visible.length : 0;
  if (headExtend) {
    // 先に描いたカードは、最初の一覧（配列）を見ている。同じ配列へ続きを足して、範囲選択などが全項目を扱えるようにする。
    for (let index = headCount; index < filteredItems.length; index += 1) headExtend.visible.push(filteredItems[index]);
    filteredItems = headExtend.visible;
  }
  if (headPreview) headPreview.visible = filteredItems;
  _folderVisibleItems = filteredItems;
  if (selectedBeforeRender?.path && !filteredItems.some(item =>
    item.path === selectedBeforeRender.path || preserveSelectedPaths.has(item.path))) {
    _clearRemovedFolderItemPreview(selectedBeforeRender);
  }
  _updateFolderDisplayFilterButton(dcfg);
  const folderCountEl = folderToolbarElement('folder-item-count');
  if (folderCountEl) folderCountEl.textContent = headPreview ? headPreview.total + ' 項目'
    : filteredItems.length + (_folderItems.length !== filteredItems.length ? ' / ' + _folderItems.length : '') + ' 項目';
  const isListLayout = _folderIsListLayout();
  // リスト・小はサムネイルを出さずアイコンだけ（フォルダツリーと同じ大きさ）
  const compactList = _folderLayout === 'list-small';
  const showThumbForLayout = isListLayout || showThumb;
  _folderConfigureListLayout(container, isListLayout);
  if (isListLayout && !headExtend) _folderRenderListHeader(container);

  // 先頭だけ先に描く時の「残りを読み込み中」は、カードの位置を動かさないよう一覧の末尾（高さの確保）に出す
  if (_folderBrowseIncomplete && !headPreview) {
    const warning = document.createElement('div');
    warning.className = 'fv-browse-warning';
    warning.setAttribute('role', 'status');
    warning.style.cssText = 'grid-column:1 / -1;width:100%;box-sizing:border-box;flex:none;padding:8px 12px;color:var(--fg2);';
    if (_folderIsColumnLayout()) {
      warning.style.position = 'absolute';
      warning.style.top = '0';
      warning.style.left = '0';
    }
    warning.textContent = _folderBrowseIncomplete.truncated
      ? 'サブフォルダーの表示上限に達しました。一部は未確認です。'
      : _folderBrowseIncomplete.loading
        ? '残りの項目を読み込み中…'
        : '一部のサブフォルダーを読み込めませんでした。';
    if (!_folderBrowseIncomplete.loading) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'gb-btn gb-btn-sm';
      retry.dataset.e2eId = 'folder-browse-retry';
      retry.textContent = '再読み込み';
      const retryPath = _folderPath;
      retry.addEventListener('click', () => {
        if (_folderPath !== retryPath) return;
        openFolder(retryPath.split(/[\\/]/).pop(), retryPath, {
          silent: true, skipNavPush: true, skipSaveLastView: true,
          selectedPaths: _folderSelectedItems.map(item => item.path),
          containerEl: _folderResolveRenderOverride(),
        });
      });
      warning.appendChild(retry);
    }
    container.appendChild(warning);
  }

  if (filteredItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fv-empty-state';
    const searchTags = window.MeldexUnifiedSearch?.readTagCondition?.().tagIds || [];
    const filteredOut = _folderItems.length > 0 && (_folderHasActiveFilters(dcfg) || searchTags.length > 0);
    empty.textContent = filteredOut ? `${_folderItems.length}項目が絞り込みで非表示です`
      : _folderBrowseIncomplete ? '読み込めた項目はありません' : 'このフォルダは空です';
    if (filteredOut) {
      empty.style.flexDirection = 'column';
      empty.style.gap = '12px';
      const summary = document.createElement('div');
      const conditions = [];
      if (String(dcfg.filterText || '').trim()) conditions.push('名前・パス');
      const types = _folderFilterArray(dcfg.filterTypes);
      if (types.length) conditions.push('種類: ' + types.map(_folderItemTypeLabel).join('、'));
      if (_folderFilterArray(dcfg.filterExts).length) conditions.push('拡張子');
      if (_folderHasActiveFolderFilter(dcfg)) conditions.push('所属フォルダ');
      if (_folderHasActiveTagFilter(dcfg) || searchTags.length) conditions.push('タグ');
      if (dcfg.filterModifiedPreset && dcfg.filterModifiedPreset !== 'all') conditions.push('更新日時');
      summary.textContent = '適用中の条件: ' + conditions.join(' / ');
      empty.appendChild(summary);
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'gb-btn gb-btn-sm';
      reset.dataset.e2eId = 'folder-empty-clear-filters';
      reset.textContent = '絞り込みを解除';
      reset.addEventListener('click', () => {
        _clearFolderFilters();
        if (searchTags.length) window.MeldexUnifiedSearch?.writeTagCondition?.({ tagIds: [] });
        renderFolderGrid({ resetScrollTop: true });
      });
      empty.appendChild(reset);
    }
    container.appendChild(empty);
    container._folderRenderedPath = renderedFolderPath;
    return;
  }

  let nextRenderIndex = headCount;
  const headReserve = headExtend ? container.querySelector(':scope > .fv-head-reserve') : null;
  // 先頭のカードをすぐ表示し、残りは画面から外した場所で組み立てて最後に一度だけ置く。
  // 各80件を画面へ置くたびに周辺の寸法計算と描画が走り、三千件で数秒かかっていた。
  // 数百件は末尾の一括挿入でも長いフレームになる。少数ずつ表示し、
  // 一覧全体の再配置が支配的になる大きなフォルダだけ画面外でまとめる。
  // 幅揃えは全体の高さから列を決めるため、従来の一括配置を使う。
  const stageTail = filteredItems.length > FOLDER_PANEL_RENDER_CHUNK_SIZE
    && (_folderLayout === 'vflow' || filteredItems.length > FOLDER_PANEL_RENDER_CHUNK_SIZE * 4);
  const stagedCards = stageTail ? document.createDocumentFragment() : null;
  const stagedPreviews = stagedCards ? [] : null;
  let resolveRender;
  const rendered = new Promise(resolve => { resolveRender = resolve; });
  const finishFolderGridRender = () => {
    if (!renderStillCurrent()) { resolveRender(false); return; }
    container._folderRenderedPath = renderedFolderPath;
    if (headPreview) container._folderHead = headPreview;
    const hadHeadReserve = !!headReserve?.isConnected;
    headReserve?.remove();
    _syncFolderCheckboxes();
    _updateFolderBulkBar();
    if (preserveSelectedPaths.size > 0 && _folderSelected) {
      const panelCfg = _getFvPanelCfg();
      if ((panelCfg.previewVisible ?? true) || (panelCfg.detailVisible ?? true)) showFolderPreview(_folderSelected, { restoreOnly: true });
    }

    // 後から挿入される画像も含め、カード全体の寸法を監視する。
    if (_folderIsColumnLayout()) {
      if (hadHeadReserve) applyWaterfallLayout();
      _scheduleWaterfallLayout();
      _ensureWaterfallResizeObserver();
    } else if (_folderLayout === 'grid') _folderObserveGridRows(container);
    _folderParkFlowCards(container);
    if (renameItem && _folderStartRename(renameItem)) {
      container.querySelector('.fv-item input:focus')?.scrollIntoView?.({ block: 'nearest' });
    }
    tagLoadPromise?.then(() => {
      if (!renderStillCurrent()) return;
      window.MeldexEmbeddedMetadata?.refreshFolderTags?.(container);
      if (_folderIsColumnLayout()) _scheduleWaterfallLayout();
    });
    resolveRender(true);
  };
  const renderFolderGridChunk = () => {
    if (!renderStillCurrent()) { resolveRender(false); return; }
    if (_folderDragInProgress) {
      // 開始前から予約済みだった描画も、ドロップ先が確定してから続ける。
      MeldexDnD.afterDrag(() => _folderScheduleRenderFrame(renderFolderGridChunk));
      return;
    }
    const fragment = document.createDocumentFragment();
    const firstChunk = nextRenderIndex === 0;
    const batch = _folderPanelRenderChunkSize(filteredItems.length);
    const endIndex = headPreview ? Math.min(filteredItems.length, firstChunk ? 32 : filteredItems.length)
      : Math.min(filteredItems.length, Math.max(firstChunk && keepScroll ? keepScroll.cover + 1 : 0,
        nextRenderIndex + (!stagedCards && filteredItems.length > batch ? 24 : batch)));
    for (; nextRenderIndex < endIndex; nextRenderIndex++) {
      const item = filteredItems[nextRenderIndex];
      const idx = nextRenderIndex;
      const el = _folderCreateItemCard(item, idx, {
        stagedPreviews: firstChunk ? null : stagedPreviews,
        container, filteredItems, preserveSelectedPaths, showThumbForLayout, showDocumentThumb: showThumb,
        isListLayout, compactList, showName, showSize, showDate, showType, showDimensions, showRating, showTags,
      });
      if (keptThumbHeights) {
        const keptH = keptThumbHeights.get(item.path) || (item.file_id ? keptThumbHeights.get('id:' + item.file_id) : 0);
        const thumb = keptH > 0 ? el.querySelector(':scope > .fv-thumb') : null;
        if (thumb) {
          thumb.dataset.keptThumbH = '1';
          thumb.style.height = keptH + 'px';
          thumb.style.overflow = 'hidden';
          const clearKeptThumb = (ev) => {
            if (ev?.target?.tagName === 'IMG' && !ev.target.classList.contains('fv-format-icon-img')) {
              delete thumb.dataset.keptThumbH;
              thumb.style.removeProperty('height');
              thumb.style.removeProperty('overflow');
              thumb.removeEventListener('load', clearKeptThumb, true);
              thumb.removeEventListener('error', clearKeptThumb, true);
            }
          };
          thumb.addEventListener('load', clearKeptThumb, true);
          thumb.addEventListener('error', clearKeptThumb, true);
        }
      }
      fragment.appendChild(el);
    }
    const liveHeadReserve = headPreview && !firstChunk ? container.querySelector(':scope > .fv-head-reserve') : null;
    if (stagedCards && !firstChunk) stagedCards.appendChild(fragment);
    else if (headReserve?.isConnected) {
      container.insertBefore(fragment, headReserve);
      _folderHeadReserveShrink(headReserve, filteredItems.length - nextRenderIndex);
    } else if (liveHeadReserve) {
      container.insertBefore(fragment, liveHeadReserve);
    } else container.appendChild(fragment);
    if (headPreview) {
      if (firstChunk) container._folderHead = headPreview;
      // 全体の高さを先に確保する（残りが届いた時にスクロールバーの長さが跳ねない）
      if (_folderIsColumnLayout()) applyWaterfallLayout();
      _folderHeadReserve(container, headPreview.total, nextRenderIndex);
    }
    if (firstChunk && keepScroll) {
      if (_folderIsColumnLayout()) applyWaterfallLayout();
      container.scrollTop = keepScroll.top;
      keepScroll = null;
    }
    if (firstChunk && _folderIsColumnLayout()) _scheduleWaterfallLayout();
    // 後続のカードは描画直前に追加される。同じフレームで位置を決め、左上での重なりを防ぐ。
    else if (!stagedCards && filteredItems.length > batch && _folderIsColumnLayout()) applyWaterfallLayout();
    if (nextRenderIndex < filteredItems.length) {
      if (stagedCards) setTimeout(renderFolderGridChunk, 0);
      else _folderScheduleRenderFrame(renderFolderGridChunk);
      return;
    }
    if (stagedCards) {
      _folderStampStagedFlowCards(container, stagedCards);
      headReserve?.remove();
      container.appendChild(stagedCards);
      if (_folderIsColumnLayout()) applyWaterfallLayout();
      for (const thumb of stagedPreviews) _folderObservePreview(thumb);
      stagedPreviews.length = 0;
    }
    finishFolderGridRender();
  };
  renderFolderGridChunk();
  return rendered;
}

function _folderMenuItemLocked(item) {
  return !!item?.contained_reference
    || !!(item?.path && typeof isItemLocked === 'function' && isItemLocked(item.path));
}

function _folderMenuLockStatusLabel(item) {
  if (typeof isSystemLockedItem === 'function' && isSystemLockedItem(item?.path)) return 'システム保護';
  const manuallyLocked = !!item?.contained_reference || !!_fileLockEntryForPath(item?.path);
  if (typeof isFileLockOwner === 'function' && !isFileLockOwner()) {
    return manuallyLocked ? '編集ロック中' : '編集ロック（管理者のみ）';
  }
  return manuallyLocked ? '編集ロック解除' : '編集ロックする';
}

async function _toggleFolderItemLock(item) {
  if (!item?.path || typeof toggleItemLock !== 'function') return;
  const changed = await toggleItemLock(item.path);
  if (!changed) return;
  if (_folderPath) await openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
    skipSaveLastView: true,
    skipNavPush: true,
    skipHighlight: true,
  });
  showStatus(_fileLockEntryForPath(item.path) ? '編集ロックしました' : '編集ロックを解除しました');
}

function _isPureRefFolderItem(item) {
  return !!(item?.path && /\.pur$/i.test(String(item.path).split(/[?#]/)[0]));
}

function _folderParentPath(path) {
  const normalized = String(path || '').replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(0, index) : '';
}

async function _convertPureRefFolderItemToBoard(item) {
  if (!_isPureRefFolderItem(item)) return;
  const baseName = String(item.name || item.path.split(/[\\/]/).pop() || 'PureRef').replace(/\.pur$/i, '') || 'PureRef';
  try {
    showStatus('PureRefをボードファイルに変換しています...');
    const result = await runBackgroundJob('/external-import/pureref/import', {
      path: item.path,
      board_name: baseName,
      save_dir: _folderParentPath(item.path),
      save_root: 'source',
    }, {
      onProgress: (progress) => {
        if (progress && progress.message) showStatus(progress.message);
      },
    });
    if (_folderPath) await _folderRefreshCurrentFolder();
    if (typeof reloadOutlinerTree === 'function') reloadOutlinerTree();
    if (result?.board_path && typeof openBoard === 'function') {
      openBoard(result.board_path.split('/').pop(), result.board_path, { fromExplorer: true });
    }
    showStatus(`PureRefをボードファイルに変換しました: ${result?.board_path || baseName}`);
  } catch (err) {
    showStatus('PureRefを変換できませんでした: ' + (err?.userMessage || err?.message || err), true);
  }
}

function refreshVisibleFolderLockState() {
  const grid = _folderGridEl();
  if (!grid) return;
  grid.querySelectorAll('.fv-item').forEach(el => {
    const idx = parseInt(el.dataset.idx, 10);
    const item = (_folderVisibleItems.length ? _folderVisibleItems : _getFolderFilteredItems())[idx];
    if (!item?.path || typeof isItemLocked !== 'function') return;
    const locked = !!item.contained_reference || isItemLocked(item.path);
    el.draggable = !locked;
    el.querySelector('.fv-lock-badge')?.remove();
    if (!locked) return;
    const lockBadge = document.createElement('span');
    lockBadge.className = 'fv-lock-badge';
    lockBadge.innerHTML = lucide('lock', 12);
    const lockReason = typeof getItemLockReason === 'function' ? getItemLockReason(item.path) : '';
    lockBadge.title = item.contained_reference
      ? '参照元の文書で管理される読み取り専用リンクです'
      : getItemDropboxProtectionLabel(item.path) || (typeof isSystemLockedItem === 'function' && isSystemLockedItem(item.path)
      ? 'システム保護中です'
      : ('編集ロック中' + (lockReason ? ': ' + lockReason : '')));
    lockBadge.dataset.gbTooltip = lockBadge.title;
    el.appendChild(lockBadge);
  });
}

// ツリーとパネルで同じインライン編集・保存・失敗回復経路を使う。
function _folderStartRename(item, card) {
  if (!item?.path || item.type === 'entity' || item._isRoot || _folderMenuItemLocked(item)) return false;
  card = card || [...(_folderGridEl()?.querySelectorAll('.fv-item') || [])].find(el => el.dataset.path === item.path);
  if (!card) return false;
  _folderRevealCard(card);
  let label = card.querySelector('.fv-list-name-text, .fv-name-text') || card.querySelector('.fv-name');
  if (!label) {
    label = document.createElement('div');
    label.className = 'fv-name';
    label.textContent = item.name;
    card.appendChild(label);
  }
  if (label.querySelector('input') || typeof startTreeLabelEdit !== 'function') return false;
  if (typeof _folderCancelPendingSelection === 'function') _folderCancelPendingSelection([item]);
  startTreeLabelEdit(label, item);
  return true;
}

// DOMを作り直さず、選択・スクロール・プレビューを保って改名結果を反映する。
function _folderApplyRename(oldPath, newPath, newName, fileId) {
  if (typeof _folderNotifyFoldersChanged === 'function') _folderNotifyFoldersChanged([_folderDirectParentKey(oldPath || '')]);
  if (_folderPendingMovePaths.delete(_folderMembershipKey(oldPath))) _folderPendingMovePaths.add(_folderMembershipKey(newPath));
  const seen = new Set();
  const update = item => {
    if (!item?.path || seen.has(item)) return;
    seen.add(item);
    if (item.path === oldPath || item.path === newPath) {
      item.path = newPath;
      item.name = newName;
      if (fileId) item.file_id = fileId;
    } else if (item.path.startsWith(oldPath + '/')) {
      item.path = newPath + item.path.slice(oldPath.length);
    }
  };
  _folderItems.forEach(update);
  _folderSelectedItems.forEach(update);
  update(_folderSelected);
  document.querySelectorAll('.fv-item').forEach(card => {
    update(card._folderItem);
    const path = card.dataset.path;
    if (path === oldPath || path === newPath) {
      card.dataset.path = newPath;
      card.dataset.itemName = newName;
      const label = card.querySelector('.fv-list-name-text, .fv-name-text') || card.querySelector('.fv-name');
      if (label) {
        label.textContent = newName;
      }
    } else if (path?.startsWith(oldPath + '/')) {
      card.dataset.path = newPath + path.slice(oldPath.length);
    }
  });
}

let _folderContextMenuOpenSeq = 0;

// パスとIDは同じカレンダーを指す。2件目の保存が拒否されたらパスも戻す。
function _folderSaveMainCalendar(path, fileId) {
  const previousPath = localStorage.getItem('main-calendar-path');
  if (path) localStorage.setItem('main-calendar-path', path);
  else localStorage.removeItem('main-calendar-path');
  try {
    if (fileId) localStorage.setItem('main-calendar-id', fileId);
    else localStorage.removeItem('main-calendar-id');
  } catch (error) {
    if (previousPath === null) localStorage.removeItem('main-calendar-path');
    else localStorage.setItem('main-calendar-path', previousPath);
    throw error;
  }
}

// フォルダアイテムの右クリックメニュー
async function showFolderItemContextMenu(e, item, options = {}) {
  if ((item?.archive_path || window._archiveBrowseContext) && typeof showArchiveItemContextMenu === 'function') {
    showArchiveItemContextMenu(e, item);
    return;
  }
  closeColHeaderMenu();
  const openSeq = ++_folderContextMenuOpenSeq;
  const itemEl = e?.currentTarget?.closest?.('.fv-item') || e?.target?.closest?.('.fv-item') || null;
  // サブパネル内では、サブパネルで開く・バージョン管理等の
  // 右サイドバー補助操作のUIを表示しない（計画書「右サイドバー操作の制限」節）。
  const _canUseRightSidebar = typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.canUseRightSidebarTools !== 'function'
    || typeof GBPaneBridge.surfaceOf !== 'function'
    || GBPaneBridge.canUseRightSidebarTools(GBPaneBridge.surfaceOf(itemEl || e?.target || null));
  const blankTarget = !!options.blankTarget;
  const alreadySelected = !blankTarget && _folderSelectedItems.some(selected => selected?.path === item.path);
  // 右クリックはメニューを出すだけで、選択（チェックボックス・「…」の表示）を変えない（2026-12-02 利用者要望）。
  // 選んでいない項目のメニューは、その項目だけを対象にする（選択中の別の項目へ操作が及ばないよう、
  // ツールバー共通の対象取得 _folderToolbarSelectionItems へ、メニューの項目を実行する瞬間だけ対象を渡す）。
  // タッチの長押し（selectTarget）は、スマホでチェックボックスを出さない画面の唯一の選択の入口なので、従来どおり選ぶ。
  if (!blankTarget && !alreadySelected && options.selectTarget) {
    (_folderGridEl() || document).querySelectorAll('.fv-item.selected').forEach(s => s.classList.remove('selected'));
    if (itemEl) itemEl.classList.add('selected');
    _folderSelectedItems = [item];
    _folderSelected = item;
    _syncFolderCheckboxes();
    _updateFolderBulkBar();
    const panelCfg = _getFvPanelCfg();
    if ((panelCfg.previewVisible ?? true) || (panelCfg.detailVisible ?? true)) showFolderPreview(item);
  } else if (!blankTarget && alreadySelected) {
    _folderSelected = item;
  }
  const selectedNow = alreadySelected || (!blankTarget && !!options.selectTarget);
  // 複数選択中の項目でメニューを開いた時は、選んだ操作を選択中のすべての項目へ一括実行する。
  // 1項目にしか効かない操作（開く、アイコン変更、バージョン、リンクをコピー等）は出さない
  // （フォルダツリーの複数選択メニューと同じ基準）。旧「一括操作バー」の機能もここへ集約した。
  const multiItems = !blankTarget && selectedNow && _folderSelectedItems.length > 1 ? _folderSelectedItems.slice() : null;
  const isMulti = !!multiItems;
  const menuTargets = blankTarget ? [] : (multiItems || [item]);
  const menu = document.createElement('div');
  globalThis._folderContextMenuTargets = (!blankTarget && !selectedNow) ? { items: [item], menu, closing: false } : null;
  menu.className = 'gb-context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', blankTarget
    ? 'フォルダパネルメニュー'
    : isMulti ? `選択中の${multiItems.length}件のメニュー` : `${item.name || '項目'}のメニュー`);
  if (isMulti) {
    menu.dataset.folderMultiSelection = String(multiItems.length);
    const heading = document.createElement('div');
    heading.className = 'gb-context-menu-label';
    heading.dataset.e2eId = 'folder-item-context-selection-count';
    heading.textContent = `${multiItems.length}件を選択中`;
    menu.appendChild(heading);
  }
  const closeMenu = () => {
    _folderContextMenuOpenSeq += 1;
    // 押した項目の処理は同じ流れの中で対象を読む。それが済んだら、メニュー用の対象を外す
    const targetOverride = globalThis._folderContextMenuTargets;
    if (targetOverride && targetOverride.menu === menu) {
      targetOverride.closing = true;
      setTimeout(() => { if (globalThis._folderContextMenuTargets === targetOverride) globalThis._folderContextMenuTargets = null; }, 0);
    }
    document.querySelectorAll('.gb-context-menu').forEach(m => {
      if (!m.parentElement?.closest?.('.gb-context-menu')) m.remove();
    });
  };
  function addItem(label, fn, cls, icon) {
    if (typeof _outlinerAppendMenuItem === 'function') {
      return _outlinerAppendMenuItem(menu, {
        label,
        icon,
        danger: cls === 'red',
        className: 'tree-ctx-item',
        action: () => { closeMenu(); return _folderRunMenuAction(fn, label); },
      });
    }
    const d = document.createElement('div');
    d.className = 'gb-context-menu-item';
    if (!icon && icon !== false) icon = window.MeldexMenuIcons?.resolve?.(label) || '';
    if (icon && typeof lucide === 'function') {
      d.innerHTML = '<span style="margin-right:6px;opacity:0.7;">' + lucide(icon, 14) + '</span>' + label;
    } else {
      d.textContent = label;
    }
    if (cls) d.style.color = 'var(--' + cls + ')';
    d.addEventListener('click', () => { closeMenu(); return _folderRunMenuAction(fn, label); });
    menu.appendChild(d);
  }
  function addSep() {
    if (typeof _outlinerAppendMenuSeparator === 'function') return _outlinerAppendMenuSeparator(menu);
    const d = document.createElement('div'); d.className = 'gb-context-menu-sep'; menu.appendChild(d); return d;
  }
  function addSub(label, icon) {
    if (typeof _outlinerCreateSubmenu === 'function' && typeof _outlinerAppendSubmenu === 'function') {
      const panel = _outlinerCreateSubmenu(label);
      _outlinerAppendSubmenu(menu, label, icon, panel);
      return {
        panel,
        item(l, fn, cls, itemIcon) {
          return _outlinerAppendMenuItem(panel, {
            label: l,
            icon: itemIcon,
            danger: cls === 'red',
            className: 'tree-ctx-item',
            action: () => { closeMenu(); return _folderRunMenuAction(fn, l); },
          });
        },
      };
    }
    const wrap = document.createElement('div'); wrap.className = 'gb-context-menu-submenu'; wrap.style.position = 'relative';
    const trigger = document.createElement('div'); trigger.className = 'gb-context-menu-item';
    trigger.innerHTML = (icon && typeof lucide === 'function' ? '<span style="margin-right:6px;opacity:0.7;">' + lucide(icon, 14) + '</span>' : '') + esc(label) + submenuArrow();
    const panel = document.createElement('div'); panel.className = 'gb-context-menu';
    panel.style.cssText = 'display:none;';
    attachHoverSubmenu(trigger, panel);
    wrap.appendChild(trigger); wrap.appendChild(panel); menu.appendChild(wrap);
    return {
      panel,
      item(l, fn, cls, itemIcon) {
        const d = document.createElement('div');
        d.className = 'gb-context-menu-item';
        if (itemIcon && typeof lucide === 'function') d.innerHTML = '<span style="margin-right:6px;opacity:0.7;">' + lucide(itemIcon, 14) + '</span>' + esc(l);
        else d.textContent = l;
        if(cls) d.style.color='var(--'+cls+')';
        d.addEventListener('click', () => { closeMenu(); return _folderRunMenuAction(fn, l); });
        panel.appendChild(d);
      }
    };
  }

  // ツールバーと同じ基本操作を、右クリック位置からもすぐ実行できるようにする。
  if (typeof appendFolderOperationButtons === 'function') {
    const operationItems = menuTargets;
    const pasteTarget = blankTarget || item.type !== 'folder' ? _folderPath : item.path;
    const editableItems = operationItems.filter(target => !_folderMenuItemLocked(target));
    appendFolderOperationButtons(menu, {
      e2ePrefix: 'folder-item-context',
      closeMenu,
      onCopy: () => folderToolbarCopyItems(operationItems),
      onCut: () => folderToolbarCutItems(operationItems),
      onPaste: () => folderToolbarPasteToFolder(pasteTarget),
      onDuplicate: () => _folderDuplicateItems(editableItems, () => (
        _folderPath ? openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}) }) : null
      )),
      onDelete: () => folderToolbarDeleteSelection(),
      copyDisabled: operationItems.length === 0,
      cutDisabled: editableItems.length === 0,
      pasteDisabled: !folderToolbarCanPasteTo(pasteTarget),
      duplicateDisabled: editableItems.length === 0,
      deleteDisabled: editableItems.length === 0,
    });
    addSep();
  }

  // --- 移動・リンクファイル・独立コピー（M-024 段階1）。「URLをコピー」は下の単独選択の項目 ---
  const linkActions = window.MeldexFolderLinkActions;
  if (!blankTarget && linkActions?.moveItemsToPickedFolder) {
    const actionItems = menuTargets.filter(target => target?.path && !target.contained_reference);
    const refresh = () => (_folderPath ? openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}), silent: true, skipNavPush: true, skipSaveLastView: true, forceRefresh: true }) : null);
    if (actionItems.length) {
      const movable = actionItems.filter(target => !target.linked && !_folderMenuItemLocked(target));
      if (movable.length === actionItems.length) addItem('移動…', () => linkActions.moveItemsToPickedFolder(movable, { refresh }), null, 'folderInput');
      const files = actionItems.filter(target => target.type !== 'folder');
      if (files.length) addItem('リンクファイルを作成…', () => linkActions.createLinkFilesInPickedFolder(files, { refresh }), null, 'link');
      addItem('独立コピーを作成…', () => linkActions.createIndependentCopiesInPickedFolder(actionItems, { refresh }), null, 'copyPlus');
      const linkedItems = actionItems.filter(target => target.linked);
      if (linkedItems.length && linkedItems.length === actionItems.length) {
        if (!isMulti) addItem('元ファイルを表示', () => linkActions.revealLinkOriginal(item), null, 'fileSearch');
        addItem('このリンクファイルを外す', () => linkActions.removeLinkFiles(linkedItems, _folderPath, { refresh }), null, 'unlink');
      }
    }
  }
  const copiedClip = typeof folderToolbarClipboardSnapshot === 'function' ? folderToolbarClipboardSnapshot() : null;
  if (linkActions?.pasteClipboardAsLinkFiles && copiedClip?.mode === 'copy' && copiedClip.items?.some(entry => entry?.type !== 'folder')) {
    const linkPasteTarget = blankTarget || item.type !== 'folder' ? _folderPath : item.path;
    if (linkPasteTarget && !(typeof isItemLocked === 'function' && isItemLocked(linkPasteTarget))) {
      addItem('リンクファイルとして貼り付け', () => linkActions.pasteClipboardAsLinkFiles(copiedClip, linkPasteTarget, {
        refresh: () => (_folderPath ? openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}), silent: true, skipNavPush: true, skipSaveLastView: true, forceRefresh: true }) : null),
      }), null, 'clipboardPaste');
    }
  }
  if (!blankTarget) addSep();

  // --- 新規作成 ---（作成先が押した1項目で決まり、選択中のすべてへ働く操作ではないため複数選択時は出さない）
  const createParent = isMulti ? null : _folderContextCreateParent(item);
  if (createParent && !(typeof isItemLocked === 'function' && isItemLocked(createParent))) {
    const createSub = addSub('新規作成', 'plus');
    [['フォルダ','folder','folder'],['ノート','page','page'],['シナリオ','scriptnote','bookOpenText'],['シート','database','db'],['ボード','board','presentation'],['フォーム','form-app','clipboardList']].forEach(([label,type,icon]) => {
      createSub.item(label, async () => {
        await folderToolbarCreate(type, createParent);
      }, null, icon);
    });
    addSep();
  }

  if (!blankTarget && !isMulti && window.MeldexFileIcons?.canEdit(item) && !_folderMenuItemLocked(item)) {
    addItem('アイコンを変更', () => window.MeldexFileIcons.openPicker(item, itemEl || e?.target), null, 'smile');
    addSep();
  }
  // --- 開く ---
  if (!blankTarget && !isMulti && item.path) {
    const openSub = addSub('開く', 'folderOpen');
    openSub.item('メインパネルで開く', () => openFolderItem(item, { surface: 'main' }), null, 'panelTop');
    openSub.item('新しいタブで開く', () => _folderOpenItemInNewTab(item), null, 'externalLink');
    if (_canUseRightSidebar && typeof openLinkedPathInRightSidebar === 'function') {
      openSub.item('サブパネルで開く', () => openLinkedPathInRightSidebar(item.path, item.name, { linkType: item.type, sourceEl: itemEl || e?.target || null }), null, 'panelRight');
    }
    if (typeof openLinkedPathStandalone === 'function'
        && (typeof canOpenLinkedPathStandalone !== 'function' || canOpenLinkedPathStandalone(item.path, item.type))) {
      openSub.item('単独アプリで開く', () => openLinkedPathStandalone(item.path, item.name, { linkType: item.type }), null, 'appWindow');
    }
    openSub.item('新しいウィンドウで開く', () => _folderOpenItemInNewWindow(item), null, 'monitor');
    if (item.type !== 'folder') openSub.item('アプリで開く', () => openNative(item.path), null, 'externalLink');
    if (item.type === 'image') {
      openSub.item('ビューワーで開く', () => openViewer(_folderItemViewerUrl(item)), null, 'image');
      openSub.item('ボードで開く', () => openImageInCanvas(item), null, 'presentation');
    }
    if ((item.type === 'scriptnote') || (typeof isScriptNotePath === 'function' && isScriptNotePath(item.path))) {
      openSub.item('シナリオで開く', () => {
        if (typeof openScenarioInScriptNote === 'function' && openScenarioInScriptNote(item.path, item.name || '', { fromExplorer: true })) return;
        showStatus('シナリオエディタを開けませんでした', true);
      }, null, 'fileText');
    } else if (item.type === 'scenario') {
      openSub.item('シナリオへ取り込んで開く', () => {
        if (typeof openScenarioInScriptNote === 'function' && openScenarioInScriptNote(item.path, item.name || '', { fromExplorer: true })) return;
        showStatus('シナリオエディタを開けませんでした', true);
      }, null, 'fileText');
    }
    addSep();
  }
  if (!blankTarget && !isMulti && typeof canShowContainedFiles === 'function' && canShowContainedFiles(item)) {
    addItem('ファイル内のファイルを表示', () => showContainedFiles(item), null, 'files');
    addSep();
  }
  if (!isMulti && _isPureRefFolderItem(item)) {
    addItem('ボードファイルに変換', () => _convertPureRefFolderItemToBoard(item), null, 'presentation');
  }
  if (!isMulti && item.type !== 'folder' && _canUseRightSidebar) addItem('チャットを開く', () => openFileChat(item.path), null, 'messageSquare');
  if (isMulti) {
    if (_canUseRightSidebar) {
      addItem(`プロパティ（${multiItems.length}件）`, () => showFolderSelectionProperties(multiItems, itemEl), null, 'info');
    }
    // 旧「一括操作バー」の画像向け操作。画像を含む時だけ出す。
    const imgCount = multiItems.filter(i => i.type === 'image').length;
    if (imgCount > 0) {
      addItem(`スライドショー（${imgCount}枚）`, () => fvBulkSlideshow(), null, 'image');
      if (document.body?.dataset?.cloudReadonly !== '1') {
        addItem(`ボードに並べる（${imgCount}枚）`, () => fvBulkBoard(), null, 'presentation');
      }
    }
    if (window.isAutoTagRuntimeAvailable?.() === true && multiItems.some(i => i?.path)) {
      addItem(`自動タグ付け（${multiItems.length}件）`, () => fvBulkAutoTag(), null, 'tags');
    }
  } else if (!blankTarget && item.path && window.isAutoTagRuntimeAvailable?.() === true) {
    addItem(item.type === 'folder' ? 'フォルダ内すべてを自動タグ付け' : '自動タグ付け', () => {
      if (typeof autoTagFolderTarget === 'function') autoTagFolderTarget(item, { recursive: item.type === 'folder' });
    }, null, 'tags');
  }
  if (!blankTarget && item.path && window.MeldexArchiveTools?.desktop()) {
    window.MeldexArchiveTools.appendMenu(menu, menuTargets.slice(), closeMenu);
  } else if (!blankTarget && item.path) {
    const canCompress = typeof _folderCanCompress === 'function' ? _folderCanCompress() : !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
    const archiveTargets = menuTargets;
    const extractTargets = archiveTargets.filter(target => (
      typeof _folderCanExtractArchive === 'function' && _folderCanExtractArchive(target)
    ));
    if (canCompress || extractTargets.length) {
      const archiveSub = addSub('圧縮/解凍', 'archive');
      archiveSub.panel.dataset.shellArchivePanel = '1';
      if (canCompress) {
        archiveSub.item(archiveTargets.length > 1 ? '選択項目を圧縮' : '圧縮', () => {
          if (typeof compressFolderItems === 'function') compressFolderItems(archiveTargets);
        }, null, 'archive');
      }
      if (extractTargets.length) {
        archiveSub.item(extractTargets.length > 1 ? 'すべて展開' : '解凍', () => {
          if (typeof extractArchiveItems === 'function') extractArchiveItems(extractTargets);
          else if (typeof extractArchiveItem === 'function') extractArchiveItem(extractTargets[0]);
        }, null, 'packageOpen');
      }
    }
  }

  if (!isMulti && item.type === 'calendar' && item.path) {
    const mainCalId = localStorage.getItem('main-calendar-id');
    const mainCalPath = localStorage.getItem('main-calendar-path');
    const nodeFid = typeof _pathToFileId === 'function' ? _pathToFileId(item.path) : '';
    const isMain = (mainCalId && nodeFid && mainCalId === nodeFid) || mainCalPath === item.path;
    const calSub = addSub('メインカレンダー', 'calendar');
    calSub.item((isMain ? '✓ ' : '') + '設定する', () => {
      const before = typeof _captureMainCalendarSettingsHistory === 'function' ? _captureMainCalendarSettingsHistory() : null;
      _folderSaveMainCalendar(item.path, nodeFid);
      showStatus(`「${item.name}」をメインカレンダーに設定しました`);
      if (typeof _pushMainCalendarSettingsHistory === 'function') _pushMainCalendarSettingsHistory('カレンダー: メインカレンダー設定', before, item.path);
    });
    calSub.item((!isMain ? '✓ ' : '') + '解除する', () => {
      const before = typeof _captureMainCalendarSettingsHistory === 'function' ? _captureMainCalendarSettingsHistory() : null;
      _folderSaveMainCalendar(null, null);
      showStatus('メインカレンダー設定を解除しました');
      if (typeof _pushMainCalendarSettingsHistory === 'function') _pushMainCalendarSettingsHistory('カレンダー: メインカレンダー解除', before, item.path);
    });
  }

  if (!isMulti && (item.type === 'folder' || item.type === 'database') && item.path) {
    addSep();
    addItem('バージョンを保存', () => {
      if (typeof saveFolderVersion === 'function') saveFolderVersion(item.path);
    }, null, 'save');
    if (_canUseRightSidebar) {
      addItem('バージョン管理', () => {
        if (typeof openFolderVersionTab === 'function') openFolderVersionTab(item.path);
        else if (typeof openVersionTab === 'function') openVersionTab(item.path, 'folder');
      }, null, 'gitBranch');
    }
  }

  if (!isMulti && item.path && !item.contained_reference) {
    addSep();
    const systemLocked = typeof isSystemLockedItem === 'function' && isSystemLockedItem(item.path);
    const canEditLock = typeof isFileLockOwner === 'function' && isFileLockOwner();
    const lockLabel = _folderMenuLockStatusLabel(item);
    if (systemLocked || !canEditLock) {
      const lockedItem = document.createElement('div');
      lockedItem.className = 'gb-context-menu-item disabled';
      lockedItem.innerHTML = '<span style="margin-right:6px;opacity:0.7;">' + lucide('lock', 14) + '</span>' + lockLabel;
      lockedItem.title = systemLocked ? 'システム保護中です' : '編集ロックの設定は管理者のみ可能です';
      lockedItem.dataset.gbTooltip = lockedItem.title;
      menu.appendChild(lockedItem);
    } else {
      addItem(lockLabel, () => _toggleFolderItemLock(item), null, _folderMenuItemLocked(item) ? 'unlock' : 'lock');
    }
  }

  // --- ツール（1つのフォルダ・現在のフォルダが対象のため単独選択時のみ） ---
  if (!isMulti && (item.type === 'folder' || _folderPath)) {
    addSep();
    const toolSub = addSub('ツール');
    if (item.type === 'folder') {
      if (window.MeldexCloudBatchRename?.openDialog) {
        toolSub.item('ファイル名を一括変更…', () => window.MeldexCloudBatchRename.openDialog(item.path), null, 'textCursorInput');
      }
      toolSub.item('重複ファイルを検出', () => showDuplicateScanModal(item.path));
      toolSub.item('画像インデックスを作成', () => clipIndexFolder(item.path));
    }
    if (_folderPath && (item.type !== 'folder' || item.path !== _folderPath)) {
      toolSub.item('このフォルダで重複検出', () => showDuplicateScanModal(_folderPath));
      toolSub.item('このフォルダのインデックス作成', () => clipIndexFolder(_folderPath));
    }
  }

  if (!isMulti && item.path && item.type !== 'folder' && typeof showCompareModal === 'function') {
    addSep();
    addItem('比較...', () => showCompareModal(item.path), null, 'columns');
  }

  if (!blankTarget && !isMulti && item.path) {
    addSep();
    addItem('URLをコピー', () => _folderCopyMeldexLink(item), null, 'link');
  }

  if (!blankTarget && !isMulti && item.path && typeof getFavorites === 'function') {
    const isFav = getFavorites().some(f => f.path === item.path);
    addItem(isFav ? 'お気に入りを外す' : 'お気に入りに追加', () => {
      if (isFav && typeof removeFromFavorites === 'function') removeFromFavorites(item.path);
