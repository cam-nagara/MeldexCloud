/* 大規模シートの仮想スクロール — gb-db-table.js から分離 */

// 200行弱でも全行を描画すると、パネル境界ドラッグ中の描画がフレームに収まらない。
const DB_VIRTUAL_ROW_TASK_THRESHOLD = 180;
const DB_VIRTUAL_CELL_TASK_THRESHOLD = 80000;
const DB_VIRTUAL_ROW_OVERSCAN = 24;
// 前後の余分の高さ（標準の行高38px×24行相当）と、行が高くても最低限確保する行数。
const DB_VIRTUAL_OVERSCAN_PX = DB_VIRTUAL_ROW_OVERSCAN * 38;
const DB_VIRTUAL_MIN_OVERSCAN_ROWS = 3;
const DB_VIRTUAL_MAX_RENDERED_TASKS = 220;
const DB_VIRTUAL_BACKLINK_DEBOUNCE_MS = 180;

function _dbSetRenderRowLimit(ctx, totalRows, requestedLimit) {
  if (ctx) ctx._dbRenderRowLimit = 0;
  return 0;
}

function _dbEffectiveRenderRowLimit(ctx, entityNames, visibleProps) {
  if (ctx) ctx._dbRenderRowLimit = 0;
  return 0;
}

function _dbDisposeVirtualRows(ctx) {
  const v = ctx?._dbVirtualRows;
  if (!v) return;
  v.disposed = true;
  if (v.scroller && v.onScroll) v.scroller.removeEventListener('scroll', v.onScroll);
  if (v.onResize) window.removeEventListener('resize', v.onResize);
  if (v.resizeObserver) v.resizeObserver.disconnect();
  if (v.rowResizeObserver) v.rowResizeObserver.disconnect();
  if (v.raf) cancelAnimationFrame(v.raf);
  if (ctx?._dbVirtualBacklinkTimer) {
    clearTimeout(ctx._dbVirtualBacklinkTimer);
    ctx._dbVirtualBacklinkTimer = null;
  }
  if (v.table && v.table._dbVirtualRows === v) {
    v.table.style.overflowAnchor = v.previousOverflowAnchor;
    v.table._dbVirtualRows = null;
  }
  if (ctx) ctx._dbVirtualRows = null;
}

function _dbShouldUseVirtualRows(ctx, rowTasks, options = {}) {
  if (!ctx || !Array.isArray(rowTasks)) return false;
  if (options.disabled === true || ctx._dbDisableVirtualRows === true) return false;
  const projectedCells = rowTasks.length * Math.max(1, (options.visibleProps?.length || 0) + 1);
  return rowTasks.length >= DB_VIRTUAL_ROW_TASK_THRESHOLD
    || projectedCells >= DB_VIRTUAL_CELL_TASK_THRESHOLD;
}

function _dbVirtualEstimateRowHeight(options = {}) {
  const visibleProps = Array.isArray(options.visibleProps) ? options.visibleProps : [];
  const propTypes = options.propTypes || {};
  let rowHeight = options.thumbSize === 'large' ? 104 : 38;
  visibleProps.forEach(propName => {
    const ptc = propTypes[propName];
    if (ptc?.type !== 'image') return;
    const cellSize = typeof _imagePropCellSize === 'function'
      ? _imagePropCellSize(ptc)
      : _dbClampInt(ptc?.options?.cell_height ?? ptc?.options?.cell_thumbnail_size, 32, 320, 96);
    rowHeight = Math.max(rowHeight, cellSize + 14);
  });
  return Math.max(30, Math.min(360, Math.round(rowHeight)));
}

function _dbVirtualScrollContainer(ctx, tbody) {
  const table = tbody?.closest?.('table');
  return table?.closest?.('#pivot-view,.pivot-view')
    || (typeof _paneEl === 'function' ? (_paneEl(ctx, '.pivot-view') || _paneEl(ctx, '#pivot-view')) : null)
    || (typeof findScrollableParent === 'function' ? findScrollableParent(table) : null);
}

function _dbCreateVirtualSpacerRow(className, colSpan) {
  const tr = document.createElement('tr');
  tr.className = className;
  tr.setAttribute('aria-hidden', 'true');
  tr.setAttribute('role', 'presentation');
  const td = document.createElement('td');
  td.colSpan = colSpan;
  td.style.cssText = 'height:0;padding:0;border:0;line-height:0;';
  tr.appendChild(td);
  return tr;
}

function _dbSetVirtualSpacerHeight(row, height) {
  const px = Math.max(0, Math.round(height || 0));
  const td = row?.firstElementChild;
  if (td) td.style.height = px + 'px';
}

function _dbRenderVirtualTask(task, config) {
  if (task.kind === 'group') {
    return renderGroupHeaderRow(task.groupKey, task.names, config.visibleProps, config.groupByProp, config.ctx);
  }
  return renderEntityRow(task.entityName, config.ctx, config.entityRowOpts);
}

function _dbScheduleVirtualBacklinkSummary(ctx, renderToken) {
  if (typeof _appendBacklinkSummaryColumns !== 'function' || !ctx) return;
  clearTimeout(ctx._dbVirtualBacklinkTimer);
  ctx._dbVirtualBacklinkTimer = setTimeout(() => {
    if (renderToken && ctx._renderToken !== renderToken) return;
    _appendBacklinkSummaryColumns(ctx);
  }, DB_VIRTUAL_BACKLINK_DEBOUNCE_MS);
}

