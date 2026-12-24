/* gb-board-performance.js: board perf instrumentation and lightweight mutation helpers */

const BD_PERF_DEBUG_STORAGE_KEY = 'boardPerfDebug';
const BD_FAST_AUTO_LAYOUT_DELAY_MS = 220;
const BD_FAST_SIBLING_AUTO_LAYOUT_DELAY_MS = 420;
const BD_FAST_SIBLING_FULL_RENDER_DELAY_MS = 1800;
const BD_FAST_FULL_RENDER_DELAY_MS = 180;
const BD_FAST_CARD_RENDER_STORAGE_KEY = 'boardFastCardRender';
const BD_FAST_CARD_RENDER_MIN_NODES = 120;
const BD_FAST_CARD_RENDER_MIN_CONNECTIONS = 80;

let _bdFastMutationDepth = 0;
let _bdDeferredExtras = false;
let _bdDeferredExtrasTimer = 0;
let _bdDeferredExtrasRaf = 0;
let _bdDeferredAutoLayoutTimer = 0;
let _bdDeferredAutoLayoutRaf = 0;
let _bdDeferredAutoLayoutRoots = new Set();
let _bdDeferredAutoLayoutDelayMs = 0;
let _bdFullRenderTimer = 0;
let _bdFullRenderRaf = 0;
let _bdFastCardRenderUsed = false;
let _bdPreferredFullRenderDelayMs = 0;
let _bdUndoCoalesceKey = '';
let _bdUndoCoalesceUntil = 0;
let _bdUndoCoalesceTimer = 0;

function bdPerfEnabled() {
  try { return localStorage.getItem(BD_PERF_DEBUG_STORAGE_KEY) === '1'; }
  catch { return false; }
}

function bdPerfStart(label) {
  if (!label || !bdPerfEnabled() || typeof performance === 'undefined') return 0;
  return performance.now();
}

function bdPerfEnd(label, startedAt, meta) {
  if (!startedAt || !bdPerfEnabled() || typeof performance === 'undefined') return;
  const ms = performance.now() - startedAt;
  const counts = (typeof bd !== 'undefined')
    ? `cards=${bd.nodes?.length || 0} lines=${bd.connections?.length || 0}`
    : '';
  const suffix = meta ? ` ${meta}` : '';
  console.debug(`[board-perf] ${label}: ${ms.toFixed(1)}ms ${counts}${suffix}`);
}

function bdBeginFastBoardMutation() {
  _bdFastMutationDepth += 1;
}

function bdEndFastBoardMutation() {
  _bdFastMutationDepth = Math.max(0, _bdFastMutationDepth - 1);
  if (_bdFastMutationDepth !== 0) return;
  if (_bdDeferredAutoLayoutRoots.size > 0) {
    const delayMs = _bdDeferredAutoLayoutDelayMs || undefined;
    _bdDeferredAutoLayoutDelayMs = 0;
    bdScheduleAutoLayouts(delayMs);
  } else if (_bdFastCardRenderUsed) {
    _bdFastCardRenderUsed = false;
    if (typeof bdScheduleBoardUpdates === 'function') bdScheduleBoardUpdates(bdConsumeFullBoardRenderDelay());
    else bdScheduleBoardExtras(bdConsumeFullBoardRenderDelay());
  } else if (_bdDeferredExtras) {
    bdScheduleBoardExtras();
  }
}

function bdShouldDeferBoardExtras() {
  return _bdFastMutationDepth > 0;
}

function bdShouldUseFastCardRender(options = {}) {
  if (typeof document === 'undefined') return false;
  if (typeof bd === 'undefined' || !Array.isArray(bd.nodes)) return false;
  let pref = '';
  try { pref = localStorage.getItem(BD_FAST_CARD_RENDER_STORAGE_KEY) || ''; }
  catch { pref = ''; }
  if (pref === '0') return false;
  if (pref === '1' || options.force === true) return true;
  const nodeCount = bd.nodes.length || 0;
  const connCount = Array.isArray(bd.connections) ? bd.connections.length : 0;
  if (nodeCount < BD_FAST_CARD_RENDER_MIN_NODES) return false;
  return _bdFastMutationDepth > 0 || connCount >= BD_FAST_CARD_RENDER_MIN_CONNECTIONS;
}

function bdMarkFastCardRenderUsed() {
  _bdFastCardRenderUsed = true;
}

function bdAppendFastNode(node, appendResult) {
  if (!node || !node.id || typeof document === 'undefined') return false;
  const container = document.getElementById('bd-nodes');
  if (!container) return false;
  const started = bdPerfStart('bdAppendFastNode');
  const fastCardRender = bdShouldUseFastCardRender({ reason: 'append-fast-node' });
  const ok = typeof bdReplaceNodeElement === 'function'
    ? bdReplaceNodeElement(node, { fastCardRender })
    : false;
  // true には非表示・内包先の描画も含む。通常の実体を配置・計測できた時だけ通知する。
  if (appendResult && ok === true && fastCardRender === false && !bdIsMassiveBoardActive()
      && typeof bdGetBoardElement === 'function' && bdGetBoardElement('nodes') === container) {
    const el = document.getElementById('bdn-' + node.id);
    appendResult.rendered = el?.isConnected === true && el.parentNode === container
      && el.dataset?.cardId === node.id && node._rw > 0 && node._rh > 0;
  }
  if (ok && fastCardRender) {
    bdMarkFastCardRenderUsed();
    // 軽量DOMは入力直後だけに限定し、呼び出し元が予約を忘れても次のflushで必ず
    // 通常のbdRenderNodeへ置き換える。常設アンカーは復活させない。
    if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(node.id, 'fast-node-normalize');
  }
  bdPerfEnd('bdAppendFastNode', started, fastCardRender ? 'fast-card-render=1' : '');
  return !!ok;
}

let _bdFastNodeIndex = null;
let _bdFastChildrenIndex = null;
let _bdFastIndexSource = null;
let _bdFastIndexLength = -1;

function bdInvalidateFastBoardIndexes() {
  _bdFastNodeIndex = null;
  _bdFastChildrenIndex = null;
  _bdFastIndexSource = null;
  _bdFastIndexLength = -1;
}

function bdEnsureFastBoardIndexes() {
  const nodes = (typeof bd !== 'undefined' && Array.isArray(bd.nodes)) ? bd.nodes : [];
  if (_bdFastNodeIndex && _bdFastIndexSource === nodes && _bdFastIndexLength === nodes.length) {
    return { nodes: _bdFastNodeIndex, children: _bdFastChildrenIndex };
  }
  const nodeIndex = new Map();
  const childIndex = new Map();
  nodes.forEach(node => {
    if (!node?.id) return;
    nodeIndex.set(node.id, node);
    if (!node.contained && node.parent) {
      if (!childIndex.has(node.parent)) childIndex.set(node.parent, []);
      childIndex.get(node.parent).push(node);
    }
  });
  _bdFastNodeIndex = nodeIndex;
  _bdFastChildrenIndex = childIndex;
  _bdFastIndexSource = nodes;
  _bdFastIndexLength = nodes.length;
  return { nodes: nodeIndex, children: childIndex };
}

function bdFastNodeById(nodeId) {
  if (typeof bd === 'undefined' || !nodeId) return null;
  return bdEnsureFastBoardIndexes().nodes.get(nodeId) || null;
}

function bdFastChildren(parentId) {
  if (typeof bd === 'undefined') return [];
  return bdEnsureFastBoardIndexes().children.get(parentId) || [];
}

function bdFastSubtreeIds(rootId) {
  if (typeof bd === 'undefined' || !rootId) return [];
  const root = bdFastNodeById(rootId);
  if (!root || root.contained) return [];
  const result = [];
  const stack = [rootId];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const node = bdFastNodeById(id);
    if (!node || node.contained) continue;
    result.push(id);
    bdFastChildren(id).forEach(child => stack.push(child.id));
  }
  return result;
}

function bdFastNodeBounds(nodeOrId) {
  const node = typeof nodeOrId === 'string' ? bdFastNodeById(nodeOrId) : nodeOrId;
  if (!node || node.contained) return null;
  const el = typeof document !== 'undefined' ? document.getElementById('bdn-' + node.id) : null;
  const x = Number(node.x) || 0;
  const y = Number(node.y) || 0;
  const w = el?.offsetWidth || node._rw || node.w || 160;
  const h = el?.offsetHeight || node._rh || node.h || 36;
  return { x1: x, y1: y, x2: x + w, y2: y + h, w, h };
}

