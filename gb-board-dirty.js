/* gb-board-dirty.js: differential board update scheduler */

const BD_DIRTY_FULL_RENDER_NODE_RATIO = 0.30;
const BD_DIRTY_FULL_DRAW_CONN_RATIO = 0.30;

let _bdDirtyUpdateTimer = 0;
let _bdDirtyUpdateRaf = 0;
let _bdDirtyState = bdCreateEmptyDirtyState();
let _bdConnectionNodeIndex = null;
let _bdConnectionIndexSource = null;
let _bdConnectionIndexLength = -1;

function bdInvalidateConnectionRuntimeIndex() {
  _bdConnectionNodeIndex = null;
  _bdConnectionIndexSource = null;
  _bdConnectionIndexLength = -1;
}

function bdEnsureConnectionNodeIndex() {
  const connections = (typeof bd !== 'undefined' && Array.isArray(bd.connections)) ? bd.connections : [];
  if (_bdConnectionNodeIndex && _bdConnectionIndexSource === connections
    && _bdConnectionIndexLength === connections.length) return _bdConnectionNodeIndex;
  const index = new Map();
  connections.forEach(conn => {
    if (!conn?.id) return;
    [conn.from, conn.to].filter(Boolean).forEach(nodeId => {
      if (!index.has(nodeId)) index.set(nodeId, new Set());
      index.get(nodeId).add(conn.id);
    });
  });
  _bdConnectionNodeIndex = index;
  _bdConnectionIndexSource = connections;
  _bdConnectionIndexLength = connections.length;
  return index;
}

// DOM 上に .bd-selected を付与済みのノード ID を記録し、差分で class を付け外しする。
// v0.5.318: querySelectorAll('.bd-node').forEach(...) で全ノード走査していた箇所の置換用。
const _bdAppliedSelection = new Set();

function _bdSelectionIdFromNodeElement(el) {
  const raw = el?.dataset?.nodeId || el?.id || '';
  return String(raw).replace(/^bdn-/, '');
}

function bdApplySelectionDomClass() {
  if (typeof bd === 'undefined' || !bd) return;
  const next = new Set([...(bd.selected instanceof Set ? bd.selected : new Set())].map(id => String(id)));
  document.querySelectorAll('.bd-node.bd-selected').forEach(el => {
    const id = _bdSelectionIdFromNodeElement(el);
    if (!next.has(id)) el.classList.remove('bd-selected');
  });
  // 1) DOM から外すべきもの（以前付与されていたが now 解除）
  _bdAppliedSelection.forEach(id => {
    if (next.has(id)) return;
    const el = document.getElementById(`bdn-${id}`);
    if (el) el.classList.remove('bd-selected');
  });
  // 即時取り消しでは、選択履歴と一致してもDOM側だけ解除されている場合がある。
  next.forEach(id => {
    const el = document.getElementById(`bdn-${id}`);
    if (el && !el.classList.contains?.('bd-selected')) el.classList.add('bd-selected');
  });
  _bdAppliedSelection.clear();
  next.forEach(id => _bdAppliedSelection.add(id));
  if (typeof bdScheduleMassiveCanvasDraw === 'function') bdScheduleMassiveCanvasDraw();
}

function bdCreateEmptyDirtyState() {
  return {
    scopeKey: '',
    dirtyNodeIds: new Set(),
    dirtyMovedNodeIds: new Set(),
    dirtyConnIds: new Set(),
    dirtyConnNodeIds: new Set(),
    dirtySelectionIds: new Set(),
    dirtyCommentNodeIds: new Set(),
    dirtyFrameIds: new Set(),
    dirtySelection: false,
    dirtyFrames: false,
    dirtyMinimap: false,
    dirtyBoardUi: false,
    dirtyCommentsAll: false,
    dirtyDetailPanel: false,
    needsFullRender: false,
    fullRenderReason: '',
    reasons: new Set(),
  };
}

function bdCurrentDirtyScopeKey() {
  if (typeof bd === 'undefined' || !bd) return '';
  return String(bd.documentId || '') + '\n' + String(bd.path || '');
}

function bdPrepareDirtyScope() {
  const scopeKey = bdCurrentDirtyScopeKey();
  if (_bdDirtyState.scopeKey && _bdDirtyState.scopeKey !== scopeKey) {
    _bdDirtyState = bdCreateEmptyDirtyState();
  }
  _bdDirtyState.scopeKey = scopeKey;
}