function _dbVirtualAfterVisibleRows(ctx, renderToken) {
  if (renderToken && ctx?._renderToken !== renderToken) return;
  if (typeof _refreshSheetBadges === 'function') _refreshSheetBadges(ctx);
  _dbScheduleVirtualBacklinkSummary(ctx, renderToken);
}

function _dbVirtualStateForTable(table) {
  return table?._dbVirtualRows || null;
}

function _dbApplyVirtualPendingCell(vState) {
  const pending = vState?.pendingCell;
  if (!pending?.entityName || pending.colIdx == null) return;
  const cssName = MeldexEscape.cssIdent(pending.entityName);
  const row = vState.table?.querySelector?.(`tbody tr[data-entity-name="${cssName}"]`);
  const cell = row?.children?.[pending.colIdx] || null;
  if (!cell || cell.classList.contains('col-add-prop-cell')) return;
  vState.pendingCell = null;
  if (typeof setActiveCell === 'function') {
    setTimeout(() => {
      if (cell.isConnected) setActiveCell(cell, { preserveRange: true });
    }, 0);
  }
}

function _dbRequestVirtualCellReveal(table, rowIdx, colIdx) {
  const v = _dbVirtualStateForTable(table);
  if (!v) return false;
  const entityName = v.entityNames?.[rowIdx];
  if (!entityName) return false;
  v.pendingCell = { entityName, colIdx };
  return _dbRevealVirtualEntityRow(v.ctx, entityName);
}