function bdFastSubtreeBounds(rootId) {
  const ids = bdFastSubtreeIds(rootId);
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  ids.forEach(id => {
    const b = bdFastNodeBounds(id);
    if (!b) return;
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  });
  return Number.isFinite(x1) ? { x1, y1, x2, y2, w: x2 - x1, h: y2 - y1 } : null;
}

function bdFastMoveSubtree(rootId, dx, dy, movedIds) {
  const shiftX = Number(dx) || 0;
  const shiftY = Number(dy) || 0;
  if (Math.abs(shiftX) < 0.01 && Math.abs(shiftY) < 0.01) return;
  bdFastSubtreeIds(rootId).forEach(id => {
    const node = bdFastNodeById(id);
    if (!node) return;
    node.x = (Number(node.x) || 0) + shiftX;
    node.y = (Number(node.y) || 0) + shiftY;
    movedIds?.add(id);
    const el = typeof document !== 'undefined' ? document.getElementById('bdn-' + id) : null;
    if (el) {
      el.style.left = node.x + 'px';
      el.style.top = node.y + 'px';
    }
  });
}

function bdFastSiblingLayoutAxis(direction) {
  return (direction === 'down' || direction === 'up') ? 'x' : 'y';
}

function bdFastShiftFollowingSiblings(parentId, anchorId, axis, gap, movedIds) {
  const siblings = bdFastChildren(parentId);
  const anchorIndex = siblings.findIndex(node => node.id === anchorId);
  if (anchorIndex < 0) return false;
  const anchorBounds = bdFastSubtreeBounds(anchorId);
  if (!anchorBounds) return false;
  let cursor = (axis === 'y' ? anchorBounds.y2 : anchorBounds.x2) + gap;
  for (let i = anchorIndex + 1; i < siblings.length; i += 1) {
    const next = siblings[i];
    const bounds = bdFastSubtreeBounds(next.id);
    if (!bounds) continue;
    const start = axis === 'y' ? bounds.y1 : bounds.x1;
    const delta = cursor - start;
    if (delta > 0.01) {
      if (axis === 'y') bdFastMoveSubtree(next.id, 0, delta, movedIds);
      else bdFastMoveSubtree(next.id, delta, 0, movedIds);
    }
    const nextBounds = bdFastSubtreeBounds(next.id) || bounds;
    cursor = (axis === 'y' ? nextBounds.y2 : nextBounds.x2) + gap;
  }
  return true;
}

function bdFastPropagateSiblingExpansion(parentId, axis, gap, movedIds) {
  let branchId = parentId;
  let branch = bdFastNodeById(branchId);
  let guard = 0;
  while (branch?.parent && guard < 100) {
    bdFastShiftFollowingSiblings(branch.parent, branchId, axis, gap, movedIds);
    branchId = branch.parent;
    branch = bdFastNodeById(branchId);
    guard += 1;
  }
}

function bdApplySiblingDifferentialLayout(options = {}) {
  if (typeof bd === 'undefined' || typeof document === 'undefined') return { applied: false };
  const sibling = options.sibling || options.node || null;
  const selectedNode = options.selectedNode || null;
  const parentId = options.parentId || sibling?.parent || '';
  if (!sibling?.id || !selectedNode?.id || !parentId) return { applied: false };

  const started = bdPerfStart('bdSiblingDiffLayout');
  const axis = bdFastSiblingLayoutAxis(options.direction || 'right');
  const gap = Number.isFinite(+options.gap) ? Math.max(0, +options.gap) : 40;
  const movedIds = new Set();
  const selectedBounds = bdFastSubtreeBounds(selectedNode.id);
  let siblingBounds = bdFastSubtreeBounds(sibling.id);
  if (!selectedBounds || !siblingBounds) return { applied: false };

  if (axis === 'y') {
    bdFastMoveSubtree(sibling.id, 0, selectedBounds.y2 + gap - siblingBounds.y1, movedIds);
  } else {
    bdFastMoveSubtree(sibling.id, selectedBounds.x2 + gap - siblingBounds.x1, 0, movedIds);
  }

  bdFastShiftFollowingSiblings(parentId, sibling.id, axis, gap, movedIds);
  bdFastPropagateSiblingExpansion(parentId, axis, gap, movedIds);

  movedIds.add(sibling.id);
  if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved([...movedIds], 'sibling-diff');
  if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty([sibling.id], 'sibling-diff');
  if (typeof bdMarkExtrasDirty === 'function') bdMarkExtrasDirty({ frames: true, minimap: true, boardUi: true, comments: [sibling.id] }, 'sibling-diff');
  if (typeof bdDrawConns === 'function') bdDrawConns({ nodeIds: [...movedIds], reason: 'sibling-diff' });
  if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(sibling.id);
  else if (typeof bdSyncSelectionRectForNode === 'function') bdSyncSelectionRectForNode(sibling.id);
  bdPerfEnd('bdSiblingDiffLayout', started, `moved=${movedIds.size}`);
  return { applied: true, movedIds: [...movedIds], axis };
}

function bdExpandConnectionIdsForSharedPairs(connIds, previousEndpointPairs) {
  const ids = new Set(connIds || []);
  if (typeof bd === 'undefined' || !ids.size) return ids;
  const keyOf = (conn, side) => (typeof bdConnectionEndpointKey === 'function')
    ? bdConnectionEndpointKey(conn, side)
    : (side === 'from' ? ('node:' + (conn?.from || '')) : ('node:' + (conn?.to || '')));
  const pairKeys = new Set();
  const addPair = (a, b) => {
    if (!a || !b || a === 'none' || b === 'none') return;
    pairKeys.add(`${a}\u0000${b}`);
    pairKeys.add(`${b}\u0000${a}`);
  };
  const extraPairs = Array.isArray(previousEndpointPairs) || previousEndpointPairs instanceof Set ? [...previousEndpointPairs] : [];
  extraPairs.forEach(pair => {
    if (typeof pair === 'string') {
      pairKeys.add(pair);
      return;
    }
    addPair(pair?.fromKey || pair?.from, pair?.toKey || pair?.to);
  });
  bd.connections.forEach(conn => {
    if (!ids.has(conn.id)) return;
    const a = keyOf(conn, 'from');
    const b = keyOf(conn, 'to');
    addPair(a, b);
  });
  if (!pairKeys.size) return ids;
  bd.connections.forEach(conn => {
    if (pairKeys.has(`${keyOf(conn, 'from')}\u0000${keyOf(conn, 'to')}`)) ids.add(conn.id);
  });
  return ids;
}

function bdNormalizePartialConnectionIds(options) {
  if (typeof bd === 'undefined' || !options) return null;
  let connIds = [];
  let previousEndpointPairs = [];
  if (typeof options === 'string') connIds = [options];
  else if (Array.isArray(options)) connIds = options;
  else if (options instanceof Set) connIds = [...options];
  else {
    if (options.connIds instanceof Set) connIds = [...options.connIds];
    else if (Array.isArray(options.connIds)) connIds = options.connIds;
    else if (options.nodeIds instanceof Set || Array.isArray(options.nodeIds)) {
      const nodeIds = new Set([...(options.nodeIds || [])].filter(Boolean));
      bd.connections.forEach(conn => {
        if (nodeIds.has(conn.from) || nodeIds.has(conn.to)) connIds.push(conn.id);
      });
    } else {
      return null;
    }
    if (Array.isArray(options.previousEndpointPairs)) previousEndpointPairs = options.previousEndpointPairs;
    else if (options.previousEndpointPair) previousEndpointPairs = [options.previousEndpointPair];
  }
  const ids = new Set(connIds.filter(Boolean));
  if (!ids.size) return ids;
  return bdExpandConnectionIdsForSharedPairs(ids, previousEndpointPairs);
}

function bdRemoveConnectionRender(svg, defs, connId) {
  if (!svg || !connId) return;
  const id = String(connId);
  const renderClasses = '.bd-conn-path, .bd-conn-hit, .bd-conn-arrow, .bd-conn-selection, .bd-conn-selection-dot, .bd-conn-selection-handle, .bd-anchor-candidate, .bd-curve-handle, .bd-curve-handle-line, .bd-conn-label-path';
  const overlay = typeof _bdConnSelectionOverlay === 'function' ? _bdConnSelectionOverlay(svg) : null;
  const rendered = [...svg.querySelectorAll(renderClasses), ...(overlay && overlay !== svg ? overlay.querySelectorAll(renderClasses) : [])];
  rendered.forEach(el => {
    if (el.dataset?.connId === id || el._connId === id || el._connData?.id === id
      || el.id === `bd-path-${id}` || el.id === `bd-sel-back-${id}` || el.id === `bd-sel-front-${id}`) {
      el.remove();
    }
  });
  document.querySelectorAll('.bd-conn-label').forEach(label => {
    if (label.dataset?.connId === id) label.remove();
  });
  if (defs) {
    defs.querySelectorAll('marker').forEach(marker => {
      if (marker.dataset?.connId === id
        || marker.id === `bd-arrow-${id}`
        || marker.id === `bd-arrow-start-${id}`
        || marker.id === `bd-arrow-end-${id}`) {
        marker.remove();
      }
    });
  }
}

