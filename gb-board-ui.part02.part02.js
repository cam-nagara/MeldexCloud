function _bdHasActiveBoardCanvas() {
  const canvas = document.getElementById('bd-canvas');
  return !!(canvas && canvas.isConnected);
}

// 課題10-1 (2026-08-14): 以前は選択操作のたびに clearBoardDetailTabContent() が
// カードスタイル/ラインスタイル/階層別スタイルタブの DOM も無条件で全破棄していたため、
// カード移動・追加などスタイルタブと無関係な操作でもスクロール位置が先頭へ戻り、
// フォーカスが失われ、開いていたカラーピッカーの参照が切れていた。カード/ラインタブの
// 内容だけをクリアし、スタイル管理系3タブは維持したまま各タブ自身の差分描画に任せる。
function _bdClearBoardCardLineTabContent() {
  if (typeof setBoardDetailTabContent === 'function') setBoardDetailTabContent({ card: '', line: '' });
}

// 階層別スタイルタブの「起点プリセット行」(課題18-案B) だけは選択中カードに依存するため、
// 選択が実際に変わったときだけ明示的に同期する (差分再描画。フォーカス/スクロールは温存)。
let _bdLastDetailSelectionKey = null;
function _bdSyncDepthStyleTabForSelectionChange() {
  const nodeIds = (typeof bd !== 'undefined' && bd.selected) ? [...bd.selected].sort() : [];
  const connIds = typeof bdGetSelectedConnectionIds === 'function' ? bdGetSelectedConnectionIds().slice().sort() : [];
  const context = typeof bd !== 'undefined' ? [bd.path || '', Number(bd._openSeq) || 0] : ['', 0];
  const key = JSON.stringify([...context, nodeIds, connIds]);
  if (key === _bdLastDetailSelectionKey) return;
  _bdLastDetailSelectionKey = key;
  const depthEl = document.getElementById('detail-tab-board-depth-style');
  if (depthEl && depthEl.childElementCount > 0 && typeof _bdRenderDepthStyleInPanel === 'function') {
    depthEl._bdDepthSelectionRefreshPending = true;
    if (depthEl.hidden) return;
    _bdRenderDepthStyleInPanel(depthEl, _bdLastDepthEditIndex);
    depthEl._bdDepthSelectionRefreshPending = false;
  }
}

// 再選択の直前に表示した内容を、そのDOMの寿命だけ保持する。
// IDが同じでも、読込・履歴で実体が替わった場合や別のタブから戻る場合は描き直す。
function _bdSelectionView(node, reopeningTheme = false) {
  const tab = node ? 'board-card' : 'file-style';
  if (typeof _currentDetailTab === 'undefined' || _currentDetailTab !== tab) return null;
  const panel = document.getElementById('detail-tab-' + tab);
  const body = panel?.firstElementChild;
  if (!body || panel.hidden || !body.isConnected || (panel._bdBoardFileStyleRefreshPending && !reopeningTheme)) return null;
  if (node ? body.dataset.nodeId !== node.id : panel.dataset.fileStyleContext !== 'board') return null;
  return body;
}

function _bdSelectionViewValues(node) {
  // 背景画像のデータURLまで文字列化・複製しない。書式の各値は同じ参照のまま比較する。
  const root = document.documentElement;
  return [bd.path, bd._openSeq, bd.activeBoardViewId, bd.themeId, bd._bgColor, bd._showShadow,
    bd.autoAlign, bd.gapSiblings, bd.gapLevels, root.className, root.getAttribute('style'), root.dataset.theme,
    bd.activeCardStyle, bd.activeLineStyle, node && JSON.stringify(bdGetNodeStyle(node)),
    // 非表示中のテーマ候補・パレット・OS アクセント変更も再表示時に照合する。
    !node && typeof _fsRenderThemeControlSection === 'function' && typeof _fsGetAdapter === 'function'
      ? _fsRenderThemeControlSection('board', _fsGetAdapter('board')) : null];
}

function _bdRememberSelectionView(node, html) {
  const body = _bdSelectionView(node);
  if (!body) return;
  const style = { ...(bd._fileStyle || bd._fileTheme) };
  body._bdSelectionView = { node, html, style, values: _bdSelectionViewValues(node) };
}