function _dbRunVirtualRowRenderer(ctx, config) {
  const tbody = config?.tbody;
  const rowTasks = config?.rowTasks;
  const scroller = _dbVirtualScrollContainer(ctx, tbody);
  if (!ctx || !tbody || !Array.isArray(rowTasks) || !scroller) return false;
  // Cells and groups must retain this sheet's owner, including isolated tabs.
  // Falling back to the globally active/legacy sheet loses image cell context.
  config = { ...config, ctx };
  const table = tbody.closest('table');
  // Spacer updates preserve the logical anchor below. Browser scroll anchoring
  // would apply a second correction and move the visible rows out of view.
  const previousOverflowAnchor = table?.style.overflowAnchor || '';
  if (table) table.style.overflowAnchor = 'none';

  const colSpan = (config.visibleProps?.length || 0) + 3;
  const topSpacer = _dbCreateVirtualSpacerRow('db-virtual-spacer-row db-virtual-spacer-top', colSpan);
  const bottomSpacer = _dbCreateVirtualSpacerRow('db-virtual-spacer-row db-virtual-spacer-bottom', colSpan);
  const anchor = config.renderMoreRow || config.newEntryRow || null;
  tbody.insertBefore(topSpacer, anchor);
  tbody.insertBefore(bottomSpacer, anchor);

  const largeGrid = rowTasks.length * ((config.visibleProps?.length || 0) + 1) >= DB_VIRTUAL_CELL_TASK_THRESHOLD;
  // 画像列ではセル数が少なくても画像の生成と段の測定が重い。初回の
  // 表示窓は大表と同じく実際の表示行と両端の余裕から始める。
  const imageGrid = config.visibleProps?.some(name => config.propTypes?.[name]?.type === 'image');
  const initialHeight = _dbVirtualEstimateRowHeight(config);
  let rowHeight = initialHeight;
  // Store measured height deltas in a Fenwick tree: prefix offsets and updates
  // stay logarithmic even when a sheet has many rows and wrapped image cells.
  const measuredHeights = new Map();
  let heightDeltas = new Float64Array(rowTasks.length + 1);
  const offsetFor = index => {
    let offset = index * rowHeight;
    for (let i = index; i > 0; i -= i & -i) offset += heightDeltas[i];
    return offset;
  };
  const indexAtOffset = offset => {
    let low = 0, high = Math.max(0, rowTasks.length - 1);
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (offsetFor(mid + 1) <= offset) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const measureRow = (index, row) => {
    const height = row?.offsetHeight;
    if (!height || height === (measuredHeights.get(index) || rowHeight)) return false;
    const delta = height - (measuredHeights.get(index) || rowHeight);
    measuredHeights.set(index, height);
    for (let i = index + 1; i < heightDeltas.length; i += i & -i) heightDeltas[i] += delta;
    return true;
  };
  const renderToken = config.renderToken;
  const vState = {
    rowTasks,
    rowHeight,
    offsetFor,
    heightFor: index => measuredHeights.get(index) || rowHeight,
    previousOverflowAnchor,
    scroller,
    topSpacer,
    bottomSpacer,
    table,
    ctx,
    entityNames: rowTasks.filter(task => task.kind === 'entity').map(task => task.entityName),
    config,
    carryRows: null,
    renderedRows: [],
    start: -1,
    end: -1,
    raf: 0,
    onScroll: null,
    onResize: null,
    resizeObserver: null,
    rowResizeObserver: null,
    rowIndexes: new Map(),
    forceNextRender: false,
    measureNextRender: false,
    renderNow: null,
    renderToken,
  };
  ctx._dbVirtualRows = vState;
  if (table) table._dbVirtualRows = vState;

  const renderVisibleRows = (force = false, remeasure = false, append = false) => {
    if (vState.disposed) return;
    if (renderToken && ctx._renderToken !== renderToken) return;
    if (ctx.destroyed || bottomSpacer.parentNode !== tbody) return;
    const viewportHeight = Math.max(240, scroller.clientHeight || window.innerHeight || 600);
    const scrollTop = scroller.scrollTop || 0;
    // 末尾までスクロールした直後は、未測定の行が折り返して高くなっても
    // 最後の行を表示し続ける。途中を読んでいるときは先頭行を基準にする。
    const atBottom = scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scrollTop <= 1;
    const anchorIndex = indexAtOffset(scrollTop);
    const anchorOffset = scrollTop - offsetFor(anchorIndex);
    // 前後の余分の行数は、表示中の行の平均の高さから約900px分にする（3〜24行）。
    // 画像が縦に並ぶ行（1行300px以上）で常に24行ずつ確保すると、表示に必要な数の数倍を描き、
    // パネル幅を変えるたびの測り直しが重くなる。標準の高さの行（38px）では従来どおり24行。
    let measuredSum = 0;
    let measuredCount = 0;
    // 行の差し込み・取り外しの直後は、残した行を新しい位置（carryRows）で持っている。
    const carryRows = vState.carryRows;
    vState.carryRows = null;
    // 基準と同じ高さの行は差分木に記録されない。実測で基準を決めた表では、
    // 追加した短い行だけが平均に残り、削除のたびに表示窓が広がるのを防ぐ。
    const countHeight = index => {
      const height = measuredHeights.get(index) || (rowHeight !== initialHeight ? rowHeight : 0);
      if (height) { measuredSum += height; measuredCount += 1; }
    };
    carryRows?.forEach((row, index) => countHeight(index));
    vState.renderedRows.forEach((row, offset) => countHeight(vState.start + offset));
    const averageHeight = measuredCount ? measuredSum / measuredCount : rowHeight;
    // 画面外まで一度に移ったときは、遠くの行の作成・実測を避ける。
    const jumped = vState.start >= 0 && (anchorIndex >= vState.end || anchorIndex < vState.start);
    // 遠くへ移った直後の窓を複数の描画に分けた、その続き（下の jumpSlice を参照）。
    const continued = vState.jumpSlice === true;
    vState.jumpSlice = false;
    // 最初の数行を出した直後の、残りの行を埋める描画（とその続き）。
    const filling = vState.fillSlice === true;
    vState.fillSlice = false;
    // ResizeObserver の追測だけで移動直後の窓を再び広げない。
    // 行を外した直後の scrollTop は、ブラウザが残りの高さに合わせて補正する。
    // その1行分の移動で大きな表の余白を一斉に作り直さない。
    const keptAnchor = largeGrid && carryRows?.has(anchorIndex);
    // 末尾への追従で表示位置が下がっても、最後まで描画済みなら同じ窓で足りる。
    // 追加した短い行の実測後に、入力中の行より上へ余白の行を挿し直さない。
    const keepTail = largeGrid && vState.narrow && vState.end === rowTasks.length
      && !jumped;
    // 矢印で表示位置が1行進むたびに、画面外の余白を一気に作り直さない。
    // 表示に必要な範囲は引き続き毎回、実測した行高とスクロール位置から求める。
    const singleStep = largeGrid && Math.abs(anchorIndex - vState.anchorIndex) === 1;
    const narrow = jumped || ((largeGrid || imageGrid) && vState.start < 0 && !carryRows)
      || (vState.narrow && (anchorIndex === vState.anchorIndex || singleStep || keptAnchor || keepTail));
    vState.narrow = narrow;
    vState.anchorIndex = anchorIndex;
    // 先頭で実測した均一な大表では、遠くへ移動した直後は上下の部分行だけ余分に描く。
    const margin = largeGrid && rowHeight !== initialHeight ? 1 : DB_VIRTUAL_MIN_OVERSCAN_ROWS;
    const normalMargin = Math.max(DB_VIRTUAL_MIN_OVERSCAN_ROWS,
      Math.min(DB_VIRTUAL_ROW_OVERSCAN, Math.ceil(DB_VIRTUAL_OVERSCAN_PX / Math.max(1, averageHeight))));
    const overscan = narrow ? margin : normalMargin;
    // 手前に残っている行は通常の余白の範囲で保持する。戻ってすぐ編集でき、
    // 先頭に戻る時も、まだ作っていない行まで余分に作らずに済む。
    const previousFirst = carryRows?.keys().next().value ?? vState.start;
    const retain = largeGrid && narrow && !jumped && previousFirst >= 0;
    const first = append ? rowTasks.length - 1
      : keepTail ? vState.start : retain
      ? Math.max(0, anchorIndex - normalMargin, Math.min(previousFirst, anchorIndex - overscan))
      : Math.max(0, anchorIndex - overscan);
    // 大きい表の先頭では上側に存在しない余白を下側へ足さない。
    const before = largeGrid || imageGrid ? anchorIndex - first : overscan;
    const visibleCount = Math.min(
      DB_VIRTUAL_MAX_RENDERED_TASKS,
      Math.max(Math.ceil(viewportHeight / Math.max(rowHeight, averageHeight)),
        indexAtOffset(scrollTop + viewportHeight - 1) - anchorIndex + 1) + before + overscan,
    );
    let last = append ? rowTasks.length : keepTail ? vState.end : Math.min(rowTasks.length, first + visibleCount);
    const sampleTop = largeGrid && !carryRows && vState.start < 0 && scrollTop === 0 && !config.groupByProp
      && vState.rowResizeObserver && !config.visibleProps?.some(p => config.propTypes?.[p]?.type === 'image');
    // 初回だけ推定行高の上限で窓を作る。4行目での同期レイアウトを避け、
    // 一括実測後に低い行で表示範囲が不足した場合は次の描画で補う。
    if (sampleTop) last = Math.min(last, Math.ceil(viewportHeight / (initialHeight * 2)) + 1);
    if (!carryRows && !force && !remeasure && first === vState.start && last === vState.end) return;

    // 選択中のセルの行を取り外す前に、そのセルがキー入力を受けているかを控える（描画の後で受け手を保つ）。
    const selectionHeldFocus = typeof _dbActiveCellHoldsFocus === 'function' && _dbActiveCellHoldsFocus(table);
    const previousRows = new Map();
    if (carryRows) {
      carryRows.forEach((row, index) => {
        if (!force && index >= first && index < last) previousRows.set(index, row);
        else {
          vState.rowResizeObserver?.unobserve(row);
          vState.rowIndexes.delete(row);
          row.remove();
        }
      });
    }
    vState.renderedRows.forEach((row, offset) => {
      const index = vState.start + offset;
      if (!force && index >= first && index < last) previousRows.set(index, row);
      else {
        vState.rowResizeObserver?.unobserve(row);
        vState.rowIndexes.delete(row);
        row.remove();
      }
    });
    vState.renderedRows = [];
    _dbSetVirtualSpacerHeight(topSpacer, offsetFor(first));
    _dbSetVirtualSpacerHeight(bottomSpacer, offsetFor(rowTasks.length) - offsetFor(last));

    // Keep retained rows attached. Moving a focused editor through a fragment
    // blurs it even when the same row DOM is inserted again immediately.
    let cursor = topSpacer.nextSibling || bottomSpacer;
    const unhydratedVisibleNames = [];
    const rowOptions = config.entityRowOpts;
    const path = rowOptions?.dbPath;
    const renderConfig = path ? { ...config, entityRowOpts: { ...rowOptions,
      conditionalColors: typeof getConditionalColors === 'function' ? getConditionalColors(path, { ctx }) : undefined,
    } } : config;
    const fragment = !previousRows.size && typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment() : null;
    // 最初の窓の作成が長引く時は、現在の行までを確定して同じ描画予約で続ける。
    // 大きな表で遠くへ移った時も同じ。見えている十数行（1行に百数十要素）を1回で作ると、
    // 行の組み立てとスタイルの計算で70〜120msかかり、描画が1フレーム100msを超える。
    // 初回表示で最初の数行を出した後、残りの行を埋める時も同じ（1回で作ると63〜128msかかる回がある）。
    const jumpSlice = largeGrid && (jumped || continued || filling) && !append && !carryRows && !force
      && (!remeasure || filling);
    const sliceEnd = sampleTop || jumpSlice ? performance.now() + 16 : Infinity;
    const renderRows = () => {
      for (let i = first; i < last; i++) {
        const task = rowTasks[i];
        if (task?.kind === 'entity' && task.entityName && ctx.pivotData?.entities?.[task.entityName]?._stub === true) {
          unhydratedVisibleNames.push(task.entityName);
        }
        const row = previousRows.get(i) || _dbRenderVirtualTask(task, renderConfig);
        // 区切って差し込む間は見せない（途中の行だけが並んだ状態を見せない）。出そろった描画でまとめて見せる。
        if (jumpSlice && !row.classList.contains('db-virtual-row-pending')) {
          row.classList.add('db-virtual-row-pending');
          (vState.pendingRows || (vState.pendingRows = [])).push(row);
        }
        vState.renderedRows.push(row);
        if (fragment) fragment.appendChild(row);
        else if (row !== cursor) tbody.insertBefore(row, cursor);
        cursor = row.nextSibling || bottomSpacer;
        vState.rowIndexes.set(row, i);
        vState.rowResizeObserver?.observe(row);
        if ((sampleTop || jumpSlice) && i + 1 < last && performance.now() >= sliceEnd) {
          last = i + 1;
          if (jumpSlice) { vState.jumpSlice = true; vState.fillSlice = filling; }
          else vState.fillSlice = true;
          if (remeasure) vState.measureNextRender = true;
          _dbSetVirtualSpacerHeight(bottomSpacer, offsetFor(rowTasks.length) - offsetFor(last));
          requestRender();
          break;
        }
      }
    };
    if (path && typeof _withSheetRowStatus === 'function') _withSheetRowStatus(path, renderRows);
    else renderRows();
    if (!vState.jumpSlice && vState.pendingRows) {
      for (const row of vState.pendingRows) row.classList.remove('db-virtual-row-pending');
      vState.pendingRows = null;
    }
    if (fragment) tbody.insertBefore(fragment, bottomSpacer);
    if (unhydratedVisibleNames.length && typeof window._dbRequestPivotWindowHydration === 'function') {
      window._dbRequestPivotWindowHydration(ctx, config.dbPath || ctx.dbPath, unhydratedVisibleNames);
    }
    let heightsChanged = false;
    // 大きなジャンプ中は新規行の計測をブラウザのレイアウト後にまとめる。
    // 高さが推定値と異なるときは既存の ResizeObserver が追測を要求する。
    // 移動前の行に対する追測要求で、新しい窓のレイアウトまで同期確定しない。
    // 埋めている途中（区切った回）は測らず、出そろった回でまとめて測る。
    const fillCut = filling && vState.jumpSlice;
    const measureRetained = remeasure && (!largeGrid || previousRows.size > 0) && !fillCut;
    if ((filling ? !fillCut : (!jumped && !continued)) || !vState.rowResizeObserver || measureRetained || force) {
      // 初回の先頭窓が均一なときだけ、未測定行の推定を実測値に合わせる。
      // 差分木へ最初の高さを登録する前に決め、後のスクロールで基準を動かさない。
      if (sampleTop) {
        const firstHeight = vState.renderedRows[0]?.offsetHeight;
        if (firstHeight > rowHeight && vState.renderedRows.every(row => row.offsetHeight === firstHeight)) {
          // 先頭だけが長文でも、未測定部分の高さを過大に見積もらない。
          rowHeight = Math.min(firstHeight, rowHeight * 2);
          vState.rowHeight = rowHeight;
          heightsChanged = true;
        }
      }
      vState.renderedRows.forEach((row, offset) => {
        if (measureRow(first + offset, row)) heightsChanged = true;
      });
      if (sampleTop && last < rowTasks.length && offsetFor(last) < viewportHeight) {
        vState.fillSlice = true;
        requestRender();
      }
    }
    if (heightsChanged) {
      _dbSetVirtualSpacerHeight(topSpacer, offsetFor(first));
      _dbSetVirtualSpacerHeight(bottomSpacer, offsetFor(rowTasks.length) - offsetFor(last));
      if (!atBottom || last !== rowTasks.length) scroller.scrollTop = Math.max(0, offsetFor(anchorIndex) + anchorOffset);
    }
    if (atBottom && last === rowTasks.length && (heightsChanged || jumped || continued)) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    vState.start = first;
    vState.end = last;
    ctx._renderDoneRows = Math.max(0, last - first);
    ctx._renderInProgress = false;
    _dbApplyVirtualPendingCell(vState);
    if (typeof _dbKeepActiveCellAcrossVirtualRender === 'function') _dbKeepActiveCellAcrossVirtualRender(table, selectionHeldFocus);
    _dbVirtualAfterVisibleRows(ctx, renderToken);

    if (!vState.logged && typeof _logPerfEvent === 'function') {
      vState.logged = true;
      _logPerfEvent('sheet.renderPivot.complete', config.renderPerfStartedAt, {
        targetLabel: String(config.dbPath || '').split(/[\\/]/).filter(Boolean).pop() || String(config.dbPath || ''),
        entityCount: config.entityNames?.length || 0,
        propertyCount: config.visibleProps?.length || 0,
        rowTaskCount: rowTasks.length,
        renderRowLimit: config.renderRowLimit,
        renderedRows: ctx._renderDoneRows,
        virtualRows: true,
      });
    }
  };

  // スクロールで行を描き足す時も、表全体の描画と同じく、1回の描画の間は表示設定の読み取りを使い回す
  // （行・セルごとに設定を読み直すと、手動の並び順を持つ数万トピックのシートで1回ごとに全件ぶんの複製が走る）。
  const renderVisible = (force = false, remeasure = false) => (typeof _withDbViewConfigReadMemo === 'function'
    ? _withDbViewConfigReadMemo(() => renderVisibleRows(force, remeasure))
    : renderVisibleRows(force, remeasure));

  // トピックの追加・削除を、表全体を作り直さずに行の差し込み・取り外しだけで反映する（M-041 第六弾）。
  // removedIndexes: 外す行の今の位置（昇順）。insertions: 外した後の並びに対する最終位置（昇順）と行の内容。
  // 残す行の要素はそのまま使い回し、測った高さは新しい位置へ引き継ぐ。
  vState.applyRowDelta = (removedIndexes, insertions) => {
    if (vState.disposed || (renderToken && ctx._renderToken !== renderToken)) return false;
    if (ctx.destroyed || bottomSpacer.parentNode !== tbody) return false;
    const removed = new Set(removedIndexes);
    const mapIndex = oldIndex => {
      if (removed.has(oldIndex)) return -1;
      let index = oldIndex;
      for (let i = 0; i < removedIndexes.length && removedIndexes[i] < oldIndex; i++) index -= 1;
      for (let i = 0; i < insertions.length && insertions[i].index <= index; i++) index += 1;
      return index;
    };
    const carry = new Map();
    vState.renderedRows.forEach((row, offset) => {
      const index = mapIndex(vState.start + offset);
      if (index >= 0) carry.set(index, row);
      else {
        vState.rowResizeObserver?.unobserve(row);
        vState.rowIndexes.delete(row);
        row.remove();
      }
    });
    const nextHeights = [];
    measuredHeights.forEach((height, oldIndex) => {
      const index = mapIndex(oldIndex);
      if (index >= 0) nextHeights.push([index, height]);
    });
    // グループ化のない表だけがここへ来る。表示順とタスクを同じ位置で更新する。
    for (let i = removedIndexes.length - 1; i >= 0; i--) {
      rowTasks.splice(removedIndexes[i], 1);
      vState.entityNames.splice(removedIndexes[i], 1);
    }
    insertions.forEach(item => {
      rowTasks.splice(item.index, 0, item.task);
      vState.entityNames.splice(item.index, 0, item.task.entityName);
    });
    measuredHeights.clear();
    heightDeltas = new Float64Array(rowTasks.length + 1);
    nextHeights.forEach(([index, height]) => {
      measuredHeights.set(index, height);
      const delta = height - rowHeight;
      for (let i = index + 1; i < heightDeltas.length; i += i & -i) heightDeltas[i] += delta;
    });
    // 表示範囲より後ろだけが変わったら、下の余白以外は変化しない。
    // end への挿入は表示中の末尾からの追加を含む。入力を始める行をここで必ず作る。
    if (vState.start >= 0 && vState.end < rowTasks.length
        && removedIndexes.every(index => index >= vState.end)
        && insertions.every(item => item.index > vState.end)) {
      _dbSetVirtualSpacerHeight(bottomSpacer, offsetFor(rowTasks.length) - offsetFor(vState.end));
      return true;
    }
    vState.renderedRows = [];
    vState.start = -1;
    vState.end = -1;
    vState.carryRows = carry;
    renderVisible(false, false);
    return true;
  };

  // 指定した位置の行だけを今のデータで描き直す（他の行の要素・測った高さはそのまま）。
  vState.refreshRowsAt = indexes => {
    if (vState.disposed || (renderToken && ctx._renderToken !== renderToken)) return false;
    if (ctx.destroyed || bottomSpacer.parentNode !== tbody) return false;
    const targets = new Set(indexes);
    const carry = new Map();
    let dropped = 0;
    vState.renderedRows.forEach((row, offset) => {
      const index = vState.start + offset;
      if (!targets.has(index)) { carry.set(index, row); return; }
      vState.rowResizeObserver?.unobserve(row);
      vState.rowIndexes.delete(row);
      row.remove();
      dropped += 1;
    });
    if (!dropped) return true;
    vState.renderedRows = [];
    vState.start = -1;
    vState.end = -1;
    vState.carryRows = carry;
    renderVisible(false, false);
    return true;
  };

  const requestRender = (force = false, remeasure = false) => {
    if (vState.disposed) return;
    vState.forceNextRender = vState.forceNextRender || force;
    vState.measureNextRender = vState.measureNextRender || remeasure;
    if (vState.raf) return;
    vState.raf = requestAnimationFrame(() => {
      vState.raf = 0;
      // 入力欄を付けたのと同じフレームで、画面幅いっぱいの隣接行の
      // 組み立てとレイアウトまで重ねない。続くスクロールや強制描画は優先。
      if (vState.appendFrame) {
        vState.appendFrame = false;
        if (!vState.forceNextRender && vState.end === rowTasks.length
            && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1) {
          requestRender();
          return;
        }
      }
      const shouldForce = vState.forceNextRender;
      const shouldMeasure = vState.measureNextRender;
      vState.forceNextRender = false;
      vState.measureNextRender = false;
      renderVisible(shouldForce, shouldMeasure);
    });
  };
  // 遠い位置から末尾へ追加したとき、入力する名前の行だけを先に
  // 取り付ける。次の描画では入力欄を外さず、表示範囲の残りだけを補う。
  vState.mountAppendedRow = name => {
    if (!largeGrid || vState.end >= rowTasks.length || rowTasks.at(-1)?.entityName !== name
        || indexAtOffset(scroller.scrollTop) < vState.end) return;
    const mount = () => renderVisibleRows(false, false, true);
    if (typeof _withDbViewConfigReadMemo === 'function') _withDbViewConfigReadMemo(mount);
    else mount();
    vState.appendFrame = true;
    requestRender();
  };
  vState.renderNow = renderVisible;
  vState.onScroll = () => requestRender(false);
  vState.onResize = () => requestRender(false, true);
  scroller.addEventListener('scroll', vState.onScroll, { passive: true });
  window.addEventListener('resize', vState.onResize);
  if (typeof ResizeObserver === 'function') {
    vState.rowResizeObserver = new ResizeObserver(entries => {
      if (entries.some(entry => {
        const index = vState.rowIndexes.get(entry.target);
        return index != null && entry.target.offsetHeight > 0
          && entry.target.offsetHeight !== vState.heightFor(index);
      })) requestRender(false, true);
    });
    let lastWidth = scroller.clientWidth;
    let lastHeight = scroller.clientHeight;
    vState.resizeObserver = new ResizeObserver(() => {
      const nextWidth = scroller.clientWidth;
      const nextHeight = scroller.clientHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      requestRender(false, true);
    });
    vState.resizeObserver.observe(scroller);
  }
  if (largeGrid && vState.rowResizeObserver && ctx.pivotData?.windowed && ctx.pivotData._unhydratedCount > 0 && !scroller.scrollTop) {
    // 表の枠（見出し・列幅）の準備と、最初の行の組み立てを同じフレームに重ねない
    // （3万行の初回表示で合わせて86〜107msになり、1フレームが100msを超える）。
    setTimeout(() => { if (!vState.disposed) requestRender(); }, 0);
  } else renderVisible(true);
  return true;
}

// 履歴から戻した1件だけを反映できるか、現在の表と保存済みの行を照合する。
// 別パネル・他行への波及・競合・並びの不一致では、従来の再読込に任せる。
async function _dbRefreshTopicHistoryRow(ctx, dbPath, name, entryId, previousName = '') {
  try {
    const data = ctx?.pivotData;
    const v = ctx?._dbVirtualRows;
    const current = data?.entities?.[name];
    const live = () => !ctx.destroyed && !ctx.embedded && ctx.dbPath === dbPath && ctx.pivotData === data
      && ctx._dbVirtualRows === v && !ctx._selectDatabaseInFlight?.promise && !v.disposed
      && !_dbEntityCreateIsEditing(ctx)
      && _dbPaneContextsForPath(dbPath).every(other => other === ctx || (other.pivotData === data
        && _currentPivotTable(other) === v.table))
      && !(state.currentDbPath === dbPath && state.pivotData && state.pivotData !== data);
    if (!v || !entryId || !data?.new_format || !data.entities || !live() || v.config?.groupByProp
        || data._unhydratedCount > 0 || (previousName ? current?._id !== entryId : !!current)) return false;
    if (Object.values(getPropertyTypes(dbPath, ctx) || {}).some(p => p && (p.relationDb !== undefined
        || ['relation', 'rollup', 'multi-source-relation', 'formula', 'chat', 'button'].includes(p.type)))) return false;
    const filter = typeof getFilterParam === 'function' ? getFilterParam(ctx.filter) : '';
    const slice = await apiPost('/pivot/window', { path: dbPath, status_filter: filter || null, entity_names: [name] });
    const row = slice?.entities?.[name];
    if (!live() || row?._id !== entryId || data.entities[name] !== current
        || (previousName && (data.entities[previousName] || current._revision !== row._revision))) return false;
    const cfg = getDbViewConfig(dbPath);
    const view = _getCurrentDbViewConfigEntryFromConfig(cfg) || cfg;
    const order = view.manualOrder;
    const shown = v.config.entityNames;
    if (!Array.isArray(order) || !Array.isArray(shown) || view.sortConfig?.key !== 'manual') return false;
    // 復元した直後の行は手動順に未登録で末尾に並ぶ。改名しても未登録ならその位置を保つ。
    const names = order.includes(name) ? order : order.concat(name);
    if (previousName ? (names.length !== shown.length || !shown.includes(previousName)
        || !shown.every((n, i) => names[i] === (n === previousName ? name : n)))
        : (order.length !== shown.length || !shown.every((n, i) => order[i] === n))) return false;
    if (!previousName) {
      _stampPivotValueEntityPaths(dbPath, slice);
      _dbRecordLoadedCellBases(row);
      window.GbDbEntryIdentity.registerPivot(dbPath, slice);
      data.entities[name] = row;
    }
    const delta = _dbCreatedRowsDelta(ctx, dbPath, view, names, new Set([name]));
    if (!delta) return false;
    if (previousName) delta.removed = [previousName];
    return _dbTryApplyRowDelta(ctx, dbPath, delta);
  } catch (_) {
    return false;
  }
}

// トピックの追加・削除を、表全体の作り直しではなく行の差し込み・取り外しで反映する。
// 反映できた時だけ true を返す。false の時は、呼び出し側が従来どおり表全体を描き直す。
// delta.removed: 外すトピック名。delta.inserted: [{ name, after }]（after は直前に並ぶトピック名。先頭なら ''）。
// 使うのは、表ビューで仮想スクロールが動いていて、グループ化が無く、今の表示とデータが食い違っていない時だけ。
const DB_ROW_DELTA_MAX_CHANGES = 60;
function _dbTryApplyRowDelta(ctx, dbPath, delta) {
  const v = ctx?._dbVirtualRows;
  if (!v || v.disposed || typeof v.applyRowDelta !== 'function' || window.__meldexDisableSheetRowDelta) return false;
  const config = v.config;
  const table = v.table;
  if (!config || !table?.isConnected || table._dbVirtualRows !== v) return false;
  const normalize = typeof _dbNormalizePath === 'function' ? _dbNormalizePath : (path => String(path || ''));
  if (normalize(config.dbPath || ctx.dbPath || '') !== normalize(dbPath || '')) return false;
  if (config.renderToken && ctx._renderToken !== config.renderToken) return false;
  const mode = typeof _dbCurrentViewModeForContext === 'function' ? _dbCurrentViewModeForContext(ctx, dbPath) : '';
  if (['tree', 'gallery', 'blog', 'kanban', 'timeline', 'chart', 'graph', 'form'].includes(mode)) return false;
  const entitiesMap = ctx.pivotData?.entities;
  const rowOpts = config.entityRowOpts;
  if (!entitiesMap || !rowOpts || rowOpts.entitiesMap !== entitiesMap) return false;
  const names = config.entityNames;
  const rowTasks = v.rowTasks;
  // グループ見出しがある表・件数を絞って描いている表は、見出しの件数や並びが変わるので従来の経路へ戻す。
  if (config.groupByProp && config.visibleProps?.includes(config.groupByProp)) return false;
  if (!Array.isArray(names) || names.length !== rowTasks.length || rowOpts.entityNames !== names) return false;
  const removedNames = [...new Set(delta?.removed || [])];
  const inserted = Array.isArray(delta?.inserted) ? delta.inserted : [];
  if (!removedNames.length && !inserted.length) return false;
  if (removedNames.length + inserted.length > DB_ROW_DELTA_MAX_CHANGES) return false;
  const own = name => Object.prototype.hasOwnProperty.call(entitiesMap, name);
  if (removedNames.some(own) || inserted.some(item => !item?.name || !own(item.name))) return false;

  // 必要な名前の今の位置だけを1回の走査で調べる。
  const wanted = new Set(removedNames);
  inserted.forEach(item => { wanted.add(item.name); if (item.after) wanted.add(item.after); });
  const positions = new Map();
  for (let i = 0; i < rowTasks.length && positions.size < wanted.size; i++) {
    const task = rowTasks[i];
    if (task.kind !== 'entity') return false;
    if (wanted.has(task.entityName)) positions.set(task.entityName, i);
  }
  if (inserted.some(item => positions.has(item.name))) return false;
  const removedIndexes = removedNames.filter(name => positions.has(name)).map(name => positions.get(name)).sort((a, b) => a - b);
  const removedSet = new Set(removedNames);
  const shiftAfterRemoval = index => {
    let next = index;
    for (let i = 0; i < removedIndexes.length && removedIndexes[i] < index; i++) next -= 1;
    return next;
  };
  // 差し込み位置は「直前のトピックの次」。inserted は最終の並び順で渡される（直前が同時に差し込む行なら、その直後）。
  // まず「既存の行のうち何行より後ろか」（base）を求め、同じ base の中は渡された順に並べる。
  const bases = new Map();
  const pending = [];
  for (const item of inserted) {
    let base;
    if (!item.after) base = 0;
    else if (bases.has(item.after)) base = bases.get(item.after);
    else if (positions.has(item.after) && !removedSet.has(item.after)) base = shiftAfterRemoval(positions.get(item.after)) + 1;
    else return false;
    bases.set(item.name, base);
    pending.push({ base, order: pending.length, name: item.name });
  }
  pending.sort((a, b) => a.base - b.base || a.order - b.order);
  const insertions = pending.map((item, offset) => ({ index: item.base + offset, task: { kind: 'entity', entityName: item.name } }));
  if (!removedIndexes.length && !insertions.length) return false;

  const apply = () => {
    for (let i = removedIndexes.length - 1; i >= 0; i--) names.splice(removedIndexes[i], 1);
    insertions.forEach(item => names.splice(item.index, 0, item.task.entityName));
    if (!v.applyRowDelta(removedIndexes, insertions)) return false;
    ctx._lastEntityNames = names;
    ctx._renderTotalRows = rowTasks.length;
    if (typeof table._dbRefreshPivotFooter === 'function') table._dbRefreshPivotFooter();
    if (typeof _syncPaneRowSelectHeader === 'function') _syncPaneRowSelectHeader(ctx);
    window.GBStatusBar?.set(ctx?.containerEl || document.getElementById('db-view-container'), 'count', names.length + ' 件');
    if (typeof _dbRefreshTopicCountStatus === 'function') _dbRefreshTopicCountStatus(ctx, ctx.pivotData);
    if (typeof window.__meldexSheetRowDeltaProbe === 'function') window.__meldexSheetRowDeltaProbe({ removed: removedIndexes.length, inserted: insertions.length });
    return true;
  };
  return typeof _withDbViewConfigReadMemo === 'function' ? _withDbViewConfigReadMemo(apply) : apply();
}

// 保存が済んだトピックの行だけを、今のデータで描き直す（追加の保存完了後に表全体を描き直さないため。M-041 第六弾）。
// 行の並び・件数が変わらない時だけ使う。使えない時は false（呼び出し側が表全体を描き直す）。
function _dbTryRefreshEntityRows(ctx, dbPath, entityNames) {
  const v = ctx?._dbVirtualRows;
  if (!v || v.disposed || typeof v.refreshRowsAt !== 'function' || window.__meldexDisableSheetRowDelta) return false;
  const config = v.config;
  const table = v.table;
  if (!config || !table?.isConnected || table._dbVirtualRows !== v) return false;
  const normalize = typeof _dbNormalizePath === 'function' ? _dbNormalizePath : (path => String(path || ''));
  if (normalize(config.dbPath || ctx.dbPath || '') !== normalize(dbPath || '')) return false;
  if (config.renderToken && ctx._renderToken !== config.renderToken) return false;
  const entitiesMap = ctx.pivotData?.entities;
  const rowOpts = config.entityRowOpts;
  if (!entitiesMap || !rowOpts || rowOpts.entitiesMap !== entitiesMap) return false;
  const names = config.entityNames;
  if (config.groupByProp && config.visibleProps?.includes(config.groupByProp)) return false;
  if (!Array.isArray(names) || names.length !== v.rowTasks.length || rowOpts.entityNames !== names) return false;
  if (ctx._lastEntityNames !== names) return false;
  const wanted = new Set((entityNames || []).filter(Boolean));
  if (!wanted.size || wanted.size > DB_ROW_DELTA_MAX_CHANGES) return false;
  for (const name of wanted) if (!Object.prototype.hasOwnProperty.call(entitiesMap, name)) return false;
  // 描いてある行の中から探す。画面外の行は、次に描く時に今のデータで描かれる。
  const indexes = [];
  v.renderedRows.forEach((row, offset) => {
    const task = v.rowTasks[v.start + offset];
    if (task?.kind === 'entity' && wanted.has(task.entityName)) indexes.push(v.start + offset);
  });
  // 選択中のセルが描き直す行にある時は、描き直した後の同じセルへ選択を戻す。
  const activeCell = table.querySelector('td.active-cell');
  const activeName = activeCell?.closest?.('tr')?.dataset?.entityName || '';
  const activeProp = activeCell?.dataset?.propName || '';
  const restoreActive = activeName && wanted.has(activeName);
  const apply = () => {
    if (!v.refreshRowsAt(indexes)) return false;
    if (restoreActive && typeof setActiveCell === 'function') {
      const row = [...table.querySelectorAll('tbody tr[data-entity-name]')].find(tr => tr.dataset.entityName === activeName);
      const cell = activeProp
        ? [...(row?.querySelectorAll?.('td[data-prop-name]') || [])].find(td => td.dataset.propName === activeProp)
        : row?.querySelector?.('td.col-entity');
      if (cell) setActiveCell(cell, { scroll: false });
    }
    if (typeof table._dbRefreshPivotFooter === 'function') table._dbRefreshPivotFooter();
    return true;
  };
  return typeof _withDbViewConfigReadMemo === 'function' ? _withDbViewConfigReadMemo(apply) : apply();
}

function _dbRevealVirtualEntityRow(ctx, entityName) {
  const v = ctx?._dbVirtualRows;
  if (!v || !entityName) return false;
  const index = v.rowTasks.findIndex(task => task.kind === 'entity' && task.entityName === entityName);
  if (index < 0) return false;
  const viewportHeight = Math.max(240, v.scroller?.clientHeight || window.innerHeight || 600);
  v.scroller.scrollTop = Math.max(0, Math.round(v.offsetFor(index) - viewportHeight / 2));
  v.renderNow?.(true);
  // The target's height becomes known on its first mount. Center using that
  // measurement as well, so wrapped thumbnails are actually in the viewport.
  v.scroller.scrollTop = Math.max(0, Math.round(v.offsetFor(index) - Math.max(0, viewportHeight - v.heightFor(index)) / 2));
  v.renderNow?.();
  return true;
}
