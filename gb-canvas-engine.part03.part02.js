    bd.nodes.forEach(ch => {
      if (!ch.contained) return;
      const parent = _deletedContainers.find(p => p.id === ch.parent);
      if (parent) {
        const pos = typeof bdAbsolutePosition === 'function' ? bdAbsolutePosition(ch) : { x: ch.x + parent.x, y: ch.y + parent.y };
        ch.contained = false;
        ch.x = pos.x;
        ch.y = pos.y;
        affectedNodeIds.add(ch.id);
      }
    });
  }
  // 削除されるノードを親に持つ子のparent参照をクリア
  bd.nodes.forEach(n => {
    if (n.parent && bd.selected.has(n.parent)) {
      n.parent = '';
      affectedNodeIds.add(n.id);
    }
  });
  // グループから削除ノードを除去
  if (bd.groups) bd.groups.forEach(g => { if (g.nodeIds) g.nodeIds = g.nodeIds.filter(id => !bd.selected.has(id)); });
  // ドリルダウン中のルートが削除対象なら解除（そのまま描画すると全カードが消える）
  if (typeof _bdDrillRoot !== 'undefined' && _bdDrillRoot && bd.selected.has(_bdDrillRoot)) {
    _bdDrillRoot = null;
  }
  bd.nodes = bd.nodes.filter(n => !bd.selected.has(n.id));
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  // 空になったグループを除去
  if (bd.groups) bd.groups = bd.groups.filter(g => g.nodeIds && g.nodeIds.length > 0);
  bd.selected.clear();
  const nextSelectedId = anchorPoint ? bdNearestNodeFromPoint(anchorPoint.x, anchorPoint.y, deletedIds) : null;
  bd._activeNode = nextSelectedId || null;
  if (nextSelectedId) bd.selected.add(nextSelectedId);
  bdClearConnectionSelection();
  deletedIds.forEach(id => {
    if (typeof bdRemoveNodeRender === 'function') bdRemoveNodeRender(id);
    else document.getElementById('bdn-' + id)?.remove();
  });
  if (typeof bdDrawConns === 'function') {
    bdDrawConns({ connIds: removedConnIds, previousEndpointPairs, reason: 'delete-nodes' });
  }
  affectedNodeIds.forEach(id => {
    if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(id, 'delete-parent');
  });
  if (typeof bdMarkSelectionDirty === 'function') {
    bdMarkSelectionDirty(nextSelectedId ? [nextSelectedId] : [], 'delete-selection');
  }
  if (typeof bdRemoveSelectionUiForMissingNodes === 'function') bdRemoveSelectionUiForMissingNodes();
  if (typeof bdMarkExtrasDirty === 'function') {
    bdMarkExtrasDirty({
      frameIds: affectedFrameIds,
      minimap: true,
      boardUi: true,
      detailPanel: true,
      comments: [...affectedNodeIds],
    }, 'delete-nodes');
  }
  bdDirty();
  if (typeof bdMarkExtrasDirty !== 'function' && typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
}

// --- ステータス定義 ---
const BD_DEFAULT_STATUSES = [
  {name:'\u6848', color:'#f97316', opacity:1, border:''},
  {name:'\u63a1\u7528', color:'#3b82f6', opacity:1, border:''},
  {name:'\u30dc\u30c4', color:'#666', opacity:0.4, border:''},
  {name:'\u63b2\u8f09\u6e08\u307f', color:'#22c55e', opacity:1, border:'2px solid #22c55e'},
];
if (!bd.statuses) bd.statuses = [...BD_DEFAULT_STATUSES];
function bdStatusDef(name) { return bd.statuses.find(s=>s.name===name) || {name, color:'#888', opacity:1, border:''}; }
function bdStatusNames() { return ['', ...bd.statuses.map(s=>s.name)]; }

// --- グループ管理 ---
if (!bd.groups) bd.groups = [];
bd.statusFilter = ''; // 空=全表示

// --- 整列関数 ---
function bdAlign(type) {
  const ids = [...bd.selected]; if (ids.length<2) return;
  // contained カードは相対座標で inline フロー表示されるため整列対象から除外
  const elems = ids.map(id => {
    const n = bd.nodes.find(node => node.id === id);
    const el = document.getElementById('bdn-' + id);
    // Offscreen cards are intentionally not mounted by the board renderer.
    // Selection still includes them, so use their last measured dimensions.
    return { id, n, el: el || { offsetWidth: n?._rw || n?.w || 160, offsetHeight: n?._rh || n?.h || 36 } };
  }).filter(v => v.n && !v.n.contained && !v.n.locked);
  if (elems.length < 2) return;
  if ((type === 'distributeH' || type === 'distributeV') && elems.length < 3) return;
  bdPushUndo();
  if (type==='left') { const min=Math.min(...elems.map(v=>v.n.x)); elems.forEach(v=>{v.n.x=min;}); }
  else if (type==='right') { const max=Math.max(...elems.map(v=>v.n.x+v.el.offsetWidth)); elems.forEach(v=>{v.n.x=max-v.el.offsetWidth;}); }
  else if (type==='top') { const min=Math.min(...elems.map(v=>v.n.y)); elems.forEach(v=>{v.n.y=min;}); }
  else if (type==='bottom') { const max=Math.max(...elems.map(v=>v.n.y+v.el.offsetHeight)); elems.forEach(v=>{v.n.y=max-v.el.offsetHeight;}); }
  else if (type==='centerH') { const avg=elems.reduce((s,v)=>s+v.n.x+v.el.offsetWidth/2,0)/elems.length; elems.forEach(v=>{v.n.x=avg-v.el.offsetWidth/2;}); }
  else if (type==='centerV') { const avg=elems.reduce((s,v)=>s+v.n.y+v.el.offsetHeight/2,0)/elems.length; elems.forEach(v=>{v.n.y=avg-v.el.offsetHeight/2;}); }
  else if (type==='distributeH') {
    elems.sort((a,b)=>a.n.x-b.n.x);
    const min=elems[0].n.x, max=elems[elems.length-1].n.x+elems[elems.length-1].el.offsetWidth;
    const totalW=elems.reduce((s,v)=>s+v.el.offsetWidth,0);
    const gap=Math.max(0,(max-min-totalW)/(elems.length-1));
    let x=min;
    elems.forEach(v=>{v.n.x=x; x+=v.el.offsetWidth+gap;});
  }
  else if (type==='distributeV') {
    elems.sort((a,b)=>a.n.y-b.n.y);
    const min=elems[0].n.y, max=elems[elems.length-1].n.y+elems[elems.length-1].el.offsetHeight;
    const totalH=elems.reduce((s,v)=>s+v.el.offsetHeight,0);
    const gap=Math.max(0,(max-min-totalH)/(elems.length-1));
    let y=min;
    elems.forEach(v=>{v.n.y=y; y+=v.el.offsetHeight+gap;});
  }
  const movedIds = elems.map(v => v.id);
  movedIds.forEach(id => { if (typeof bdUpdateNodePosition === 'function') bdUpdateNodePosition(id); });
  if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved(movedIds, 'align');
  else bdRender();
  bdDirty();
}

