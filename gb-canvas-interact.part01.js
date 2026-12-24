/* gb-canvas-interact.js: Canvas Mouse & Keyboard Interaction (v5.0 Phase C) */

// ============================================================
//  Mouse Interaction
// ============================================================

/**
 * Set up all mouse event handlers on the bd-canvas element.
 * Call after the canvas DOM is ready.
 * @returns {Function} cleanup - removes all event listeners
 */
function bdIsInteractiveCanvas(canvas) {
  if (!canvas || !canvas.isConnected) return false;
  const canvasStyle = window.getComputedStyle(canvas);
  if (canvasStyle.display === 'none' || canvasStyle.visibility === 'hidden') return false;
  const root = canvas.closest?.('.gb-canvas-root') || canvas;
  const rootStyle = window.getComputedStyle(root);
  if (rootStyle.display === 'none' || rootStyle.visibility === 'hidden') return false;
  return true;
}

function bdEnsureInteractiveCanvas(canvas) {
  if (!bdIsInteractiveCanvas(canvas)) return false;
  if (typeof state !== 'undefined') {
    state.view = 'board';
    if (bd.path) state.currentBoardPath = bd.path;
  }
  return true;
}

function _bdPointerZoom() {
  if (typeof bdGetAppZoom === 'function') return bdGetAppZoom();
  return (typeof _getZoom === 'function') ? Math.max(0.1, _getZoom()) : 1;
}

function _bdPointerDelta(value) {
  return value / _bdPointerZoom();
}

let _bdDragClickSuppressUntil = 0;
let _bdDragClickSuppressNodeIds = new Set();

function bdSuppressNodeClickAfterDrag(nodeIds, ttlMs = 700) {
  const ids = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean);
  if (!ids.length) return;
  _bdDragClickSuppressNodeIds = new Set(ids);
  _bdDragClickSuppressUntil = Date.now() + Math.max(0, ttlMs);
}

function bdShouldSuppressNodeClickAfterDrag(nodeId) {
  if (!_bdDragClickSuppressUntil || Date.now() > _bdDragClickSuppressUntil) {
    _bdDragClickSuppressUntil = 0;
    _bdDragClickSuppressNodeIds.clear();
    return false;
  }
  return _bdDragClickSuppressNodeIds.has(nodeId);
}

function bdDragMovedBeyondClickThreshold(dragOffsets, event, threshold = 4) {
  if (!dragOffsets || !event) return false;
  return Object.values(dragOffsets).some(offset => {
    if (!offset) return false;
    return Math.abs(event.clientX - offset.sx) + Math.abs(event.clientY - offset.sy) >= threshold;
  });
}

function bdSegmentIntersectsRect(x1, y1, x2, y2, l, t, w, h) {
  const r = l + w;
  const b = t + h;
  if ((x1 >= l && x1 <= r && y1 >= t && y1 <= b) || (x2 >= l && x2 <= r && y2 >= t && y2 <= b)) return true;
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  if (maxX < l || minX > r || maxY < t || minY > b) return false;
  const intersectsVertical = (x) => {
    if (x1 === x2) return x >= minX && x <= maxX && maxY >= t && minY <= b;
    const ratio = (x - x1) / (x2 - x1);
    if (ratio < 0 || ratio > 1) return false;
    const y = y1 + (y2 - y1) * ratio;
    return y >= t && y <= b;
  };
  const intersectsHorizontal = (y) => {
    if (y1 === y2) return y >= minY && y <= maxY && maxX >= l && minX <= r;
    const ratio = (y - y1) / (y2 - y1);
    if (ratio < 0 || ratio > 1) return false;
    const x = x1 + (x2 - x1) * ratio;
    return x >= l && x <= r;
  };
  return intersectsVertical(l) || intersectsVertical(r) || intersectsHorizontal(t) || intersectsHorizontal(b);
}

function bdFindNodeDropTargetAtPoint(clientX, clientY, dragIds) {
  if (typeof document === 'undefined') return null;
  const idSet = new Set((dragIds || []).filter(Boolean));
  if (!idSet.size) return null;
  // 移動中の全トピックの子孫を繰り返し列挙せず、実際に重なった候補だけを調べる。
  function excluded(nodeId) {
    if (idSet.has(nodeId)) return true;
    if (typeof bdFastNodeById === 'function' && typeof bd !== 'undefined') {
      const seen = new Set();
      for (let id = nodeId; id && !seen.has(id); id = bdFastNodeById(id)?.parent) {
        if (idSet.has(id)) return true;
        seen.add(id);
      }
    } else if (typeof bdDescendants === 'function') {
      for (const id of idSet) if (bdDescendants(id).includes(nodeId)) return true;
    }
    return false;
  }
  if (typeof document.elementsFromPoint === 'function') {
    // Read the hit stack without hiding every selection overlay. Style writes
    // here otherwise force another board-wide layout on every pointer move.
    for (const hit of document.elementsFromPoint(clientX, clientY)) {
      const card = hit.closest?.('.bd-node');
      if (card) {
        const nodeId = typeof card.id === 'string' && card.id.startsWith('bdn-') ? card.id.slice(4) : '';
        if (!nodeId) return null;
        if (excluded(nodeId)) continue;
        return card;
      }
      if (hit.closest?.('.bd-resize, .bd-selection-rect')) continue;
      // 選択中のラインのハンドル（トピックより上の層）も、落とし先の判定では素通しにする。
      if (hit.closest?.('[data-bd-role="selection-svg"]')) continue;
      // A sidebar, modal, or any other real occluder must still block the drop.
      return null;
    }
    return null;
  }
  const dragEls = [...idSet].map(id => document.getElementById('bdn-' + id)).filter(Boolean);
  const selectionOverlays = typeof document.querySelectorAll === 'function'
    ? [...document.querySelectorAll('.bd-resize, .bd-selection-rect')]
    : [];
  const hitTestBlockers = [...new Set([...dragEls, ...selectionOverlays])];
  const prevHitTestStyles = hitTestBlockers.map(el => [el, el.style.pointerEvents, el.style.visibility]);
  hitTestBlockers.forEach(el => {
    el.style.pointerEvents = 'none';
    el.style.visibility = 'hidden';
  });
  const underEl = document.elementFromPoint(clientX, clientY)?.closest?.('.bd-node') || null;
  prevHitTestStyles.forEach(([el, pointerEvents, visibility]) => {
    el.style.pointerEvents = pointerEvents;
    el.style.visibility = visibility;
  });
  if (!underEl || typeof underEl.id !== 'string' || !underEl.id.startsWith('bdn-')) return null;
  const underId = underEl.id.substring(4);
  if (!underId || excluded(underId)) return null;
  return underEl;
}

function bdIsNodeVisibleForInteraction(nodeId) {
  const el = document.getElementById('bdn-' + nodeId);
  return !!(el && el.isConnected);
}

function bdCanCreateConnection(fromId, toId) {
  // v0.5.332: 自己ループ (同じカード → 同じカード) も許可。
  // 自己ループは形状別に最適な既定経路 (曲線: 左上象限ループ / 直角線: L 字 2 段迂回) で描画される。
  return !!fromId && !!toId;
}

function bdIsAnnotationModeActive() {
  return typeof ann !== 'undefined' && !!ann.active && typeof state !== 'undefined' && state.view === 'board';
}

function bdRectPathMayIntersect(pathEl, left, top, width, height) {
  if (!pathEl || typeof pathEl.getBBox !== 'function') return true;
  const box = pathEl.getBBox();
  return box.x + box.width >= left && box.x <= left + width
    && box.y + box.height >= top && box.y <= top + height;
}