function bdResolveSelectionUiContext(nodeId, preferredNodeEl) {
  if (!nodeId || typeof document === 'undefined') return { root: null, layer: null, nodeEl: null };
  const suppliedNode = preferredNodeEl?.isConnected ? preferredNodeEl : null;
  const suppliedRoot = suppliedNode?.closest?.('.gb-canvas-root') || null;
  const root = suppliedRoot
    || (typeof bdGetActiveBoardRoot === 'function' ? bdGetActiveBoardRoot() : document);
  const safeId = MeldexEscape.cssIdent(nodeId);
  // 同じボードルートからカードとリサイズレイヤーを取得する。文書全体の重複IDを
  // 個別に検索すると、サブパネル等に別ボードDOMがある場合に別々の面を組み合わせてしまう。
  const layer = root?.querySelector?.('[data-bd-role="resize-layer"], #bd-resize-layer')
    || (root === document ? document.getElementById?.('bd-resize-layer') : null);
  const nodeEl = suppliedNode || root?.querySelector?.(`#bdn-${safeId}`)
    || (root === document ? document.getElementById?.('bdn-' + nodeId) : null);
  return { root, layer, nodeEl };
}

function bdSyncSelectionRectForNode(nodeOrId, preferredNodeEl, measuredSize, resolvedContext) {
  const node = typeof nodeOrId === 'string'
    ? bdFastNodeById(nodeOrId)
    : nodeOrId;
  if (!node || !node.id || node.contained || typeof document === 'undefined') return false;
  const { layer, nodeEl: el } = resolvedContext || bdResolveSelectionUiContext(node.id, preferredNodeEl);
  if (!layer || !el || !el.isConnected) return false;
  const started = bdPerfStart('bdSyncSelectionRectForNode');
  const isSelected = typeof bd !== 'undefined' && bd.selected && bd.selected.has(node.id);
  const width = isSelected ? (measuredSize?.width ?? el.offsetWidth) : 0;
  const height = isSelected ? (measuredSize?.height ?? el.offsetHeight) : 0;
  const safeId = MeldexEscape.cssIdent(node.id);
  let rect = layer.querySelector(`.bd-selection-rect[data-node-id="${safeId}"]`);
  if (!rect) {
    rect = document.createElement('div');
    rect.className = 'bd-selection-rect';
    rect.dataset.nodeId = node.id;
    layer.appendChild(rect);
  }
  const isEditing = el.classList.contains('bd-editing');
  rect.classList.toggle('is-visible', isSelected);
  rect.classList.toggle('is-editing', isEditing);
  if (isSelected) {
    const offset = 4;
    rect.style.left = `${node.x - offset}px`;
    rect.style.top = `${node.y - offset}px`;
    rect.style.width = `${width + offset * 2}px`;
    rect.style.height = `${height + offset * 2}px`;
  }
  bdPerfEnd('bdSyncSelectionRectForNode', started);
  return true;
}

function bdPositionResizeHandles(layer, node, width, height, selected, handles) {
  if (!selected || node.minimized || node.locked) {
    handles.forEach(handle => handle.remove());
    return;
  }
  const byCorner = new Map(Array.from(handles, handle => [handle.dataset.corner, handle]));
  for (const corner of ['se', 'sw', 'ne', 'nw']) {
    let handle = byCorner.get(corner);
    if (!handle) {
      handle = document.createElement('div');
      handle.className = 'bd-resize is-visible';
      handle.dataset.nodeId = node.id;
      handle.dataset.corner = corner;
      layer.appendChild(handle);
    }
    handle.style.left = (node.x + (corner.endsWith('e') ? width : 0)) + 'px';
    handle.style.top = (node.y + (corner.startsWith('s') ? height : 0)) + 'px';
  }
}

function bdSyncResizeHandleForNode(nodeOrId, preferredNodeEl, measurements, recordMeasurements) {
  const node = typeof nodeOrId === 'string'
    ? bdFastNodeById(nodeOrId)
    : nodeOrId;
  if (!node || !node.id || node.contained || typeof document === 'undefined') return false;
  const context = bdResolveSelectionUiContext(node.id, preferredNodeEl);
  const { layer, nodeEl: el } = context;
  if (!layer || !el || !el.isConnected) return false;
  const started = bdPerfStart('bdSyncResizeHandleForNode');
  const isSelected = typeof bd !== 'undefined' && bd.selected?.has(node.id);
  const measuredSize = isSelected ? measurements?.get(el) ?? { width: el.offsetWidth, height: el.offsetHeight } : null;
  if (measuredSize && recordMeasurements) recordMeasurements.set(el, measuredSize);
  // 埋め込み先が別ルートなら、枠のレイヤーは従来どおりカード側から引き直す。
  const sameRoot = context.root !== document && el.closest?.('.gb-canvas-root') === context.root;
  bdSyncSelectionRectForNode(node, el, measuredSize, sameRoot ? context : null);
  const safeId = MeldexEscape.cssIdent(node.id);
  const handles = layer.querySelectorAll('.bd-resize[data-node-id="' + safeId + '"]');
  bdPositionResizeHandles(layer, node, measuredSize?.width, measuredSize?.height, isSelected, handles);
  bdPerfEnd('bdSyncResizeHandleForNode', started);
  return true;
}

function bdRemoveSelectionUiForMissingNodes() {
  const root = typeof bdGetActiveBoardRoot === 'function' ? bdGetActiveBoardRoot() : document;
  const layer = root?.querySelector?.('[data-bd-role="resize-layer"], #bd-resize-layer')
    || (root === document ? document.getElementById?.('bd-resize-layer') : null);
  if (!layer || typeof bd === 'undefined') return;
  const liveIds = new Set((bd.nodes || []).filter(node => node && !node.contained).map(node => node.id));
  layer.querySelectorAll('.bd-resize[data-node-id], .bd-selection-rect[data-node-id]').forEach(el => {
    const safeId = MeldexEscape.cssIdent(el.dataset.nodeId);
    const nodeEl = root?.querySelector?.(`#bdn-${safeId}`)
      || (root === document ? document.getElementById?.('bdn-' + el.dataset.nodeId) : null);
    if (!liveIds.has(el.dataset.nodeId) || !nodeEl) el.remove();
  });
}

function bdRequestBoardExtras(delayMs) {
  _bdDeferredExtras = true;
  if (_bdFastMutationDepth > 0) return;
  bdScheduleBoardExtras(delayMs);
}

function bdPreferFullBoardRenderDelay(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : 0;
  if (delay > _bdPreferredFullRenderDelayMs) _bdPreferredFullRenderDelayMs = delay;
}

function bdConsumeFullBoardRenderDelay(fallbackDelayMs) {
  const delay = _bdPreferredFullRenderDelayMs || fallbackDelayMs;
  _bdPreferredFullRenderDelayMs = 0;
  return delay;
}

function bdClearBoardExtrasTimer() {
  clearTimeout(_bdDeferredExtrasTimer);
  _bdDeferredExtrasTimer = 0;
  if (_bdDeferredExtrasRaf) {
    cancelAnimationFrame(_bdDeferredExtrasRaf);
    _bdDeferredExtrasRaf = 0;
  }
}

function bdScheduleBoardExtras(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : 120;
  bdClearBoardExtrasTimer();
  _bdDeferredExtrasTimer = setTimeout(() => {
    _bdDeferredExtrasTimer = 0;
    _bdDeferredExtrasRaf = requestAnimationFrame(() => {
      _bdDeferredExtrasRaf = 0;
      bdFlushBoardExtras();
    });
  }, delay);
}

