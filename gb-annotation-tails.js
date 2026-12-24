/**
 * Sticky annotation tails
 * 付箋から外部要素へ伸びる三角形しっぽの描画と追従を管理する。
 */
const AnnotationStickyTail = (() => {
  const tracked = new Set();
  let rafHandle = 0;
  let safetyTimer = null;

  function _cssEscape(value) {
    return MeldexEscape.cssIdent(value);
  }

  function _boardCanvasFor(el) {
    const world = el?.closest?.('[data-bd-role="world"],#bd-world');
    if (!world) return null;
    return world.closest?.('[data-bd-role="canvas"],#bd-canvas') || document.getElementById('bd-canvas');
  }

  function _elementTransformOrigin(el) {
    const style = getComputedStyle(el);
    const parts = String(style.transformOrigin || '0 0').split(/\s+/);
    return {
      x: Number.parseFloat(parts[0]) || 0,
      y: Number.parseFloat(parts[1]) || 0,
      matrix: style.transform && style.transform !== 'none' ? new DOMMatrix(style.transform) : new DOMMatrix(),
    };
  }

  function _elementLocalToBoardWorld(el, point) {
    const world = el?.closest?.('[data-bd-role="world"],#bd-world');
    if (!world) return null;
    let x = Number(point?.x) || 0;
    let y = Number(point?.y) || 0;
    let current = el;
    let depth = 0;
    while (current && current !== world && current.nodeType === 1 && depth < 64) {
      const transform = _elementTransformOrigin(current);
      const transformed = new DOMPoint(x - transform.x, y - transform.y).matrixTransform(transform.matrix);
      x = transformed.x + transform.x + (Number(current.offsetLeft) || 0);
      y = transformed.y + transform.y + (Number(current.offsetTop) || 0);
      current = current.offsetParent;
      depth += 1;
    }
    return { x, y };
  }

  function _boardWorldToElementLocal(el, point) {
    const world = el?.closest?.('[data-bd-role="world"],#bd-world');
    if (!world) return null;
    const chain = [];
    let current = el;
    let depth = 0;
    while (current && current !== world && current.nodeType === 1 && depth < 64) {
      chain.push(current);
      current = current.offsetParent;
      depth += 1;
    }
    let x = Number(point?.x) || 0;
    let y = Number(point?.y) || 0;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const item = chain[i];
      x -= Number(item.offsetLeft) || 0;
      y -= Number(item.offsetTop) || 0;
      const transform = _elementTransformOrigin(item);
      let inverse;
      try { inverse = transform.matrix.inverse(); } catch { inverse = new DOMMatrix(); }
      const transformed = new DOMPoint(x - transform.x, y - transform.y).matrixTransform(inverse);
      x = transformed.x + transform.x;
      y = transformed.y + transform.y;
    }
    return { x, y };
  }

  function _clientToBoardWorld(canvas, clientX, clientY) {
    if (typeof bdScreenToWorld === 'function') return bdScreenToWorld(clientX, clientY);
    const rect = canvas.getBoundingClientRect();
    const appZoom = typeof bdGetAppZoom === 'function' ? bdGetAppZoom() : 1;
    let x = (clientX - rect.left) / Math.max(0.1, appZoom);
    let y = (clientY - rect.top) / Math.max(0.1, appZoom);
    const cx = canvas.clientWidth / 2;
    const cy = canvas.clientHeight / 2;
    const rotation = typeof bd !== 'undefined' ? Number(bd.rotation) || 0 : 0;
    if (rotation) {
      const rad = -rotation * Math.PI / 180;
      const dx = x - cx;
      const dy = y - cy;
      x = dx * Math.cos(rad) - dy * Math.sin(rad) + cx;
      y = dx * Math.sin(rad) + dy * Math.cos(rad) + cy;
    }
    const zoom = typeof bd !== 'undefined' ? Math.max(0.1, Number(bd.zoom) || 1) : 1;
    const panX = typeof bd !== 'undefined' ? Number(bd.panX) || 0 : 0;
    const panY = typeof bd !== 'undefined' ? Number(bd.panY) || 0 : 0;
    return { x: (x - panX) / zoom, y: (y - panY) / zoom };
  }

  function _boardWorldToClient(canvas, point) {
    const zoom = typeof bd !== 'undefined' ? Math.max(0.1, Number(bd.zoom) || 1) : 1;
    const panX = typeof bd !== 'undefined' ? Number(bd.panX) || 0 : 0;
    const panY = typeof bd !== 'undefined' ? Number(bd.panY) || 0 : 0;
    let x = (Number(point?.x) || 0) * zoom + panX;
    let y = (Number(point?.y) || 0) * zoom + panY;
    const cx = canvas.clientWidth / 2;
    const cy = canvas.clientHeight / 2;
    const rotation = typeof bd !== 'undefined' ? Number(bd.rotation) || 0 : 0;
    if (rotation) {
      const rad = rotation * Math.PI / 180;
      const dx = x - cx;
      const dy = y - cy;
      x = dx * Math.cos(rad) - dy * Math.sin(rad) + cx;
      y = dx * Math.sin(rad) + dy * Math.cos(rad) + cy;
    }
    const rect = canvas.getBoundingClientRect();
    const appZoom = typeof bdGetAppZoom === 'function' ? bdGetAppZoom() : 1;
    return { x: rect.left + x * appZoom, y: rect.top + y * appZoom };
  }

  function _localPoint(note, clientX, clientY) {
    const canvas = _boardCanvasFor(note);
    if (canvas) {
      const world = _clientToBoardWorld(canvas, clientX, clientY);
      const local = _boardWorldToElementLocal(note, world);
      if (local) return local;
    }
    const rect = note.getBoundingClientRect();
    const sx = (note.offsetWidth || rect.width || 1) / Math.max(1, rect.width || note.offsetWidth || 1);
    const sy = (note.offsetHeight || rect.height || 1) / Math.max(1, rect.height || note.offsetHeight || 1);
    return { x: (clientX - rect.left) * sx, y: (clientY - rect.top) * sy };
  }

  function _sheetCellId(entryName, propName) {
    return JSON.stringify([String(entryName || ''), String(propName || '')]);
  }

  function _parseSheetCellId(id) {
    const raw = String(id || '');
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length >= 2) {
          return [String(parsed[0] || ''), String(parsed[1] || '')];
        }
      } catch {}
    }
    const sep = raw.lastIndexOf('::');
    if (sep < 0) return [raw, ''];
    return [raw.slice(0, sep), raw.slice(sep + 2)];
  }

  function _targetFromPoint(clientX, clientY, note) {
    const elements = document.elementsFromPoint(clientX, clientY)
      .filter(el => el && el !== note && !note.contains(el) && !el.closest?.('.ann-tail-handle,.ann-tail-shape,#ann-toolbar,._note-ctx-menu'));
    for (const el of elements) {
      const board = el.closest?.('.bd-node');
      if (board?.id) return _targetDescriptor('board_card', board.id.replace(/^bdn-/, ''), board, clientX, clientY);
      const snRow = el.closest?.('.sn2-row[data-row-id]');
      if (snRow?.dataset?.rowId) return _targetDescriptor('scriptnote_line', snRow.dataset.rowId, snRow, clientX, clientY);
      const noteLine = el.closest?.('span._nl-id[data-line-id]') || el.querySelector?.('span._nl-id[data-line-id]');
      if (noteLine?.dataset?.lineId) return _targetDescriptor('note_line', noteLine.dataset.lineId, noteLine.parentElement || noteLine, clientX, clientY);
      const sheetCell = el.closest?.('td[data-prop-name]');
      const sheetRow = sheetCell?.closest?.('tr[data-entity-name]');
      if (sheetCell && sheetRow) {
        return _targetDescriptor('sheet_cell', _sheetCellId(sheetRow.dataset.entityName, sheetCell.dataset.propName), sheetCell, clientX, clientY);
      }
      const calendarEvent = el.closest?.('[data-event-id],.cal-event[data-id]');
      const eventId = calendarEvent?.dataset?.eventId || calendarEvent?.dataset?.id || '';
      if (eventId) return _targetDescriptor('calendar_event', eventId, calendarEvent, clientX, clientY);
    }
    return null;
  }

  function _targetDescriptor(kind, id, el, clientX, clientY) {
    const canvas = kind === 'board_card' ? _boardCanvasFor(el) : null;
    if (canvas) {
      const worldPoint = _clientToBoardWorld(canvas, clientX, clientY);
      const localPoint = _boardWorldToElementLocal(el, worldPoint);
      const width = el.offsetWidth || 1;
      const height = el.offsetHeight || 1;
      const fx = Math.max(0, Math.min(1, (Number(localPoint?.x) || 0) / width));
      const fy = Math.max(0, Math.min(1, (Number(localPoint?.y) || 0) / height));
      return { kind, id, offsetX: width * fx, offsetY: height * fy, offsetXRatio: fx, offsetYRatio: fy };
    }
    const rect = el.getBoundingClientRect();
    const fx = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0.5;
    const fy = rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0.5;
    return {
      kind,
      id,
      offsetX: (el.offsetWidth || 0) * fx,
      offsetY: (el.offsetHeight || 0) * fy,
      offsetXRatio: fx,
      offsetYRatio: fy,
    };
  }

  function _findTarget(target) {
    if (!target?.kind || !target.id) return null;
    if (target.kind === 'board_card') return document.getElementById('bdn-' + target.id);
    if (target.kind === 'scriptnote_line') return document.querySelector(`.sn2-row[data-row-id="${_cssEscape(target.id)}"]`);
    if (target.kind === 'note_line') return document.querySelector(`span._nl-id[data-line-id="${_cssEscape(target.id)}"]`)?.parentElement || null;
    if (target.kind === 'sheet_cell') {
      const [entryId, propName] = _parseSheetCellId(target.id);
      return document.querySelector(`tr[data-entity-name="${_cssEscape(entryId)}"] td[data-prop-name="${_cssEscape(propName)}"]`);
    }
    if (target.kind === 'calendar_event') {
      return document.querySelector(`[data-event-id="${_cssEscape(target.id)}"],.cal-event[data-id="${_cssEscape(target.id)}"]`);
    }
    return null;
  }

  function _targetClientPoint(target) {
    const el = _findTarget(target);
    if (!el || !el.isConnected) return null;
    const { fx, fy } = _targetOffsetFraction(target, el);
    const canvas = target.kind === 'board_card' ? _boardCanvasFor(el) : null;
    if (canvas) {
      const worldPoint = _elementLocalToBoardWorld(el, {
        x: (el.offsetWidth || 0) * fx,
        y: (el.offsetHeight || 0) * fy,
      });
      if (worldPoint) return _boardWorldToClient(canvas, worldPoint);
    }
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left + rect.width * fx,
      y: rect.top + rect.height * fy,
    };
  }

  function _tailFromLegacy(note, data) {
    if (data.tail) return data.tail;
    if (data.tailX === undefined || data.tailY === undefined) return null;
    return {
      startX: (note.offsetWidth || data.width || 180) / 2,
      startY: (note.offsetHeight || data.height || 100) / 2,
      endX: Number(data.tailX) + 5,
      endY: Number(data.tailY) + 5,
      target: null,
    };
  }

  function _ensureDom(note) {
    let svg = note.querySelector(':scope > .ann-tail-shape');
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.classList.add('ann-tail-shape');
      const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      svg.appendChild(polygon);
      note.insertBefore(svg, note.firstChild);
    }
    ['start', 'end'].forEach(which => {
      if (note.querySelector(`:scope > .ann-tail-handle[data-tail-handle="${which}"]`)) return;
      const handle = document.createElement('span');
      handle.className = 'ann-tail-handle';
      handle.dataset.tailHandle = which;
      note.appendChild(handle);
    });
  }

  function _updateDom(note, preview) {
    const ctx = note._annTailCtx;
    const tail = preview || ctx?.data?.tail || null;
    if (!tail) {
      note.querySelectorAll(':scope > .ann-tail-shape,:scope > .ann-tail-handle').forEach(el => el.remove());
      return;
    }
    _ensureDom(note);
    const color = ctx.getColor?.() || note.style.background || '#c48080';
    const sx = Number(tail.startX) || 0;
    const sy = Number(tail.startY) || 0;
    const ex = Number(tail.endX) || 0;
    const ey = Number(tail.endY) || 0;
    const dx = ex - sx;
    const dy = ey - sy;
    const len = Math.max(1, Math.hypot(dx, dy));
    const half = 8;
    const nx = -dy / len;
    const ny = dx / len;
    const points = [
      [sx + nx * half, sy + ny * half],
      [sx - nx * half, sy - ny * half],
      [ex, ey],
    ].map(p => p.map(v => Number(v).toFixed(2)).join(',')).join(' ');
    const polygon = note.querySelector(':scope > .ann-tail-shape polygon');
    for (const [key, value] of Object.entries({ points, fill: color, stroke: color, 'stroke-width': '1' })) {
      if (polygon.getAttribute(key) !== String(value)) polygon.setAttribute(key, value);
    }
    for (const [which, x, y] of [['start', sx, sy], ['end', ex, ey]]) {
      const handle = note.querySelector(`:scope > .ann-tail-handle[data-tail-handle="${which}"]`);
      const left = Number((x - 5).toFixed(2)) + 'px', top = Number((y - 5).toFixed(2)) + 'px';
      if (handle.style.left !== left) handle.style.left = left;
      if (handle.style.top !== top) handle.style.top = top;
    }
  }

  function _setTail(note, tail, persist) {
    const ctx = note._annTailCtx;
    if (!ctx) return;
    const prevTarget = ctx.data.tail?.target || null;
    const nextTarget = tail?.target || null;
    const targetChanged = JSON.stringify(prevTarget || null) !== JSON.stringify(nextTarget || null);
    ctx.data.tail = tail;
    // legacyFallback が false の起点 (ボードのカード等) では、data.tailX/tailY を
    // 旧形式のしっぽ跡地として一切扱わない。ここで無条件に delete すると、
    // 同じフィールド名を使う別概念「バルーン」(n.balloon + n.tailX/n.tailY) を
    // 持つカードで、しっぽを1回作る/消すだけでバルーンのデータが消えてしまう
    // (install 時点では legacyFallback:false で誤変換を防いでいても、
    //  最初の操作でここに来ると同じ事故が起きるため、ここでも同じ条件が必要)。
    if (ctx.legacyFallback) {
      delete ctx.data.tailX;
      delete ctx.data.tailY;
    }
    ctx.lastTargetClient = null;
    ctx.lastNoteClient = null;
    if (targetChanged) ctx.lastTargetLayout = null;
    _updateDom(note);
    persist?.();
  }

  function _removeTail(note, persist) {
    const ctx = note._annTailCtx;
    if (!ctx) return;
    delete ctx.data.tail;
    // 上の _setTail と同じ理由: legacyFallback が false の起点ではバルーンの
    // tailX/tailY に触れない。
    if (ctx.legacyFallback) {
      delete ctx.data.tailX;
      delete ctx.data.tailY;
    }
    ctx.lastTargetClient = null;
    ctx.lastNoteClient = null;
    ctx.lastTargetLayout = null;
    _updateDom(note);
    persist?.();
  }

  function _isAnnotationToolbarActive() {
    const toolbar = document.getElementById('ann-toolbar');
    return !!toolbar && toolbar.classList.contains('visible');
  }

  function _tailDragRestore(note) {
    const ctx = note._annTailCtx;
    const saved = {};
    for (const key of ['tail', 'tailX', 'tailY']) {
      if (Object.prototype.hasOwnProperty.call(ctx.data, key)) {
        const value = ctx.data[key];
        saved[key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      }
    }
    return () => {
      if (note._annTailCtx !== ctx) return;
      for (const key of ['tail', 'tailX', 'tailY']) {
        if (Object.prototype.hasOwnProperty.call(saved, key)) ctx.data[key] = saved[key];
        else delete ctx.data[key];
      }
      ctx.lastTargetClient = null;
      ctx.lastNoteClient = null;
      ctx.lastTargetLayout = null;
      _updateDom(note);
    };
  }

  // ボードの描画は同じモデルのままカード要素を交換する。仮の形は保存・履歴用の
  // モデルに書かず、元の表示領域・読込世代・カード・しっぽが同じ間だけ引き継ぐ。
  let boardDrag = null;
  function _boardDragOrigin(note) {
    if (boardDrag || typeof bd === 'undefined' || typeof bdGetBoardElement !== 'function') return null;
    const layerSelector = '[data-bd-role="nodes"],#bd-nodes';
    const layer = note.closest(layerSelector);
    const pane = layer?.closest('.gb-pane');
    const data = note._annTailCtx.data;
    const { id, tail, x, y, parent } = data;
    const { path, _openSeq, nodes } = bd;
    const index = nodes.indexOf(data);
    if (!layer || !id || index < 0) return null;
    const signature = JSON.stringify(tail);
    let card = note;
    function resolve() {
      if (!layer.isConnected || layer.closest('.gb-pane') !== pane || bdGetBoardElement('nodes') !== layer
          || bd.path !== path || bd._openSeq !== _openSeq || bd.nodes !== nodes || nodes[index] !== data
          || data.id !== id || data.x !== x || data.y !== y || data.parent !== parent
          || data.tail !== tail || JSON.stringify(data.tail) !== signature) return null;
      let candidate = card;
      if (!card.isConnected) {
        const matches = layer.querySelectorAll('#' + CSS.escape('bdn-' + id));
        if (matches.length !== 1) return null;
        candidate = matches[0];
      }
      if (candidate.closest(layerSelector) !== layer || candidate.closest('.gb-pane') !== pane
          || !candidate.classList.contains('bd-node') || candidate.id !== 'bdn-' + id
          || candidate.dataset.cardId !== String(id) || candidate._annTailCtx?.data !== data) return null;
      card = candidate;
      return card;
    }
    if (!resolve()) return null;
    return {
      data, resolve,
      restore() {
        if (card.isConnected && card._annTailCtx?.data === data) _updateDom(card);
      },
      refresh() {
        if (card.isConnected) return;
        if (resolve()) _updateDom(card, this.preview);
        else this.cancel();
      },
    };
  }

  // 中断後に遅れて届く pointerup が保存を確定しないよう、すべての入力を一緒に解除する。
  function _bindTailDrag(note, startEvent, move, finish, restore, board) {
    const current = () => board ? board.resolve() : (note.isConnected ? note : null);
    const matches = ev => startEvent.pointerId == null || ev.pointerId == null || ev.pointerId === startEvent.pointerId;
    const cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel, !!board);
      window.removeEventListener('blur', cancel);
      if (board) {
        boardDrag = null;
        document.removeEventListener('lostpointercapture', onCancel, true);
        document.removeEventListener('pointerdown', onCancel, true);
        document.removeEventListener('drop', cancel, true);
        document.removeEventListener('dragend', cancel, true);
      }
    };
    const cancel = () => { cleanup(); restore(); };
    const onMove = ev => {
      if (!matches(ev)) return;
      const live = current();
      if (!live || (board && ev.buttons === 0)) { cancel(); return; }
      move(ev, live);
    };
    const onUp = ev => {
      if (!matches(ev)) return;
      cleanup();
      const live = current();
      if (!live) { restore(); return; }
      finish(ev, live);
    };
    const onCancel = ev => { if (matches(ev)) cancel(); };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel, !!board);
    window.addEventListener('blur', cancel);
    if (board) {
      board.cancel = cancel;
      boardDrag = board;
      document.addEventListener('lostpointercapture', onCancel, true);
      document.addEventListener('pointerdown', onCancel, true);
      document.addEventListener('drop', cancel, true);
      document.addEventListener('dragend', cancel, true);
    }
  }

  // 起点がアノテートの付箋以外（例: ボードのカード）の場合、端点ハンドルをドラッグしてよい条件が
  // 「アノテートツールバーが開いている」では意味を持たない。install() の canDragHandles オプションで
  // 差し替え可能にし、未指定時はアノテートの現行挙動 (_isAnnotationToolbarActive) をそのまま使う。
  function _installDrag(note, persist, options = {}) {
    const canDragHandles = typeof options.canDragHandles === 'function' ? options.canDragHandles : _isAnnotationToolbarActive;
    const dragExcludeSelector = options.dragExcludeSelector || 'button,.ann-note-resize-handle,.gb-fmt-popup';
    const onDragStart = typeof options.onDragStart === 'function' ? options.onDragStart : null;
    const onDragCommit = typeof options.onDragCommit === 'function' ? options.onDragCommit : null;
    note.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest?.('.ann-tail-handle');
      if (handle && e.button === 0) {
        if (!canDragHandles()) return;
      } else {
        // Alt 単独はボードのライン作成へそのまま渡す。
        if (!e.altKey || !e.shiftKey || e.button !== 0 || e.target.closest?.(dragExcludeSelector)) return;
      }
      e.preventDefault();
      e.stopPropagation();
      const isBoard = options.followTarget === false && options.legacyFallback === false && note.classList.contains('bd-node');
      const board = isBoard ? _boardDragOrigin(note) : null;
      if (isBoard && !board) return;
      if (handle) {
        onDragStart?.({ kind: 'handle', which: handle.dataset.tailHandle });
        _dragHandle(note, handle.dataset.tailHandle, e, persist, onDragCommit, board);
        return;
      }
      onDragStart?.({ kind: 'create' });
      const restore = board?.restore || _tailDragRestore(note);
      const start = _localPoint(note, e.clientX, e.clientY);
      const draft = { startX: start.x, startY: start.y, endX: start.x, endY: start.y, target: null };
      if (board) {
        board.preview = draft;
        _updateDom(note, draft);
      } else _setTail(note, draft, null);
      const onMove = (ev, live) => {
        const pt = _localPoint(live, ev.clientX, ev.clientY);
        Object.assign(draft, { endX: pt.x, endY: pt.y });
        _updateDom(live, board?.preview);
      };
      const onUp = (ev, note) => {
        const noteRect = note.getBoundingClientRect();
        const outside = ev.clientX < noteRect.left || ev.clientX > noteRect.right || ev.clientY < noteRect.top || ev.clientY > noteRect.bottom;
        if (!outside) {
          restore();
          return;
        }
        draft.target = _targetFromPoint(ev.clientX, ev.clientY, note);
        if (onDragCommit) { restore(); onDragCommit({ kind: 'create' }); }
        _setTail(note, draft, persist);
      };
      _bindTailDrag(note, e, onMove, onUp, restore, board);
    });
  }

  function _dragHandle(note, which, startEvent, persist, onDragCommit, board) {
    const original = note._annTailCtx?.data?.tail;
    if (!original) return;
    const tail = board ? { ...original } : original;
    if (board) board.preview = tail;
    const restore = board?.restore || _tailDragRestore(note);
    const onMove = (ev, live) => {
      const pt = _localPoint(live, ev.clientX, ev.clientY);
      if (which === 'start') {
        tail.startX = pt.x;
        tail.startY = pt.y;
      } else {
        tail.endX = pt.x;
        tail.endY = pt.y;
        tail.target = null;
      }
      _updateDom(live, board?.preview);
    };
    const onUp = (ev, note) => {
      if (which === 'end') tail.target = _targetFromPoint(ev.clientX, ev.clientY, note);
      if (onDragCommit) { restore(); onDragCommit({ kind: 'handle', which }); }
      _setTail(note, tail, persist);
    };
    _bindTailDrag(note, startEvent, onMove, onUp, restore, board);
  }

  function _finiteNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function _elementLayoutPos(el) {
    if (!el) return null;
    let x = 0;
    let y = 0;
    let current = el;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 64) {
      x += _finiteNumber(current.offsetLeft, 0);
      y += _finiteNumber(current.offsetTop, 0);
      current = current.offsetParent;
      depth += 1;
    }
    return { x, y };
  }

  function _targetOffsetFraction(target, targetEl) {
    const w = targetEl.offsetWidth || 1;
    const h = targetEl.offsetHeight || 1;
    const fx = (target.offsetXRatio != null && !Number.isNaN(Number(target.offsetXRatio)))
      ? Math.max(0, Math.min(1, Number(target.offsetXRatio)))
      : Math.max(0, Math.min(1, _finiteNumber(target.offsetX, w / 2) / w));
    const fy = (target.offsetYRatio != null && !Number.isNaN(Number(target.offsetYRatio)))
      ? Math.max(0, Math.min(1, Number(target.offsetYRatio)))
      : Math.max(0, Math.min(1, _finiteNumber(target.offsetY, h / 2) / h));
    return { fx, fy };
  }

  function _targetLayoutPoint(target, targetEl) {
    const pos = _elementLayoutPos(targetEl);
    if (!pos) return null;
    const { fx, fy } = _targetOffsetFraction(target, targetEl);
    return {
      x: pos.x + (targetEl.offsetWidth || 0) * fx,
      y: pos.y + (targetEl.offsetHeight || 0) * fy,
    };
  }

  function _refreshTargets() {
    boardDrag?.refresh();
    tracked.forEach(note => {
      if (!note.isConnected) { tracked.delete(note); return; }
      const ctx = note._annTailCtx;
      const tail = ctx?.data?.tail;
      if (!tail?.target || boardDrag?.data === ctx.data) return;
      const targetEl = _findTarget(tail.target);
      if (!targetEl || !targetEl.isConnected) {
        // ターゲット要素が一時的に DOM に存在しない (ボード再レンダ直後等) 場合があるため、
        // 自動削除はせず、この tick ではスキップして次の tick で再試行する。
        // 以前は _removeTail を呼んでいたが、その結果 persist が走り
        // バックエンドの data.tail を消してしまっていた (保存直後に別セッションで開くと
        // しっぽが消える不具合の原因)。
        return;
      }
      // offsetParent 由来のレイアウト座標は CSS transform、表示倍率、スクロール表示位置の
      // 影響を受けないため、「対象そのものが実際に移動した」場合だけを検出できる。
      const targetLayout = _targetLayoutPoint(tail.target, targetEl);
      const clientPt = _targetClientPoint(tail.target);
      if (targetLayout && ctx.lastTargetLayout) {
        const layoutDx = targetLayout.x - ctx.lastTargetLayout.x;
        const layoutDy = targetLayout.y - ctx.lastTargetLayout.y;
        // followTarget が false の起点 (ボードのカード等) は、追従先が動いても
        // 自分自身の位置・保存データは一切変更しない。カードが勝手に動くと
        // データ破壊になるため (しっぽの終点だけを下の client 座標経由で再計算する)。
        if (ctx.followTarget && (Math.abs(layoutDx) > 0.5 || Math.abs(layoutDy) > 0.5)) {
          // note.style.left/top および data.x/y は表示座標ではなくコンテンツ座標で管理する。
          // ここで client 座標を使うとパン、ズーム、スクロールだけで保存位置が汚れる。
          note.style.left = (note.offsetLeft + layoutDx) + 'px';
          note.style.top = (note.offsetTop + layoutDy) + 'px';
          ctx.data.x = (Number(ctx.data.x) || 0) + layoutDx;
          ctx.data.y = (Number(ctx.data.y) || 0) + layoutDy;
          note.dataset.baseX = String(ctx.data.x);
          note.dataset.baseY = String(ctx.data.y);
          clearTimeout(ctx.followSaveTimer);
          ctx.followSaveTimer = window.setTimeout(() => ctx.persist?.(), 300);
        }
      }
      if (targetLayout) ctx.lastTargetLayout = targetLayout;
      if (clientPt) {
        ctx.lastTargetClient = clientPt;
        const clientLocal = _localPoint(note, clientPt.x, clientPt.y);
        tail.endX = clientLocal.x;
        tail.endY = clientLocal.y;
      }
      _updateDom(note);
    });
  }

  function _tick() {
    rafHandle = 0;
    if (!tracked.size) {
      if (safetyTimer) { window.clearInterval(safetyTimer); safetyTimer = null; }
      return;
    }
    _refreshTargets();
    rafHandle = window.requestAnimationFrame(_tick);
  }

  function _ensureTimer() {
    // rAF ループで 60fps に追従させる (setInterval 700ms だと付箋ドラッグ中に
    // 終点がズレて元に戻るような遅延が見え、ターゲットカードを動かした時も
    // 一拍遅れて付箋が追従する体感になっていた)。
    if (!rafHandle && tracked.size) {
      rafHandle = window.requestAnimationFrame(_tick);
    }
    // 安全網: rAF が止まっている (タブ非可視等) 間も、再可視化時に
    // レイアウト変化を拾えるよう低頻度のインターバルで補完する。
    if (!safetyTimer && tracked.size) safetyTimer = window.setInterval(_refreshTargets, 1500);
  }

  function install(note, options) {
    if (!note || note._annTailInstalled) return;
    note._annTailInstalled = true;
    // legacyFallback: data.tailX/data.tailY だけがある場合に旧形式のしっぽとみなして
    // data.tail へ変換するか。アノテートの付箋は既定 true (現行どおり)。ボードのカードは
    // false を渡す。ボードには tailX/tailY を使う別概念「バルーン」が既にあり、
    // 変換すると誤ってしっぽ扱いになり保存時にバルーンのデータが消える。
    // install() 時点だけの判定にせず ctx へ保持する: _setTail/_removeTail も
    // 無条件に data.tailX/tailY を delete していたため、install 直後は無事でも
    // 最初にしっぽを作る/消す操作をした瞬間にバルーンのデータが消える事故があった
    // (2026-08-19 レビューで指摘・修正)。
    const legacyFallback = options.legacyFallback !== false;
    note._annTailCtx = {
      data: options.data,
      persist: options.persist,
      getColor: options.getColor,
      // followTarget: 追従先が移動したとき起点要素自身も一緒に動かすか。
      // アノテートの付箋は既定 true (現行どおり)。ボードのカードは false を渡し、
      // カードが追従先の移動につられて勝手に動くのを防ぐ。
      followTarget: options.followTarget !== false,
      legacyFallback,
    };
    if (legacyFallback) {
      const tail = _tailFromLegacy(note, options.data);
      if (tail) options.data.tail = tail;
    }
    tracked.add(note);
    _ensureTimer();
    _installDrag(note, options.persist, options);
    _updateDom(note);
  }

  function setTail(note, tail, persist) {
    if (!note?._annTailCtx) return;
    _setTail(note, tail, persist || note._annTailCtx.persist);
  }

  function removeTail(note, persist) {
    _removeTail(note, persist || note?._annTailCtx?.persist);
  }

  return { install, setTail, removeTail, refresh: _refreshTargets };
})();