function _bdHasSameSelectionView(node, reopeningTheme = false) {
  if (typeof _bdDirtyState === 'undefined') return false;
  // 別カードの移動確定が残る場合も、詳細欄は実体・本文・座標・書式を照合できる。
  // ツールバー・接続線・選択枠の予約はそのまま実行する。
  const otherMove = node && _bdDirtyState.reasons.has('drag-end') && _bdDirtyState.dirtyMovedNodeIds.size
    && !_bdDirtyState.dirtyMovedNodeIds.has(node.id) && !_bdDirtyState.dirtyNodeIds.size;
  if ([..._bdDirtyState.reasons].some(reason => reason !== 'select' && !(otherMove && reason === 'drag-end'))
      || _bdDirtyState.needsFullRender || _bdDirtyState.dirtyDetailPanel || (_bdDirtyState.dirtyBoardUi && !otherMove)
      || (typeof _bdDeferredExtras !== 'undefined' && _bdDeferredExtras)) return false;
  if (node === undefined || node?.link || node?.img || node?.contained || !_bdHasActiveBoardCanvas()) return false;
  const body = _bdSelectionView(node, reopeningTheme);
  const shown = body?._bdSelectionView;
  if (!shown || shown.node !== node || _bdSelectionViewValues(node).some((value, i) => value !== shown.values[i])) return false;
  const style = bd._fileStyle || bd._fileTheme || {};
  const keys = Object.keys(style);
  if (keys.length !== Object.keys(shown.style).length || keys.some(key =>
      !Object.hasOwn(shown.style, key) || style[key] !== shown.style[key] || (style[key] && typeof style[key] === 'object'))) return false;
  if (!node) return !document.getElementById('detail-tab-board-card')?.firstElementChild
    && !document.getElementById('detail-tab-board-line')?.firstElementChild;
  return body.querySelector('textarea[data-bd-field="text"]')?.value === node.text
    && shown.html === _bdBuildNodeDetailHtml(node);
}

function bdRefreshSelectionDetails(forceEmpty) {
  if (typeof bd === 'undefined') return;
  if (!_bdHasActiveBoardCanvas()) return;
  if (typeof bdEnsureBoardUiState === 'function') bdEnsureBoardUiState();
  if (!_bdCanRenderDetailPanel()) return;
  const selectedConnIds = typeof bdGetSelectedConnectionIds === 'function' ? bdGetSelectedConnectionIds() : [];
  const activateSelectionTab = forceEmpty !== true;
  _bdSyncDepthStyleTabForSelectionChange();
  if (bd.selected.size === 0 && selectedConnIds.length === 0 && !forceEmpty) {
    // 選択が空白クリック等で解除された場合: カード/ライン タブは非表示、
    // テーマタブをアクティブ (ユーザーが明示的に開いている board-note / backlinks は尊重)。
    _bdClearBoardCardLineTabContent();
    _bdRenderBoardPrimaryDetail();
    _bdRememberSelectionView(null, null);
    return;
  }
  // タブ表示は維持し、カード/ラインタブのコンテンツだけクリアする。作業パネル再アクティブ時に
  // スタイル/拡張タブが基本へ戻ってしまうのを防ぐため。スタイル管理系3タブは無条件クリアしない
  // (課題10-1: 各タブが自分の差分描画で追従する)。
  _bdClearBoardCardLineTabContent();
  if (bd.selected.size > 1 || selectedConnIds.length > 1 || (bd.selected.size && selectedConnIds.length)) {
    // 複数選択: 概要 HTML はカード側が選択を含むときはカードタブに、
    // ラインのみの複数選択ならラインタブに表示する。
    const html = _bdSelectionSummaryHtml();
    if (bd.selected.size >= 1) {
      if (_bdCanUseBoardDetailTabs()) _bdSetNodeDetailTabs(null, html, { activate: activateSelectionTab });
      else if (typeof showDetailPanel === 'function') showDetailPanel(html);
    } else {
      if (_bdCanUseBoardDetailTabs()) _bdSetConnDetailTab(html, { activate: activateSelectionTab });
      else if (typeof showDetailPanel === 'function') showDetailPanel(html);
    }
    _bdBindSelectionDetailPanel();
    return;
  }
  if (selectedConnIds.length === 1) {
    const conn = typeof bdGetConnectionById === 'function' ? bdGetConnectionById(selectedConnIds[0]) : null;
    if (!conn) {
      if (typeof bdClearConnectionSelection === 'function') bdClearConnectionSelection();
      if (!forceEmpty) return;
      _bdRenderBoardPrimaryDetail();
      return;
    }
    const html = _bdBuildConnectionDetailHtml(conn);
    if (_bdCanUseBoardDetailTabs()) _bdSetConnDetailTab(html, { activate: activateSelectionTab });
    else if (typeof showDetailPanel === 'function') showDetailPanel(html);
    _bdBindConnectionDetailPanel(conn.id);
    return;
  }
  if (bd.selected.size === 0) {
    if (!forceEmpty) return;
    _bdRenderBoardPrimaryDetail();
    _bdRememberSelectionView(null, null);
    return;
  }
  const nodeId = [...bd.selected][0];
  const node = bd.nodes.find(item => item.id === nodeId);
  if (!node) return;
  _bdBuildNodeDetailHtml(node);
  const panels = _bdLastNodeDetailPanels && _bdLastNodeDetailPanels.nodeId === node.id
    ? _bdLastNodeDetailPanels
    : { nodeId: node.id, contentHtml: '' };
  _bdRenderNodeDetailPanels(node, panels, { activate: activateSelectionTab });
  _bdBindNodeDetailPanel(node.id);
  _bdRememberSelectionView(node, panels.contentHtml);
}