function bdFlushBoardExtras() {
  if (_bdFastMutationDepth > 0) {
    bdRequestBoardExtras();
    return;
  }
  _bdDeferredExtras = false;
  const started = bdPerfStart('bdFlushBoardExtras');
  const container = document.getElementById('bd-nodes');
  if (typeof bdMarkExtrasDirty === 'function') {
    const selectedIds = bd?.selected ? [...bd.selected] : [];
    if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(selectedIds, 'legacy-extras');
    bdMarkExtrasDirty({ frames: true, minimap: true, boardUi: true, comments: selectedIds }, 'legacy-extras');
    if (typeof bdScheduleBoardUpdates === 'function') bdScheduleBoardUpdates();
    bdPerfEnd('bdFlushBoardExtras', started, 'delegated');
    return;
  }
  if (typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
  if (typeof bdDrawConns === 'function') bdDrawConns();
  if (typeof bdDrawFrames === 'function') bdDrawFrames();
  if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi();
  if (typeof CommentBadges !== 'undefined' && typeof bd !== 'undefined' && bd.path && container) {
    try { CommentBadges.refreshBoard(bd.path, container); } catch {}
  }
  bdPerfEnd('bdFlushBoardExtras', started);
}

function bdRememberAutoLayoutDelay(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : 0;
  if (delay > _bdDeferredAutoLayoutDelayMs) _bdDeferredAutoLayoutDelayMs = delay;
}

function bdRequestAutoLayout(rootId, delayMs) {
  if (rootId) _bdDeferredAutoLayoutRoots.add(rootId);
  if (_bdFastMutationDepth > 0) {
    bdRememberAutoLayoutDelay(delayMs);
    return;
  }
  bdScheduleAutoLayouts(delayMs);
}

function bdScheduleAutoLayouts(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : BD_FAST_AUTO_LAYOUT_DELAY_MS;
  clearTimeout(_bdDeferredAutoLayoutTimer);
  if (_bdDeferredAutoLayoutRaf) {
    cancelAnimationFrame(_bdDeferredAutoLayoutRaf);
    _bdDeferredAutoLayoutRaf = 0;
  }
  _bdDeferredAutoLayoutTimer = setTimeout(() => {
    _bdDeferredAutoLayoutTimer = 0;
    _bdDeferredAutoLayoutRaf = requestAnimationFrame(() => {
      _bdDeferredAutoLayoutRaf = 0;
      bdFlushAutoLayouts();
    });
  }, delay);
}

function bdSyncConnectionDomOrder() {
  if (typeof bd === 'undefined' || !Array.isArray(bd.connections)) return;
  const svg = document.getElementById('bd-svg');
  if (!svg) return;
  bd.connections.forEach(conn => {
    const id = String(conn?.id || '');
    if (!id) return;
    [...svg.children].forEach(el => {
      if (el.tagName?.toLowerCase() === 'defs') return;
      if (el.dataset?.connId === id || el._connId === id || el._connData?.id === id
        || el.id === `bd-path-${id}` || el.id === `bd-sel-back-${id}` || el.id === `bd-sel-front-${id}`) {
        svg.appendChild(el);
      }
    });
    document.querySelectorAll('.bd-conn-label,.bd-line-comment-badge').forEach(el => {
      if (el.dataset?.connId === id) el.parentNode?.appendChild(el);
    });
  });
}

function bdCancelScheduledAutoLayouts() {
  clearTimeout(_bdDeferredAutoLayoutTimer);
  _bdDeferredAutoLayoutTimer = 0;
  if (_bdDeferredAutoLayoutRaf) {
    cancelAnimationFrame(_bdDeferredAutoLayoutRaf);
    _bdDeferredAutoLayoutRaf = 0;
  }
}

function bdOutermostAutoLayoutRoots(rootIds) {
  if (typeof bd === 'undefined' || !Array.isArray(bd.nodes)) return [...new Set(rootIds || [])];
  const requested = new Set((rootIds || []).filter(Boolean));
  const byId = new Map(bd.nodes.filter(Boolean).map(node => [node.id, node]));
  return [...requested].filter(rootId => {
    const seen = new Set([rootId]);
    let parentId = byId.get(rootId)?.parent;
    while (parentId && !seen.has(parentId)) {
      if (requested.has(parentId)) return false;
      seen.add(parentId);
      parentId = byId.get(parentId)?.parent;
    }
    return true;
  });
}

function bdFlushAutoLayouts(options = {}) {
  const force = options === true || options?.force === true;
  if (_bdFastMutationDepth > 0 && !force) {
    const delayMs = _bdDeferredAutoLayoutDelayMs || undefined;
    _bdDeferredAutoLayoutDelayMs = 0;
    bdScheduleAutoLayouts(delayMs);
    return;
  }
  bdCancelScheduledAutoLayouts();
  const roots = bdOutermostAutoLayoutRoots([..._bdDeferredAutoLayoutRoots]);
  _bdDeferredAutoLayoutRoots.clear();
  _bdDeferredAutoLayoutDelayMs = 0;
  if (!roots.length) {
    if (_bdFastCardRenderUsed) {
      _bdFastCardRenderUsed = false;
      if (typeof bdScheduleBoardUpdates === 'function') bdScheduleBoardUpdates(bdConsumeFullBoardRenderDelay(40));
      else bdScheduleBoardExtras();
    }
    else if (_bdDeferredExtras) bdScheduleBoardExtras();
    return;
  }
  const started = bdPerfStart('bdFlushAutoLayouts');
  if (typeof bdBeginFastBoardMutation === 'function') bdBeginFastBoardMutation();
  try {
    roots.forEach(rootId => {
      const layoutIds = typeof bdFastSubtreeIds === 'function' ? bdFastSubtreeIds(rootId) : [rootId];
      if (typeof bdAutoLayout === 'function') bdAutoLayout(rootId);
      if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved(layoutIds, 'auto-layout');
    });
  } finally {
    if (typeof bdEndFastBoardMutation === 'function') bdEndFastBoardMutation();
  }
  if (typeof bdDirty === 'function') bdDirty();
  if (_bdFastCardRenderUsed) {
    _bdFastCardRenderUsed = false;
    if (typeof bdScheduleBoardUpdates === 'function') bdScheduleBoardUpdates(bdConsumeFullBoardRenderDelay(40));
    else bdScheduleBoardExtras();
  }
  else if (_bdDeferredExtras) bdScheduleBoardExtras();
  bdPerfEnd('bdFlushAutoLayouts', started, `roots=${roots.length}`);
}

function bdScheduleFullBoardRender(delayMs) {
  const delay = Number.isFinite(+delayMs) ? Math.max(0, +delayMs) : BD_FAST_FULL_RENDER_DELAY_MS;
  bdClearBoardExtrasTimer();
  clearTimeout(_bdFullRenderTimer);
  if (_bdFullRenderRaf) {
    cancelAnimationFrame(_bdFullRenderRaf);
    _bdFullRenderRaf = 0;
  }
  _bdFullRenderTimer = setTimeout(() => {
    _bdFullRenderTimer = 0;
    _bdFullRenderRaf = requestAnimationFrame(() => {
      _bdFullRenderRaf = 0;
      bdFlushFullBoardRender();
    });
  }, delay);
}

function bdFlushFullBoardRender() {
  if (_bdFastMutationDepth > 0) {
    bdScheduleFullBoardRender();
    return;
  }
  if (_bdDeferredAutoLayoutRoots.size > 0) {
    if (!_bdDeferredAutoLayoutTimer && !_bdDeferredAutoLayoutRaf) {
      const delayMs = _bdDeferredAutoLayoutDelayMs || BD_FAST_AUTO_LAYOUT_DELAY_MS;
      _bdDeferredAutoLayoutDelayMs = 0;
      bdScheduleAutoLayouts(delayMs);
    }
    return;
  }
  _bdFastCardRenderUsed = false;
  _bdDeferredExtras = false;
  const started = bdPerfStart('bdFlushFullBoardRender');
  if (typeof bdRender === 'function') bdRender();
  bdPerfEnd('bdFlushFullBoardRender', started);
}

function bdClearUndoCoalesce() {
  _bdUndoCoalesceKey = '';
  _bdUndoCoalesceUntil = 0;
  clearTimeout(_bdUndoCoalesceTimer);
  _bdUndoCoalesceTimer = 0;
}

function bdPushUndoCoalesced(key, windowMs) {
  const coalesceKey = String(key || 'default');
  const span = Number.isFinite(+windowMs) ? Math.max(0, +windowMs) : 700;
  const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
  if (_bdUndoCoalesceKey === coalesceKey && now <= _bdUndoCoalesceUntil) {
    _bdUndoCoalesceUntil = now + span;
    clearTimeout(_bdUndoCoalesceTimer);
    _bdUndoCoalesceTimer = setTimeout(bdClearUndoCoalesce, span + 20);
    return false;
  }
  if (typeof bdPushUndo === 'function') bdPushUndo();
  _bdUndoCoalesceKey = coalesceKey;
  _bdUndoCoalesceUntil = now + span;
  clearTimeout(_bdUndoCoalesceTimer);
  _bdUndoCoalesceTimer = setTimeout(bdClearUndoCoalesce, span + 20);
  return true;
}

/* =========================================================================
   M-039: Massive Board Engine (30,000 - 50,000+ topics)
   - O(N) collapsed descendant traversal
   - 512px Spatial Hash Grid for O(1) hit-testing & viewport queries
   - Hybrid Canvas 2D LOD batch renderer (cards + connections)
   - Dynamic DOM windowing + instant on-demand DOM card mounting
   ========================================================================= */

const BD_MASSIVE_BOARD_NODE_THRESHOLD = 400;
const BD_MASSIVE_SPATIAL_CELL_SIZE = 512;
const BD_MASSIVE_DOM_MOUNT_CAP = 160;
const BD_MASSIVE_SELECTED_MOUNT_CAP = 64;
const BD_MASSIVE_PINNED_CAP = 48;

let _bdMassiveSpatialCells = new Map();
let _bdMassiveVisibleNodes = [];
let _bdMassiveNodeBoundsMap = new Map();
let _bdMassiveHiddenIds = new Set();
let _bdMassiveRenderContext = null;
let _bdMassiveMountedIds = new Set();
let _bdMassivePinnedOrder = [];
let _bdMassiveViewportRaf = 0;
let _bdMassiveCanvasRaf = 0;
let _bdOverviewRevision = 0;
let _bdMassiveLastViewportKey = '';

function bdFastCollectCollapsedHiddenIds(targetNodes) {
  const nodes = Array.isArray(targetNodes)
    ? targetNodes
    : ((typeof bd !== 'undefined' && Array.isArray(bd?.nodes)) ? bd.nodes : []);
  const hidden = new Set();
  if (!nodes.length) return hidden;
  const childIndex = new Map();
  const collapsedRoots = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n?.id) continue;
    if (n.parent) {
      let arr = childIndex.get(n.parent);
      if (!arr) {
        arr = [];
        childIndex.set(n.parent, arr);
      }
      arr.push(n.id);
    }
    if (n.collapsed) collapsedRoots.push(n.id);
  }
  if (!collapsedRoots.length) return hidden;
  const stack = [];
  for (let i = 0; i < collapsedRoots.length; i++) {
    const kids = childIndex.get(collapsedRoots[i]);
    if (kids) {
      for (let j = 0; j < kids.length; j++) stack.push(kids[j]);
    }
  }
  while (stack.length) {
    const id = stack.pop();
    if (!id || hidden.has(id)) continue;
    hidden.add(id);
    const kids = childIndex.get(id);
    if (kids) {
      for (let j = 0; j < kids.length; j++) {
        if (!hidden.has(kids[j])) stack.push(kids[j]);
      }
    }
  }
  return hidden;
}

