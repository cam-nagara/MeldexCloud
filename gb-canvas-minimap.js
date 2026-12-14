/* gb-canvas-minimap.js: board navigator and preview minimap */
let _minimapRAF = 0;
// v0.5.318: ノード/接続線の描画を offscreen canvas にキャッシュし、パン/ズーム/回転時は
// ビューポート枠のみ再描画する。全ノード走査 (bdGetNodeStyle 呼び出しを含む) を毎フレーム避ける。
let _bdMinimapCacheOffscreen = null;
let _bdMinimapCacheKey = '';   // W x H x bounds ハッシュ
let _bdMinimapCacheDirty = true;
let _bdMinimapGeometry = null;
let _bdMinimapObservedOwner = null;
let _bdMinimapOwnerObserver = null;

function bdInvalidateMinimapCache() { _bdMinimapCacheDirty = true; }

function _bdMinimapBoardCanvas() {
  return (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : null)
    || document.getElementById('bd-canvas');
}

function bdGetMinimapPane() {
  const panel = _bdMinimapBoardCanvas()?.querySelector(':scope > .bd-minimap-panel');
  return panel && !panel.hidden ? panel.querySelector('[data-bd-minimap-pane]') : document.getElementById('gb-preview-pane');
}

function _bdBindMinimapPanel(panel, owner) {
  if (panel._bdMinimapPanelBound) return;
  panel._bdMinimapPanelBound = true;
  let gesture = null;
  panel.addEventListener('pointerdown', event => {
    const paneId = owner.closest('.gb-pane')?.dataset.paneId;
    if (paneId && typeof GBLayout !== 'undefined'
        && (GBLayout.activePane !== paneId || _bdMinimapBoardCanvas() !== owner)) {
      GBLayout.setActivePane(paneId, { sync: true });
    }
  }, true);
  panel.addEventListener('pointerdown', event => {
    const edge = event.target.closest('.bd-minimap-resize')?.dataset.edge;
    const header = event.target.closest('.bd-minimap-header');
    if (gesture || event.button !== 0 || (!edge && (!header || event.target.closest('button')))) return;
    const boardRect = owner.getBoundingClientRect();
    gesture = {
      id: event.pointerId, edge,
      pointerX: event.clientX, pointerY: event.clientY,
      scaleX: boardRect.width / owner.clientWidth || 1,
      scaleY: boardRect.height / owner.clientHeight || 1,
      left: panel.offsetLeft, top: panel.offsetTop,
      right: panel.offsetLeft + panel.offsetWidth, bottom: panel.offsetTop + panel.offsetHeight,
    };
    event.preventDefault();
    if (event.isTrusted) panel.setPointerCapture(event.pointerId);
  });
  panel.addEventListener('pointermove', event => {
    if (gesture?.id !== event.pointerId) return;
    const {edge} = gesture;
    const dx = (event.clientX - gesture.pointerX) / gesture.scaleX;
    const dy = (event.clientY - gesture.pointerY) / gesture.scaleY;
    const maxX = Math.max(0, owner.clientWidth - 8);
    const maxY = Math.max(0, owner.clientHeight - 8);
    const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));
    let {left, top, right, bottom} = gesture;
    if (edge) {
      const minW = Math.min(right - left, 120);
      const minH = Math.min(bottom - top, 86);
      if (edge.includes('w')) left = clamp(left + dx, 0, right - minW);
      if (edge.includes('e')) right = clamp(right + dx, left + minW, maxX);
      if (edge.includes('n')) top = clamp(top + dy, 0, bottom - minH);
      if (edge.includes('s')) bottom = clamp(bottom + dy, top + minH, maxY);
      panel.style.setProperty('--bd-nav-width', (right - left) + 'px');
      panel.style.setProperty('--bd-nav-height', (bottom - top) + 'px');
      bdUpdateMinimap();
    } else {
      left = clamp(left + dx, 0, maxX - panel.offsetWidth);
      top = clamp(top + dy, 0, maxY - panel.offsetHeight);
    }
    panel.style.setProperty('--bd-nav-left', left + 'px');
    panel.style.setProperty('--bd-nav-top', top + 'px');
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    panel.addEventListener(type, event => {
      if (gesture?.id === event.pointerId) gesture = null;
    });
  }
  panel.addEventListener('click', event => {
    if (!event.target.closest('.bd-minimap-close')) return;
    bdShowMinimap(false, owner);
    owner.closest('.gb-canvas-root')?.querySelector('[data-bd-action="minimap"]')?.focus();
  });
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'dblclick', 'contextmenu', 'wheel']) {
    panel.addEventListener(type, event => event.stopPropagation());
  }
}