function bdMarkNodeDirty(nodeId, reason, appendResult) {
  if (!nodeId) return;
  bdPrepareDirtyScope();
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  // 追加直後の再生成だけを省く。別の変更が待機中なら全描画の判定も含めて維持する。
  if (appendResult?.rendered !== true || _bdDirtyState.dirtyNodeIds.size) {
    _bdDirtyState.dirtyNodeIds.add(nodeId);
  }
  _bdDirtyState.dirtySelectionIds.add(nodeId);
  _bdDirtyState.dirtyCommentNodeIds.add(nodeId);
  bdMarkFramesDirtyByNodes([nodeId]);
  _bdDirtyState.dirtyMinimap = true;
  bdDirtyRememberReason(reason || 'node');
  bdMarkConnectionsDirtyByNodes([nodeId], reason || 'node');
  bdScheduleBoardUpdates();
}

function bdMarkNodeMoved(nodeId, reason) {
  if (!nodeId) return;
  bdPrepareDirtyScope();
  _bdDirtyState.dirtyMovedNodeIds.add(nodeId);
  _bdDirtyState.dirtySelectionIds.add(nodeId);
  bdMarkFramesDirtyByNodes([nodeId]);
  _bdDirtyState.dirtyMinimap = true;
  bdDirtyRememberReason(reason || 'move');
  bdMarkConnectionsDirtyByNodes([nodeId], reason || 'move');
  bdScheduleBoardUpdates();
}

function bdMarkNodesMoved(nodeIds, reason) {
  [...(nodeIds || [])].filter(Boolean).forEach(id => bdMarkNodeMoved(id, reason));
}

function bdRefreshNodesPartial(nodeIds, reason, options = {}) {
  const ids = [...new Set([...(nodeIds || [])].filter(Boolean))];
  ids.forEach(id => bdMarkNodeDirty(id, reason || 'partial-refresh'));
  if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(ids, reason || 'partial-refresh');
  bdMarkExtrasDirty({
    frames: options.frames !== false,
    minimap: options.minimap !== false,
    boardUi: options.boardUi !== false,
    detailPanel: options.detailPanel === true,
  }, reason || 'partial-refresh');
}

function bdMarkConnectionDirty(connId, reason) {
  if (!connId) return;
  bdPrepareDirtyScope();
  bdInvalidateConnectionRuntimeIndex();
  _bdDirtyState.dirtyConnIds.add(connId);
  _bdDirtyState.dirtyMinimap = true;
  bdDirtyRememberReason(reason || 'connection');
  bdScheduleBoardUpdates();
}

function bdMarkConnectionsDirtyByNodes(nodeIds, reason) {
  const ids = new Set([...(nodeIds || [])].filter(Boolean));
  if (!ids.size || typeof bd === 'undefined') return;
  bdPrepareDirtyScope();
  if (typeof bdEnsureConnectionRuntime === 'function') bdEnsureConnectionRuntime(bd.connections);
  ids.forEach(id => _bdDirtyState.dirtyConnNodeIds.add(id));
  const index = bdEnsureConnectionNodeIndex();
  ids.forEach(id => (index.get(id) || []).forEach(connId => _bdDirtyState.dirtyConnIds.add(connId)));
  _bdDirtyState.dirtyMinimap = true;
  bdDirtyRememberReason(reason || 'connection-by-node');
  bdScheduleBoardUpdates();
}

function bdMarkFramesDirtyByNodes(nodeIds) {
  const ids = new Set([...(nodeIds || [])].filter(Boolean));
  if (!ids.size || typeof bd === 'undefined' || !Array.isArray(bd.groups)) return;
  bd.groups.forEach(group => {
    if ((group.nodeIds || []).some(id => ids.has(id))) {
      const groupId = group.groupId || group.id;
      if (groupId) _bdDirtyState.dirtyFrameIds.add(groupId);
    }
  });
}

function bdMarkSelectionDirty(nodeIds, reason) {
  bdPrepareDirtyScope();
  _bdDirtyState.dirtySelection = true;
  [...(nodeIds || [])].filter(Boolean).forEach(id => _bdDirtyState.dirtySelectionIds.add(id));
  bdDirtyRememberReason(reason || 'selection');
  bdScheduleBoardUpdates();
}

function bdMarkBoardUiDirty(reason) {
  bdPrepareDirtyScope();
  _bdDirtyState.dirtyBoardUi = true;
  bdDirtyRememberReason(reason || 'board-ui');
  bdScheduleBoardUpdates();
}