function bdIsMassiveBoardActive() {
  if (typeof document === 'undefined' || typeof bd === 'undefined' || !bd || !Array.isArray(bd.nodes)) return false;
  if (bd._disableMassiveMode === true) return false;
  if (bd._forceMassiveMode === true) return true;
  return bd.nodes.length >= BD_MASSIVE_BOARD_NODE_THRESHOLD;
}

function _bdEstimateMassiveNodeSize(node) {
  const w = Math.max(40, Number(node?._rw || node?.w) || 160);
  let h = Number(node?._rh || node?.h) || 0;
  if (!(h > 0)) {
    const textLen = typeof node?.text === 'string' ? node.text.length : 0;
    const lines = textLen > 0 ? Math.min(6, Math.max(1, Math.ceil(textLen / 18))) : 1;
    h = 22 + lines * 18;
    if (node?.img) h += 96;
  }
  return { w, h: Math.max(28, h) };
}

function _bdIsMassiveNodeVisible(node, renderContext) {
  if (!node || !node.id || node.contained) return false;
  if (typeof bdIsNodeRenderable === 'function') {
    return bdIsNodeRenderable(node, renderContext);
  }
  if (renderContext?.hiddenIds?.has(node.id)) return false;
  if (renderContext?.drillIds && !renderContext.drillIds.has(node.id)) return false;
  if (bd?.statusFilter && node.status !== bd.statusFilter) return false;
  return true;
}

function bdMassiveBuildSpatialIndex(renderContext) {
  _bdMassiveSpatialCells = new Map();
  _bdMassiveVisibleNodes = [];
  _bdMassiveNodeBoundsMap = new Map();
  const ctx = renderContext || _bdMassiveRenderContext || (typeof bdCreateRenderContext === 'function' ? bdCreateRenderContext() : null);
  _bdMassiveRenderContext = ctx;
  _bdMassiveHiddenIds = ctx?.hiddenIds instanceof Set ? ctx.hiddenIds : new Set();
  const nodes = Array.isArray(bd?.nodes) ? bd.nodes : [];
  const cs = BD_MASSIVE_SPATIAL_CELL_SIZE;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!_bdIsMassiveNodeVisible(node, ctx)) continue;
    const x = Number(node.x) || 0;
    const y = Number(node.y) || 0;
    const { w, h } = _bdEstimateMassiveNodeSize(node);
    const entry = { node, x, y, w, h, x2: x + w, y2: y + h, z: i };
    _bdMassiveVisibleNodes.push(entry);
    _bdMassiveNodeBoundsMap.set(node.id, entry);
    const cx0 = Math.floor(x / cs);
    const cy0 = Math.floor(y / cs);
    const cx1 = Math.floor((x + w) / cs);
    const cy1 = Math.floor((y + h) / cs);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cx + ',' + cy;
        let bucket = _bdMassiveSpatialCells.get(key);
        if (!bucket) {
          bucket = [];
          _bdMassiveSpatialCells.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
  }
  return _bdMassiveVisibleNodes;
}

function bdMassiveViewportWorldBounds(canvasEl, marginScreenPx = 180) {
  const cv = canvasEl || (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null) || document.getElementById('bd-canvas');
  if (!cv) return null;
  const cw = Math.max(320, cv.clientWidth || 1200);
  const ch = Math.max(240, cv.clientHeight || 800);
  const zoom = typeof bdSafeZoom === 'function' ? bdSafeZoom(bd.zoom) : Math.max(0.05, Number(bd.zoom) || 1);
  const pad = marginScreenPx;
  const corners = [
    [-pad, -pad],
    [cw + pad, -pad],
    [cw + pad, ch + pad],
    [-pad, ch + pad],
  ];
  const cx = cw / 2;
  const cy = ch / 2;
  const rotation = Number(bd.rotation) || 0;
  const rad = -rotation * Math.PI / 180;
  const cos = rotation ? Math.cos(rad) : 1;
  const sin = rotation ? Math.sin(rad) : 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < corners.length; i++) {
    let lx = corners[i][0];
    let ly = corners[i][1];
    if (rotation) {
      lx -= cx;
      ly -= cy;
      const rx = lx * cos - ly * sin;
      const ry = lx * sin + ly * cos;
      lx = rx + cx;
      ly = ry + cy;
    }
    const wx = (lx - (Number(bd.panX) || 0)) / zoom;
    const wy = (ly - (Number(bd.panY) || 0)) / zoom;
    if (wx < x0) x0 = wx;
    if (wy < y0) y0 = wy;
    if (wx > x1) x1 = wx;
    if (wy > y1) y1 = wy;
  }
  return { x0, y0, x1, y1, cw, ch, zoom };
}

function bdMassiveQueryWorldRect(x0, y0, x1, y1) {
  if (!_bdMassiveVisibleNodes.length && bdIsMassiveBoardActive()) {
    bdMassiveBuildSpatialIndex();
  }
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  const cs = BD_MASSIVE_SPATIAL_CELL_SIZE;
  const cx0 = Math.floor(minX / cs);
  const cy0 = Math.floor(minY / cs);
  const cx1 = Math.floor(maxX / cs);
  const cy1 = Math.floor(maxY / cs);
  const cellSpan = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
  const out = [];
  if (cellSpan > Math.max(64, _bdMassiveSpatialCells.size * 0.45)) {
    for (let i = 0; i < _bdMassiveVisibleNodes.length; i++) {
      const e = _bdMassiveVisibleNodes[i];
      if (e.x2 >= minX && e.x <= maxX && e.y2 >= minY && e.y <= maxY) {
        out.push(e);
      }
    }
    return out;
  }
  const seen = new Set();
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const bucket = _bdMassiveSpatialCells.get(cx + ',' + cy);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const e = bucket[i];
        if (seen.has(e.node.id)) continue;
        seen.add(e.node.id);
        if (e.x2 >= minX && e.x <= maxX && e.y2 >= minY && e.y <= maxY) {
          out.push(e);
        }
      }
    }
  }
  return out;
}