// --- Normalize（サイズ整列）---
function _bdGetNormalizeMetrics(node, el) {
  const imgEl = el?.querySelector('.bd-img');
  const imgW = imgEl?.clientWidth || 0;
  const imgH = imgEl?.clientHeight || 0;
  const naturalW = imgEl?.naturalWidth || node?._imgNaturalW || 0;
  const naturalH = imgEl?.naturalHeight || node?._imgNaturalH || 0;
  const baseImageWidth = imgW || naturalW;
  const baseImageHeight = imgH || naturalH;
  const ratio = baseImageWidth && baseImageHeight ? baseImageWidth / baseImageHeight : 1;
  return {
    node,
    el,
    isImage: !!(node?.img && baseImageWidth && baseImageHeight),
    width: node?.img && baseImageWidth ? baseImageWidth : (el?.offsetWidth || node?._rw || node?.w || 160),
    height: node?.img && baseImageHeight ? baseImageHeight : (el?.offsetHeight || node?._rh || node?.h || 36),
    ratio: ratio > 0 ? ratio : 1,
  };
}

function _bdApplyNormalizedDimensions(metric, type, targetValue) {
  const node = metric?.node;
  if (!node) return;
  if (metric.isImage || type === 'width' || type === 'size') node._userW = true;
  if (metric.isImage) {
    const ratio = metric.ratio || 1;
    let nextImageWidth = metric.width;
    if (type === 'width') nextImageWidth = targetValue;
    else if (type === 'height') nextImageWidth = targetValue * ratio;
    else if (type === 'size') nextImageWidth = ratio >= 1 ? targetValue : targetValue * ratio;
    node.w = Math.max(40, Math.round(nextImageWidth));
    node.h = 0;
    return;
  }
  if (type === 'height') node.h = Math.max(28, Math.round(targetValue));
  else if (type === 'width') node.w = Math.max(40, Math.round(targetValue));
  else if (type === 'size') { node.w = Math.max(40, Math.round(targetValue)); node.h = Math.max(28, Math.round(targetValue)); }
}

function _bdNormalizeMetricsForIds(ids) {
  return [...(ids || [])]
    .map(id => ({ id, n: bd.nodes.find(n => n.id === id), el: document.getElementById('bdn-' + id) }))
    .filter(v => v.n && !v.n.contained && !v.n.locked)
    .map(v => _bdGetNormalizeMetrics(v.n, v.el));
}

function _bdApplyNormalizeMetrics(elems, type) {
  if (!Array.isArray(elems) || elems.length < 2) return false;
  if (type === 'height') {
    const maxH = Math.max(...elems.map(v => v.height));
    elems.forEach(v => { _bdApplyNormalizedDimensions(v, 'height', maxH); });
  } else if (type === 'width') {
    const maxW = Math.max(...elems.map(v => v.width));
    elems.forEach(v => { _bdApplyNormalizedDimensions(v, 'width', maxW); });
  } else if (type === 'size') {
    const maxS = Math.max(...elems.map(v => Math.max(v.width, v.height)));
    elems.forEach(v => { _bdApplyNormalizedDimensions(v, 'size', maxS); });
  } else return false;
  return true;
}

function _bdRefreshNormalizedNodeElements(elems) {
  const normalizedIds = elems.map(v => v.node?.id).filter(Boolean);
  normalizedIds.forEach(id => {
    if (typeof bdReplaceNodeElement === 'function') bdReplaceNodeElement(id);
  });
  return normalizedIds;
}

function bdNormalize(type) {
  const ids = [...bd.selected];
  const elems = _bdNormalizeMetricsForIds(ids);
  if (elems.length < 2 || !['height', 'width', 'size'].includes(type)) return;
  bdPushUndo();
  _bdApplyNormalizeMetrics(elems, type);
  const normalizedIds = _bdRefreshNormalizedNodeElements(elems);
  if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved(normalizedIds, 'normalize');
  else bdRender();
  bdDirty();
  if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
}

// --- Arrange Optimal（自動パッキング）---
function _bdArrangeNodeIdsForSelection() {
  const ids = bd.selected.size > 1 ? [...bd.selected] : bd.nodes.map(n => n.id);
  return ids.filter(id => {
    const node = bd.nodes.find(item => item.id === id);
    return !!(node && !node.contained && !node.locked);
  });
}

function _bdArrangeItemsForIds(ids) {
  const items = ids.map(id => {
    const n = bd.nodes.find(v => v.id === id);
    const el = document.getElementById('bdn-' + id);
    return n && !n.contained && !n.locked
      ? { n, w: el?.offsetWidth || n._rw || n.w || 160, h: el?.offsetHeight || n._rh || n.h || 36 } : null;
  }).filter(Boolean);
  if (items.length < 2) return null;
  const minX = Math.min(...items.map(item => item.n.x));
  const minY = Math.min(...items.map(item => item.n.y));
  const maxX = Math.max(...items.map(item => item.n.x + item.w));
  const maxY = Math.max(...items.map(item => item.n.y + item.h));
  return {
    items,
    minX,
    minY,
    spanW: Math.max(1, maxX - minX),
    spanH: Math.max(1, maxY - minY),
  };
}

