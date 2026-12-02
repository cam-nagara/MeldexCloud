/* gb-list-reorder.js: 縦に並んだ一覧（カード・行）を、左端のつまみのドラッグで並べ替える共通部品（2026-12-02）。
 *
 * 見た目は列管理（MeldexColumnManager）のつまみ・ドロップ位置の線と同じ共通トークン（gb-list-reorder.css）。
 * ドロップ位置の線は一覧の上に重ねて描き、行を押し下げない（状態で寸法を変えない: UI共通ルール §10）。
 * 保存は呼び出し側の onReorder が持つ。つまみにフォーカスして ↑↓（または Alt+↑↓）でも1つずつ動かせる。
 *
 *   MeldexListReorder.createHandle({ label })                 → つまみの要素
 *   MeldexListReorder.bind(list, { rowSelector, handleSelector, onReorder(from, to) }) → { destroy }
 *     from: 動かした行の位置、to: 動かした行を抜いた後の並びへ差し込む位置（0..件数-1）
 */
(function (global) {
  'use strict';

  const DRAG_THRESHOLD_PX = 4;

  function icon(name, size) {
    return typeof global.lucide === 'function' ? global.lucide(name, size) : '⋮⋮';
  }

  function createHandle(options = {}) {
    const handle = document.createElement('span');
    handle.className = 'meldex-list-reorder-handle';
    handle.dataset.uiComponent = 'list-reorder-handle';
    handle.innerHTML = icon('gripVertical', 14);
    handle.tabIndex = 0;
    handle.setAttribute('role', 'button');
    const label = String(options.label || '').trim();
    handle.setAttribute('aria-label', label ? `${label}を並べ替え（ドラッグ、または↑↓キー）` : '並べ替え（ドラッグ、または↑↓キー）');
    handle.title = 'ドラッグで並べ替え';
    if (options.e2eId) handle.dataset.e2eId = String(options.e2eId);
    return handle;
  }

  function bind(list, options = {}) {
    if (!list) return { destroy() {} };
    const rowSelector = options.rowSelector || ':scope > *';
    const handleSelector = options.handleSelector || '.meldex-list-reorder-handle';
    const rows = () => Array.from(list.querySelectorAll(rowSelector));
    let session = null;

    list.classList.add('meldex-list-reorder');

    const clearIndicator = () => {
      session?.line?.remove();
      if (session) session.line = null;
      rows().forEach(row => row.classList.remove('is-dragging'));
    };

    // 指の位置から「抜いた後の並びへ差し込む位置」を求める（各行の中央で前後を決める）
    const computeDrop = (clientY, fromIndex) => {
      const all = rows();
      const others = all.filter((_, index) => index !== fromIndex);
      let to = others.length;
      for (let index = 0; index < others.length; index += 1) {
        const rect = others[index].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) { to = index; break; }
      }
      return { to, others };
    };

    const showLine = (drop) => {
      if (!session.line) {
        session.line = document.createElement('div');
        session.line.className = 'meldex-list-reorder-drop-line';
        session.line.setAttribute('aria-hidden', 'true');
        list.appendChild(session.line);
      }
      const listRect = list.getBoundingClientRect();
      const before = drop.others[drop.to];
      const after = drop.others[drop.to - 1];
      let y;
      if (before && after) {
        y = (after.getBoundingClientRect().bottom + before.getBoundingClientRect().top) / 2;
      } else if (before) {
        y = before.getBoundingClientRect().top - 2;
      } else if (after) {
        y = after.getBoundingClientRect().bottom + 2;
      } else {
        y = listRect.top;
      }
      const z = typeof global._getZoom === 'function' ? (global._getZoom() || 1) : 1;
      session.line.style.top = ((y - listRect.top) / z + list.scrollTop) + 'px';
    };

    const finish = (event, commit) => {
      if (!session || (event && event.pointerId !== session.pointerId)) return;
      const current = session;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onCancel, true);
      document.removeEventListener('keydown', onEscape, true);
      if (current.started) global.MeldexDragAutoScroll?.endPointerSession?.();
      clearIndicator();
      session = null;
      if (!commit || !current.started || !current.drop) return;
      const { from } = current;
      const to = current.drop.to;
      if (to === from) return;
      options.onReorder?.(from, to);
    };
    const onMove = (event) => {
      if (!session || event.pointerId !== session.pointerId) return;
      if (!session.started) {
        if (Math.abs(event.clientY - session.startY) < DRAG_THRESHOLD_PX) return;
        session.started = true;
        global.MeldexDragAutoScroll?.beginPointerSession?.(event.clientX, event.clientY);
        session.row.classList.add('is-dragging');
      }
      event.preventDefault();
      global.MeldexDragAutoScroll?.updatePointer?.(event.clientX, event.clientY);
      session.drop = computeDrop(event.clientY, session.from);
      showLine(session.drop);
    };
    const onUp = (event) => finish(event, true);
    const onCancel = (event) => finish(event, false);

    const onPointerDown = (event) => {
      if (event.button !== 0) return;
      const handle = event.target.closest?.(handleSelector);
      if (!handle || !list.contains(handle)) return;
      const row = handle.closest(rowSelector.replace(/^:scope\s*>\s*/, '')) || null;
      const from = rows().indexOf(row);
      if (from < 0) return;
      event.preventDefault();
      if (session) finish(null, false);
      session = { pointerId: event.pointerId, startY: event.clientY, started: false, row, from, drop: null, line: null };
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', onCancel, true);
      // Escでドラッグを取り消す（監視はドラッグ中だけ。一覧ごとに文書へ常駐させない）
      document.addEventListener('keydown', onEscape, true);
    };
    const onKeyDown = (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const handle = event.target.closest?.(handleSelector);
      if (!handle || !list.contains(handle)) return;
      const row = handle.closest(rowSelector.replace(/^:scope\s*>\s*/, '')) || null;
      const all = rows();
      const from = all.indexOf(row);
      const to = from + (event.key === 'ArrowUp' ? -1 : 1);
      if (from < 0 || to < 0 || to >= all.length) return;
      event.preventDefault();
      event.stopPropagation();
      options.onReorder?.(from, to, { keyboard: true });
    };
    function onEscape(event) {
      if (event.key === 'Escape' && session) { event.preventDefault(); event.stopPropagation(); finish(null, false); }
    }

    list.addEventListener('pointerdown', onPointerDown);
    list.addEventListener('keydown', onKeyDown);
    return {
      destroy() {
        finish(null, false);
        list.removeEventListener('pointerdown', onPointerDown);
        list.removeEventListener('keydown', onKeyDown);
        list.classList.remove('meldex-list-reorder');
      },
    };
  }

  // 配列の並べ替え（onReorder の from / to をそのまま渡す）
  function move(array, from, to) {
    const next = array.slice();
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    return next;
  }

  global.MeldexListReorder = { createHandle, bind, move };
})(window);