function bdShowMinimap(show = true, owner) {
  owner ||= _bdMinimapBoardCanvas();
  if (!owner) return null;
  let panel = owner.querySelector(':scope > .bd-minimap-panel');
  if (!panel && show) {
    panel = document.createElement('section');
    panel.className = 'bd-minimap-panel';
    panel.setAttribute('aria-label', 'ボードのナビゲーター');
    const header = document.createElement('div');
    header.className = 'bd-minimap-header';
    const title = document.createElement('span');
    title.textContent = 'ナビゲーター';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tb-icon-btn bd-minimap-close';
    close.textContent = '×';
    close.setAttribute('aria-label', 'ナビゲーターを閉じる');
    close.dataset.e2eId = 'bd-minimap-close:' + (owner.closest('.gb-pane')?.dataset.paneId || 'board');
    header.append(title, close);
    const pane = document.createElement('div');
    pane.dataset.bdMinimapPane = '1';
    pane.dataset.previewMode = 'board';
    panel.append(header, pane);
    for (const edge of ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw']) {
      const handle = document.createElement('span');
      handle.className = 'bd-minimap-resize';
      handle.dataset.edge = edge;
      handle.setAttribute('aria-hidden', 'true');
      panel.appendChild(handle);
    }
    owner.appendChild(panel);
  }
  if (!panel) return null;
  _bdBindMinimapPanel(panel, owner);
  panel.hidden = !show;
  owner.closest('.gb-canvas-root')?.querySelector('[data-bd-action="minimap"]')
    ?.setAttribute('aria-pressed', String(show));
  if (show) bdInvalidateMinimapCache();
  bdUpdateMinimap();
  return panel.querySelector('[data-bd-minimap-pane]');
}

function bdToggleMinimap() {
  const panel = _bdMinimapBoardCanvas()?.querySelector(':scope > .bd-minimap-panel');
  return bdShowMinimap(!panel || panel.hidden);
}

if (typeof window !== 'undefined') {
  window.addEventListener?.('resize', bdUpdateMinimap);
  window.addEventListener?.('meldex-theme-change', () => {
    bdInvalidateMinimapCache();
    bdUpdateMinimap();
  });
}

function bdShouldRenderMinimapInPreviewPane(pane) {
  if (!pane || typeof state === 'undefined' || state.view !== 'board') return false;
  const mode = String(pane.dataset?.previewMode || '');
  return !mode || mode === 'board';
}

function bdUpdateMinimap() {
  if (_minimapRAF) return;
  const started = typeof bdPerfStart === 'function' ? bdPerfStart('bdUpdateMinimap') : 0;
  _minimapRAF = requestAnimationFrame(() => {
    _minimapRAF = 0;
    _bdDrawPreviewMinimap();
    if (typeof bdPerfEnd === 'function') bdPerfEnd('bdUpdateMinimap', started);
  });
}