function _bdArrangeLayoutByWidth(layout, padding, targetWidth) {
  const gap = padding || 8;
  const canvasEl = document.getElementById('bd-canvas');
  const maxItemWidth = Math.max(...layout.items.map(item => item.w));
  const rowWidth = Math.max(
    maxItemWidth,
    Number.isFinite(+targetWidth) && +targetWidth > 0
      ? +targetWidth
      : (canvasEl ? canvasEl.offsetWidth / bdSafeZoom(bd.zoom) : layout.spanW),
  );
  let x = 0;
  let y = 0;
  let rowH = 0;
  [...layout.items].sort((a, b) => b.h - a.h).forEach(item => {
    if (x + item.w > rowWidth && x > 0) {
      x = 0;
      y += rowH + gap;
      rowH = 0;
    }
    item.n.x = layout.minX + x;
    item.n.y = layout.minY + y;
    x += item.w + gap;
    rowH = Math.max(rowH, item.h);
  });
}

function _bdArrangeLayoutByHeight(layout, padding, targetHeight) {
  const gap = padding || 8;
  const canvasEl = document.getElementById('bd-canvas');
  const maxItemHeight = Math.max(...layout.items.map(item => item.h));
  const columnHeight = Math.max(
    maxItemHeight,
    Number.isFinite(+targetHeight) && +targetHeight > 0
      ? +targetHeight
      : (canvasEl ? canvasEl.offsetHeight / bdSafeZoom(bd.zoom) : layout.spanH),
  );
  let x = 0;
  let y = 0;
  let columnW = 0;
  [...layout.items].sort((a, b) => b.w - a.w).forEach(item => {
    if (y + item.h > columnHeight && y > 0) {
      y = 0;
      x += columnW + gap;
      columnW = 0;
    }
    item.n.x = layout.minX + x;
    item.n.y = layout.minY + y;
    y += item.h + gap;
    columnW = Math.max(columnW, item.w);
  });
}

function _bdFinishArrange(layout, reason) {
  const movedIds = layout.items.map(item => item.n.id);
  movedIds.forEach(id => { if (typeof bdUpdateNodePosition === 'function') bdUpdateNodePosition(id); });
  if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved(movedIds, reason);
  else bdRender();
  bdDirty();
  return movedIds;
}

function bdArrangeByWidth(padding, targetWidth) {
  const layout = _bdArrangeItemsForIds(_bdArrangeNodeIdsForSelection());
  if (!layout) return;
  bdPushUndo();
  _bdArrangeLayoutByWidth(layout, padding, targetWidth);
  _bdFinishArrange(layout, 'arrange-width');
}

function bdArrangeByHeight(padding, targetHeight) {
  const layout = _bdArrangeItemsForIds(_bdArrangeNodeIdsForSelection());
  if (!layout) return;
  bdPushUndo();
  _bdArrangeLayoutByHeight(layout, padding, targetHeight);
  _bdFinishArrange(layout, 'arrange-height');
}

function bdArrangeWithSize(direction, padding, targetSpan) {
  if (direction !== 'width' && direction !== 'height') return;
  const ids = _bdArrangeNodeIdsForSelection();
  const metrics = _bdNormalizeMetricsForIds(ids);
  if (metrics.length < 2) return;
  bdPushUndo();
  _bdApplyNormalizeMetrics(metrics, 'size');
  const normalizedIds = _bdRefreshNormalizedNodeElements(metrics);
  const layout = _bdArrangeItemsForIds(normalizedIds);
  if (!layout) return;
  if (direction === 'width') _bdArrangeLayoutByWidth(layout, padding, targetSpan);
  else _bdArrangeLayoutByHeight(layout, padding, targetSpan);
  _bdFinishArrange(layout, direction === 'width' ? 'arrange-size-width' : 'arrange-size-height');
  if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
}

function bdRestoreImageNaturalSize(nodeId) {
  const node = bd.nodes.find(item => item.id === nodeId);
  if (!node || !node.img || node.locked) return false;
  const image = document.getElementById('bdn-' + nodeId)?.querySelector('.bd-img');
  // Cloudの画像カードは縮小版で表示している（bdCloudReducedImageSource）。元のサイズは、この操作の時だけ
  // 原寸を1回読んで確かめる（縮小版の寸法を元のサイズとして保存しない）。
  const reducedDisplay = image?.dataset?.bdReducedImage === '1';
  const originalKnown = reducedDisplay && node._imgOriginalSizeFor === node.img;
  if (reducedDisplay && !originalKnown) {
    if (node._restoreNaturalSizePending) return false;
    node._restoreNaturalSizePending = true;
    const source = node.img;
    const failed = () => {
      delete node._restoreNaturalSizePending;
      if (typeof showStatus === 'function') showStatus('元画像を読み込めませんでした。画像ファイルを再指定してください', true);
    };
    Promise.resolve(window.MeldexPwaFileUrl?.ensureDisplayUrl?.(source, { fresh: true })).then(info => new Promise((resolve, reject) => {
      const probe = new Image();
      probe.onload = () => resolve(probe);
      probe.onerror = reject;
      probe.src = info?.url || '';
    })).then(probe => {
      delete node._restoreNaturalSizePending;
      if (node.img !== source || !bd.nodes.includes(node)) return;
      node._imgOriginalW = probe.naturalWidth || 0;
      node._imgOriginalH = probe.naturalHeight || 0;
      node._imgOriginalSizeFor = source;
      bdRestoreImageNaturalSize(nodeId);
    }).catch(failed);
    if (typeof showStatus === 'function') showStatus('画像の読み込み後に元のサイズへ戻します');
    return false;
  }
  const applyNaturalSize = () => {
    const width = Math.round(originalKnown ? node._imgOriginalW : (image?.naturalWidth || node._imgNaturalW || 0));
    const height = Math.round(originalKnown ? node._imgOriginalH : (image?.naturalHeight || node._imgNaturalH || 0));
    delete node._restoreNaturalSizePending;
    if (width <= 0 || height <= 0) {
      if (typeof showStatus === 'function') showStatus('元画像を読み込めませんでした。画像ファイルを再指定してください', true);
      return false;
    }
    node._imgNaturalW = width;
    node._imgNaturalH = height;
    if (Math.round(Number(node.w) || 0) === width && !Number(node.h)) return true;
    bdPushUndo();
    node.w = width;
    node.h = 0;
    if (typeof bdReplaceNodeElement === 'function') bdReplaceNodeElement(nodeId);
    if (typeof bdMarkNodesMoved === 'function') bdMarkNodesMoved([nodeId], 'image-natural-size');
    else bdRender();
    bdDirty();
    if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(false);
    return true;
  };
  if ((image?.naturalWidth || node._imgNaturalW) && (image?.naturalHeight || node._imgNaturalH)) {
    return applyNaturalSize();
  }
  if (image && !image.complete) {
    if (!node._restoreNaturalSizePending) {
      node._restoreNaturalSizePending = true;
      image.addEventListener('load', applyNaturalSize, { once: true });
      image.addEventListener('error', () => {
        delete node._restoreNaturalSizePending;
        if (typeof showStatus === 'function') showStatus('元画像を読み込めませんでした。画像ファイルを再指定してください', true);
      }, { once: true });
    }
    if (typeof showStatus === 'function') showStatus('画像の読み込み後に元のサイズへ戻します');
    return false;
  }
  if (typeof showStatus === 'function') showStatus('元画像を読み込めませんでした。画像ファイルを再指定してください', true);
  return false;
}