function bdInitInteraction(root) {
  const canvas = root?.querySelector?.('[data-bd-role="canvas"]')
    || (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas', root) : null)
    || document.getElementById('bd-canvas');
  if (!canvas) return () => {};
  let drag=null, dragOffsets=null, pan=false, panSX, panSY, panOX, panOY;
  let dragMoved = false;
  let touchPanPointerId = null, touchPanMoved = false;
  let touchPinch = null;
  const TOUCH_ROTATION_DEADZONE_DEG = 18;
  // 先に指の間隔が変わった操作はズームとみなし、はっきりひねるまで回さない（拡大しながらの手のぶれで傾くのを防ぐ）。
  const TOUCH_ROTATION_WHILE_ZOOM_DEG = 40;
  const TOUCH_ZOOM_INTENT_PX = 16;
  // 回しはじめた角度からこれだけ戻したら、回転を取りやめる
  const TOUCH_ROTATION_RELEASE_DEG = 8;
  // 指を離した時にほぼ水平なら、ぴったり水平にそろえる
  const TOUCH_ROTATION_LEVEL_SNAP_DEG = 6;
  const touchPointers = new Map();
  let resizing=null, resizeNode=null, resizeSX, resizeSY, resizeOW, resizeOH;
  let resizeSelection=null;
  let resizeFromLeft = false, resizeFromTop = false;
  let selRect=null, selStart=null;
  let dragUndoCaptured = false;
  // CSP互換: Space+ドラッグでパン、Ctrl+Space+ドラッグでズーム、Shift+Space+ドラッグで回転
  let _spaceDown = false, _cspZoom = false, _cspZoomSX = 0, _cspZoomOZ = 1, _cspZoomMX = 0, _cspZoomMY = 0, _cspZoomOPX = 0, _cspZoomOPY = 0;
  let _cspRotate = false, _cspRotStartAngle = 0, _cspRotOR = 0, _cspRotCX = 0, _cspRotCY = 0;
  let erasing = false, eraseUndoCaptured = false, erasedNodeIds = null, erasedConnRefs = null;

  function normalizedAngleDeltaRadians(currentAngle, startAngle) {
    let delta = currentAngle - startAngle;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta <= -Math.PI) delta += Math.PI * 2;
    return delta;
  }

  function pointerWorldDelta(startEvent, currentEvent) {
    let dx = _bdPointerDelta(currentEvent.clientX - startEvent.sx);
    let dy = _bdPointerDelta(currentEvent.clientY - startEvent.sy);
    if (bd.rotation) {
      const rad = -bd.rotation * Math.PI / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const rx = dx * cos - dy * sin, ry = dx * sin + dy * cos;
      dx = rx; dy = ry;
    }
    const zoom = bdSafeZoom(bd.zoom);
    return { dx: dx / zoom, dy: dy / zoom };
  }

  function ensureDragUndoCaptured() {
    if (!dragUndoCaptured && typeof bdPushUndo === 'function') {
      bdPushUndo();
      dragUndoCaptured = true;
    }
  }

  function ensureEraseUndoCaptured() {
    if (!eraseUndoCaptured && typeof bdPushUndo === 'function') {
      bdPushUndo();
      eraseUndoCaptured = true;
    }
  }

  function ensureConnPreview() {
    let preview = document.getElementById('bd-conn-preview');
    if (!preview) {
      preview = document.createElementNS('http://www.w3.org/2000/svg','line');
      preview.id = 'bd-conn-preview';
      preview.setAttribute('stroke-width','2');
      preview.setAttribute('stroke-dasharray','6,4');
      document.getElementById('bd-svg')?.appendChild(preview);
    }
    const style = typeof bdGetLineStyleById === 'function' ? bdGetLineStyleById(bd.activeLineStyle) : null;
    preview.setAttribute('stroke', style?.color || 'var(--accent)');
    preview.setAttribute('stroke-width', String(style?.width || 2));
    preview.setAttribute('stroke-dasharray', style?.style === 'dashed' ? '6,4' : '');
    return preview;
  }

  function lineToolStartPoint(start, towardWorld) {
    if (!start) return null;
    if (start.fromPoint && typeof bdNormalizeConnectionPoint === 'function') {
      const point = bdNormalizeConnectionPoint(start.fromPoint);
      if (point) return point;
    }
    if (start.nid) {
      const projected = bdProjectLineDragEndpoint(
        start.nid, start.nodeEl, start.startWorld, start.pointerType, towardWorld,
      );
      if (projected?.point) return projected.point;
    }
    return null;
  }

  function bdProjectLineDragEndpoint(cardId, cardEl, worldPoint, pointerType, towardWorld) {
    if (!cardId || !worldPoint || typeof _bdProjectCardOutlineEndpoint !== 'function') return null;
    const node = bd.nodes.find(item => item.id === cardId);
    if (!node) return null;
    const el = cardEl || document.getElementById('bdn-' + cardId);
    const pos = typeof bdNodeCanvasPosition === 'function'
      ? bdNodeCanvasPosition(node) : { x: node.x, y: node.y };
    const snapDistance = (pointerType === 'touch' ? 12 : 6) / Math.max(0.05, Number(bd.zoom) || 1);
    return _bdProjectCardOutlineEndpoint(
      el, node, pos, worldPoint, null, { snapDistance, towardPoint: towardWorld },
    );
  }

  function bdCreateDraggedConnection(start, targetEl, dropWorld) {
    if (!start || !dropWorld || typeof bdCreateConnection !== 'function') return null;
    const fromId = start.nid || '';
    const toId = targetEl?.id?.startsWith('bdn-') ? targetEl.id.slice(4) : '';
    const fromPoint = fromId ? null : bdNormalizeConnectionPoint(start.fromPoint || start.startWorld);
    const toPoint = toId ? null : bdNormalizeConnectionPoint(dropWorld);
    if ((!fromId && !fromPoint) || (!toId && !toPoint)) return null;
    if (fromId && toId && typeof bdCanCreateConnection === 'function'
        && !bdCanCreateConnection(fromId, toId)) return null;

    const fromProjection = fromId
      ? bdProjectLineDragEndpoint(fromId, start.nodeEl, start.startWorld, start.pointerType, dropWorld)
      : null;
    const toProjection = toId
      ? bdProjectLineDragEndpoint(toId, targetEl, dropWorld, start.pointerType, start.startWorld)
      : null;
    if ((fromId && !fromProjection) || (toId && !toProjection)) return null;

    if (fromId === toId && fromId && fromProjection?.outlinePosition && toProjection?.outlinePosition
        && typeof _bdOutlinePathDistance === 'function'
        && _bdOutlinePathDistance(fromProjection.outlinePosition, toProjection.outlinePosition) < 0.001
        && typeof MeldexBoardOutlineEndpoints !== 'undefined') {
      toProjection.outlinePosition = MeldexBoardOutlineEndpoints.nudgeOutlinePosition(
        toProjection.outlinePosition, 'forward', { step: 0.25 },
      );
    }

    bdPushUndo();
    const created = bdCreateConnection(fromId, toId, { fromPoint, toPoint });
    if (!created) return null;
    if (fromId && typeof _bdSetConnectionOutlineEndpoint === 'function') {
      _bdSetConnectionOutlineEndpoint(
        created, 'from', fromId, bd.nodes.find(item => item.id === fromId), fromProjection,
      );
    }
    if (toId && typeof _bdSetConnectionOutlineEndpoint === 'function') {
      _bdSetConnectionOutlineEndpoint(
        created, 'to', toId, bd.nodes.find(item => item.id === toId), toProjection,
      );
    }
    if (typeof bdDrawConns === 'function') {
      bdDrawConns({ connIds: [created.id], reason: 'pointer-line-create' });
    }
    if (typeof bdDirty === 'function') bdDirty();
    return created;
  }

  function eraseConnection(conn) {
    if (!conn || erasedConnRefs.has(conn)) return;
    erasedConnRefs.add(conn);
    ensureEraseUndoCaptured();
    if (typeof bdRemoveConnection === 'function') {
      bdRemoveConnection(conn, { skipRender: true, skipDirty: true, skipSelection: true });
    } else {
      bd.connections = bd.connections.filter(item => item !== conn);
    }
    if (typeof bdRemoveConnectionFromSelection === 'function') bdRemoveConnectionFromSelection(conn.id);
    bdDrawConns({ connIds: [conn.id], reason: 'erase-connection' });
    if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
    bdDirty();
  }

  function boardNodeFromTarget(target) {
    const node = target?.closest?.('.bd-node');
    if (node) return node;
    const handle = target?.closest?.('.bd-resize[data-node-id]');
    return handle?.dataset?.nodeId ? document.getElementById('bdn-' + handle.dataset.nodeId) : null;
  }

  function bdIsTouchPointer(e) {
    return e?.pointerType === 'touch';
  }

  function shouldPanTouchCanvas(e, nodeEl) {
    if (!bdIsTouchPointer(e) || nodeEl || bd.editing || bd.connecting) return false;
    if (drag || resizing || erasing || touchPinch || bd._lineToolDrag || bd._rightDragNode) return false;
    return !['add-card', 'add-line', 'erase'].includes(bd.tool || 'select');
  }

  function startTouchCanvasPan(e) {
    pan = true;
    touchPanPointerId = e.pointerId;
    touchPanMoved = false;
    canvas.classList.add('bd-panning');
    panSX = e.clientX;
    panSY = e.clientY;
    panOX = bd.panX;
    panOY = bd.panY;
    try { canvas.setPointerCapture?.(e.pointerId); } catch (_) {}
  }

  function touchPointerPair() {
    return [...touchPointers.values()].slice(0, 2);
  }

  function touchDistance(a, b) {
    const dx = a.clientX - b.clientX;
    const dy = a.clientY - b.clientY;
    return Math.max(1, Math.hypot(dx, dy));
  }

  function touchAngle(a, b) {
    return Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX);
  }

  function touchMidpoint(a, b) {
    return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 };
  }

  function beginTouchPinch() {
    const [a, b] = touchPointerPair();
    if (!a || !b) return false;
    const mid = touchMidpoint(a, b);
    const midLocal = (typeof bdClientToCanvasLocal === 'function')
      ? bdClientToCanvasLocal(mid.clientX, mid.clientY, canvas)
      : { x: mid.clientX, y: mid.clientY };
    touchPinch = {
      startDist: touchDistance(a, b),
      startZoom: bd.zoom || 1,
      startAngle: touchAngle(a, b),
      startRotation: bd.rotation || 0,
      rotationEngaged: false,
      rotationDeadzone: TOUCH_ROTATION_DEADZONE_DEG,
      startPanX: bd.panX || 0,
      startPanY: bd.panY || 0,
      midLocal,
    };
    pan = false;
    touchPanPointerId = null;
    touchPanMoved = false;
    canvas.classList.add('bd-panning');
    return true;
  }

  function updateTouchPinch(e) {
    const [a, b] = touchPointerPair();
    if (!touchPinch || !a || !b) return false;
    e.preventDefault();
    const mid = touchMidpoint(a, b);
    const midLocal = (typeof bdClientToCanvasLocal === 'function')
      ? bdClientToCanvasLocal(mid.clientX, mid.clientY, canvas)
      : { x: mid.clientX, y: mid.clientY };
    const distance = touchDistance(a, b);
    const newZoom = bdClampZoom(touchPinch.startZoom * (distance / touchPinch.startDist));
    const scale = newZoom / touchPinch.startZoom;
    bd.panX = midLocal.x - (touchPinch.midLocal.x - touchPinch.startPanX) * scale;
    bd.panY = midLocal.y - (touchPinch.midLocal.y - touchPinch.startPanY) * scale;
    bd.zoom = newZoom;
    const angleDelta = normalizedAngleDeltaRadians(touchAngle(a, b), touchPinch.startAngle) * (180 / Math.PI);
    const absAngleDelta = Math.abs(angleDelta);
    if (!touchPinch.rotationEngaged && touchPinch.rotationDeadzone === TOUCH_ROTATION_DEADZONE_DEG) {
      const spread = Math.abs(distance - touchPinch.startDist);
      const twist = (absAngleDelta * Math.PI / 180) * touchPinch.startDist;
      if (spread >= TOUCH_ZOOM_INTENT_PX && spread >= twist) touchPinch.rotationDeadzone = TOUCH_ROTATION_WHILE_ZOOM_DEG;
    }
    if (!touchPinch.rotationEngaged && absAngleDelta >= touchPinch.rotationDeadzone) {
      touchPinch.rotationEngaged = true;
    } else if (touchPinch.rotationEngaged && absAngleDelta <= touchPinch.rotationDeadzone - TOUCH_ROTATION_RELEASE_DEG) {
      touchPinch.rotationEngaged = false;
    }
    if (touchPinch.rotationEngaged) {
      const adjustedAngle = Math.max(0, absAngleDelta - touchPinch.rotationDeadzone) * Math.sign(angleDelta);
      bd.rotation = touchPinch.startRotation + adjustedAngle;
    } else {
      bd.rotation = touchPinch.startRotation;
    }
    bdTransform();
    const zoomLabel = document.getElementById('bd-zoom-label');
    if (zoomLabel) zoomLabel.textContent = Math.round(bd.zoom * 100) + '%';
    return true;
  }

  function dropStaleTouches(currentPointerId) {
    const stale = [...touchPointers.keys()].filter(id => id !== currentPointerId);
    if (!stale.length) return;
    stale.forEach(id => touchPointers.delete(id));
    if (touchPinch) finishTouchPinch();
    if (touchPanPointerId !== null && touchPanPointerId !== currentPointerId) {
      pan = false;
      touchPanPointerId = null;
      touchPanMoved = false;
    }
    if (!pan) canvas.classList.remove('bd-panning');
  }

  // 実際に画面へ触れている指が1本だけなら、二本指の操作は続いていない。
  function onWindowTouchstart(e) {
    if (e.touches?.length === 1 && touchPointers.size > 1) dropStaleTouches([...touchPointers.keys()].pop());
  }

  function finishTouchPinch() {
    const rotated = touchPinch && bd.rotation !== touchPinch.startRotation;
    touchPinch = null;
    const level = normalizedAngleDeltaRadians((bd.rotation || 0) * Math.PI / 180, 0) * (180 / Math.PI);
    if (rotated && level && Math.abs(level) <= TOUCH_ROTATION_LEVEL_SNAP_DEG) {
      bd.rotation = 0;
      bdTransform();
    }
  }

  function eraseNodeById(nodeId) {
    if (!nodeId || erasedNodeIds.has(nodeId)) return;
    erasedNodeIds.add(nodeId);
    ensureEraseUndoCaptured();
    const removedConnIds = bd.connections.filter(c => c.from === nodeId || c.to === nodeId).map(c => c.id);
    bd.connections = bd.connections.filter(c => c.from !== nodeId && c.to !== nodeId);
    const detachedChildIds = [];
    bd.nodes.forEach(n => {
      if (n.parent !== nodeId) return;
      if (n.contained) {
        const pos = typeof bdAbsolutePosition === 'function' ? bdAbsolutePosition(n) : { x: n.x, y: n.y };
        n.x = pos.x;
        n.y = pos.y;
        n.contained = false;
      }
      n.parent = '';
      detachedChildIds.push(n.id);
    });
    if (bd.groups) bd.groups.forEach(g => { if (g.nodeIds) g.nodeIds = g.nodeIds.filter(id => id !== nodeId); });
    bd.nodes = bd.nodes.filter(n => n.id !== nodeId);
    if (typeof bdPruneConnectionSelection === 'function') bdPruneConnectionSelection();
    if (bd.groups) bd.groups = bd.groups.filter(g => g.nodeIds && g.nodeIds.length > 0);
    bd.selected.delete(nodeId);
    document.getElementById('bdn-' + nodeId)?.remove();
    removedConnIds.forEach(id => bdDrawConns({ connIds: [id], reason: 'erase-node' }));
    detachedChildIds.forEach(id => {
      if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(id, 'erase-parent');
    });
    if (typeof bdRemoveSelectionUiForMissingNodes === 'function') bdRemoveSelectionUiForMissingNodes();
    if (typeof bdMarkExtrasDirty === 'function') {
      bdMarkExtrasDirty({ frames: true, minimap: true, boardUi: true }, 'erase-node');
    }
    if (!bd.selected.size && typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
    bdDirty();
  }

  function eraseAtClientPoint(clientX, clientY) {
    const target = document.elementFromPoint(clientX, clientY);
    const node = boardNodeFromTarget(target)
      || (typeof bdEnsureMassiveNodeMountedAtClientPoint === 'function'
        ? bdEnsureMassiveNodeMountedAtClientPoint(clientX, clientY, canvas)
        : null);
    if (node) {
      eraseNodeById(node.id.replace('bdn-',''));
      return;
    }
    const conn = target?.classList?.contains('bd-conn-hit') ? target._connData : target?.closest?.('.bd-conn-hit')?._connData;
    if (conn) eraseConnection(conn);
  }

  function captureResizeSelection(nodeIds) {
    const ids = [...new Set((nodeIds || []).filter(Boolean))];
    const items = ids.map(id => {
      const node = typeof bdFastNodeById === 'function' ? bdFastNodeById(id) : bd.nodes.find(n => n.id === id);
      const el = document.getElementById('bdn-' + id);
      if (!node || !el || node.contained || node.locked) return null;
      const imgEl = el.querySelector('.bd-img');
      const imgW = imgEl?.clientWidth || node._imgNaturalW || el.offsetWidth || node.w || 160;
      const imgH = imgEl?.clientHeight || node._imgNaturalH || el.offsetHeight || node.h || 36;
      return {
        id,
        node,
        x: node.x,
        y: node.y,
        w: el.offsetWidth || node.w || 160,
        h: el.offsetHeight || node.h || 36,
        isImage: !!(node.img && (imgW || imgH)),
      };
    }).filter(Boolean);
    if (!items.length) return null;
    const x0 = Math.min(...items.map(item => item.x));
    const y0 = Math.min(...items.map(item => item.y));
    const x1 = Math.max(...items.map(item => item.x + item.w));
    const y1 = Math.max(...items.map(item => item.y + item.h));
    const minScale = items.reduce((min, item) =>
      Math.max(min, 40 / item.w, item.isImage ? 0 : 28 / item.h), 0.1);
    return { items, minScale, x0, y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
  }

  function applyResizeSelection(snapshot, scaleX, scaleY, imageScale) {
    if (!snapshot) return;
    let uniformScale = Math.max(0.1, imageScale || Math.sqrt(Math.max(0.01, scaleX * scaleY)));
    if (snapshot.items.length > 1) {
      // 反対の角を固定し、各項目の最小サイズに達したら選択全体の縮小を止める。
      uniformScale = Math.max(uniformScale, snapshot.minScale);
      scaleX = scaleY = uniformScale;
    }
    snapshot.items.forEach(item => {
      const node = item.node;
      const offsetX = (item.x - snapshot.x0) * scaleX;
      const offsetY = (item.y - snapshot.y0) * scaleY;
      node.x = snapshot.x0 + offsetX + (resizeFromLeft ? snapshot.width * (1 - scaleX) : 0);
      node.y = snapshot.y0 + offsetY + (resizeFromTop ? snapshot.height * (1 - scaleY) : 0);
      if (item.isImage) {
        node.w = Math.max(40, Math.round(item.w * uniformScale));
        node.h = 0;
      } else {
        node.w = Math.max(40, Math.round(item.w * scaleX));
        node.h = Math.max(28, Math.round(item.h * scaleY));
      }
      node._userW = true;
      const el = document.getElementById('bdn-' + item.id);
      if (!el) return;
      el.style.left = node.x + 'px';
      el.style.top = node.y + 'px';
      el.style.width = node.w + 'px';
      el.style.minHeight = node.h ? (node.h + 'px') : '';
      // 画像の高さと本文の最小高は実寸で決まる。反対側の辺をその実寸で固定する。
      if (resizeFromLeft) {
        node.x += item.w * scaleX - el.offsetWidth;
        el.style.left = node.x + 'px';
      }
      if (resizeFromTop) {
        node.y += item.h * scaleY - el.offsetHeight;
        el.style.top = node.y + 'px';
      }
      // 雲型・トゲ型 (直線/曲線)・もやもや はサイズに応じて山の個数と clip-path を再計算する
      if (el.dataset.shape === 'cloud' || el.dataset.shape === 'thorn' || el.dataset.shape === 'thorn-curve' || el.dataset.shape === 'fluffy') {
        const ns = typeof bdGetNodeStyle === 'function' ? bdGetNodeStyle(node) : null;
        const fn = el.dataset.shape === 'thorn-curve' ? _bdThornCurveClipPath
                 : el.dataset.shape === 'thorn' ? _bdThornClipPath
                 : el.dataset.shape === 'fluffy' ? _bdFluffyClipPath
                 : _bdCloudClipPath;
        if (typeof fn === 'function') {
          const path = fn(el.offsetWidth, el.offsetHeight, ns ? {
            bumpW: ns.cloudBumpWidth, bumpH: ns.cloudBumpHeight, sideW: ns.cloudSideWidth,
            offset: ns.cloudOffset, radius: ns.borderRadius,
            subWidth: ns.cloudSubWidthRatio, subHeight: ns.cloudSubHeightRatio,
          } : undefined);
          if (path && typeof _bdApplyCloudShape === 'function') {
            _bdApplyCloudShape(el, path, ns?.borderColor || '', ns?.borderWidth || 0, ns?.bgColor || '', ns?.borderOpacity, ns?.bgOpacity);
          }
        }
      }
      // シェイプに応じたテキスト安全域のパディングも再計算
      if (el.dataset.shape === 'ellipse' || el.dataset.shape === 'cloud' || el.dataset.shape === 'thorn' || el.dataset.shape === 'thorn-curve' || el.dataset.shape === 'fluffy') {
        if (typeof _bdComputeShapePadding === 'function') {
          const ns = typeof bdGetNodeStyle === 'function' ? bdGetNodeStyle(node) : null;
          const pad = _bdComputeShapePadding(el.dataset.shape, el.offsetWidth, el.offsetHeight, ns);
          if (pad) el.style.padding = `${pad.padY}px ${pad.padX}px`;
        }
      }
    });
    const resizedIds = snapshot.items.map(item => item.id);
    snapshot.items.forEach(({ id, node }) => {
      if (typeof bdMeasureNodeElement === 'function') bdMeasureNodeElement(id);
      if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(node);
    });
    if (typeof bdSyncResizeHandleForNode !== 'function' && typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
    bdDrawConns({ nodeIds: resizedIds, reason: 'resize' });
    if (typeof bdDrawFrames === 'function') bdDrawFrames();
  }

  // --- pointerdown on canvas ---
  function onCanvasPointerdown(e) {
    if (!bdEnsureInteractiveCanvas(canvas)) return;
    const annotationMode = bdIsAnnotationModeActive();
    if (annotationMode && !(e.button === 1 || e.button === 2 || (_spaceDown && e.button === 0))) return;
    if (bdIsTouchPointer(e)) {
      // 最初の1本が触れた時に前の指が残っていれば、離した通知が届かなかった指（操作中にダイアログが開いた・
      // 触れていた部品が作り直された等）。残すと、1本指の操作が二本指の回転として扱われ続ける。
      if (e.isPrimary) dropStaleTouches(e.pointerId);
      touchPointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      // 1本目の指がトピックの上に乗っただけ（まだ動かしていない）なら、2本目の指でピンチへ切り替える。
      // 以前は1本目がトピックに触れた時点で移動の準備に入り、ピンチが始まらずトピックが動いて保存が走っていた
      // （画像カードが並ぶボードをスマホで拡大しようとすると、ほぼ必ずトピックの上から始まる。2026-12-15）。
      if (touchPointers.size >= 2 && drag && !dragMoved && !bd.editing) {
        drag = null; dragOffsets = null; dragUndoCaptured = false; bd._dragExtracted = false;
        canvas.classList.remove('bd-node-dragging');
      }
      if (
        touchPointers.size >= 2 &&
        !bd.editing &&
        !drag &&
        !resizing &&
        !erasing &&
        !bd._lineToolDrag &&
        !bd._rightDragNode
      ) {
        e.preventDefault();
        if (beginTouchPinch()) return;
      }
    }

    // Space押下中: パン/ズーム/回転のみ（カード・ライン操作を無効化）
    if (_spaceDown && e.button === 0) {
      e.preventDefault();
      if (e.ctrlKey) {
        _cspZoom = true; _cspZoomSX = e.clientX; _cspZoomOZ = bd.zoom;
        _cspZoomOPX = bd.panX; _cspZoomOPY = bd.panY;
        const local = (typeof bdClientToCanvasLocal === 'function')
          ? bdClientToCanvasLocal(e.clientX, e.clientY, canvas)
          : { x: e.clientX, y: e.clientY };
        _cspZoomMX = local.x; _cspZoomMY = local.y;
        canvas.classList.add('bd-panning');
      } else if (e.shiftKey) {
        _cspRotate = true; _cspRotOR = bd.rotation;
        const r = canvas.getBoundingClientRect();
        _cspRotCX = r.left + r.width / 2; _cspRotCY = r.top + r.height / 2;
        _cspRotStartAngle = Math.atan2(e.clientY - _cspRotCY, e.clientX - _cspRotCX);
        canvas.classList.add('bd-panning');
      } else {
        pan = true; canvas.classList.add('bd-panning');
        panSX = e.clientX; panSY = e.clientY; panOX = bd.panX; panOY = bd.panY;
      }
      return;
    }

    const nodeEl = e.target.closest('.bd-node')
      || (!e.target.classList?.contains('bd-resize')
          && !e.target.classList?.contains('bd-conn-hit')
          && !e.target.closest?.('.bd-minimap-panel, .bd-toolbar, button, input, select, textarea')
          && typeof bdEnsureMassiveNodeMountedAtClientPoint === 'function'
        ? bdEnsureMassiveNodeMountedAtClientPoint(e.clientX, e.clientY, canvas)
        : null);
    if (e.button === 0 && bdDropboxReadOnly()) {
      if (nodeEl) bdSelect(nodeEl.id.replace('bdn-', ''));
      return;
    }
    const isResize = e.target.classList.contains('bd-resize');
    const resizeNodeId = isResize ? (e.target.dataset.nodeId || '') : '';
    const resizeNodeEl = (!nodeEl && resizeNodeId) ? document.getElementById('bdn-' + resizeNodeId) : nodeEl;

    if (e.button===0 && bd.tool === 'erase') {
      e.preventDefault();
      if (!erasing) {
        erasing = true;
        eraseUndoCaptured = false;
        erasedNodeIds = new Set();
        erasedConnRefs = new Set();
      }
      eraseAtClientPoint(e.clientX, e.clientY);
      return;
    }

    if (e.button===0 && bd.tool === 'add-line') {
      e.preventDefault();
      const startWorld = bdScreenToWorld(e.clientX, e.clientY, canvas);
      const nid = nodeEl ? nodeEl.id.replace('bdn-','') : '';
      window.MeldexBoardTransfer?.preparePastePoint?.(e, canvas, startWorld);
      if (nid) bdSelect(nid);
      else bdSelect(null);
      bd._lineToolDrag = {
        nid, nodeEl, fromPoint: nid ? null : startWorld, startWorld,
        startX: e.clientX, startY: e.clientY, pointerType: e.pointerType, dragged: false,
      };
      ensureConnPreview();
      return;
    }

    // ライン左クリック: ライン選択
    if (e.button===0 && e.target.classList.contains('bd-conn-hit')) {
      e.preventDefault(); e.stopPropagation();
      const connId = e.target._connId || e.target._connData?.id || '';
      const conn = e.target._connData || (typeof bdGetConnectionById === 'function' ? bdGetConnectionById(connId) : null);
      if (e.ctrlKey && e.shiftKey && conn) {
        // Ctrl+Shift+クリック: ラインに属するツリー全体 (ルート＋全子孫) のカードを選択に追加
        const anchorId = conn.from || conn.to;
        const root = (typeof bdRoot === 'function') ? bdRoot(anchorId) : null;
        const treeIds = root
          ? [root.id, ...((typeof bdDescendants === 'function') ? bdDescendants(root.id) : [])]
          : (anchorId ? [anchorId] : []);
        treeIds.forEach(id => bd.selected.add(id));
        bdApplySelectionDomClass();
        if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(treeIds, 'line-tree-select');
        treeIds.forEach(id => {
          if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(id);
        });
        if (typeof bdSyncResizeHandleForNode !== 'function' && typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
        if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
        else if (typeof bdRefreshSelectionDetails === 'function') bdRefreshSelectionDetails(false);
        canvas.focus();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
        canvas.focus();
        return;
      }
      if (typeof bdSelectConnection === 'function') bdSelectConnection(connId);
      return;
    }

    // 編集中にノード外クリック -> 編集完了
    if (bd.editing && (!nodeEl || nodeEl.id.replace('bdn-','') !== bd.editing)) { bdFinishEdit(); }

    // 右ボタン: 常にパン。静止時はノード上ならノードメニュー、空白なら空白メニュー。
    if (e.button===2) { e.preventDefault();
      pan=true; canvas.classList.add('bd-panning');
      panSX=e.clientX; panSY=e.clientY; panOX=bd.panX; panOY=bd.panY;
      const menuNid = nodeEl ? nodeEl.id.replace('bdn-','') : null;
      bd._rightClickPos = {x:e.clientX, y:e.clientY, e:e, nid: menuNid};
      // 右ドラッグで一定以上動いたかのフラグ。直後に発火する contextmenu イベントで参照して
      // カード/ライン個別の contextmenu ハンドラーからメニューが開くのを抑止するために使う。
      bd._rightPanMoved = false;
      return;
    }

    // ホイールボタン（中ボタン）: パン
    if (e.button===1) { e.preventDefault();
      pan=true; canvas.classList.add('bd-panning');
      panSX=e.clientX; panSY=e.clientY; panOX=bd.panX; panOY=bd.panY;
      return;
    }

    if (e.button!==0) return;

    // Alt + 左ドラッグ: カード輪郭上／ボード上の任意点からラインを作成する。
    if (e.altKey) {
      e.preventDefault();
      const startWorld = bdScreenToWorld(e.clientX, e.clientY, canvas);
      const nid = nodeEl ? nodeEl.id.replace('bdn-','') : '';
      window.MeldexBoardTransfer?.preparePastePoint?.(e, canvas, startWorld);
      if (nid && !bd.selected.has(nid) && !e.shiftKey) bdSelect(nid);
      bd._rightDragNode = {
        nid, nodeEl, fromPoint: nid ? null : startWorld, startWorld,
        startX: e.clientX, startY: e.clientY, pointerType: e.pointerType, dragged: false,
      };
      return;
    }

    // 接続モード
    if (bd.connecting && nodeEl) {
      const toId = nodeEl.id.replace('bdn-','');
      if (bdCanCreateConnection(bd.connecting, toId)) { bdPushUndo(); bdCreateConnection(bd.connecting, toId, { label: bd._connLabel||'' }); }
      bd.connecting=null; bd._connLabel=''; bd._connOrigin=null; bd._connFromAnchor=null; showStatus('ラインを追加しました'); return;
    }
    // Gap-2 §9.7: アンカー由来の接続モードで空白にドロップ → 新規カード作成 + 接続を
    // 1 操作としてまとめる（bdPushUndo 1 回で undo が両方戻る）。
    // 課題7-1: 以前はここでインラインに bdCreateNodeWithStyle('', x, y, {}) を直接呼んでおり、
    // parent すら指定していなかった (線でつながって見えるだけで、折りたたみ・自動整列・
    // 階層別スタイルの対象外になる壊れた構造データを作っていた)。「＋」をドラッグして空白へ
    // 落とす経路の正しい実装 (_bdCreateAnchorCardAndConnectionCore、親子付け + 階層別スタイル
    // 適用込み) へ委譲し、2つの経路を同じロジックへ統一する。
    if (bd.connecting && !nodeEl && bd._connOrigin === 'anchor') {
      const fromId = bd.connecting;
      const fromAnchor = bd._connFromAnchor || '';
      const wc = bdScreenToWorld(e.clientX, e.clientY);
      bd.connecting = null; bd._connLabel = ''; bd._connOrigin = null; bd._connFromAnchor = null;
      if (typeof _bdCreateAnchorCardAndConnectionCore === 'function') {
        _bdCreateAnchorCardAndConnectionCore(fromId, fromAnchor, wc);
      }
      e.preventDefault();
      return;
    }
    // ツールバー「ラインを引く」由来で空白にドロップ → 案β通り接続をキャンセル。
    if (bd.connecting && !nodeEl && bd._connOrigin !== 'anchor') {
      bd.connecting=null; bd._connLabel=''; bd._connOrigin=null;
      showStatus('ラインの作成をキャンセル');
      return;
    }

    // リサイズ
    if (isResize && resizeNodeEl) {
      const nid = resizeNodeId || resizeNodeEl.id.replace('bdn-','');
      if (!bd.selected.has(nid)) bdSelect(nid);
      resizeNode = bd.nodes.find(n=>n.id===nid);
      if (resizeNode?.locked) { resizeNode = null; e.preventDefault(); return; }
      resizeSelection = captureResizeSelection(bd.selected.has(nid) ? [...bd.selected] : [nid]);
      if (resizeNode && resizeSelection) {
        resizing=nid;
        resizeSX=e.clientX;
        resizeSY=e.clientY;
        resizeFromLeft = e.target.dataset.corner?.endsWith('w') === true;
        resizeFromTop = e.target.dataset.corner?.startsWith('n') === true;
        resizeOW=resizeSelection.width;
        resizeOH=resizeSelection.height;
        bdPushUndo();
      }
      e.preventDefault(); return;
    }

    // ノードクリック
    if (nodeEl && !bd.editing) {
      const nid = nodeEl.id.replace('bdn-','');
      const clickedNode = bd.nodes.find(v => v.id === nid);
      if (e.target.closest('.auto-link')) { if (typeof onAutoLinkClick === 'function') onAutoLinkClick(e.target.closest('.auto-link'), e); return; }
      window.MeldexBoardTransfer?.preparePastePoint?.(e, canvas, bdScreenToWorld(e.clientX, e.clientY, canvas));
      if (e.ctrlKey && e.shiftKey) {
        // Ctrl+Shift+クリック: クリックしたカードと親子関係にあるツリー全体 (ルート＋全子孫) を選択に追加
        const root = (typeof bdRoot === 'function') ? bdRoot(nid) : null;
        const treeIds = root
          ? [root.id, ...((typeof bdDescendants === 'function') ? bdDescendants(root.id) : [])]
          : [nid];
        treeIds.forEach(id => bd.selected.add(id));
        bd._activeNode = nid;
        bdApplySelectionDomClass();
        if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(treeIds, 'tree-select');
        treeIds.forEach(id => {
          if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(id);
        });
        if (typeof bdSyncResizeHandleForNode !== 'function' && typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
        if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
        else if (typeof bdRefreshSelectionDetails === 'function') bdRefreshSelectionDetails(false);
        canvas.focus();
        e.preventDefault();
        return;
      }
      if (e.ctrlKey) {
        const touched = [nid];
        if (bd.selected.has(nid)) bd.selected.delete(nid); else bd.selected.add(nid);
        bdApplySelectionDomClass();
        if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(touched, 'toggle-select');
        if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(nid);
        else if (typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
        if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
        else if (typeof bdRefreshSelectionDetails === 'function') bdRefreshSelectionDetails(false);
      }
      else { if (!bd.selected.has(nid)) bdSelect(nid); }
      // v0.5.285: フォーカスモード廃止 — クリックでの自動ズームは廃止、Space キーで手動フォーカス。
      canvas.focus();
      // ロックされたノードはドラッグ不可
      if (clickedNode && clickedNode.locked) { e.preventDefault(); return; }
      // ドラッグ開始（選択中の全ノード）
      drag = nid; canvas.classList.add('bd-node-dragging');
      dragUndoCaptured = false;
      dragOffsets = {};
      // ox/oy は絶対座標で保存する。contained ノードは親の絶対座標を足してから保存。
      // 多段ネスト (contained の中の contained) にも対応するため、連鎖を最深部まで辿る。
      // これによりドラッグ閾値を超えた時点で contained を解除しても座標の整合性を保てる。
      const fastById = (id) => (typeof bdFastNodeById === 'function' ? bdFastNodeById(id) : bd.nodes.find(v => v.id === id));
      const dragOffsetEntry = (n) => {
        let ox = n.x, oy = n.y;
        let cur = n;
        while (cur.contained && cur.parent) {
          const p = fastById(cur.parent);
          if (!p) break;
          ox += p.x; oy += p.y;
          cur = p;
        }
        return { sx: e.clientX, sy: e.clientY, ox, oy };
      };
      bd.selected.forEach(id => { const n = fastById(id); if (n && !n.locked) dragOffsets[id] = dragOffsetEntry(n); });
      if (!dragOffsets[nid]) { const n = fastById(nid); if (n && !n.locked) dragOffsets[nid] = dragOffsetEntry(n); }
      // 追従モード: 親ノードの子孫もdragOffsetsに追加
      Object.keys({...dragOffsets}).forEach(id => {
        const pn = fastById(id);
        if (pn && pn._followChildren) {
          const descIds = typeof bdFastSubtreeIds === 'function' ? bdFastSubtreeIds(id) : bdDescendants(id);
          descIds.forEach(did => {
            if (did === id) return;
            if (!dragOffsets[did]) {
              const dn = fastById(did);
              if (dn && !dn.locked) dragOffsets[did] = {...dragOffsetEntry(dn), followOnly: true, followParent: id};
            }
          });
        }
      });
      // ドラッグ閾値超過時に contained ノードをコンテナから取り出す判定用フラグ
      bd._dragExtracted = false;
      dragMoved = false;
      e.preventDefault(); return;
    }

    if (!nodeEl && bd.tool === 'add-card') {
      const wc = bdScreenToWorld(e.clientX, e.clientY);
      bdAddAt(wc.x, wc.y);
      return;
    }
    if (!nodeEl && bd.tool === 'add-line') {
      e.preventDefault();
      return;
    }

    // タッチ端末では、空白ドラッグは範囲選択ではなくボード移動として扱う。
    if (!nodeEl && shouldPanTouchCanvas(e, nodeEl)) {
      e.preventDefault();
      canvas.focus();
      startTouchCanvasPan(e);
      return;
    }

    // 空白左クリック: 範囲選択（ワールド座標で記録）
    if (!nodeEl) {
      // 選択解除で詳細欄が切り替わる前に、押したキャンバスの座標を確定する。
      const startPoint = bdScreenToWorld(e.clientX, e.clientY, canvas);
      if (!e.ctrlKey) bdSelect(null);
      canvas.focus();
      window.MeldexBoardTransfer?.preparePastePoint?.(e, canvas, startPoint);
      selStart = {
        ...startPoint,
        additive: !!e.ctrlKey,
        baseSelection: new Set(bd.selected),
        // Phase 4: ライン混在選択対応 — 矩形選択開始時のライン選択状態を記録
        baseSelConnIds: new Set(typeof bdGetSelectedConnectionIds === 'function' ? bdGetSelectedConnectionIds() : []),
      };
      e.preventDefault();
    }
  }

  // --- pointermove on document (global) ---
  function onDocPointermove(e) {
    if (bdIsTouchPointer(e) && touchPointers.has(e.pointerId)) {
      touchPointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      if (touchPinch && updateTouchPinch(e)) return;
    }
    if (pan) {
      if (touchPanPointerId !== null) {
        if (e.pointerId !== touchPanPointerId) return;
        e.preventDefault();
      }
      let dx = _bdPointerDelta(e.clientX - panSX), dy = _bdPointerDelta(e.clientY - panSY);
      if (touchPanPointerId !== null && !touchPanMoved) {
        touchPanMoved = Math.abs(e.clientX - panSX) >= 4 || Math.abs(e.clientY - panSY) >= 4;
      }
      // 回転中はドラッグ方向を逆回転して補正
      if (bd.rotation) {
        const rad = -bd.rotation * Math.PI / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const rx = dx * cos - dy * sin, ry = dx * sin + dy * cos;
        dx = rx; dy = ry;
      }
      bd.panX = panOX + dx; bd.panY = panOY + dy;
      bdTransform();
      // 右ドラッグパン中は、移動量が閾値を超えたら「メニュー抑止フラグ」を立てる。
      // pointerup 直後に発火する contextmenu イベントで参照される。
      if (bd._rightClickPos && !bd._rightPanMoved) {
        if (Math.abs(e.clientX - bd._rightClickPos.x) >= 4 || Math.abs(e.clientY - bd._rightClickPos.y) >= 4) {
          bd._rightPanMoved = true;
        }
      }
    }
    // Ctrl+Space+ドラッグ: 左右でズーム（ドラッグ開始地点を軸）
    if (_cspZoom) {
      const delta = _bdPointerDelta(e.clientX - _cspZoomSX) * 0.005;
      const newZoom = bdClampZoom(_cspZoomOZ + delta);
      // ドラッグ開始地点を軸にズーム（ホイールズームと同じ原理）
      bd.panX = _cspZoomMX - (_cspZoomMX - _cspZoomOPX) * (newZoom / _cspZoomOZ);
      bd.panY = _cspZoomMY - (_cspZoomMY - _cspZoomOPY) * (newZoom / _cspZoomOZ);
      bd.zoom = newZoom;
      bdTransform();
    }
    // Shift+Space+ドラッグ: キャンバス中心を軸に回転
    if (_cspRotate) {
      const curAngle = Math.atan2(e.clientY - _cspRotCY, e.clientX - _cspRotCX);
      const delta = normalizedAngleDeltaRadians(curAngle, _cspRotStartAngle) * (180 / Math.PI);
      bd.rotation = _cspRotOR + delta;
      bdTransform();
    }
    if (bd._lineToolDrag) {
      const start = bd._lineToolDrag;
      const dx = e.clientX - (start.startX || e.clientX);
      const dy = e.clientY - (start.startY || e.clientY);
      if (!start.dragged && Math.sqrt(dx*dx+dy*dy) > 4) start.dragged = true;
      const _w = bdScreenToWorld(e.clientX, e.clientY);
      const startPt = lineToolStartPoint(start, _w);
      const preview = ensureConnPreview();
      if (startPt) {
        preview.setAttribute('x1', startPt.x);
        preview.setAttribute('y1', startPt.y);
        preview.setAttribute('x2', _w.x);
        preview.setAttribute('y2', _w.y);
      }
    }
    if (erasing) eraseAtClientPoint(e.clientX, e.clientY);
    // Alt+左ドラッグ接続線
    if (bd._rightDragNode) {
      const rd = bd._rightDragNode;
      const dx = e.clientX - rd.startX, dy = e.clientY - rd.startY;
      if (!rd.dragged && Math.sqrt(dx*dx+dy*dy) > 8) rd.dragged = true;
      if (rd.dragged) {
        // 端点の寸法を先に読み、しきい値を越えた最初の移動でも SVG の更新は一度だけ。
        const _w = bdScreenToWorld(e.clientX, e.clientY);
        const startPt = lineToolStartPoint(rd, _w);
        const preview = ensureConnPreview();
        if (startPt) {
          preview.setAttribute('x1', startPt.x);
          preview.setAttribute('y1', startPt.y);
          preview.setAttribute('x2', _w.x);
          preview.setAttribute('y2', _w.y);
        }
      }
    }
    // ドラッグ閾値超過時、contained ノードをコンテナから取り出す (独立カード化)
    if (drag && dragOffsets && !dragMoved && bdDragMovedBeyondClickThreshold(dragOffsets, e)) {
      dragMoved = true;
      ensureDragUndoCaptured();
    }
    if (drag && dragOffsets && !bd._dragExtracted) {
      if (!dragMoved) return;
      const extractedIds = [];
      Object.keys(dragOffsets).forEach(id => {
        if (dragOffsets[id]?.followOnly) return;
        const n = typeof bdFastNodeById === 'function' ? bdFastNodeById(id) : bd.nodes.find(v => v.id === id);
        if (n && n.contained) {
          n.contained = false;
          n.parent = '';
          extractedIds.push(id);
        }
      });
      bd._dragExtracted = true;
      if (extractedIds.length) {
        if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
        extractedIds.forEach(id => {
          if (typeof bdReplaceNodeElement === 'function') bdReplaceNodeElement(id);
        });
        if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved(extractedIds, 'drag-extract-contained');
        if (typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty(extractedIds, 'drag-extract-contained');
        if (typeof bdMarkExtrasDirty === 'function') {
          bdMarkExtrasDirty({ frames: true, minimap: true, boardUi: true }, 'drag-extract-contained');
        }
      }
    }
    if (drag && dragOffsets) {
      if (!dragMoved) return;
      const movedIds = Object.keys(dragOffsets);
      const firstOffset = dragOffsets[movedIds[0]];
      const massive = typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive();
      const mounted = massive ? new Map() : null;
      if (mounted) {
        const container = typeof bdGetBoardElement === 'function' ? bdGetBoardElement('nodes') : document.getElementById('bd-nodes');
        if (container) {
          for (const el of container.children) if (el.id.startsWith('bdn-')) mounted.set(el.id.slice(4), el);
        }
      }
      const firstDelta = firstOffset ? pointerWorldDelta(firstOffset, e) : { dx: 0, dy: 0 };
      let rawDx = firstDelta.dx;
      let rawDy = firstDelta.dy;
      // Shift軸固定: 大きい方の軸のみ移動
      if (e.shiftKey) { if (Math.abs(rawDx) > Math.abs(rawDy)) rawDy = 0; else rawDx = 0; }
      const fastById = (id) => (typeof bdFastNodeById === 'function' ? bdFastNodeById(id) : bd.nodes.find(v => v.id === id));
      // 全項目の開始点は同じ pointerdown。座標変換とレイアウト参照は一度だけ。
      const dx = rawDx, dy = rawDy;
      for (const id of movedIds) {
        const o = dragOffsets[id];
        const n = fastById(id);
        if(n) {
          if (o.followOnly && n.contained) continue;
          // contained カードは親基準の inline フロー。x/y は相対座標で更新するが、
          // 直接 style.left/top を書くとインライン配置と競合するため DOM 更新は抑止。
          n.x=o.ox+dx; n.y=o.oy+dy;
          if (n.contained) continue;
          const el = mounted ? mounted.get(id) : document.getElementById('bdn-'+id); if(el){el.style.left=n.x+'px';el.style.top=n.y+'px';}
        }
      }
      if (typeof bdScheduleMassiveCanvasDraw === 'function') bdScheduleMassiveCanvasDraw();
      // 今回の移動後の寸法を、線と選択枠で共有する。別の面や次の入力には持ち越さない。
      const measurements = new Map();
      if (typeof bdSyncResizeHandleForNode === 'function' && typeof bdResolveSelectionUiContext === 'function') {
        for (const id of movedIds) {
          if (!bd.selected.has(id) || (mounted && !mounted.has(id)) || fastById(id)?.contained) continue;
          const { nodeEl } = bdResolveSelectionUiContext(id, mounted?.get(id));
          if (nodeEl?.isConnected) measurements.set(nodeEl, { width: nodeEl.offsetWidth, height: nodeEl.offsetHeight });
        }
      }
      bdDrawConns({ nodeIds: movedIds, reason: 'drag-move', measurements });
      if (typeof bdSyncResizeHandleForNode === 'function') {
        for (const id of movedIds) {
          if (!mounted || mounted.has(id)) bdSyncResizeHandleForNode(id, mounted?.get(id), measurements);
        }
      } else if (typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
      if (typeof bdUpdateFramesForNodes === 'function') bdUpdateFramesForNodes(movedIds);
      // ドロップターゲットのハイライト（ドラッグ中のノードの下にあるノードを検出）
      document.querySelectorAll('.bd-node.bd-drop-target').forEach(el => el.classList.remove('bd-drop-target'));
      const underEl = bdFindNodeDropTargetAtPoint(e.clientX, e.clientY, movedIds);
      if (underEl) {
        const underId = underEl.id.replace('bdn-','');
        if (!dragOffsets[underId]) underEl.classList.add('bd-drop-target');
      }
    }
    if (resizing && resizeSelection) {
      const resizeDelta = pointerWorldDelta({ sx: resizeSX, sy: resizeSY }, e);
      const nextW = Math.max(40, resizeOW + (resizeFromLeft ? -resizeDelta.dx : resizeDelta.dx));
      const nextH = Math.max(28, resizeOH + (resizeFromTop ? -resizeDelta.dy : resizeDelta.dy));
      const scaleX = nextW / Math.max(1, resizeOW);
      const scaleY = nextH / Math.max(1, resizeOH);
      const imageScale = Math.abs(e.clientX - resizeSX) >= Math.abs(e.clientY - resizeSY) ? scaleX : scaleY;
      applyResizeSelection(resizeSelection, scaleX, scaleY, imageScale);
    }
    if (selStart) {
      // ワールド座標で矩形選択を計算（bd-world にappendしてズーム/パンに追従）
      const wp = bdScreenToWorld(e.clientX, e.clientY);
      if (!selRect) {
        selRect = document.createElement('div');
        selRect.className = 'bd-select-rect';
        const world = document.getElementById('bd-world') || canvas;
        world.appendChild(selRect);
      }
      const l = Math.min(selStart.x, wp.x), t = Math.min(selStart.y, wp.y);
      const w = Math.abs(wp.x - selStart.x), h = Math.abs(wp.y - selStart.y);
      // 線幅をズームに合わせて補正（見た目を一定に保つ）
      const zInv = 1 / bdSafeZoom(bd.zoom);
      selRect.style.cssText = `left:${l}px;top:${t}px;width:${w}px;height:${h}px;position:absolute;border-width:${zInv}px;`;
      // 範囲内のノード / ライン を判定（ワールド座標で判定）
      // Ctrl+ドラッグ (additive): baseSelection XOR rect_items （矩形内のうち既に選択済みだったものは外れ、選択されていなかったものは加わる = トグル）
      // 通常ドラッグ: rect_items のみ （baseSelection は捨てる）
      const rectNodeIds = new Set();
      if (typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive() && typeof bdMassiveQueryWorldRect === 'function') {
        const hits = bdMassiveQueryWorldRect(l, t, l + w, t + h);
        for (let i = 0; i < hits.length; i++) {
          const entry = hits[i];
          const nw = entry.node._rw || entry.node.w || entry.w || 100;
          const nh = entry.node._rh || entry.node.h || entry.h || 30;
          if (entry.node.x + nw > l && entry.node.x < l + w && entry.node.y + nh > t && entry.node.y < t + h) {
            rectNodeIds.add(entry.node.id);
          }
        }
      } else {
        bd.nodes.forEach(n => {
          const el = document.getElementById('bdn-'+n.id);
          if (!el || !el.isConnected) return;
          const nw = n.w || n._rw || el.offsetWidth || 100;
          const nh = n.h || n._rh || el.offsetHeight || 30;
          const pos = typeof bdNodeCanvasPosition === 'function' ? bdNodeCanvasPosition(n) : { x: n.x, y: n.y };
          if (pos.x + nw > l && pos.x < l + w && pos.y + nh > t && pos.y < t + h) rectNodeIds.add(n.id);
        });
      }
      if (selStart.additive) {
        const base = selStart.baseSelection || new Set();
        bd.selected = new Set(base);
        rectNodeIds.forEach(id => {
          if (base.has(id)) bd.selected.delete(id); // 既に選択中 → 外す
          else bd.selected.add(id);                 // 未選択 → 加える
        });
      } else {
        bd.selected = rectNodeIds;
      }
      bdApplySelectionDomClass();
      if (typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
      // Phase 4: 矩形選択でライン (connection) も判定 — 曲線サンプリング方式で矩形内に1点でも入れば選択
      const rectConnIds = new Set();
      (bd.connections || []).forEach(c => {