function bdMarkExtrasDirty(flags = {}, reason) {
  bdPrepareDirtyScope();
  if (flags === true) {
    _bdDirtyState.dirtySelection = true;
    _bdDirtyState.dirtyFrames = true;
    _bdDirtyState.dirtyMinimap = true;
    _bdDirtyState.dirtyBoardUi = true;
    _bdDirtyState.dirtyCommentsAll = true;
  } else {
    if (flags.selection) _bdDirtyState.dirtySelection = true;
    if (flags.frames) _bdDirtyState.dirtyFrames = true;
    if (Array.isArray(flags.frameIds) || flags.frameIds instanceof Set) {
      [...flags.frameIds].filter(Boolean).forEach(id => _bdDirtyState.dirtyFrameIds.add(id));
    }
    if (flags.minimap) _bdDirtyState.dirtyMinimap = true;
    if (flags.boardUi) _bdDirtyState.dirtyBoardUi = true;
    if (flags.detailPanel) _bdDirtyState.dirtyDetailPanel = true;
    if (flags.comments === true) _bdDirtyState.dirtyCommentsAll = true;
    else if (Array.isArray(flags.comments) || flags.comments instanceof Set) {
      [...flags.comments].filter(Boolean).forEach(id => _bdDirtyState.dirtyCommentNodeIds.add(id));
    }
  }
  bdDirtyRememberReason(reason || 'extras');
  bdScheduleBoardUpdates();
}

function bdRequestFullRender(reason) {
  bdPrepareDirtyScope();
  _bdDirtyState.needsFullRender = true;
  _bdDirtyState.fullRenderReason = reason || _bdDirtyState.fullRenderReason || 'unspecified';
  bdDirtyRememberReason('full:' + (_bdDirtyState.fullRenderReason || 'unspecified'));
  bdScheduleBoardUpdates();
}

function bdRunFullRender(reason) {
  const why = reason || 'unspecified';
  bdDirtyRememberReason('full-now:' + why);
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  bdInvalidateConnectionRuntimeIndex();
  const started = typeof bdPerfStart === 'function' ? bdPerfStart('bdRunFullRender:' + why) : 0;
  if (typeof bdRender === 'function') bdRender({ boardOpen: why === 'board-open' });
  if (typeof bdPerfEnd === 'function') bdPerfEnd('bdRunFullRender:' + why, started);
}

function bdDirtyRememberReason(reason) {
  if (reason) _bdDirtyState.reasons.add(String(reason));
}

function bdScheduleBoardUpdates(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : 0;
  clearTimeout(_bdDirtyUpdateTimer);
  if (_bdDirtyUpdateRaf) {
    cancelAnimationFrame(_bdDirtyUpdateRaf);
    _bdDirtyUpdateRaf = 0;
  }
  _bdDirtyUpdateTimer = setTimeout(() => {
    _bdDirtyUpdateTimer = 0;
    _bdDirtyUpdateRaf = requestAnimationFrame(() => {
      _bdDirtyUpdateRaf = 0;
      bdFlushBoardUpdates();
    });
  }, delay);
}

function bdFlushBoardUpdates() {
  if (typeof bdShouldDeferBoardExtras === 'function' && bdShouldDeferBoardExtras()) {
    bdScheduleBoardUpdates(16);
    return;
  }
  const state = _bdDirtyState;
  if (!bdDirtyHasWork(state)) return;
  _bdDirtyState = bdCreateEmptyDirtyState();
  if (state.scopeKey !== bdCurrentDirtyScopeKey()) return;
  const started = typeof bdPerfStart === 'function' ? bdPerfStart('bdFlushBoardUpdates') : 0;
  if (state.needsFullRender) {
    bdFlushDirtyFullRender(state, started);
    return;
  }
  if (bdDirtyShouldUseFullRender(state)) {
    state.fullRenderReason = state.fullRenderReason || 'dirty-node-threshold';
    bdFlushDirtyFullRender(state, started);
    return;
  }
  const rendered = bdFlushDirtyNodes(state);
  bdFlushDirtyMovedNodes(state, rendered);
  if (typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive()) {
    if (state.dirtyNodeIds.size || state.dirtyMovedNodeIds.size) {
      if (typeof bdMassiveBuildSpatialIndex === 'function') bdMassiveBuildSpatialIndex();
    }
    if (typeof bdScheduleMassiveCanvasDraw === 'function') bdScheduleMassiveCanvasDraw();
  }
  const measurements = bdFlushDirtySelection(state, rendered);
  bdFlushDirtyConnections(state, measurements);
  bdFlushDirtyFrames(state);
  bdFlushDirtyComments(state);
  bdFlushDirtyMinimap(state);
  bdFlushDirtyBoardUi(state);
  if (typeof bdPerfEnd === 'function') {
    bdPerfEnd('bdFlushBoardUpdates', started, bdDirtyMeta(state));
  }
}