function bdArrangeOptimal(padding) {
  bdArrangeByWidth(padding);
}

// --- ノード追加 ---
// テキスト未指定時は階層別スタイル管理ダイアログで設定された深さ 0 の defaultText を使用する。
// カード追加直後の自動インライン入力は行わない（ユーザー要望: ダブルクリックで編集に入る方式）。
function bdAddAt(x, y, text, opts) {
  if (bdDropboxReadOnly()) return null;
  const _bdAddAtPerf = typeof bdPerfStart === 'function' ? bdPerfStart('bdAddAt') : 0;
  if (typeof bdBeginFastBoardMutation === 'function') bdBeginFastBoardMutation();
  try {
    bdPushUndo();
    let resolvedText = text;
    if (resolvedText == null || resolvedText === '') {
      const depthStyles = typeof bdEnsureDepthStyles === 'function' ? bdEnsureDepthStyles() : (bd.depthStyles || []);
      resolvedText = depthStyles[0]?.defaultText || 'トピック';
    }
    const n = typeof bdCreateNodeWithStyle === 'function'
      ? bdCreateNodeWithStyle(resolvedText, x, y, opts)
      : bdNode(resolvedText, x, y, 160, 0, opts);
    bd.nodes.push(n);
    // 最初の1枚の全描画や親子・内包・外部参照の更新は従来どおり予約する。
    const appendResult = opts == null && bd.nodes.length > 1 && !n.parent && !n.contained
      && !n.container && !n.img && !n.link ? { rendered: false } : null;
    if (typeof bdAppendFastNode !== 'function' || !bdAppendFastNode(n, appendResult)) {
      if (typeof bdRequestFullRender === 'function') bdRequestFullRender('add-at-fallback');
      else bdRender();
    }
    if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(n.id, 'add-at', appendResult);
    if (typeof bdMarkExtrasDirty === 'function') bdMarkExtrasDirty({ minimap: true, boardUi: true, comments: [n.id] }, 'add-at');
    bdSelect(n.id);
    bdDirty();
    return n;
  } finally {
    if (typeof bdEndFastBoardMutation === 'function') bdEndFastBoardMutation();
    if (typeof bdPerfEnd === 'function') bdPerfEnd('bdAddAt', _bdAddAtPerf);
  }
}