function bdSyncBoardUi(forceEmptyDetail, repeat = false) {
  const started = typeof bdPerfStart === 'function' ? bdPerfStart('bdSyncBoardUi') : 0;
  const refresh = () => _bdSyncBoardUiContents(forceEmptyDetail, started, repeat);
  if (typeof bdWithNormalizedBoardUiState === 'function') return bdWithNormalizedBoardUiState(refresh);
  return refresh();
}

function _bdSyncBoardUiContents(forceEmptyDetail, started, repeat) {
  let repeatedNode;
  if (typeof state === 'undefined' || state.view === 'board') {
    const selected = bd.selected.size ? bd.nodes.filter(node => bd.selected.has(node.id)) : [];
    if (repeat) repeatedNode = bd.selected.size ? selected[0] : null;
    const targets = selected.map(node => {
      const path = String(node.link || '').trim();
      return path && !/^(?:https?:|mailto:|tel:)/i.test(path)
        ? { path, kind: node.linkType || 'file' } : null;
    });
    window.GBOptionTargetContext?.set(
      targets.length && targets.every(Boolean) ? (targets.length === 1 ? targets[0] : targets)
        : { path: bd.path, kind: 'board' },
      'board-selection',
    );
  }
  bdRefreshBoardToolbar();
  // 描画予約だけで編集中の操作部を破棄しない。Undo/読込で実体が変わった場合は再生成する。
  const context = document.querySelector('.gb-fmt-popup--board-style')?._bdSelectionContext;
  const connIds = typeof bdGetSelectedConnectionIds === 'function' ? bdGetSelectedConnectionIds() : [];
  const sameSelection = context && context.path === bd.path
    && context.nodes.length === bd.selected.size && context.connections.length === connIds.length
    && context.nodes.every(node => node && bd.selected.has(node.id) && bd.nodes.includes(node))
    && context.connections.every(conn => conn && connIds.includes(conn.id) && bd.connections.includes(conn));
  if ((forceEmptyDetail === true || !sameSelection) && !(repeat && !context && _bdHasSameSelectionView(repeatedNode))) {
    bdRefreshSelectionDetails(forceEmptyDetail);
  }
  if (typeof bdPerfEnd === 'function') bdPerfEnd('bdSyncBoardUi', started);
}

/* スタイルマネージャ / フィルタメニューは gb-board-style-manager.js に分離 */