function bdDirtyHasWork(state) {
  return state.needsFullRender
    || state.dirtyNodeIds.size
    || state.dirtyMovedNodeIds.size
    || state.dirtyConnIds.size
    || state.dirtyConnNodeIds.size
    || state.dirtySelectionIds.size
    || state.dirtyCommentNodeIds.size
    || state.dirtyFrameIds.size
    || state.dirtySelection
    || state.dirtyFrames
    || state.dirtyMinimap
    || state.dirtyBoardUi
    || state.dirtyCommentsAll
    || state.dirtyDetailPanel;
}

function bdDirtyShouldUseFullRender(state) {
  const total = (typeof bd !== 'undefined' && bd?.nodes) ? bd.nodes.length : 0;
  if (!total) return false;
  // 小さいボードの1個の編集で、変更のない隣の本文まで作り直さない。
  if (total > 1 && state.dirtyNodeIds.size === 1) return false;
  return state.dirtyNodeIds.size >= Math.max(1, Math.ceil(total * BD_DIRTY_FULL_RENDER_NODE_RATIO));
}

function bdFlushDirtyFullRender(state, started) {
  const reason = state.fullRenderReason || [...state.reasons][0] || 'dirty-fallback';
  if (typeof bdPerfEnd === 'function') bdPerfEnd('bdFlushBoardUpdates', started, 'full-render reason=' + reason);
  if (typeof bdRunFullRender === 'function') bdRunFullRender(reason);
  else if (typeof bdRender === 'function') bdRender();
}

function bdFlushDirtyNodes(state) {
  const rendered = new Set();
  if (!state.dirtyNodeIds.size) return rendered;
  const isMassive = typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive();
  const ctx = typeof bdCreateRenderContext === 'function' ? bdCreateRenderContext() : null;
  for (const nodeId of state.dirtyNodeIds) {
    if (isMassive && !document.getElementById('bdn-' + nodeId)) {
      rendered.add(nodeId);
      continue;
    }
    const ok = typeof bdReplaceNodeElement === 'function'
      ? bdReplaceNodeElement(nodeId, { renderContext: ctx })
      : false;
    if (!ok) {
      if (isMassive) {
        rendered.add(nodeId);
        continue;
      }
      state.needsFullRender = true;
      state.fullRenderReason = 'node-replace-fallback:' + nodeId;
      bdRequestFullRender(state.fullRenderReason);
      continue;
    }
    rendered.add(nodeId);
  }
  return rendered;
}

function bdFlushDirtyMovedNodes(state, rendered) {
  state.dirtyMovedNodeIds.forEach(nodeId => {
    if (rendered.has(nodeId)) return;
    if (typeof bdUpdateNodePosition === 'function') bdUpdateNodePosition(nodeId);
  });
}

function bdFlushDirtySelection(state, rendered, historyMeasurements) {
  const ids = new Set([...state.dirtySelectionIds, ...rendered]);
  if (state.dirtySelection && bd?.selected) bd.selected.forEach(id => ids.add(id));
  if (!ids.size && !state.dirtySelection) return;
  bdApplySelectionDomClass();
  if (typeof bdRemoveSelectionUiForMissingNodes === 'function') bdRemoveSelectionUiForMissingNodes();
  // 移動確定だけの同期更新では、選択枠の配置に使った寸法を線とグループにも渡す。
  const measurements = state.reasons?.size === 1 && state.reasons.has('drag-end') && state.dirtyMovedNodeIds?.size
    && (state.dirtyConnIds?.size || bd.selected?.size > 1) ? new Map() : historyMeasurements;
  ids.forEach(id => {
    if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(id, undefined, undefined, measurements);
    else if (typeof bdSyncSelectionRectForNode === 'function') bdSyncSelectionRectForNode(id);
  });
  const layer = document.getElementById('bd-resize-layer');
  if (layer && typeof _bdSyncGroupAnchors === 'function') _bdSyncGroupAnchors(layer, undefined, measurements);
  return measurements;
}