// --- ズーム/パン ---
function bdZoom(delta) {
  bd.zoom = bdClampZoom(bd.zoom + delta);
  bdTransform();
}
function bdTransform() {
  const w = typeof bdGetBoardElement === 'function'
    ? bdGetBoardElement('world')
    : document.getElementById('bd-world');
  const c = typeof bdGetBoardElement === 'function'
    ? bdGetBoardElement('canvas')
    : document.getElementById('bd-canvas');
  const zoom = bdSafeZoom(bd.zoom);
  if (c) c.style.setProperty('--bd-current-zoom', String(zoom));
  if (w) w.style.setProperty('--bd-current-zoom', String(zoom));
  if (w) {
    if (bd.rotation && c) {
      // 回転あり: ビューポート中心を軸に回転（四隅の空白が出ない）
      const cx = c.clientWidth / 2, cy = c.clientHeight / 2;
      w.style.transform = `translate(${cx}px,${cy}px) rotate(${bd.rotation}deg) translate(${-cx}px,${-cy}px) translate(${bd.panX}px,${bd.panY}px) scale(${zoom})`;
    } else {
      w.style.transform = `translate(${bd.panX}px,${bd.panY}px) scale(${zoom})`;
    }
  }
  // スライダー・ラベル同期
  const zl = document.getElementById('bd-zoom-label');
  if (zl) zl.textContent = Math.round(bd.zoom * 100) + '%';
  const zs = document.getElementById('bd-zoom-slider');
  if (zs) {
    zs.value = Math.round(bd.zoom * 100);
    globalThis.GBUI?.refreshRangeFill?.(zs);
  }
  const rl = document.getElementById('bd-rot-label');
  if (rl) rl.textContent = Math.round(bd.rotation) + '°';
  const rs = document.getElementById('bd-rot-slider');
  if (rs) {
    rs.value = Math.round(bd.rotation);
    globalThis.GBUI?.refreshRangeFill?.(rs);
  }
  const annHost = (typeof bdGetBoardElement === 'function' ? bdGetBoardElement('canvas') : c) || c;
  if (annHost?._annBridge && typeof annHost._annBridge.updateSize === 'function') {
    annHost._annBridge.updateSize();
  }
  // パン/ズーム/回転に応じてビューワーパネルのミニマップ表示領域枠をリアルタイム同期する
  if (typeof bdUpdateMinimap === 'function') bdUpdateMinimap();
  if (typeof bdScheduleMassiveViewportSync === 'function') bdScheduleMassiveViewportSync();
}
// スクリーン座標→ワールド座標変換（回転対応）
function bdScreenToWorld(sx, sy, canvasOverride) {
  const canvas = canvasOverride || (typeof bdGetBoardElement === 'function'
    ? bdGetBoardElement('canvas')
    : document.getElementById('bd-canvas'));
  if (!canvas) return { x: sx, y: sy };
  const cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2;
  // スクリーン→キャンバスローカル座標
  const local = bdClientToCanvasLocal(sx, sy, canvas);
  let lx = local.x, ly = local.y;
  if (bd.rotation) {
    // ビューポート中心基準で逆回転
    lx -= cx; ly -= cy;
    const rad = -bd.rotation * Math.PI / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const rx = lx * cos - ly * sin, ry = lx * sin + ly * cos;
    lx = rx + cx; ly = ry + cy;
  }
  return { x: (lx - bd.panX) / bd.zoom, y: (ly - bd.panY) / bd.zoom };
}
function bdResetRotation() { bd.rotation = 0; bdTransform(); showStatus('回転をリセット'); }
function bdFitAll(_retryCount) {
  if (!bd.nodes.length) { bd.zoom=1; bd.panX=bd.panY=0; bd.rotation=0; bdTransform(); return; }
  const c=document.getElementById('bd-canvas');
  if (!c) return; // ボード DOM 未生成時 (非同期タブ切替中など) はスキップ
  // キャンバスがまだレイアウト前 (clientWidth/Height が 0) の場合、
  // ズーム計算が 0 になり最小倍率に張り付く不具合になる。
  // 次フレームで再試行する。最大 30 フレーム (約 500ms) で諦める。
  if (c.clientWidth <= 0 || c.clientHeight <= 0) {
    const next = (_retryCount || 0) + 1;
    if (next <= 30) requestAnimationFrame(() => bdFitAll(next));
    return;
  }
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
  const massiveFit = typeof bdIsMassiveBoardActive === 'function' && bdIsMassiveBoardActive();
  // contained カードは相対座標のため fit 計算から除外 (親の範囲は container の絶対座標で含まれる)
  bd.nodes.forEach(n => {
    if (n.contained) return;
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    const el = massiveFit ? null : document.getElementById('bdn-' + n.id);
    x1 = Math.max(x1, n.x + (el ? el.offsetWidth : (n._rw || n.w || 160)));
    y1 = Math.max(y1, n.y + (el ? el.offsetHeight : (n._rh || n.h || 40)));
  });
  if (!isFinite(x0) || !isFinite(y0)) { bd.zoom=1; bd.panX=bd.panY=0; bd.rotation=0; bdTransform(); return; }
  const cw=c.clientWidth, ch=c.clientHeight;
  const w=x1-x0+80, h=y1-y0+80;
  let fitW = w, fitH = h;
  if (bd.rotation) {
    const rad = Math.abs(bd.rotation) * Math.PI / 180;
    const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
    fitW = w * cos + h * sin;
    fitH = w * sin + h * cos;
  }
  bd.zoom = bdSafeZoom(Math.min(cw/fitW, ch/fitH, 1.5));
  bd.panX = (cw-w*bd.zoom)/2 - x0*bd.zoom + 40*bd.zoom;
  bd.panY = (ch-h*bd.zoom)/2 - y0*bd.zoom + 40*bd.zoom;
  bdTransform();
}

// --- 保存 ---
function bdAutoSave() {
  // 新規作成や移動で予約した保存が、後から始めた本文編集を終了しない。
  // 明示保存・文書切替は bdSave の確定処理を使い、タイマーだけ確定を待つ。
  if (bd.editing) {
    window._bdTimer = setTimeout(bdAutoSave, 500);
    return;
  }
  // M-026: 番号の無いリンク・画像カードがあれば、保存の前に通信しない照会1回で番号を引き、
  // 同じ保存で書く（照会が遅い時は上限時間で打ち切って保存する）。
  const pendingIds = typeof bdReferenceIdsBeforeAutoSave === 'function' ? bdReferenceIdsBeforeAutoSave(bd) : null;
  if (pendingIds) {
    const path = bd.path;
    const openSeq = bd._openSeq;
    const saveVersion = bd._topicSaveVersion;
    return pendingIds.then(() => {
      // 待つ間にボードの切替・別の保存があったら、ここからは保存しない（切替・明示保存が自分で保存する）。
      if (bd.path !== path || bd._openSeq !== openSeq) return false;
      if (bd._topicSaveVersion !== saveVersion && !bd.dirty) return true;
      if (bd.editing) {
        clearTimeout(window._bdTimer);
        window._bdTimer = setTimeout(bdAutoSave, 500);
        return false;
      }
      // 待つ間の編集で予約された自動保存も、この保存にまとめる（同じ内容を2回送らない）。
      clearTimeout(window._bdTimer);
      return bdSave();
    });
  }
  return bdSave();
}
function bdDirty() {
  if (bdDropboxReadOnly()) return;
  bd._topicMutationVersion = Number(bd._topicMutationVersion || 0) + 1;
  const _bdDirtyPerf = typeof bdPerfStart === 'function' ? bdPerfStart('bdDirty') : 0;
  bd.dirty=true; markAutoVersionDirty(bd.path, 'file'); clearTimeout(window._bdTimer); window._bdTimer=setTimeout(bdAutoSave,500);
  if (typeof bdPerfEnd === 'function') bdPerfEnd('bdDirty', _bdDirtyPerf);
}
function bdDropboxReadOnly() {
  return !!(bd.path && typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(bd.path));
}
// 工程2-C項目2: 保存応答/エラーが409（本物の競合）かどうかを判定する。
// gb-document-save-coordinator.js の _looksLikeConflictError と同じ契約
// （gb-app.part02.part01.js の apiFetch が enrichError 経由で
// error.status / error.meldexCode を付与する）。
function _bdLooksLikeConflictError(e) {
  return !!e && (e.status === 409 || e.meldexCode === 'etag_conflict');
}