function _bdSafeMinimapZoom() {
  const zoom = Number(bd.zoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

function _bdMinimapNodeRect(node) {
  const pos = (typeof bdNodeCanvasPosition === 'function') ? bdNodeCanvasPosition(node) : { x: Number(node?.x) || 0, y: Number(node?.y) || 0 };
  return {
    x: pos.x,
    y: pos.y,
    w: node?.w || node?._rw || 160,
    h: node?.h || node?._rh || 40,
  };
}

function _bdMinimapRenderContext() {
  const context = typeof bdCreateRenderContext === 'function' ? bdCreateRenderContext() : null;
  const nodesById = typeof bdEnsureFastBoardIndexes === 'function'
    ? bdEnsureFastBoardIndexes().nodes
    : (() => {
        const m = new Map();
        for (const node of bd.nodes || []) {
          if (node && !m.has(node.id)) m.set(node.id, node);
        }
        return m;
      })();
  return { ...context, nodesById };
}

function _bdMinimapIsNodeVisible(node, renderContext) {
  if (!node) return false;
  if (node.contained) {
    return typeof bdIsContainedNodeRenderable === 'function'
      ? bdIsContainedNodeRenderable(node, renderContext)
      : !(renderContext?.hiddenIds?.has(node.id));
  }
  if (typeof bdIsNodeRenderable === 'function') return bdIsNodeRenderable(node, renderContext);
  if (renderContext?.hiddenIds?.has(node.id)) return false;
  if (renderContext?.drillIds && !renderContext.drillIds.has(node.id)) return false;
  if (bd?.statusFilter && node.status !== bd.statusFilter) return false;
  return true;
}

function _bdMinimapConnectionEndpointPoint(conn, side, renderContext) {
  const nodeId = side === 'from' ? conn?.from : conn?.to;
  if (nodeId) {
    const node = renderContext.nodesById.get(nodeId);
    if (!_bdMinimapIsNodeVisible(node, renderContext)) return null;
    const rect = _bdMinimapNodeRect(node);
    return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  }
  const point = typeof bdNormalizeConnectionPoint === 'function'
    ? bdNormalizeConnectionPoint(side === 'from' ? conn?.fromPoint : conn?.toPoint)
    : null;
  return point ? { x: point.x, y: point.y } : null;
}

function _bdMinimapIsConnectionVisible(conn, renderContext) {
  if (!conn) return false;
  if (bd?.displayFilters?.showConnections === false) return false;
  return !!_bdMinimapConnectionEndpointPoint(conn, 'from', renderContext)
    && !!_bdMinimapConnectionEndpointPoint(conn, 'to', renderContext);
}

function _bdMinimapVisibilityCacheKey() {
  const drillRoot = (typeof _bdDrillRoot !== 'undefined' && _bdDrillRoot) ? _bdDrillRoot : '';
  const nodeCount = Array.isArray(bd?.nodes) ? bd.nodes.length : 0;
  const connCount = Array.isArray(bd?.connections) ? bd.connections.length : 0;
  if (nodeCount > 250 || connCount > 250) {
    return `${bd?.path || ''}|${bd?._topicMutationVersion || 0}|${nodeCount}|${connCount}|${bd?.statusFilter || ''}|${drillRoot}|${JSON.stringify(bd?.displayFilters || {})}`;
  }
  const normPoint = point => {
    const normalized = typeof bdNormalizeConnectionPoint === 'function' ? bdNormalizeConnectionPoint(point) : null;
    return normalized ? `${normalized.x},${normalized.y}` : '';
  };
  const nodeKey = (bd.nodes || []).map(node => [
    node?.id, node?.x, node?.y, node?.w, node?.h, node?._rw, node?._rh,
    node?.status, node?.collapsed, node?.contained, node?.parent, node?.cardStyle, node?.bgColor,
  ].join(':')).join('|');
  const connKey = (bd.connections || []).map(conn => [
    conn?.id, conn?.from, conn?.to, normPoint(conn?.fromPoint),
    normPoint(conn?.toPoint), conn?.hidden, conn?.color, conn?.width, conn?.styleRef,
  ].join(':')).join('|');
  return `${bd?.statusFilter || ''}|${drillRoot}|${JSON.stringify(bd?.displayFilters || {})}|${nodeKey}|${connKey}`;
}

function _bdMinimapNodeFillColor(node, statusDef, precomputedStyle) {
  const eff = precomputedStyle !== undefined
    ? precomputedStyle
    : ((typeof bdGetNodeStyle === 'function') ? bdGetNodeStyle(node) : null);
  if (eff?.bgColor) return eff.bgColor;
  if (node?.bgColor) return node.bgColor;
  if (statusDef?.color) return statusDef.color;
  return '#555';
}

function _bdMinimapBackgroundColor(bgFallback) {
  const cv = document.getElementById('bd-canvas');
  if (cv) {
    const cs = getComputedStyle(cv);
    const bg = cs.backgroundColor;
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return bg;
    if (bd && bd._bgColor) return bd._bgColor;
  }
  return bgFallback;
}

function _bdMinimapViewportWorldPoints(canvasEl, zoom) {
  const cw = canvasEl.clientWidth;
  const ch = canvasEl.clientHeight;
  const cx = cw / 2;
  const cy = ch / 2;
  const rotation = Number(bd.rotation) || 0;
  const rad = -rotation * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [[0, 0], [cw, 0], [cw, ch], [0, ch]].map(([sx, sy]) => {
    let lx = sx;
    let ly = sy;
    if (rotation) {
      lx -= cx;
      ly -= cy;
      const rx = lx * cos - ly * sin;
      const ry = lx * sin + ly * cos;
      lx = rx + cx;
      ly = ry + cy;
    }
    return { x: (lx - bd.panX) / zoom, y: (ly - bd.panY) / zoom };
  });
}

function _bdDrawMinimapViewport(ctx, canvasEl, scale, ox, oy, accentColor, zoom) {
  const points = _bdMinimapViewportWorldPoints(canvasEl, zoom);
  if (!points.length) return;
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((point, index) => {
    const x = point.x * scale + ox;
    const y = point.y * scale + oy;
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
  ctx.stroke();
}

function _bdMinimapProjection(width, height, bounds) {
  const scale = _bdMinimapScale(width, height, bounds);
  return {scale, ox: width / 2 - (bounds.x0 + bounds.w / 2) * scale,
    oy: height / 2 - (bounds.y0 + bounds.h / 2) * scale};
}

function _bdMinimapContainsPoint(owner, point, tolerance) {
  const [origin, right, , bottom] = _bdMinimapViewportWorldPoints(owner, _bdSafeMinimapZoom());
  return [right, bottom].every(end => {
    const x = end.x - origin.x, y = end.y - origin.y;
    const length = Math.hypot(x, y);
    const offset = ((point.x - origin.x) * x + (point.y - origin.y) * y) / length;
    return offset >= -tolerance && offset <= length + tolerance;
  });
}

function _bdBindPreviewMinimapInteraction(canvas) {
  if (!canvas || canvas._bdMinimapInteractionBound) return;
  canvas._bdMinimapInteractionBound = true;
  let gesture = null;
  const pointAt = (event, rect, projection) => ({
    x: (event.clientX - rect.left - projection.ox) / projection.scale,
    y: (event.clientY - rect.top - projection.oy) / projection.scale,
  });
  const readPosition = event => {
    const owner = _bdMinimapBoardCanvas();
    const rect = canvas.getBoundingClientRect();
    if (!owner || !rect.width || !rect.height) return null;
    let projection = canvas._bdMinimapProjection;
    if (!projection) {
      const bounds = _bdMinimapBounds();
      if (!bounds) return null;
      projection = _bdMinimapProjection(rect.width, rect.height, bounds);
    }
    return {owner, rect, projection, point: pointAt(event, rect, projection)};
  };
  const panTo = (owner, point) => {
    if (_bdMinimapBoardCanvas() !== owner) return;
    const zoom = _bdSafeMinimapZoom();
    bd.panX = owner.clientWidth / 2 - point.x * zoom;
    bd.panY = owner.clientHeight / 2 - point.y * zoom;
    bdTransform();
  };
  const showPoint = (owner, point) => {
    canvas._bdMinimapMarker = point;
    panTo(owner, point);
  };
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || gesture) return;
    const position = readPosition(event);
    if (!position) return;
    const {owner, point, projection} = position;
    const inside = _bdMinimapContainsPoint(owner, point, 3 / projection.scale);
    const zoom = _bdSafeMinimapZoom();
    const center = {x: (owner.clientWidth / 2 - bd.panX) / zoom, y: (owner.clientHeight / 2 - bd.panY) / zoom};
    gesture = {...position, id: event.pointerId, clientX: event.clientX, clientY: event.clientY, moved: false, startedInside: inside,
      offsetX: inside ? center.x - point.x : 0, offsetY: inside ? center.y - point.y : 0};
    if (!inside) showPoint(owner, point);
    if (event.isTrusted) canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('is-panning');
    event.preventDefault();
  });
  canvas.addEventListener('pointermove', event => {
    if (!gesture) {
      const position = readPosition(event);
      canvas.classList.toggle('is-over-viewport', !!position
        && _bdMinimapContainsPoint(position.owner, position.point, 3 / position.projection.scale));
      return;
    }
    if (gesture.id !== event.pointerId) return;
    if (!gesture.moved && Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 3) return;
    gesture.moved = true;
    canvas._bdMinimapMarker = null;
    const point = pointAt(event, gesture.rect, gesture.projection);
    panTo(gesture.owner, {x: point.x + gesture.offsetX, y: point.y + gesture.offsetY});
  });
  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    if (!gesture.moved && gesture.startedInside) showPoint(gesture.owner, gesture.point);
    gesture = null;
    canvas.classList.remove('is-panning');
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, event => {
      if (gesture?.id !== event.pointerId) return;
      gesture = null;
      canvas.classList.remove('is-panning');
    });
  }
  // Snapshot activation replays a click after switching to the live board.
  canvas.addEventListener('click', event => {
    if (event.isTrusted) return;
    const position = readPosition(event);
    if (position) showPoint(position.owner, position.point);
  });
}