function bdFlushDirtyConnections(state, measurements) {
  const connCount = (typeof bd !== 'undefined' && bd?.connections) ? bd.connections.length : 0;
  const connIds = new Set(state.dirtyConnIds);
  if (connIds.size && connCount && connIds.size >= Math.max(1, Math.ceil(connCount * BD_DIRTY_FULL_DRAW_CONN_RATIO))) {
    if (typeof bdDrawConns === 'function') bdDrawConns({ reason: 'dirty-conn-threshold', measurements });
    return;
  }
  if (connIds.size && typeof bdDrawConns === 'function') {
    bdDrawConns({ connIds: [...connIds], reason: 'dirty', measurements });
    return;
  }
  if (state.dirtyConnNodeIds.size && typeof bdDrawConns === 'function') {
    bdDrawConns({ nodeIds: [...state.dirtyConnNodeIds], reason: 'dirty-nodes', measurements });
  }
}

function bdFlushDirtyFrames(state) {
  if (typeof bdDrawFrames !== 'function') return;
  if (state.dirtyFrames) {
    bdDrawFrames();
    return;
  }
  if (state.dirtyFrameIds.size) bdDrawFrames({ groupIds: [...state.dirtyFrameIds] });
}

function bdFlushDirtyComments(state) {
  const container = document.getElementById('bd-nodes');
  if (typeof CommentBadges === 'undefined' || !bd?.path || !container) return;
  if (state.dirtyCommentsAll) {
    try { CommentBadges.refreshBoard(bd.path, container); } catch {}
    return;
  }
  if (!state.dirtyCommentNodeIds.size) return;
  try {
    CommentBadges.refreshBoard(bd.path, container, { cardIds: [...state.dirtyCommentNodeIds] });
  } catch {}
}

function bdFlushDirtyMinimap(dirtyState) {
  if (!dirtyState.dirtyMinimap || typeof bdUpdateMinimap !== 'function') return;
  const pane = typeof bdGetMinimapPane === 'function' ? bdGetMinimapPane() : document.getElementById('gb-preview-pane');
  if (!pane || (typeof state !== 'undefined' && state.view !== 'board')) return;
  if (typeof bdShouldRenderMinimapInPreviewPane === 'function' && !bdShouldRenderMinimapInPreviewPane(pane)) return;
  // ノード/接続/スタイル更新系の dirty はキャッシュも無効化 (bdTransform からの pure transform 呼び出しと区別する)
  if (typeof bdInvalidateMinimapCache === 'function') bdInvalidateMinimapCache();
  bdUpdateMinimap();
}

function bdFlushDirtyBoardUi(state) {
  if (!state.dirtyBoardUi && !state.dirtyDetailPanel) return;
  if (state.dirtyDetailPanel && typeof bdSyncBoardUi === 'function') {
    bdSyncBoardUi(false);
    return;
  }
  if (state.dirtyBoardUi && typeof bdRefreshBoardToolbar === 'function') bdRefreshBoardToolbar();
}

function bdDirtyMeta(state) {
  const reasons = [...state.reasons].slice(0, 5).join(',');
  return `nodes=${state.dirtyNodeIds.size} moved=${state.dirtyMovedNodeIds.size} conns=${state.dirtyConnIds.size} frames=${state.dirtyFrameIds.size} selection=${state.dirtySelectionIds.size} reasons=${reasons}`;
}