function _bdShowConflictPending(documentKey, path) {
  window.MeldexConflictPendingBanner?.show?.(documentKey, {
    label: '競合を保留中',
    e2eId: 'board-conflict-pending-banner',
    onConfirm: () => { _bdReviewConflict(path, documentKey); },
  });
}

function _bdRestoreConflictReview(documentKey, record, path) {
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const current = coordinator?.getConflict?.(documentKey);
  if (coordinator && record) {
    if (!current || current.generation !== record.generation) return;
    coordinator.restoreConflict?.(documentKey, record);
  }
  _bdShowConflictPending(documentKey, path);
}

async function _bdReviewConflict(path, documentKey) {
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const record = coordinator?.requestConflictReview?.(documentKey) || null;
  if (coordinator && !record) return;
  const generation = record?.generation ?? null;
  window.MeldexConflictPendingBanner?.hide?.(documentKey);
  try {
    const keepLocal = typeof cfConfirm === 'function'
      ? await cfConfirm('このボードは他の場所で更新されています。今の編集内容で上書きしますか？（キャンセルすると最新版を読み込み、今の編集内容は失われます）')
      : false;
    if (bd.path !== path) {
      _bdRestoreConflictReview(documentKey, record, path);
      return;
    }
    if (keepLocal) {
      const markdown = bdToMd();
      const savedNodeIds = new Set((bd.nodes || []).map(node => node.id));
      const result = await apiPut('/file?path=' + encodeURIComponent(path), {
        content: markdown,
        force_overwrite: true,
      });
      if (result?.queued || result?.missing || result?.skipped) throw new Error('ボードの上書き保存が完了していません');
      const resolved = coordinator?.resolveConflict?.(documentKey, generation);
      if (coordinator && !resolved) {
        throw new Error('ボードの競合状態が更新されたため、上書き結果を確定できません');
      }
      if (bd.path === path) {
        bd._topicSaveVersion = Number(bd._topicSaveVersion || 0) + 1;
        bd.lastSavedEtag = result?.etag || bd.lastSavedEtag || '';
        bd.lastSavedTransportRevision = coordinator
          ? coordinator.normalizeTransportRevision(coordinator.currentTransportName(), result?.transport_revision || result?.etag || '')
          : (result?.transport_revision || result?.etag || '');
        coordinator?.bindDocumentIdentity?.(path, result);
        bd.dirty = bdToMd() !== markdown;
        bd._lastSavedNodeIds = savedNodeIds;
        if (bd.dirty) window.MeldexDraftRecovery?.queueDraft?.(path, bdToMd(), bd.lastSavedEtag);
        else await window.MeldexDraftRecovery?.markSynced?.(path);
      }
      if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
      showStatus('自分の編集でボードを上書き保存しました');
      return;
    }
    await window.MeldexDraftRecovery?.saveDraft?.(path, bdToMd(), bd.lastSavedEtag || '');
    const title = document.getElementById('bd-title')?.textContent || path.split('/').pop();
    const opened = await bdOpenBoard(title, path, {
      skipDirtySave: true,
      skipNavPush: true,
      skipRecent: true,
      skipAutoVersion: true,
      conflictGeneration: generation,
    });
    if (!opened) throw new Error('board reload failed');
    showStatus('最新のボードを読み込みました');
  } catch (_) {
    _bdRestoreConflictReview(documentKey, record, path);
    showStatus('ボードの競合を解決できませんでした', true);
  }
}