function _bdDrawPreviewMinimap() {
  const pane = bdGetMinimapPane();
  const owner = _bdMinimapBoardCanvas();
  const panel = pane?.closest('.bd-minimap-panel');
  const observedOwner = panel ? owner : null;
  if (observedOwner !== _bdMinimapObservedOwner && typeof ResizeObserver === 'function') {
    _bdMinimapOwnerObserver ||= new ResizeObserver(bdUpdateMinimap);
    _bdMinimapOwnerObserver.disconnect();
    _bdMinimapObservedOwner = observedOwner;
    if (observedOwner) _bdMinimapOwnerObserver.observe(observedOwner);
  }
  if (!bdShouldRenderMinimapInPreviewPane(pane)) return;
  if (panel && owner) _bdBindMinimapPanel(panel, owner);

  const rect = pane.getBoundingClientRect();
  const W = rect.width, H = rect.height;
  if (!W || !H) return;
  const pixelW = Math.max(1, Math.round(W * devicePixelRatio));
  const pixelH = Math.max(1, Math.round(H * devicePixelRatio));
  const _cs = getComputedStyle(pane);
  const accentColor = _cs.getPropertyValue('--ui-accent').trim() || _cs.getPropertyValue('--accent').trim() || '#569cd6';
  const bgFallback = _cs.getPropertyValue('--bg2') || '#1e1e1e';
  const bgColor = _bdMinimapBackgroundColor(bgFallback);
  const previous = _bdMinimapGeometry;
  const boardChanged = !previous || previous.owner !== owner || previous.path !== bd.path;
  if (_bdMinimapCacheDirty || boardChanged || previous.W !== W || previous.H !== H || previous.pixelW !== pixelW || previous.pixelH !== pixelH
      || previous.accentColor !== accentColor || previous.bgColor !== bgColor) {
    const bounds = _bdMinimapBounds();
    _bdMinimapGeometry = {owner, path: bd.path, W, H, pixelW, pixelH, accentColor, bgColor, bounds,
      projection: bounds && _bdMinimapProjection(W, H, bounds)};
    if (bounds) {
      const {scale, ox, oy} = _bdMinimapGeometry.projection;
      const cacheKey = `${pixelW}x${pixelH}|${W}x${H}|${bounds.x0},${bounds.y0},${bounds.w},${bounds.h}|${accentColor}|${bgColor}|${_bdMinimapVisibilityCacheKey()}`;
      if (_bdMinimapCacheDirty || boardChanged || cacheKey !== _bdMinimapCacheKey || !_bdMinimapCacheOffscreen) {
        _bdMinimapCacheKey = cacheKey;
        _bdMinimapCacheOffscreen ||= document.createElement('canvas');
        _bdMinimapCacheOffscreen.width = pixelW;
        _bdMinimapCacheOffscreen.height = pixelH;
        _bdRenderMinimapCache(_bdMinimapCacheOffscreen, W, H, bounds, scale, ox, oy, accentColor, bgColor);
      }
    }
    _bdMinimapCacheDirty = false;
  }
  const projection = _bdMinimapGeometry.projection;
  if (!projection) {
    if (!pane.querySelector('.bd-minimap-empty')) {
      const empty = document.createElement('div');
      empty.className = 'bd-minimap-empty';
      empty.style.cssText = 'display:grid;place-items:center;height:100%;color:var(--fg2);font-size:13px;';
      empty.textContent = 'トピックがありません';
      pane.replaceChildren(empty);
    }
    return;
  }
  const {scale, ox, oy} = projection;
  let canvas = pane.querySelector('.bd-minimap');
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'bd-minimap';
    canvas.setAttribute('aria-label', 'ボード全体と現在の表示範囲');
    pane.replaceChildren(canvas);
    if (typeof ResizeObserver === 'function' && !panel && !pane._bdMinimapRO) {
      pane._bdMinimapRO = new ResizeObserver(bdUpdateMinimap);
      pane._bdMinimapRO.observe(pane);
    }
  }
  if (canvas._bdMinimapPath !== bd.path) canvas._bdMinimapMarker = null;
  canvas._bdMinimapPath = bd.path;
  canvas._bdMinimapProjection = projection;
  _bdBindPreviewMinimapInteraction(canvas);
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  ctx.drawImage(_bdMinimapCacheOffscreen, 0, 0, pixelW, pixelH, 0, 0, W, H);
  const cv = owner;
  if (cv) {
    _bdDrawMinimapViewport(ctx, cv, scale, ox, oy, accentColor, _bdSafeMinimapZoom());
  }
  const marker = canvas._bdMinimapMarker;
  if (marker) {
    ctx.fillStyle = accentColor;
    ctx.strokeStyle = bgColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(marker.x * scale + ox, marker.y * scale + oy, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}

// ノード/接続線の静的レイヤをオフスクリーンへ描画 (bd.nodes 変化時のみ呼ばれる)
function _bdRenderMinimapCache(offscreen, W, H, bounds, scale, ox, oy, accentColor, bgFallback) {
  const draw = () => _bdRenderMinimapCacheNow(offscreen, W, H, bounds, scale, ox, oy, accentColor, bgFallback);
  if (typeof bdWithNormalizedBoardUiState === 'function') return bdWithNormalizedBoardUiState(draw);
  return draw();
}

function _bdRenderMinimapCacheNow(offscreen, W, H, bounds, scale, ox, oy, accentColor, bgFallback) {
  const ctx = offscreen.getContext('2d');
  const renderContext = _bdMinimapRenderContext();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.fillStyle = bgFallback;
  ctx.fillRect(0, 0, W, H);
  bd.nodes.forEach(n => {
    if (n.contained || !_bdMinimapIsNodeVisible(n, renderContext)) return;
    const rect = _bdMinimapNodeRect(n);
    const x = rect.x * scale + ox;
    const y = rect.y * scale + oy;
    const statusDef = (n.status && typeof bdStatusDef === 'function') ? bdStatusDef(n.status) : null;
    const nodeStyle = (typeof bdGetNodeStyle === 'function') ? bdGetNodeStyle(n) : null;
    ctx.fillStyle = _bdMinimapNodeFillColor(n, statusDef, nodeStyle);
    ctx.globalAlpha = (statusDef ? (statusDef.opacity ?? 1) : 1) * _bdNormalizeStyleOpacity(nodeStyle?.bgOpacity, 1);
    ctx.fillRect(x, y, rect.w * scale, rect.h * scale);
    ctx.globalAlpha = 1;
  });
  if (bd.connections.length > 400) {
    const solidBatches = new Map();
    bd.connections.forEach(c => {
      if (!_bdMinimapIsConnectionVisible(c, renderContext)) return;
      const fromPoint = _bdMinimapConnectionEndpointPoint(c, 'from', renderContext);
      const toPoint = _bdMinimapConnectionEndpointPoint(c, 'to', renderContext);
      if (!fromPoint || !toPoint) return;
      const style = (typeof bdGetConnectionStyle === 'function') ? bdGetConnectionStyle(c) : null;
      const stroke = c.color || style?.color || accentColor || '#888';
      const lw = Math.max(0.5, Math.min(2, (c.width || style?.width || 1) * 0.35));
      const alpha = (c.hidden ? 0.18 : 1) * _bdNormalizeStyleOpacity(style?.colorOpacity, 1);
      if (c.hidden) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lw;
        ctx.globalAlpha = alpha;
        ctx.setLineDash([3, 5]);
        ctx.beginPath();
        ctx.moveTo(fromPoint.x * scale + ox, fromPoint.y * scale + oy);
        ctx.lineTo(toPoint.x * scale + ox, toPoint.y * scale + oy);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.setLineDash([]);
        return;
      }
      const bKey = `${stroke}|${lw.toFixed(2)}|${alpha.toFixed(2)}`;
      let arr = solidBatches.get(bKey);
      if (!arr) {
        arr = { stroke, lw, alpha, coords: [] };
        solidBatches.set(bKey, arr);
      }
      arr.coords.push(fromPoint.x * scale + ox, fromPoint.y * scale + oy, toPoint.x * scale + ox, toPoint.y * scale + oy);
    });
    solidBatches.forEach(batch => {
      ctx.strokeStyle = batch.stroke;
      ctx.lineWidth = batch.lw;
      ctx.globalAlpha = batch.alpha;
      ctx.beginPath();
      const coords = batch.coords;
      for (let i = 0; i < coords.length; i += 4) {
        ctx.moveTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[i + 2], coords[i + 3]);
      }
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
  } else {
    bd.connections.forEach(c => {
      if (!_bdMinimapIsConnectionVisible(c, renderContext)) return;
      const fromPoint = _bdMinimapConnectionEndpointPoint(c, 'from', renderContext);
      const toPoint = _bdMinimapConnectionEndpointPoint(c, 'to', renderContext);
      if (!fromPoint || !toPoint) return;
      const style = (typeof bdGetConnectionStyle === 'function') ? bdGetConnectionStyle(c) : null;
      ctx.strokeStyle = c.color || style?.color || accentColor || '#888';
      ctx.lineWidth = Math.max(0.5, Math.min(2, (c.width || style?.width || 1) * 0.35));
      ctx.globalAlpha = (c.hidden ? 0.18 : 1) * _bdNormalizeStyleOpacity(style?.colorOpacity, 1);
      if (c.hidden) ctx.setLineDash([3, 5]);
      else ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(fromPoint.x * scale + ox, fromPoint.y * scale + oy);
      ctx.lineTo(toPoint.x * scale + ox, toPoint.y * scale + oy);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    });
  }
}

// ミニマップはパネルにフィット（アスペクト比維持）。わずかな余白を残す。
function _bdMinimapScale(paneW, paneH, bounds) {
  const b = bounds || _bdMinimapBounds();
  if (!b || !(b.w > 0) || !(b.h > 0)) return 0.12;
  if (!(paneW > 0) || !(paneH > 0)) return 0.12;
  const margin = 0.92; // パネル端のクリッピングを避けるための余白係数
  return Math.min(paneW / b.w, paneH / b.h) * margin;
}
function _bdMinimapBounds() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const renderContext = _bdMinimapRenderContext();
  const includePoint = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  };
  bd.nodes.forEach(n => {
    if (n.contained || !_bdMinimapIsNodeVisible(n, renderContext)) return;
    const rect = _bdMinimapNodeRect(n);
    includePoint(rect.x, rect.y);
    includePoint(rect.x + rect.w, rect.y + rect.h);
  });
  bd.connections.forEach(conn => {
    if (!_bdMinimapIsConnectionVisible(conn, renderContext)) return;
    const fromPoint = _bdMinimapConnectionEndpointPoint(conn, 'from', renderContext);
    const toPoint = _bdMinimapConnectionEndpointPoint(conn, 'to', renderContext);
    if (fromPoint) includePoint(fromPoint.x, fromPoint.y);
    if (toPoint) includePoint(toPoint.x, toPoint.y);
  });
  if (!isFinite(x0)) return null;
  const pad = 50;
  return { x0: x0 - pad, y0: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}