// 履歴の差分は同期で完結させる。設定・表示範囲・階層の変化や不明な形は全描画へ戻す。
function bdPlanHistoryRender(s) {
  if (typeof document === 'undefined' || !bd.path || s.historyPath !== bd.path
      || !Array.isArray(s.selectedNodeIds) || !Array.isArray(s.selectedConnIds)
      || bd.editing || bd._mixedSheetViewHost || bd.topicViewDocument?.activeViewRef?.surface === 'sheet'
      || bd.topicViewDocument?.sheetViews?.length || bd._numbering || bd._findQuery || bd.statusFilter
      || bd.displayFilters?.highlightParentChildGroups || bd.hiddenTopicRefs?.length
      || (typeof _bdDrillRoot !== 'undefined' && _bdDrillRoot)
      || (typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive())
      || bd.groups?.length || s.groups?.length || _bdDirtyState.needsFullRender
      || typeof bdShouldDeferBoardExtras !== 'function' || bdShouldDeferBoardExtras()
      || typeof bdReplaceNodeElement !== 'function' || typeof bdFlushDirtySelection !== 'function'
      || typeof bdDrawConns !== 'function' || typeof bdSyncBoardUi !== 'function') return null;
  if ([bd, s].some(b => !Array.isArray(b.nodes) || !Array.isArray(b.connections)
      || b.nodes.length + b.connections.length >= 200)) return null;
  const container = document.getElementById('bd-nodes');
  if (!container?.isConnected || !document.getElementById('bd-svg')
      || document.getElementById('bd-canvas')?.hidden
      || typeof bdGetRenderableNodesContainer !== 'function' || bdGetRenderableNodesContainer() !== container) return null;
  const current = _bdBuildSnapshotObject(false);
  const settings = ({ nodes, connections, selectedNodeIds, selectedConnIds, ...rest }) => JSON.stringify(rest);
  // パンは world の平行移動だけで復元できる。倍率・回転などが違えば全描画する。
  const pan = s.camera && (current.camera.panX !== s.camera.panX || current.camera.panY !== s.camera.panY);
  if (pan) {
    if (typeof bdTransform !== 'function' || !Number.isFinite(s.camera.panX) || !Number.isFinite(s.camera.panY)) return null;
    current.camera.panX = s.camera.panX;
    current.camera.panY = s.camera.panY;
  }
  if (settings(current) !== settings(s)) return null;

  // 同じIDでも内容が変化した要素は交換する。残すDOMのイベントが参照する実体は差し替えない。
  const planList = (before, after) => {
    const valid = item => typeof item?.id === 'string' && !!item.id;
    if (!before.every(valid) || !after.every(valid)) return null;
    const old = new Map(before.map(item => [item.id, item]));
    const next = new Map(after.map(item => [item.id, item]));
    if (old.size !== before.length || next.size !== after.length) return null;
    const shared = before.filter(item => next.has(item.id));
    let index = 0;
    for (const item of after) {
      if (old.has(item.id) && shared[index++].id !== item.id) return null;
    }
    const removed = before.filter(item => !next.has(item.id)).map(item => item.id);
    const changed = new Set(removed);
    const items = after.map(item => {
      const live = old.get(item.id);
      if (live && JSON.stringify(live) === JSON.stringify(item)) return live;
      changed.add(item.id);
      return item;
    });
    return { old, next, items, removed, changed };
  };
  const cards = planList(bd.nodes, s.nodes), lines = planList(bd.connections, s.connections);
  // 差分で描くのは、変わるトピックが少ない時だけ。線は1本ずつ描き直せるので、線の多いトピックを
  // 1枚戻す（消す）だけで全体を描き直さないよう、線の本数は別に数える。
  if (!cards || !lines || cards.changed.size > 6 || lines.changed.size > 24) return null;
  // 自動スタイルの階層は変えない。親変更・子を持つカードの増減や内包の編集は全描画。
  if (bd.nodes.some(n => n.collapsed) || s.nodes.some(n => n.collapsed)) return null;
  const nested = n => n?.container || n?.contained;
  const touchesContainer = id => nested(cards.old.get(id)) || nested(cards.next.get(id));
  const parents = new Set(), moved = new Map();
  // 1枚の独立トピックを枠に入れる／戻す場合。枠の中のDOMは親が生成する。
  // 多段の内包や既存のツリーの組み替えは全描画のままにする。
  const reparented = new Set(), containers = new Set();
  // 枠の中だけで完結する変更（中のトピックの文字・位置・増減、枠そのものの移動）は、
  // 枠を1つ描き直せば中のDOMも作り直される。枠の出入りや枠同士の組み替えは上の経路か全描画のまま。
  const framed = new Set(), frameRoots = new Set();
  const frameRootOf = id => {
    let node = cards.next.get(id) || cards.old.get(id), guard = 0;
    while (node?.contained && node.parent && guard++ < 64) node = cards.next.get(node.parent) || cards.old.get(node.parent);
    return node && !node.contained ? node.id : null;
  };
  const frameRootOk = id => {
    const before = cards.old.get(id), after = cards.next.get(id);
    return !!before && !!after && !before.contained && !after.contained && !!before.container && !!after.container
      && !reparented.has(id) && !containers.has(id);
  };
  const leaf = id => !bd.nodes.some(n => n.parent === id) && !s.nodes.some(n => n.parent === id);
  for (const id of cards.changed) {
    const old = cards.old.get(id), next = cards.next.get(id);
    if (!old || !next || !!old.contained === !!next.contained) continue;
    const outer = old.contained ? next : old, inner = old.contained ? old : next;
    const root = inner.parent, before = cards.old.get(root), after = cards.next.get(root);
    if (reparented.size || outer.parent || outer.container || inner.container || !leaf(id)
        || !before || !after || before.contained || after.contained || before.parent || after.parent
        || !(old.contained ? before : after).container
        || [...bd.nodes, ...s.nodes].some(n => n.parent === root && n.id !== id)
        || ![outer.x, outer.y, inner.x, inner.y].every(Number.isFinite)) return null;
    const body = ({ x, y, parent, contained, ...rest }) => JSON.stringify(rest);
    const frame = ({ container, _rw, _rh, ...rest }) => JSON.stringify(rest);
    if (body(old) !== body(next) || frame(before) !== frame(after)) return null;
    reparented.add(id);
    containers.add(root);
    parents.add(root);
  }
  for (const id of cards.changed) {
    const old = cards.old.get(id), next = cards.next.get(id);
    if (reparented.has(id) || containers.has(id)) continue;
    if (touchesContainer(id)) {
      const rootId = frameRootOf(id);
      if (reparented.size || containers.size || !frameRootOk(rootId)) return null;
      if (old && next && (old.parent !== next.parent || !!old.contained !== !!next.contained
          || !!old.container !== !!next.container)) return null;
      if ((!old || !next) && (rootId === id
          || bd.nodes.some(n => n.parent === id) || s.nodes.some(n => n.parent === id))) return null;
      frameRoots.add(rootId);
      if (rootId !== id) {
        framed.add(id);
        parents.add(rootId);
        continue;
      }
    }
    if (!old || !next) {
      if (bd.nodes.some(n => n.parent === id) || s.nodes.some(n => n.parent === id)) return null;
      const parent = (old || next).parent;
      if (parent && touchesContainer(parent)) {
        const rootId = frameRootOf(parent);
        if (reparented.size || containers.size || !frameRootOk(rootId)) return null;
        frameRoots.add(rootId);
        parents.add(rootId);
      } else if (parent) parents.add(parent);
      continue;
    }
    if (old.parent !== next.parent) return null;
    // 最初の子を追加した時の既定の展開方向も、親と新しい子だけに影響する。
    if (!old.parent && old.structure !== next.structure && (!old.structure || !next.structure)
        && ['mindmap', 'flowchart'].includes(old.structure || next.structure)
        && !bd.nodes.some(n => n.parent === id && cards.next.has(n.id))
        && !s.nodes.some(n => n.parent === id && cards.old.has(n.id))) {
      const withoutStructure = ({ structure, ...rest }) => JSON.stringify(rest);
      if (withoutStructure(old) === withoutStructure(next)) continue;
    }
    if (JSON.stringify({ ...old, x: next.x, y: next.y }) === JSON.stringify(next)) moved.set(id, next);
    else if (JSON.stringify({ ...old, text: next.text, _rw: next._rw, _rh: next._rh }) !== JSON.stringify(next)) return null;
  }
  const inFrame = id => frameRoots.size > 0 && frameRoots.has(frameRootOf(id));
  // 変わらない枠・枠の中のトピックは、線の端や選択の対象になっても描き直す必要がない（線と選択の表示は
  // 今あるDOMを測って描く）。差分で扱えないのは、枠に関わるトピック自体が上のどの経路にも乗らずに変わる時だけ。
  const unsupported = id => cards.changed.has(id) && touchesContainer(id)
    && !reparented.has(id) && !containers.has(id) && !inFrame(id);
  for (const id of parents) if (!cards.old.has(id) || !cards.next.has(id) || unsupported(id)) return null;
  for (const id of [...current.selectedNodeIds, ...s.selectedNodeIds,
    ..._bdDirtyState.dirtyNodeIds, ..._bdDirtyState.dirtyMovedNodeIds]) if (unsupported(id)) return null;
  for (const node of bd.nodes) {
    if (cards.changed.has(node.id)) continue;
    const parent = document.getElementById('bdn-' + node.id)?.parentNode;
    if (node.contained) {
      if (!cards.old.get(node.parent)?.container || !parent?.classList.contains('bd-inner-nodes')
          || parent.parentNode !== document.getElementById('bdn-' + node.parent)) return null;
    } else if (parent !== container) return null;
  }
  const connIds = new Set([...lines.changed, ...current.selectedConnIds, ...s.selectedConnIds]);
  const previousEndpointPairs = [];
  for (const c of bd.connections) {
    if (lines.changed.has(c.id)) previousEndpointPairs.push({
      fromKey: bdConnectionEndpointKey(c, 'from'), toKey: bdConnectionEndpointKey(c, 'to'),
    });
  }
  for (const c of lines.items) {
    // 自由線は描画側と同じく、カード指定がない端だけ座標を使う。
    // IDがある端は、古い座標が残っていても参照切れを見逃さない。
    if (c.from ? !cards.next.has(c.from) : !bdConnectionHasEndpoint(c, 'from')) return null;
    if (c.to ? !cards.next.has(c.to) : !bdConnectionHasEndpoint(c, 'to')) return null;
    if (cards.changed.has(c.from) || cards.changed.has(c.to) || parents.has(c.from) || parents.has(c.to)
        || (c.from && inFrame(c.from)) || (c.to && inFrame(c.to))) connIds.add(c.id);
  }
  for (const id of connIds) {
    for (const c of [lines.old.get(id), lines.next.get(id)]) {
      if (c && (unsupported(c.from) || unsupported(c.to))) return null;
    }
  }
  return { cards, lines, parents, reparented, framed, moved, connIds, previousEndpointPairs, selected: current.selectedNodeIds, pan: pan ? current.camera : null };
}