async function bdSave() {
  if (bdDropboxReadOnly()) return false;
  const nativeDestination = window.BoardStandaloneFS?.nativeBoardDestination?.();
  const currentDestination = window.MeldexBoardStandalone?.saveDestination?.();
  const openSeqBeforeTitle = bd._openSeq;
  if (bd._titleMutation) {
    await bd._titleMutation.promise;
    if (bd._openSeq !== openSeqBeforeTitle) return false;
  }
  // 改名と本文保存が、同じファイルの版を互いに古くしないようにする。
  const operations = bd._saveOperations instanceof Set ? bd._saveOperations : (bd._saveOperations = new Set());
  let settled;
  const operation = { path: bd.path, promise: new Promise(resolve => { settled = resolve; }) };
  operations.add(operation);
  try {
  // シート欄のフォーカス中の入力も、純粋なスナップショットとは分けて保存前に確定する。
  window.MeldexBoardTopicIntegration?.commitPendingEdits?.(bd);
  if (bd.editing && typeof bdFinishEdit === 'function') bdFinishEdit();
  // レイアウト要求を保存より先に同期確定する。タブ／ボード切替も bdSave を経由するため、
  // デバウンス中の古い座標を保存してから画面を切り替える競合をここで一元的に防ぐ。
  if (typeof bdFlushAutoLayouts === 'function') bdFlushAutoLayouts({ force: true });
  const savePath = bd.path;
  let reservedDraftAtRequest = bd._draftReservationPath === savePath ? bd._draftReservationContent : undefined;
  if (!savePath) return true;
  if (Array.isArray(bd._loadDamage) && bd._loadDamage.length) {
    showStatus(typeof _bdLoadDamageMessage === 'function'
      ? _bdLoadDamageMessage(bd._loadDamage)
      : 'ボードの一部が壊れているため、保存を止めています', true);
    return false;
  }
  if (typeof _bdCanSaveCurrentBoardPath === 'function' && !_bdCanSaveCurrentBoardPath(savePath)) {
    showStatus('ボード保存を中止しました: ボードとして開いたMarkdownファイルではありません', true);
    return false;
  }
  const recoveryScope = () => {
    try { return JSON.stringify(window.MeldexRuntimeAdapter?.getWorkspaceState?.() || null); }
    catch (_) { return undefined; }
  };
  const recoveryScopeAtRequest = recoveryScope();
  const openSeqAtRequest = bd._openSeq;
  let markdown = bdToMd();
  let pendingNodeTextWrites = typeof bdWaitPendingNodeTextWrites === 'function'
    ? bdWaitPendingNodeTextWrites(bd.nodes) : null;
  while (pendingNodeTextWrites) {
    if (!await pendingNodeTextWrites) return false;
    if (bd.path !== savePath || bd._openSeq !== openSeqAtRequest || recoveryScope() !== recoveryScopeAtRequest) return false;
    window.MeldexBoardTopicIntegration?.commitPendingEdits?.(bd);
    markdown = bdToMd();
    pendingNodeTextWrites = bdWaitPendingNodeTextWrites(bd.nodes);
  }
  if (bd.path !== savePath || bd._openSeq !== openSeqAtRequest || recoveryScope() !== recoveryScopeAtRequest) return false;
  if (!bd.editing && reservedDraftAtRequest && bd._draftReservationContent === reservedDraftAtRequest) {
    // Commit/layout may have changed geometry since the live-input snapshot.
    // Preserve the exact attempted document, while a later input keeps its own reservation.
    reservedDraftAtRequest = markdown;
    bd._draftReservationContent = markdown;
    window.MeldexDraftRecovery?.reserveDraft?.(savePath, markdown, bd.lastSavedEtag || '');
  }
  const prevIds = bd._lastSavedNodeIds || new Set();
  const currIds = new Set((bd.nodes || []).map(n => n.id));
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const documentKey = coordinator ? coordinator.documentKeyForPath(savePath) : savePath;
  const transportRevisionAtRequestTime = bd.lastSavedTransportRevision || bd.lastSavedEtag || '';
  const sendFn = (previousResult) => {
    if (currentDestination && !currentDestination()) throw new Error('ボードの保存先が変わりました');
    const chainedRevision = previousResult?.transport_revision || previousResult?.etag || '';
    const revisionForWrite = chainedRevision && coordinator
      ? coordinator.normalizeTransportRevision(coordinator.currentTransportName(), chainedRevision)
      : transportRevisionAtRequestTime;
    // Native board drafts own retries. A second outbox replay would bypass bdSave
    // and lose the published revision needed by the next edit.
    return apiPut('/file?path=' + encodeURIComponent(savePath), {
      ...nativeDestination,
      content: markdown,
      if_match_etag: revisionForWrite && coordinator
        ? coordinator.revisionTokenForWrite(revisionForWrite, coordinator.currentTransportName())
        : (chainedRevision || bd.lastSavedEtag || ''),
      transport_revision: revisionForWrite || '',
      skip_if_missing: true,
    }, nativeDestination ? { requireRemoteCommit: true } : undefined);
  };
  try {
    // 工程2-C項目2: 500ms自動保存・切替/閉じる保存（いずれもbdSave経由）を
    // 文書単位single-flightへ接続する。coordinator未ロード時は従来通り直接送信する
    // （フォールバック。単独版の一部読込順で発生し得るため黙って壊さない）。
    const savePromise = coordinator
      ? coordinator.requestSave(documentKey, bd, savePath, markdown, sendFn, { reason: 'board-auto' })
      : sendFn();
    // 30秒たっても保存が終わらない時は、問題の自己記録に残し、状態表示で知らせる（シートと同じ仕組み。M-014）。
    window.MeldexDiagnostics?.watchSheetTask?.('board.save', savePath, savePromise, { label: 'ボードの保存' });
    const saveResult = await savePromise;
    if (bd.path !== savePath || bd._openSeq !== openSeqAtRequest || recoveryScope() !== recoveryScopeAtRequest) return true;
    if (saveResult?.conflictPending) {
      // conflict-pending中はコーディネーターがネットワーク送信自体をスキップしている。
      // 何も送っていないため dirty のまま維持し、バナーだけ最新化する。
      window.MeldexDraftRecovery?.queueDraft?.(savePath, markdown, bd.lastSavedEtag || '');
      _bdShowConflictPending(documentKey, savePath);
      return false;
    }
    if (saveResult?.skipped || saveResult?.missing) {
      showStatus('ボード保存を中止しました: ファイルが見つかりません', true);
      return false;
    }
    if (saveResult?.queued) {
      showStatus('ボードは未保存です。接続後に再試行します', true);
      return false;
    }
    // 下書きの後片づけで待つ前に、保存前の読込結果を無効にする。
    // dirty を外してから呼出元へ戻るまでにも、古い読込が届くことがある。
    bd._topicSaveVersion = Number(bd._topicSaveVersion || 0) + 1;
    if (saveResult?.etag) bd.lastSavedEtag = saveResult.etag;
    if (saveResult?.board_file_revision) bd._nativeFileRevision = saveResult.board_file_revision;
    if (coordinator && (saveResult?.transport_revision || saveResult?.etag)) {
      bd.lastSavedTransportRevision = coordinator.normalizeTransportRevision(
        coordinator.currentTransportName(),
        saveResult.transport_revision || saveResult.etag,
      );
      coordinator.bindDocumentIdentity(savePath, saveResult);
    } else if (!coordinator && (saveResult?.transport_revision || saveResult?.etag)) {
      // 保存の調整役を読み込まない単独ボードアプリでも、次の保存の版を新しくする（古い版のままだと
      // 2回目以降の保存が「if_match_etagとtransport_revisionが一致しません」ですべて失敗していた。M-014）。
      bd.lastSavedTransportRevision = saveResult.transport_revision || saveResult.etag;
    }
    const unchanged = bdToMd() === markdown;
    if (unchanged) {
      bd.dirty=false;
      if (!bd.editing) await window.MeldexDraftRecovery?.markSynced?.(savePath, reservedDraftAtRequest || markdown);
    } else {
      // 保存の応答を待つ間の編集や寸法確定を取り残さない。
      // 応答が古いスナップショットの成功でも、最新状態を改めて保存する。
      clearTimeout(window._bdTimer);
      window._bdTimer = setTimeout(bdAutoSave, 500);
    }
    bd._lastSavedNodeIds = currIds;
    showStatus('ボードを保存しました', false, { passiveSave: true });
    // カード削除検知 → 該当コメントを孤児化 (annotation_unification_plan.md §5.3)
    const removed = [...prevIds].filter(id => !currIds.has(id));
    if (removed.length > 0 && typeof apiPost === 'function') {
      const path = savePath;
      removed.forEach(id => {
        apiPost('/annotations/orphan-by-target', {
          target_kind: 'board_card',
          target_file: path,
          item_id: id,
          cascade_container: true,
        }).catch(() => {});
      });
    }
    return true;
  } catch(e) {
    if (bd.path !== savePath || bd._openSeq !== openSeqAtRequest || recoveryScope() !== recoveryScopeAtRequest) return false;
    const detail = String(e?.message || e || '不明なエラー');
    if (_bdLooksLikeConflictError(e)) {
      // 工程2-A/2-Cと同じ契約: 409を受けた文書をconflict-pendingへ遷移させ、
      // 以後の自動保存（500msタイマー）をコーディネーター入口で止める。
      coordinator?.reportConflict?.(documentKey, {
        path: savePath,
        localMd: markdown,
        localEtag: bd.lastSavedTransportRevision || bd.lastSavedEtag || '',
        serverDetail: (e && e.meldexDetail && typeof e.meldexDetail === 'object') ? e.meldexDetail : null,
      });
      window.MeldexDraftRecovery?.saveDraft?.(savePath, markdown, bd.lastSavedEtag || '');
      _bdShowConflictPending(documentKey, savePath);
      showStatus('ボードは上書きされていません。別の端末で更新されています。最新のボードを開き直してから編集内容を反映してください', true);
    } else {
      // 保存の失敗は問題の自己記録に残す（ボードの保存は /file なので、通信の失敗からの自動の記録には載らない）。
      window.MeldexDiagnostics?.recordSheetIncident?.('save-failed', {
        op: 'board.save', endpoint: '/file', method: 'PUT', status: Number(e?.status || e?.httpStatus || 0) || 0,
        errorType: String(e?.name || 'Error').slice(0, 60), sheet: savePath,
      });
      // A signature/storage failure must retain the unsaved cards as a local
      // recovery draft. This does not mark the Cloud document as saved.
      if (bd.path === savePath && recoveryScopeAtRequest !== undefined && recoveryScope() === recoveryScopeAtRequest) {
        await window.MeldexDraftRecovery?.saveDraft?.(savePath, markdown, bd.lastSavedEtag || '');
      }
      showStatus('ボードを保存できません: ' + detail, true);
    }
    return false;
  }
  } finally {
    operations.delete(operation);
    settled();
    if (bd._saveOperations === operations && !operations.size) delete bd._saveOperations;
  }
}