function bdMassiveHitTestWorld(wx, wy) {
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null;
  if (!_bdMassiveVisibleNodes.length && bdIsMassiveBoardActive()) {
    bdMassiveBuildSpatialIndex();
  }
  const cs = BD_MASSIVE_SPATIAL_CELL_SIZE;
  const bucket = _bdMassiveSpatialCells.get(Math.floor(wx / cs) + ',' + Math.floor(wy / cs));
  if (!bucket || !bucket.length) return null;
  let best = null;
  for (let i = bucket.length - 1; i >= 0; i--) {
    const e = bucket[i];
    const x = Number(e.node.x) || 0;
    const y = Number(e.node.y) || 0;
    const w = e.node._rw || e.node.w || e.w;
    const h = e.node._rh || e.node.h || e.h;
    if (wx >= x && wx <= x + w && wy >= y && wy <= y + h) {
      if (!best || e.z > best.z) best = e.node;
    }
  }
  return best;
}

function _bdPinMassiveNodeId(nodeId) {
  if (!nodeId) return;
  const idx = _bdMassivePinnedOrder.indexOf(nodeId);
  if (idx >= 0) _bdMassivePinnedOrder.splice(idx, 1);
  _bdMassivePinnedOrder.push(nodeId);
  while (_bdMassivePinnedOrder.length > BD_MASSIVE_PINNED_CAP) {
    _bdMassivePinnedOrder.shift();
  }
}

function _bdEnsureMassiveOverlayCanvas(canvasEl) {
  const cv = canvasEl || (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null) || document.getElementById('bd-canvas');
  if (!cv) return null;
  let lod = cv.querySelector(':scope > canvas[data-bd-role="massive-lod-canvas"]');
  if (!lod) {
    lod = document.createElement('canvas');
    lod.className = 'bd-massive-lod-canvas';
    lod.dataset.bdRole = 'massive-lod-canvas';
    lod.setAttribute('aria-hidden', 'true');
    lod.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;display:block;';
    const world = cv.querySelector(':scope > [data-bd-role="world"], :scope > #bd-world');
    if (world) {
      if (!world.style.zIndex) world.style.zIndex = '1';
      cv.insertBefore(lod, world);
    } else {
      cv.appendChild(lod);
    }
  }
  if (lod.style.display === 'none') lod.style.display = 'block';
  return lod;
}

function bdHideMassiveBoardOverlay(canvasEl) {
  const cv = canvasEl || (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null) || (typeof document !== 'undefined' ? document.getElementById('bd-canvas') : null);
  const lod = cv?.querySelector?.(':scope > canvas[data-bd-role="massive-lod-canvas"]');
  if (lod) {
    lod._overviewFrame = null;
    if (lod._overviewGpu) lod._overviewGpu.canvas.style.display = 'none';
    lod.style.display = 'none';
    const ctx = lod.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, lod.width, lod.height);
  }
  _bdMassiveMountedIds.clear();
  _bdMassiveSpatialCells.clear();
  _bdMassiveVisibleNodes = [];
  _bdMassiveNodeBoundsMap.clear();
  _bdMassiveLastViewportKey = '';
}

function bdEnsureMassiveNodeMounted(nodeOrId) {
  if (!bdIsMassiveBoardActive()) return null;
  const node = typeof nodeOrId === 'string' ? bdFastNodeById(nodeOrId) : nodeOrId;
  if (!node || !node.id || node.contained) return null;
  const existing = document.getElementById('bdn-' + node.id);
  if (existing && existing.isConnected) {
    _bdMassiveMountedIds.add(node.id);
    _bdPinMassiveNodeId(node.id);
    return existing;
  }
  const container = (typeof bdGetRenderableNodesContainer === 'function' ? bdGetRenderableNodesContainer() : null)
    || document.getElementById('bd-nodes');
  if (!container || typeof bdRenderNode !== 'function') return null;
  const renderContext = _bdMassiveRenderContext || (typeof bdCreateRenderContext === 'function' ? bdCreateRenderContext() : null);
  const div = bdRenderNode(node, { renderContext });
  if (!div) return null;
  if (bd.selected instanceof Set && bd.selected.has(node.id)) div.classList.add('bd-selected');
  container.appendChild(div);
  if (typeof bdMeasureNodeElement === 'function') bdMeasureNodeElement(node, div);
  else {
    node._rw = div.offsetWidth || node.w || 160;
    node._rh = div.offsetHeight || node.h || 40;
  }
  const boundsEntry = _bdMassiveNodeBoundsMap.get(node.id);
  if (boundsEntry) {
    boundsEntry.w = node._rw || boundsEntry.w;
    boundsEntry.h = node._rh || boundsEntry.h;
    boundsEntry.x2 = boundsEntry.x + boundsEntry.w;
    boundsEntry.y2 = boundsEntry.y + boundsEntry.h;
  }
  _bdMassiveMountedIds.add(node.id);
  _bdPinMassiveNodeId(node.id);
  bdScheduleMassiveCanvasDraw();
  return div;
}

function bdEnsureMassiveNodeMountedAtClientPoint(clientX, clientY, canvasOverride) {
  if (!bdIsMassiveBoardActive() || typeof bdScreenToWorld !== 'function') return null;
  const world = bdScreenToWorld(clientX, clientY, canvasOverride);
  const hit = bdMassiveHitTestWorld(world.x, world.y);
  if (!hit) return null;
  return bdEnsureMassiveNodeMounted(hit);
}

function _bdComputeMassiveMountSet(viewportEntries) {
  const targetIds = new Set();
  if (bd.editing) targetIds.add(bd.editing);
  if (bd.selected instanceof Set && bd.selected.size > 0) {
    let count = 0;
    for (const id of bd.selected) {
      targetIds.add(id);
      count += 1;
      if (count >= BD_MASSIVE_SELECTED_MOUNT_CAP) break;
    }
  }
  for (let i = _bdMassivePinnedOrder.length - 1; i >= 0; i--) {
    targetIds.add(_bdMassivePinnedOrder[i]);
  }
  if (viewportEntries.length <= BD_MASSIVE_DOM_MOUNT_CAP) {
    for (let i = 0; i < viewportEntries.length; i++) {
      targetIds.add(viewportEntries[i].node.id);
    }
  }
  return targetIds;
}

function _bdReconcileMassiveDomNodes(container, targetIds, renderContext) {
  const currentChildren = [...container.children];
  const presentIds = new Set();
  for (let i = 0; i < currentChildren.length; i++) {
    const el = currentChildren[i];
    const id = typeof el.id === 'string' && el.id.startsWith('bdn-') ? el.id.slice(4) : '';
    if (!id) continue;
    if (id === bd.editing || targetIds.has(id)) {
      presentIds.add(id);
    } else {
      el.remove();
    }
  }
  const frag = document.createDocumentFragment();
  const newlyMounted = [];
  targetIds.forEach(id => {
    if (presentIds.has(id)) return;
    const node = bdFastNodeById(id);
    if (!node || !_bdIsMassiveNodeVisible(node, renderContext)) return;
    const div = typeof bdRenderNode === 'function' ? bdRenderNode(node, { renderContext }) : null;
    if (!div) return;
    if (bd.selected instanceof Set && bd.selected.has(id)) div.classList.add('bd-selected');
    frag.appendChild(div);
    newlyMounted.push({ n: node, div });
    presentIds.add(id);
  });
  if (newlyMounted.length) {
    container.appendChild(frag);
    if (typeof bdMeasureNodeElements === 'function') bdMeasureNodeElements(newlyMounted);
    else {
      for (let i = 0; i < newlyMounted.length; i++) {
        const { n, div } = newlyMounted[i];
        n._rw = div.offsetWidth || n.w || 160;
        n._rh = div.offsetHeight || n.h || 40;
      }
    }
    for (let i = 0; i < newlyMounted.length; i++) {
      const n = newlyMounted[i].n;
      const entry = _bdMassiveNodeBoundsMap.get(n.id);
      if (entry) {
        entry.w = n._rw || entry.w;
        entry.h = n._rh || entry.h;
        entry.x2 = entry.x + entry.w;
        entry.y2 = entry.y + entry.h;
      }
    }
  }
  _bdMassiveMountedIds = presentIds;
}