// 追加・移動の直後に取り消したカードを、予約済みの描画が再度探して全描画へ戻らないようにする。
function bdPruneMissingHistoryUpdates() {
  if (_bdDirtyState.scopeKey !== bdCurrentDirtyScopeKey()) return;
  const { dirtyNodeIds, dirtyMovedNodeIds } = _bdDirtyState;
  if (!dirtyNodeIds.size && !dirtyMovedNodeIds.size) return;
  const existing = new Set(bd.nodes.map(n => n.id));
  for (const ids of [dirtyNodeIds, dirtyMovedNodeIds]) {
    for (const id of ids) if (!existing.has(id)) ids.delete(id);
  }
}

function bdRenderHistoryChanges(plan) {
  const { cards, parents, moved, connIds, previousEndpointPairs, selected } = plan;
  bdInvalidateConnectionRuntimeIndex();
  bdPrepareDirtyScope();
  if (plan.pan) {
    bd.panX = plan.pan.panX;
    bd.panY = plan.pan.panY;
    bdTransform();
  }
  for (const id of cards.removed) bdRemoveNodeRender(id);
  for (const id of plan.reparented) bdRemoveNodeRender(id);
  const replaced = new Set(parents);
  for (const id of cards.changed) {
    if (!cards.next.has(id) || (plan.reparented.has(id) && cards.next.get(id).contained)) continue;
    // 枠の中のトピックは、枠（parents に入っている）を描き直す時に一緒に作り直される。
    if (plan.framed?.has(id)) continue;
    if (moved.has(id)) {
      if (!bdUpdateNodePosition(cards.old.get(id))) return false;
    } else replaced.add(id);
  }
  const ctx = replaced.size ? bdCreateRenderContext() : null;
  for (const id of replaced) {
    if (!bdReplaceNodeElement(id, { renderContext: ctx })) return false;
  }
  // 移動だけを戻す場合もドラッグ確定と同様、枠と線で同じ実体の寸法を共有する。
  const measurements = moved.size && moved.size === cards.changed.size && connIds.size ? new Map() : undefined;
  bdFlushDirtySelection({ dirtySelection: true, dirtySelectionIds: new Set([...selected, ...cards.changed]) }, replaced, measurements);
  if (connIds.size) bdDrawConns({ connIds, previousEndpointPairs, reason: 'history', measurements });
  if (replaced.size) bdFlushDirtyComments({ dirtyCommentNodeIds: replaced });
  if (typeof bdInvalidateMinimapCache === 'function') bdInvalidateMinimapCache();
  if (typeof bdUpdateMinimap === 'function') bdUpdateMinimap();
  // 選択なし・同一カードの履歴操作にも、再選択時と同じ実体・表示内容の照合を通す。
  const repeat = selected.length === bd.selected.size && (selected.length === 0
    || (selected.length === 1 && bd.selected.has(selected[0])))
    && !bd.selectedConnId && !bd.selectedConnIds?.size;
  bdSyncBoardUi(undefined, repeat);
  return true;
}