// --- コピー&ペースト ---
let _bdClipboard = [];
let _bdClipboardConnections = [];
function bdCopy() {
  if (bd.selected.size===0) return;
  _bdClipboard = [...bd.selected].map(id => {
    const n = bd.nodes.find(v=>v.id===id); if (!n) return null;
    const copy = JSON.parse(JSON.stringify(n));
    if (n.contained) {
      const pos = typeof bdAbsolutePosition === 'function' ? bdAbsolutePosition(n) : null;
      if (pos) {
        copy._bdCopyAbsX = pos.x;
        copy._bdCopyAbsY = pos.y;
      }
    }
    return copy;
  }).filter(Boolean);
  const selIds = new Set(_bdClipboard.map(n => n.id));
  _bdClipboardConnections = bd.connections
    .filter(c => selIds.has(c.from) && selIds.has(c.to))
    .map(c => JSON.parse(JSON.stringify(c)));
  window.MeldexBoardTransfer?.captureBoardCopy?.(_bdClipboard);
  showStatus(_bdClipboard.length + '\u4ef6\u306e\u30ab\u30fc\u30c9\u3092\u30b3\u30d4\u30fc\u3057\u307e\u3057\u305f');
}
function bdCloneNodesWithOffset(sourceNodes, offset) {
  const idMap = {};
  const sourceIdSet = new Set((sourceNodes || []).map(n => n?.id).filter(Boolean));
  const newNodes = (sourceNodes || []).map(n => {
    const {id: _id, x: _x, y: _y, tags: _tags, _bdCopyAbsX, _bdCopyAbsY, ...rest} = JSON.parse(JSON.stringify(n));
    const parentCopied = !!(n.contained && n.parent && sourceIdSet.has(n.parent));
    const copyAbsX = Number.isFinite(+_bdCopyAbsX) ? +_bdCopyAbsX : null;
    const copyAbsY = Number.isFinite(+_bdCopyAbsY) ? +_bdCopyAbsY : null;
    const nextX = parentCopied ? n.x : ((n.contained && copyAbsX != null) ? copyAbsX + offset : n.x + offset);
    const nextY = parentCopied ? n.y : ((n.contained && copyAbsY != null) ? copyAbsY + offset : n.y + offset);
    const nn = bdNode(n.text, nextX, nextY, n.w, n.h, {...rest, markers: n.markers ? {...n.markers} : undefined});
    idMap[n.id] = nn.id;
    return nn;
  });
  // parent参照を新IDにリマップ（コピー元に含まれない親は解除）
  newNodes.forEach((nn, idx) => {
    const source = sourceNodes[idx];
    const mappedParent = source?.parent ? (idMap[source.parent] || '') : '';
    const keepContained = !!(source?.contained && mappedParent);
    // 親が未コピーで contained を解除する場合、相対座標 → 絶対座標に変換
    if (source?.contained && !mappedParent) {
      const pos = Number.isFinite(+source._bdCopyAbsX) && Number.isFinite(+source._bdCopyAbsY)
        ? { x: +source._bdCopyAbsX, y: +source._bdCopyAbsY }
        : (typeof bdAbsolutePosition === 'function' ? bdAbsolutePosition(source) : null);
      if (pos) { nn.x = pos.x + offset; nn.y = pos.y + offset; }
    }
    nn.parent = mappedParent;
    nn.contained = keepContained;
  });
  return { newNodes, idMap };
}

function bdPaste() {
  if (bdDropboxReadOnly()) return;
  if (!_bdClipboard.length) return;
  bdPushUndo();
  const offset = 30;
  const { newNodes, idMap } = bdCloneNodesWithOffset(_bdClipboard, offset);
  bd.nodes.push(...newNodes);
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  const newConnectionIds = [];