// 縮小表示の単色カードと直線を、色ごとに一括転送する。DOM とヒット判定は共通。
function _bdCreateOverviewGpu(lod) {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { depth: false, stencil: false, failIfMajorPerformanceCaveat: true });
  if (!gl) return null;
  const program = gl.createProgram();
  function attach(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, '#version 300 es\n' + source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `
    layout(location=0) in vec4 rect;
    uniform vec4 camera;
    uniform vec2 size;
    uniform vec2 turn;
    void main() {
      vec2 uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
      vec2 p = rect.xy * camera.z;
      if (camera.w > 0.) {
        vec2 delta = (rect.zw - rect.xy) * camera.z;
        p += delta * uv.x + vec2(-delta.y,delta.x) * ((uv.y-.5)/max(.0001,length(delta)));
      } else {
        p += rect.zw * camera.z * uv;
      }
      p += camera.xy - size*.5;
      p = mat2(turn.x,turn.y,-turn.y,turn.x) * p;
      gl_Position = vec4(p * vec2(2.,-2.) / size, 0., 1.);
    }`);
  attach(gl.FRAGMENT_SHADER, `
    precision mediump float;
    uniform vec4 tint;
    out vec4 color;
    void main() { color = tint; }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  const uniform = name => gl.getUniformLocation(program, name);
  const size = uniform('size'), camera = uniform('camera'), turn = uniform('turn'), tint = uniform('tint');
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  canvas.style.cssText = lod.style.cssText;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.dataset.bdRole = 'overview-gpu';
  lod.after(canvas);
  canvas.addEventListener('webglcontextlost', () => {
    canvas.style.display = 'none';
    lod._overviewGpu = null;
    if (lod.isConnected && lod.style.display !== 'none') bdScheduleMassiveCanvasDraw();
  });
  let uploaded = null;
  let staging = new Float32Array(0);
  return {canvas, draw(vp, lines, cards, colors) {
    if (gl.isContextLost()) return false;
    if (canvas.width !== lod.width) canvas.width = lod.width;
    if (canvas.height !== lod.height) canvas.height = lod.height;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const angle = (Number(bd.rotation) || 0) * Math.PI / 180;
    gl.uniform2f(turn, Math.cos(angle), Math.sin(angle));
    gl.uniform2f(size, vp.cw, vp.ch);
    // パン・拡縮のみなら前フレームの頂点バッファを再利用する。
    if (uploaded !== cards) {
      let length = 0;
      for (const group of [lines, cards]) for (const coords of group.values()) length += coords.length;
      if (staging.length < length) staging = new Float32Array(length);
      let offset = 0;
      for (const group of [lines, cards]) for (const coords of group.values()) {
        staging.set(coords, offset);
        offset += coords.length;
      }
      gl.bufferData(gl.ARRAY_BUFFER, staging, gl.STREAM_DRAW, 0, length);
      uploaded = cards;
    }
    let offset = 0;
    for (const group of [lines, cards]) {
      gl.uniform4f(camera, Number(bd.panX)||0, Number(bd.panY)||0, vp.zoom, group === lines ? 1 : 0);
      for (const [fill, coords] of group) {
        const rgb = colors.get(fill);
        gl.uniform4f(tint, (rgb >> 16)/255, ((rgb >> 8)&255)/255, (rgb&255)/255, group === lines ? .45 : 1);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, offset);
        offset += coords.length * 4;
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, coords.length / 4);
      }
    }
    return !gl.isContextLost();
  }};
}

function _bdDrawOverviewGpu(lod, vp, lines, cards) {
  if (lines.size + cards.size > 64 || lod._overviewGpu === null) return false;
  const colors = new Map();
  for (const fill of [...lines.keys(), ...cards.keys()]) {
    if (!/^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(fill)) return false;
    const hex = fill.slice(1);
    colors.set(fill, parseInt(hex.length === 3 ? hex.replace(/./g, '$&$&') : hex, 16));
  }
  try {
    if (!lod._overviewGpu) lod._overviewGpu = _bdCreateOverviewGpu(lod);
    return !!lod._overviewGpu?.draw(vp, lines, cards, colors);
  } catch {
    if (lod._overviewGpu) lod._overviewGpu.canvas.remove();
    lod._overviewGpu = null;
    return false;
  }
}

function _bdPaintMassiveShapes(ctx, vp, lineBuckets, fillBuckets, drawBorders, defaultBorder) {
  if (lineBuckets.size) {
    const worldLineWidth = Math.max(1 / vp.zoom, Math.min(2.5, 1.4));
    ctx.lineWidth = worldLineWidth;
    ctx.globalAlpha = vp.zoom < 0.2 ? 0.45 : 0.72;
    lineBuckets.forEach((coords, color) => {
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let i = 0; i < coords.length; i += 4) {
        ctx.moveTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[i + 2], coords[i + 3]);
      }
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
  }
  fillBuckets.forEach((rects, fill) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (let i = 0; i < rects.length; i += 4) {
      ctx.rect(rects[i], rects[i + 1], rects[i + 2], rects[i + 3]);
    }
    ctx.fill();
    if (drawBorders) {
      ctx.strokeStyle = defaultBorder;
      ctx.lineWidth = Math.max(1 / vp.zoom, 1);
      ctx.stroke();
    }
  });
}

function bdDrawMassiveLodCanvas(viewportBounds, viewportEntries) {
  if (!bdIsMassiveBoardActive()) return;
  const cv = (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null) || document.getElementById('bd-canvas');
  if (!cv) return;
  const lod = _bdEnsureMassiveOverlayCanvas(cv);
  if (!lod) return;
  const vp = viewportBounds || bdMassiveViewportWorldBounds(cv, 160);
  if (!vp) return;
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const pixelW = Math.max(1, Math.round(vp.cw * dpr));
  const pixelH = Math.max(1, Math.round(vp.ch * dpr));
  if (lod.width !== pixelW || lod.height !== pixelH) {
    lod.width = pixelW;
    lod.height = pixelH;
  }
  const ctx = lod.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelW, pixelH);

  ctx.save();
  ctx.scale(dpr, dpr);
  const rotation = Number(bd.rotation) || 0;
  if (rotation) {
    const cx = vp.cw / 2;
    const cy = vp.ch / 2;
    ctx.translate(cx, cy);
    ctx.rotate(rotation * Math.PI / 180);
    ctx.translate(-cx, -cy);
  }
  ctx.translate(Number(bd.panX) || 0, Number(bd.panY) || 0);
  ctx.scale(vp.zoom, vp.zoom);

  const rootCs = typeof getComputedStyle === 'function' ? getComputedStyle(cv) : null;
  const defaultCardBg = (rootCs?.getPropertyValue('--bd-card-bg') || rootCs?.getPropertyValue('--bg2') || '#252526').trim() || '#252526';
  const defaultBorder = (rootCs?.getPropertyValue('--bd-card-border') || rootCs?.getPropertyValue('--border') || '#454545').trim() || '#454545';
  const defaultFg = (rootCs?.getPropertyValue('--bd-card-fg') || rootCs?.getPropertyValue('--fg') || '#e5e5e5').trim() || '#e5e5e5';
  const accentColor = (rootCs?.getPropertyValue('--accent') || '#3b82f6').trim() || '#3b82f6';
  const defaultLineColor = (bd.lineStyles?.[0]?.color || defaultBorder || '#6b7280').trim();

  const entries = viewportEntries || bdMassiveQueryWorldRect(vp.x0, vp.y0, vp.x1, vp.y1);
  const count = entries.length;
  const fullView = vp.zoom < .16 && count >= 2048 && count === _bdMassiveVisibleNodes.length
    && !_bdMassiveMountedIds.size && !bd.selected?.size && !bd.selectedConnIds?.size;
  const previous = lod._overviewFrame;
  const showLines = bd.displayFilters?.showConnections !== false;
  if (fullView && previous && previous.nodes === _bdMassiveVisibleNodes
      && previous.mutation === bd._topicMutationVersion
      && previous.revision === _bdOverviewRevision && previous.connections === bd.connections
      && previous.showLines === showLines && previous.line === defaultLineColor && previous.bg === defaultCardBg
      && (lod._overviewGpu === null || _bdDrawOverviewGpu(lod, vp, previous.lines, previous.cards))) {
    // WebGL が使えない場合も全景の色別座標は共通。パン・拡縮は現在の変換で描き直す。
    if (lod._overviewGpu === null) _bdPaintMassiveShapes(ctx, vp, previous.lines, previous.cards, false, defaultBorder);
    ctx.restore();
    return;
  }
  lod._overviewFrame = null;
  const lineBuckets = new Map();
  // 1) Draw visible connections in batched Canvas 2D stroke paths
  if (!(bd.displayFilters && bd.displayFilters.showConnections === false) && Array.isArray(bd.connections) && bd.connections.length > 0) {
    const selectedConns = bd.selectedConnIds instanceof Set ? bd.selectedConnIds : null;
    const conns = bd.connections;
    const vx0 = vp.x0, vy0 = vp.y0, vx1 = vp.x1, vy1 = vp.y1;
    for (let i = 0; i < conns.length; i++) {
      const c = conns[i];
      if (!c || c.hidden) continue;
      if (selectedConns && selectedConns.has(c.id)) continue;
      let fx, fy, tx, ty;
      if (c.from) {
        const fb = _bdMassiveNodeBoundsMap.get(c.from);
        if (!fb) continue;
        fx = (Number(fb.node.x) || 0) + (fb.node._rw || fb.w) * 0.5;
        fy = (Number(fb.node.y) || 0) + (fb.node._rh || fb.h) * 0.5;
      } else if (c.fromPoint) {
        fx = Number(c.fromPoint.x) || 0;
        fy = Number(c.fromPoint.y) || 0;
      } else continue;
      if (c.to) {
        const tb = _bdMassiveNodeBoundsMap.get(c.to);
        if (!tb) continue;
        tx = (Number(tb.node.x) || 0) + (tb.node._rw || tb.w) * 0.5;
        ty = (Number(tb.node.y) || 0) + (tb.node._rh || tb.h) * 0.5;
      } else if (c.toPoint) {
        tx = Number(c.toPoint.x) || 0;
        ty = Number(c.toPoint.y) || 0;
      } else continue;
      if (!fullView && ((fx < vx0 && tx < vx0) || (fx > vx1 && tx > vx1) || (fy < vy0 && ty < vy0) || (fy > vy1 && ty > vy1))) {
        continue;
      }
      const color = c.color || defaultLineColor;
      let bucket = lineBuckets.get(color);
      if (!bucket) {
        bucket = [];
        lineBuckets.set(color, bucket);
      }
      bucket.push(fx, fy, tx, ty);
    }
  }

  // 2) Draw unmounted visible cards with adaptive LOD
  const drawBorders = vp.zoom >= 0.16 && count <= 12000;
  const drawText = vp.zoom >= 0.38 && count <= 1800;
  const fillBuckets = new Map();
  const selectedRects = [];
  const textItems = drawText ? [] : null;
  const selectedSet = bd.selected instanceof Set ? bd.selected : null;

  for (let i = 0; i < count; i++) {
    const e = entries[i];
    const n = e.node;
    if (_bdMassiveMountedIds.has(n.id)) continue;
    const x = Number(n.x) || 0;
    const y = Number(n.y) || 0;
    const w = n._rw || n.w || e.w;
    const h = n._rh || n.h || e.h;
    const fill = n.bgColor || (n.status && typeof bdStatusDef === 'function' ? bdStatusDef(n.status)?.color : '') || defaultCardBg;
    let bucket = fillBuckets.get(fill);
    if (!bucket) {
      bucket = [];
      fillBuckets.set(fill, bucket);
    }
    bucket.push(x, y, w, h);
    if (selectedSet && selectedSet.has(n.id)) {
      selectedRects.push(x, y, w, h);
    }
    if (textItems && n.text) {
      textItems.push({ x, y, w, h, text: String(n.text) });
    }
  }

  const gpu = vp.zoom < 0.16 && count >= 2048 && !selectedRects.length
    && _bdDrawOverviewGpu(lod, vp, lineBuckets, fillBuckets);
  if (lod._overviewGpu) lod._overviewGpu.canvas.style.display = gpu ? 'block' : 'none';
  if (fullView && (gpu || lod._overviewGpu === null)) {
    lod._overviewFrame = {
      nodes: _bdMassiveVisibleNodes, connections: bd.connections, revision: _bdOverviewRevision,
      mutation: bd._topicMutationVersion, showLines, line: defaultLineColor, bg: defaultCardBg, lines: lineBuckets, cards: fillBuckets,
    };
  }
  if (gpu) {
    ctx.restore();
    return;
  }
  _bdPaintMassiveShapes(ctx, vp, lineBuckets, fillBuckets, drawBorders, defaultBorder);

  if (selectedRects.length) {
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = Math.max(2 / vp.zoom, 2);
    ctx.beginPath();
    for (let i = 0; i < selectedRects.length; i += 4) {
      ctx.rect(selectedRects[i] - 1, selectedRects[i + 1] - 1, selectedRects[i + 2] + 2, selectedRects[i + 3] + 2);
    }
    ctx.stroke();
  }

  if (textItems && textItems.length) {
    ctx.fillStyle = defaultFg;
    ctx.font = '13px sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < textItems.length; i++) {
      const item = textItems[i];
      const firstLine = item.text.split('\n')[0] || '';
      if (!firstLine) continue;
      const maxChars = Math.max(4, Math.floor((item.w - 16) / 7.5));
      const label = firstLine.length > maxChars ? firstLine.slice(0, maxChars - 1) + '…' : firstLine;
      ctx.fillText(label, item.x + 8, item.y + Math.min(22, item.h * 0.5));
    }
  }

  ctx.restore();
}

function bdSyncMassiveBoardViewport(force = false) {
  if (!bdIsMassiveBoardActive()) {
    bdHideMassiveBoardOverlay();
    return false;
  }
  const container = (typeof bdGetRenderableNodesContainer === 'function' ? bdGetRenderableNodesContainer() : null)
    || document.getElementById('bd-nodes');
  const cv = (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null) || document.getElementById('bd-canvas');
  if (!container || !cv) return false;
  const vp = bdMassiveViewportWorldBounds(cv, 180);
  if (!vp) return false;
  const vpKey = `${Math.round(bd.panX || 0)},${Math.round(bd.panY || 0)},${vp.zoom.toFixed(4)},${Math.round(bd.rotation || 0)},${vp.cw}x${vp.ch}`;
  if (!force && vpKey === _bdMassiveLastViewportKey) {
    bdDrawMassiveLodCanvas(vp);
    return true;
  }
  _bdMassiveLastViewportKey = vpKey;
  const viewportEntries = bdMassiveQueryWorldRect(vp.x0, vp.y0, vp.x1, vp.y1);
  const renderContext = _bdMassiveRenderContext || (typeof bdCreateRenderContext === 'function' ? bdCreateRenderContext() : null);
  const targetIds = _bdComputeMassiveMountSet(viewportEntries);
  _bdReconcileMassiveDomNodes(container, targetIds, renderContext);
  bdDrawMassiveLodCanvas(vp, viewportEntries);
  return true;
}

function bdScheduleMassiveViewportSync() {
  if (!bdIsMassiveBoardActive()) {
    bdHideMassiveBoardOverlay();
    return;
  }
  // 表示範囲の更新は最後に必ず Canvas も描く。同一フレームで二重に描かない。
  if (_bdMassiveCanvasRaf) {
    cancelAnimationFrame(_bdMassiveCanvasRaf);
    _bdMassiveCanvasRaf = 0;
  }
  if (_bdMassiveViewportRaf) return;
  _bdMassiveViewportRaf = requestAnimationFrame(() => {
    _bdMassiveViewportRaf = 0;
    bdSyncMassiveBoardViewport(false);
  });
}

function bdScheduleMassiveCanvasDraw() {
  _bdOverviewRevision++;
  if (!bdIsMassiveBoardActive()) return;
  if (_bdMassiveViewportRaf || _bdMassiveCanvasRaf) return;
  _bdMassiveCanvasRaf = requestAnimationFrame(() => {
    _bdMassiveCanvasRaf = 0;
    bdDrawMassiveLodCanvas();
  });
}

function bdRenderMassiveBoard(container, renderContext) {
  bdMassiveBuildSpatialIndex(renderContext);
  _bdMassiveLastViewportKey = '';
  bdSyncMassiveBoardViewport(true);
  return [..._bdMassiveMountedIds];
}
