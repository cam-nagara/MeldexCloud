  OUTLINER_CONFLICT_PATHS.clear();
  _registerOutlinerConflictPaths(visibleRoots);
  if (typeof _registerFileIds === 'function') _registerFileIds(visibleRoots);

  // 各ルートを通常のフォルダノードとしてツリーに追加（_isRootフラグ付き）
  const fragment = document.createDocumentFragment();
  for (const rootItem of rootItems) {
    fragment.appendChild(createTreeNodeFromBrowse(rootItem, rootItem.path));
  }
  el.appendChild(fragment);
  window.dispatchEvent(new CustomEvent('meldex:outliner-rendered'));
  // ルート直下のマニュアル並び順を復元
  const rootSort = getSortForFolder('_root');
  if (rootSort.sort === 'manual') applyManualSort(el, '_root');
  else {
    const nodes = [...el.querySelectorAll(':scope > .tree-node')];
    nodes.sort((a, b) => compareItemsForFolderSort(a._nodeData, b._nodeData, rootSort.sort, rootSort.order));
    nodes.forEach(node => el.appendChild(node));
  }
}

let draggedNode = null;
let draggedNodes = null; // 複数選択D&D用
let outlinerDragHasUnmountedItems = false;
let _treeClickScrollLock = 0; // ツリークリック中のスクロール復元抑止（参照カウント）
// 旧・行クリック抑止のための暫定フラグはフォルダツリー改修Phase 2
// （矩形選択が.tree-node-row内から開始されなくなった）で撤去済み。
// 計画: app/docs/folder-tree-thumbnail-large-branch-interaction-plan-2026-07-31.md §2.5・§4.1-2

// === ツリーノードクリック時のスクロール位置保護 ===
// ツリークリックでフォルダツリーペインがアクティブ化されても、
// navPush → render() でタイプ変更時にスクロールがリセットされる可能性がある。
// render() 内の位置保護に加え、同じクリック処理内でだけ位置を復元する。
function _treeScrollGuardRestore() {
  const el = document.getElementById('tree-scroll-container');
  if (!el) return;
  // 今回のpointerdownで採取した位置だけを使い、後続フレームへ復元を予約しない。
  const saved = el._savedScrollTop;
  if (Number.isFinite(saved) && _treeClickScrollLock > 0 && Math.abs(el.scrollTop - saved) > 1) {
    el.scrollTop = saved;
  }
}
// pointerdown 時にスクロール位置を保存（render() の保護と二重だが安全網）
(function initTreeScrollGuard() {
  const scroller = document.getElementById('tree-scroll-container');
  if (!scroller) return;
  scroller.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (!e.target.closest('.tree-node-row, .fav-item')) return;
    // 先頭(0)も今回のクリック位置。以前の正の値を残すと、先頭のクリックでそこへ飛ぶ。
    scroller._savedScrollTop = scroller.scrollTop;
    _treeClickScrollLock++;
    setTimeout(() => { _treeClickScrollLock = Math.max(0, _treeClickScrollLock - 1); }, 1500);
  });
})();

function _getTreeSelectionScope(nodeEl) {
  if (nodeEl?.closest('#body-home')) return '#body-home';
  if (nodeEl?.closest('#body-workspaces')) return '#body-workspaces';
  return '#outliner-tree';
}

function _getVisibleTreeNodes(scopeSelector) {
  return String(scopeSelector || '#outliner-tree')
    .split(',')
    .map(scope => scope.trim())
    .filter(Boolean)
    .flatMap(scope => [...document.querySelectorAll(`${scope} .tree-node`)])
    .filter((node, index, nodes) => nodes.indexOf(node) === index && node.getClientRects().length > 0);
}

// 複数選択管理
// 「現在選択中」の色は、ツリー本体と最近使った項目／お気に入りを横断して一つだけにする。
// data-active-workspace は接続先を表す別状態なので、ここでは変更しない。
function clearSidebarShortcutSelection() {
  document.querySelectorAll('#body-recent .fav-item.selected, #body-favorites .fav-item.selected')
    .forEach(el => el.classList.remove('selected'));
  window._meldexSidebarShortcutSelectionPath = '';
}

function clearTreeVisibleSelection() {
  if (typeof treeSelection !== 'undefined') treeSelection.clear();
  document.querySelectorAll('.tree-node-row.active').forEach(row => row.classList.remove('active'));
}

function _captureTreeClickSelection() {
  const paths = new Set([...treeSelection.items].map(node => node._nodeData?.path).filter(Boolean));
  window.GBOutlinerVirtualRender?.activeContainers().forEach(container => {
    for (const path of container._virtualState?.selectedIds.values() || []) paths.add(path);
  });
  return { paths: [...paths], anchor: treeSelection._lastClickedPath };
}

// 選択の記録（取り消し・やり直し用）は、記録した時のパスを持つ。その後に名前が変わった項目も同じ項目として
// 選び直せるよう、名前の変更の前後のパスを対で覚える（最近の200件）。覚えていないと、選択の変更を取り消した時に
// 直前に選んでいた項目が改名済みだと、何も選ばれていない状態になっていた。
const _treeSelectionRenamePairs = [];
function _noteTreeSelectionRename(oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath) return;
  _treeSelectionRenamePairs.push([oldPath, newPath]);
  if (_treeSelectionRenamePairs.length > 200) _treeSelectionRenamePairs.shift();
}
function _treeSelectionRenamedPaths(path) {
  const seen = new Set([path]);
  const queue = [path];
  while (queue.length) {
    const current = queue.pop();
    for (const [from, to] of _treeSelectionRenamePairs) {
      const other = from === current ? to : to === current ? from : null;
      if (other && !seen.has(other)) { seen.add(other); queue.push(other); }
    }
  }
  seen.delete(path);
  return seen;
}

function _restoreTreeClickSelection(snapshot) {
  clearTreeVisibleSelection();
  const pending = new Set(snapshot.paths);
  let anchor = null;
  const nodes = _treeSelectionRenamePairs.length ? new Map() : null;
  document.querySelectorAll('.tree-node').forEach(node => {
    const path = node._nodeData?.path;
    if (nodes && path && !nodes.has(path)) nodes.set(path, node);
    if (pending.delete(path)) treeSelection.add(node);
    if (path === snapshot.anchor) anchor = node;
  });
  if (nodes) {
    const renamedNode = path => {
      for (const other of _treeSelectionRenamedPaths(path)) if (nodes.has(other)) return nodes.get(other);
      return null;
    };
    for (const path of [...pending]) {
      const node = renamedNode(path);
      if (node) { pending.delete(path); treeSelection.add(node); }
    }
    if (!anchor && snapshot.anchor) anchor = renamedNode(snapshot.anchor);
  }
  const virtual = window.GBOutlinerVirtualRender;
  for (const path of pending) virtual?.containerForPath(path)?._virtualState?.selectedIds.add(path);
  treeSelection.lastClicked = anchor;
  if (!anchor) treeSelection._lastClickedPath = snapshot.anchor;
}

document.addEventListener('click', event => {
  const target = event.target;
  if (!target?.closest?.('#tree-scroll-container') || event.button !== 0 || event.detail > 1
      || target.closest('button, a, input, textarea, select, [contenteditable], .tree-toggle, .fav-item')) return;
  const row = target.closest('.tree-node-row');
  if (!row && !target.matches('#tree-scroll-container, #outliner-tree, .tree-children')) return;
  const before = _captureTreeClickSelection();
  if (!row && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    clearTreeVisibleSelection();
    treeSelection.lastClicked = null;
  }
  queueMicrotask(() => {
    const after = _captureTreeClickSelection();
    if (JSON.stringify(before.paths) !== JSON.stringify(after.paths)) {
      historyPush('フォルダツリー: 選択を変更', () => _restoreTreeClickSelection(before), () => _restoreTreeClickSelection(after));
    }
  });
}, true);

function beginTreeVisibleSelection(options) {
  clearSidebarShortcutSelection();
  // Ctrl/Meta/Shift はツリー内の複数選択を保つため、ツリー選択そのものは呼出元へ任せる。
  if (!options?.preserveTreeSelection) clearTreeVisibleSelection();
}

window.MeldexVisibleSelection = Object.freeze({
  clearShortcuts: clearSidebarShortcutSelection,
  clearTree: clearTreeVisibleSelection,
  beginTree: beginTreeVisibleSelection,
});

const treeSelection = {
  items: new Set(),  // Set of .tree-node elements
  _lastClicked: null,
  // lastClickedの安定パス（ファイルパス）。仮想化フォルダ(150件超)ではスクロールで
  // lastClickedがDOMからアンマウントされ得るため（gb-outliner-virtual-render.js）、
  // DOM参照が切れてもrangeTo()が復元できるよう、代入のたびに併記保持する
  // （下のlastClickedゲッター/セッター経由で、既存の全代入箇所を変更せず自動追従する）。
  _lastClickedPath: null,
  _lastClickedScope: null,
  get lastClicked() { return this._lastClicked; },
  set lastClicked(nodeEl) {
    this._lastClicked = nodeEl;
    this._lastClickedPath = (nodeEl && nodeEl._nodeData && nodeEl._nodeData.path) || null;
    this._lastClickedScope = nodeEl ? _getTreeSelectionScope(nodeEl) : null;
  },
  clear() {
    this.items.forEach(n => n.querySelector('.tree-node-row')?.classList.remove('selected'));
    this.items.clear();
  },
  add(nodeEl) {
    if (!nodeEl || nodeEl.inert || nodeEl.classList.contains('tree-node-pending-create')) return;
    this.items.add(nodeEl);
    nodeEl.querySelector('.tree-node-row')?.classList.add('selected');
  },
  remove(nodeEl) {
    this.items.delete(nodeEl);
    nodeEl.querySelector('.tree-node-row')?.classList.remove('selected');
  },
  has(nodeEl) { return this.items.has(nodeEl); },
  toggle(nodeEl) { this.has(nodeEl) ? this.remove(nodeEl) : this.add(nodeEl); },
  // Shiftクリック: 同じツリー内の可視ノードだけを対象に範囲選択
  rangeTo(nodeEl) {
    const scopeSelector = _getTreeSelectionScope(nodeEl);
    if (!this.lastClicked || this._lastClickedScope !== scopeSelector) {
      this.clear();
      this.add(nodeEl);
      return;
    }
    const allRows = _getVisibleTreeNodes(scopeSelector);
    const from = allRows.indexOf(this.lastClicked);
    const to = allRows.indexOf(nodeEl);
    if (from < 0 || to < 0) {
      // DOM当たり判定(_getVisibleTreeNodes)で見つからない: 仮想化コンテナ内でアンカー
      // (lastClicked)がスクロールによりアンマウント済みの可能性がある。安定パスと
      // 論理モデル(GBOutlinerVirtual)で範囲を復元できるか試み、駄目なら単一選択へ。
      if (this._virtualRangeTo(nodeEl)) return;
      this.clear();
      this.add(nodeEl);
      return;
    }
    this.clear();
    const [start, end] = from < to ? [from, to] : [to, from];
    for (let i = start; i <= end; i++) this.add(allRows[i]);
  },
  // 仮想化コンテナ内でのDOM当たり判定失敗時の範囲選択復元（rangeTo()専用の内部ヘルパー）。
  // 起点(lastClicked)・終点(nodeEl)の両方が「同一の」仮想化コンテナに属する場合のみ対応し、
  // それ以外（非仮想化フォルダ・別コンテナ間・所属不明）はfalseを返して既存の単一選択
  // フォールバックに委ねる。範囲確定時、マウント済み行はtreeSelection経由（DOMクラスも
  // 更新）、未マウント行は矩形選択(applyLassoSelection)と同じ流儀でstate.selectedIdsへ
  // 直接安定IDを積む（再マウント時に自動復元される）。
  _virtualRangeTo(nodeEl) {
    const vr = window.GBOutlinerVirtualRender;
    if (!vr || typeof vr.containerForPath !== 'function') return false;
    const anchorPath = this._lastClickedPath;
    const targetPath = nodeEl && nodeEl._nodeData && nodeEl._nodeData.path;
    if (!anchorPath || !targetPath) return false;
    const childrenDiv = vr.containerForPath(anchorPath);
    if (!childrenDiv || childrenDiv !== vr.containerForPath(targetPath)) return false;
    const state = childrenDiv._virtualState;
    if (!state) return false;
    const fromIdx = state.flat.findIndex(entry => entry.id === anchorPath);
    const toIdx = state.flat.findIndex(entry => entry.id === targetPath);
    if (fromIdx < 0 || toIdx < 0) return false;
    this.clear();
    const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
    for (let i = start; i <= end; i++) {
      const entry = state.flat[i];
      const path = entry && entry.data && entry.data.path;
      if (!path || (typeof isOutlinerCopyPendingPath === 'function' && isOutlinerCopyPendingPath(path))) continue;
      const mountedEl = state.mountedById.get(path);
      if (mountedEl) this.add(mountedEl);
      else state.selectedIds.add(path);
    }
    return true;
  },
  getNodeData() { return [...this.items].filter(n => !n.inert && !n.classList.contains('tree-node-pending-create')).map(n => n._nodeData).filter(Boolean); },
};

function _treeAncestorPathKey(path) {
  const segments = [];
  for (const segment of String(path || '').replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/').toLowerCase();
}

function _treeNodeIsAncestor(parentNode, childNode) {
  if (!parentNode || !childNode || parentNode === childNode) return false;
  const parentKey = _treeAncestorPathKey(parentNode._nodeData?.path);
  const childKey = _treeAncestorPathKey(childNode._nodeData?.path);
  return !!parentKey && !!childKey && childKey.startsWith(parentKey + '/');
}

function _treeWithoutSelectedDescendants(rows, pathOf, origin) {
  if (rows.length < 2) return rows;
  const originKey = _treeAncestorPathKey(origin);
  const candidates = rows.map(row => [row, _treeAncestorPathKey(pathOf(row))])
    .filter(([, key]) => !key || !originKey.startsWith(key + '/'));
  const keys = new Set(candidates.map(([, key]) => key));
  return candidates.filter(([, key]) => {
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
      if (keys.has(key.slice(0, slash))) return false;
    }
    return true;
  }).map(([row]) => row);
}

function _outlinerExternalDragItems(event, payloadOverride) {
  let payload = payloadOverride || null;
  try {
    if (!payload) {
      const raw = event?.dataTransfer?.getData?.('application/x-meldex-node') || '';
      payload = raw ? JSON.parse(raw) : null;
    }
  } catch {
    payload = null;
  }
  if (!payload) payload = window._gbFolderViewDragPayload || null;
  const rows = Array.isArray(payload?.items) ? payload.items : (payload?.path ? [payload] : []);
  const sourceSurface = payload?.sourceSurface || '';
  const seen = new Set();
  const distinct = rows.map(row => ({
    name: row?.name || '',
    path: row?.path || '',
    type: row?.type || 'file',
    linked: !!row?.linked,
    provider_id: row?.provider_id || '',
    sourceSurface: row?.sourceSurface || sourceSurface || 'main',
  })).filter(row => {
    const key = String(row.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return _treeWithoutSelectedDescendants(distinct, row => row.path);
}

// dragover 用のドラッグ内容（M-027）。同じ文字列・同じ保持オブジェクトなら、読み直さずに前回の結果を使う。
const _outlinerOverItemsMemo = { raw: null, payload: null, items: null };
const _outlinerInternalSourcesMemo = { nodes: null, node: null, sources: null };
function _outlinerExternalDragItemsForOver(event) {
  let raw = '';
  try { raw = event?.dataTransfer?.getData?.('application/x-meldex-node') || ''; } catch { raw = ''; }
  const payload = raw ? null : (outlinerDragHasUnmountedItems
    ? window._gbOutlinerDragPayload : window._gbFolderViewDragPayload || null);
  const memo = _outlinerOverItemsMemo;
  if (memo.items && memo.raw === raw && memo.payload === payload) return memo.items;
  let parsed = null;
  if (raw) { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
  const items = Object.freeze(_outlinerExternalDragItems(event, parsed || payload));
  memo.raw = raw; memo.payload = payload; memo.items = items;
  return items;
}
function _outlinerInternalSourcesForOver() {
  const memo = _outlinerInternalSourcesMemo;
  const nodes = typeof draggedNodes !== 'undefined' ? draggedNodes : null;
  const node = typeof draggedNode !== 'undefined' ? draggedNode : null;
  if (memo.sources && memo.nodes === nodes && memo.node === node && (!nodes || memo.length === nodes.length)) return memo.sources;
  memo.nodes = nodes; memo.node = node; memo.length = nodes ? nodes.length : 0;
  memo.sources = Object.freeze((nodes || [node]).map(entry => entry?._nodeData).filter(Boolean));
  return memo.sources;
}
function _outlinerForgetOverItems() {
  _outlinerOverItemsMemo.raw = null; _outlinerOverItemsMemo.payload = null; _outlinerOverItemsMemo.items = null;
  _outlinerInternalSourcesMemo.nodes = null; _outlinerInternalSourcesMemo.node = null; _outlinerInternalSourcesMemo.sources = null;
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  ['dragstart', 'dragend', 'drop'].forEach(type => document.addEventListener(type, _outlinerForgetOverItems, true));
}

// ツリーの行のドロップ先の印（上の線・下の線・枠）。今付けている行だけを外して付け替える（M-027）。
// position が空なら外す。他の処理が clearDragIndicators で外した時も、次の dragover で付け直す。
let _outlinerDropRowMark = null;
function _outlinerMarkDropRow(row, position) {
  if (!_outlinerDropRowMark && typeof MeldexDnD !== 'undefined' && MeldexDnD.createDropMark) {
    _outlinerDropRowMark = MeldexDnD.createDropMark();
  }
  const className = position ? 'drag-over-' + position : '';
  if (_outlinerDropRowMark) {
    // 家フォルダの枠（clearDragIndicators と同じ後始末）。インラインの値を読むだけなのでレイアウトは起きない
    const home = document.getElementById('body-home');
    if (home && home.style.outline) home.style.outline = '';
    _outlinerDropRowMark.set(row, className);
    return;
  }
  clearDragIndicators();
  if (row && className) row.classList.add(className);
}
function _outlinerClearDropRow(row) {
  if (_outlinerDropRowMark && (!row || _outlinerDropRowMark.element === row)) _outlinerDropRowMark.clear();
  if (row?.matches('.drag-over-above,.drag-over-below,.drag-over-inside')) {
    row.classList.remove('drag-over-above', 'drag-over-below', 'drag-over-inside');
  }
}

// ドロップ位置の判定（UI共通ルール §19 ツリーD&D）:
// - フォルダ・シート（中へ入れられる行）だけが 'inside'（行を囲む枠）になる。
//   上25%=上の線 / 中央=枠 / 下25%=下の線。展開中は下側も枠にする
//   （行の下端の線は最初の子の直前と重なり「フォルダの後ろ」と誤読されるため）。
// - ファイル行は上半分=上の線 / 下半分=下の線だけで、枠にはならない。
function _outlinerRowDropPosition(event, row, item) {
  const container = item.type === 'folder' || item.type === 'database';
  if (item._isRoot || item._form_parent_path || (event.altKey && container)) return 'inside';
  // 行の矩形はドロップ先に入った時とスクロール・寸法変更の後だけ読む（M-027）
  const rect = typeof MeldexDnD !== 'undefined' && MeldexDnD.cachedRect ? MeldexDnD.cachedRect(row) : row.getBoundingClientRect();
  const fraction = (event.clientY - rect.top) / Math.max(1, rect.height);
  if (container) {
    const expanded = row.querySelector(':scope > .tree-toggle')?.dataset?.expanded === 'true';
    if (fraction >= 0.25 && (expanded || fraction <= 0.75)) return 'inside';
  }
  return fraction < 0.5 ? 'above' : 'below';
}

// ドラッグ中に閉じたフォルダの枠表示が続いたら、そのフォルダを展開する。
// dragover は同じ行で連続発火するため、同じ行なら既存タイマーを維持する（毎回作り直さない）。
const OUTLINER_DRAG_EXPAND_DELAY_MS = 700;
let _outlinerDragExpandState = null;

function _cancelOutlinerDragExpand(row) {
  const state = _outlinerDragExpandState;
  if (!state || (row && state.row !== row)) return;
  clearTimeout(state.timer);
  _outlinerDragExpandState = null;
}

function _scheduleOutlinerDragExpand(row, toggle, position) {
  if (position !== 'inside' || !row || !toggle || !toggle.dataset
      || toggle.dataset.expanded !== 'false') {
    _cancelOutlinerDragExpand();
    return;
  }
  if (_outlinerDragExpandState?.row === row) return;
  _cancelOutlinerDragExpand();
  const state = { row, timer: 0 };
  state.timer = setTimeout(() => {
    if (_outlinerDragExpandState !== state) return;
    _outlinerDragExpandState = null;
    // ドロップ・ドラッグ終了・別の行への移動で枠が消えていれば展開しない。
    if (!row.isConnected || !row.classList.contains('drag-over-inside')) return;
    if (toggle.dataset.expanded !== 'false') return;
    toggle.click();
  }, OUTLINER_DRAG_EXPAND_DELAY_MS);
  _outlinerDragExpandState = state;
}

function _outlinerRowDropTarget(node, item, position, rootPath) {
  if (position === 'inside') {
    if (!['folder', 'database'].includes(item.type) || !item.path) return null;
    return { path: item.path, name: item.name, position, rootPath };
  }
  if (item._isRoot || item._form_parent_path) return null;
  const logicalParent = window.GBOutlinerVirtualRender?.parentPathForItem?.(node.parentElement, item.path);
  const parentNode = node.parentElement?.closest('.tree-node');
  const path = logicalParent !== undefined ? logicalParent || parentNode?._nodeData?.path || ''
    : parentNode?._nodeData?.path || (node.closest('#body-home') ? _homeFolderPath : rootPath) || '';
  return { path, name: path.split(/[\\/]/).pop() || 'ソースフォルダ', position, anchorPath: item.path, rootPath };
}

async function _outlinerDropSiblings(target) {
  const key = target.path || '_root';
  const cfg = getSortForFolder(key);
  const serverSort = ['name', 'modified', 'created'].includes(cfg.sort) ? cfg.sort : 'name';
  const items = await apiFetch('/browse?path=' + encodeURIComponent(target.path || '')
    + (target.rootPath ? '&root=' + encodeURIComponent(target.rootPath) : '')
    + '&all_files=true&form_hierarchy=true&sort=' + serverSort + '&order=' + cfg.order
    + (!['name', 'manual'].includes(cfg.sort) ? '&detail=true' : '') + (window.MeldexFolderListingPrefs?.browseParam?.() || ''));
  if (target.anchorPath && !items.some(item => item.path === target.anchorPath)) {
    throw new Error('挿入先の項目が見つかりません。フォルダツリーを更新してください');
  }
  return cfg.sort === 'manual' ? _sortItemsByManualOrder(items, key)
    : [...items].sort((a, b) => compareItemsForFolderSort(a, b, cfg.sort, cfg.order));
}

function _saveOutlinerDropPlacement(target, siblings, movedItems) {
  if (!movedItems.length) return;
  const incoming = new Set(movedItems.flatMap(item => [item.path, item.oldPath]).filter(Boolean));
  const rest = siblings.filter(item => !incoming.has(item.path));
  const anchor = rest.findIndex(item => item.path === target.anchorPath);
  // Never turn an unavailable anchor into a silent drop at the bottom.
  if (target.anchorPath && anchor < 0) throw new Error('挿入先の項目が見つかりません。フォルダツリーを更新してください');
  const index = target.anchorPath ? anchor + (target.position === 'below' ? 1 : 0) : rest.length;
  rest.splice(index, 0, ...movedItems);
  const key = target.path || '_root';
  if (setManualOrder(key, rest.map(item => item.path)) === false) throw new Error('並び順を保存できませんでした');
  setSortSetting(key, 'manual', 'asc');
}

async function _linkExternalItemsIntoOutlinerFolder(items, targetItem) {
  let result;
  try {
    result = await addFolderLinksBatchWithHistory(items, targetItem.path, { deferViewRefresh: true });
  } catch (error) {
    showStatus('リンク登録に失敗しました: ' + (error?.userMessage || error?.message || error), true);
    return 0;
  }
  const failed = result?.failed_count || 0;
  const succeeded = (result?.results || []).filter(row => row.status !== 'failed').length;
  try {
    const created = (result?.results || []).filter(row => row.status === 'created');
    const linked = created.flatMap(row => {
      const source = items.find(item => (row.file_id && item.file_id === row.file_id) || item.path === row.file_path);
      return source ? [{ item: { ...source, linked: true, link_folder_path: targetItem.path } }] : [];
    });
    if (linked.length) _folderApplySavedDropResults(targetItem.path, linked, [], { includeCollapsedTree: true });
    showStatus(`${result?.created_count || 0} 件を「${targetItem.name || targetItem.path}」にも表示しました${failed ? `（${failed} 件失敗）` : ''}`, failed > 0 && succeeded === 0);
  } catch {
    showStatus('リンク登録後の表示を更新できませんでした。フォルダツリーを再読み込みしてください。', true);
  }
  return succeeded;
}

async function _moveExternalItemsIntoOutlinerFolder(items, targetItem) {
  if (!targetItem || !Array.isArray(items) || items.length === 0) return 0;
  // 移動先のフォルダの名前の変更が保存中なら、終わるのを待って新しい場所へ移動する（2026-11-24 利用者の報告）。
  let targetPath = targetItem?.path || '';
  try { targetPath = await _outlinerAwaitPendingRenameForTarget(targetPath); }
  catch (error) { showStatus(String(error?.message || '移動先の名前の変更を確認できません'), true); return 0; }
  const placement = { position: 'inside', ...targetItem, path: targetPath };
  const copying = items.every(source => source.sourceSurface === 'sheet-image');
  const action = copying ? 'コピー' : '移動';
  const moveReservation = typeof historyReserve === 'function'
    ? historyReserve(`フォルダツリー: ${items.length} 件を${action}`, '', null, { preserveRedoOnCancel: true })
    : null;
  try {
  let siblings = [];
  if (placement.position !== 'inside') {
    try {
      siblings = await _outlinerDropSiblings(placement);
    } catch (error) {
      showStatus('移動先を確認できませんでした: ' + (error?.userMessage || error?.message || error), true);
      return 0;
    }
  }
  const progress = window.MeldexImportProgress;
  const progressToken = progress?.beginOperation?.(`ファイルを${action}中`, items.length, { delayMs: 0, kind: copying ? 'file-copy' : 'file-move' });
  let processed = 0;
  let succeeded = 0;
  const failures = [];
  const movedItems = [];
  const pendingPaths = typeof _folderPendingMovePaths !== 'undefined'
    ? items.filter(source => source.sourceSurface !== 'sheet-image' && _folderIsDirectChildOfCurrent(source.path)).map(source => _folderMembershipKey(source.path)) : [];
  const selectedPaths = typeof _folderSelectedItems !== 'undefined' ? _folderSelectedItems.map(item => item.path) : [];
  pendingPaths.forEach(path => _folderPendingMovePaths.add(path));
  if (pendingPaths.length) renderFolderGrid({ preserveSelectedPaths: selectedPaths });
  // 件数が多い時は、まとめての移動（/outliner/move-batch）へ分けて送る（結果は1件ずつ受け取る）。
  // 下の1件ずつの処理が自分で断る・別の処理をする項目（リンク・編集ロック中・同じフォルダ・画像の取り出し）は、まとめて送らない。
  const sameParentOf = source => {
    const oldPath = String(source.path || '').replace(/\\/g, '/');
    return oldPath.substring(0, Math.max(0, oldPath.lastIndexOf('/'))) === targetPath;
  };
  const targetLocked = isItemLocked(targetPath);
  const mover = typeof _folderCreateMover === 'function'
    ? _folderCreateMover(items, targetPath, {
      skip: source => targetLocked || source.sourceSurface === 'sheet-image' || source.linked || isItemLocked(source.path) || sameParentOf(source),
    })
    : { batched: false, uncertain: false, post: source => apiPost('/outliner/move', { path: source.path, dest_folder: targetPath,
      conflict_policy: 'error', ...(source.provider_id ? { expected_provider_id: source.provider_id } : {}) }),
      isChunkEnd: () => true, unclaimed: () => [] };
  // 表示への反映は、まとめて送った分は塊ごとに1回
  let unappliedMoves = [];
  const applyMovesToView = source => {
    if (!unappliedMoves.length || (mover.batched && !mover.isChunkEnd(source))) return;
    const moves = unappliedMoves;
    unappliedMoves = [];
    if (typeof _folderApplyCommittedMoves === 'function') _folderApplyCommittedMoves(moves);
  };
  try {
    for (const source of items) {
      try {
        if (!mover.batched) await _outlinerAwaitPendingRename(source);
        const copySource = source.sourceSurface === 'sheet-image';
        if (source.linked || isItemLocked(source.path) || isItemLocked(targetPath)) {
          throw new Error('リンクファイルや編集ロック中の項目は移動できません');
        }
        const sameParent = sameParentOf(source);
        const sourcePath = source.path;
        const post = dest => (copySource ? apiPost('/outliner/save-as', {
          path: source.path,
          dest_folder: dest,
        }) : mover.post(source, dest));
        const res = sameParent && !copySource ? { new_path: source.path, new_name: source.name } : await post(targetPath);
        if (copySource && (!res?.new_path || _folderDropPathsEqual(res.new_path, source.path))) {
          throw new Error('コピー先を確認できません');
        }
        movedItems.push({ ...source, oldPath: copySource ? '' : source.path, path: res.new_path || source.path,
          name: res.new_name || source.name, file_id: copySource ? res.file_id : source.file_id, provider_id: copySource ? res.provider_id : res.provider_id || source.provider_id });
        succeeded += 1;
        if (!copySource && typeof _folderApplyCommittedMoves === 'function') {
          _folderPendingMovePaths.delete(_folderMembershipKey(sourcePath));
          unappliedMoves.push({ oldPath: source.path, newPath: res.new_path || source.path,
            name: res.new_name || source.name, item: source, providerId: res.provider_id || source.provider_id });
          applyMovesToView(source);
        }
        try {
          if (!copySource && res?.new_path && res.new_path !== source.path && typeof renameAppPathReferences === 'function') {
            renameAppPathReferences(source.path, res.new_path, {
              preserveMountedViews: true,
              label: res.new_name || source.name,
              fileId: res.file_id,
              type: source.type || 'file',
            });
          }
          if (!copySource && typeof handleRelocateResponse === 'function') handleRelocateResponse(res);
        } catch (error) {
          console.warn('[Meldex] 移動後の表示を再読み込みします', error);
        }
      } catch (error) {
        if (typeof _folderPendingMovePaths !== 'undefined') {
          _folderPendingMovePaths.delete(_folderMembershipKey(source.path));
          // 失敗した項目を一覧へ戻す。まとめて送った分は、塊の終わりに1回だけ描き直す
          if (pendingPaths.length && (!mover.batched || mover.isChunkEnd(source))) {
            applyMovesToView(source);
            renderFolderGrid({ preserveSelectedPaths: selectedPaths });
          }
        }
        if (!error?.userSkippedMoveConflict) failures.push({ path: source.path || source.name, error });
      }
      processed += 1;
      progress?.updateOperation?.(processed, null, progressToken);
    }
    // 送ったのに結果を受け取っていない項目（通常は無い）も、移動済みなら履歴と表示へ入れる
    mover.unclaimed().forEach(({ source, res }) => {
      movedItems.push({ ...source, oldPath: source.path, path: res?.new_path || source.path,
        name: res?.new_name || source.name, provider_id: res?.provider_id || source.provider_id });
      succeeded += 1;
      unappliedMoves.push({ oldPath: source.path, newPath: res?.new_path || source.path,
        name: res?.new_name || source.name, item: source, providerId: res?.provider_id || source.provider_id });
    });
    if (unappliedMoves.length && typeof _folderApplyCommittedMoves === 'function') { const moves = unappliedMoves; unappliedMoves = []; _folderApplyCommittedMoves(moves); }
  } finally {
    pendingPaths.forEach(path => _folderPendingMovePaths.delete(path));
    if (!movedItems.length) moveReservation?.cancel();
    progress?.finishOperation?.(progressToken, { failed: failures.length, summary: `${succeeded}件${action}・${failures.length}件失敗`, details: failures });
  }
  let refreshError = null;
  try {
    if (placement.position !== 'inside') _saveOutlinerDropPlacement(placement, siblings, movedItems);
  } catch (error) { refreshError = error; }
  let viewRefreshFailed = false;
  try {
    if (placement.position === 'inside') {
      const changed = movedItems.filter(item => item.oldPath !== item.path);
      _removeOutlinerNodesForPaths(changed.map(item => item.oldPath).filter(Boolean));
      _folderApplySavedDropResults(targetPath, changed.map(item => ({ item })), [], { includeCollapsedTree: true });
      if (changed.length) _outlinerRevealCopyDestination(targetPath);
      if (mover.uncertain) viewRefreshFailed = true;
    } else {
      const sourceParents = items.map(source => _outlinerParentPath(source.path));
      const folders = [targetPath, ...sourceParents];
      const virtual = folders.some(path => {
        const node = _findTreeNodeByPath(path);
        return node?.closest('.tree-children[data-virtual="true"]')
          || node?.querySelector(':scope > .tree-children[data-virtual="true"]');
      });
      if (mover.uncertain || refreshError || virtual) {
        await refreshOutliner({ force: true, reason: 'external-drop-move' });
        await _outlinerRefreshFolderPanelFor(folders);
      } else {
        await _outlinerSyncFoldersOrReload(folders);
      }
    }
  } catch (error) {
    console.warn('[Meldex] 移動後のフォルダ一覧を更新できませんでした', error);
    viewRefreshFailed = true;
  }
  if (refreshError) {
    showStatus(`${succeeded}件は${action}しましたが、挿入位置を保存できませんでした: ${refreshError.message}`, true);
  } else if (failures.length) {
    const reason = String(failures[0].error?.userMessage || failures[0].error?.message || '');
    showStatus(`${succeeded}件を${action}、${failures.length}件は失敗しました${reason ? `（${reason}）` : ''}`, true);
  } else if (viewRefreshFailed) {
    showStatus(`${succeeded}件を${action}しました。一覧を再読み込みしてください`, true);
  } else {
    showStatus(`${succeeded}件を「${targetItem.name || targetPath}」へ${action}しました`);
  }
  if (!movedItems.length) return succeeded;
  // 添付の原本は動いていない。成功した複製だけを作成履歴で取り消す。
  const copies = movedItems.filter(item => !item.oldPath && item.sourceSurface === 'sheet-image');
  if (copies.length) {
    const registerCopies = () => _pushCreatedOutlinerItemsHistory(
      copies.map(item => ({ path: item.path, type: item.type, kind: 'file' })), 'フォルダツリー: 添付をコピー', '');
    if (copies.length === movedItems.length) {
      if (moveReservation) moveReservation.capture(registerCopies); else registerCopies();
      return succeeded;
    }
    registerCopies();
  }
  const registerMove = () => window.MeldexFileMoveHistory?.register?.(
    movedItems.map(item => ({
      oldPath: item.oldPath,
      newPath: item.path,
      currentPath: item.path,
      name: item.name,
      type: item.type,
      fileId: item.file_id || item.fileId,
      providerId: item.provider_id,
    })),
    {
      label: `フォルダツリー: ${succeeded} 件を${action}`,
      detail: `→ ${targetPath}`,
      refreshMoveFolders: true,
      refresh: () => refreshOutliner({ force: true, reason: 'outliner-move-history' }),
    },
  );
  if (moveReservation) moveReservation.capture(registerMove); else registerMove();
  return succeeded;
  } finally {
    moveReservation?.cancel();
  }
}

function _treeDragItemsWithUnmountedSelection(selectedNodes, originPath) {
  const virtual = window.GBOutlinerVirtualRender;
  const containers = virtual?.activeContainers() || [];
  const affected = containers.filter(container => {
    const state = container._virtualState;
    return container.isConnected && state?.selectedIds.values().some(path => !state.mountedById.has(path));
  });
  if (!affected.length) return null;

  const virtualNodes = new Set();
  const ordered = [];
  for (const container of affected) {
    const state = container._virtualState;
    state.flat.forEach(({ data }, index) => {
      if (!data?.path || !state.selectedIds.has(data.path)) return;
      const node = state.mountedById.get(data.path);
      if (node) virtualNodes.add(node);
      ordered.push({ anchor: container, index, data });
    });
  }
  for (const node of selectedNodes) {
    if (!virtualNodes.has(node) && node._nodeData?.path) {
      ordered.push({ anchor: node, index: -1, data: node._nodeData });
    }
  }
  ordered.sort((a, b) => {
    if (a.anchor === b.anchor) return a.index - b.index;
    const position = a.anchor.compareDocumentPosition(b.anchor);
    if (position & Node.DOCUMENT_POSITION_DISCONNECTED) return 0;
    return position & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
  return _treeWithoutSelectedDescendants(ordered.map(row => row.data), row => row.path, originPath);
}

function _treeDragPayload(primaryItem, actualNodes, completeItems = null) {
  const sourceItems = completeItems || (Array.isArray(actualNodes)
    ? actualNodes.map(node => node?._nodeData).filter(Boolean)
    : treeSelection.getNodeData());
  const items = sourceItems
    .filter(item => item && item.path && !item._isRoot)
    .map(item => ({ name: item.name || '', path: item.path || '', type: item.type || '',
      provider_id: item.provider_id || '', linked: !!item.linked, sourceSurface: 'folder-tree' }));
  const fallback = primaryItem && primaryItem.path && !primaryItem._isRoot
    ? [{ name: primaryItem.name || '', path: primaryItem.path || '', type: primaryItem.type || '',
        provider_id: primaryItem.provider_id || '', linked: !!primaryItem.linked, sourceSurface: 'folder-tree' }]
    : [];
  const normalizedItems = items.length ? items : fallback;
  const primary = normalizedItems[0] || { name: primaryItem?.name || '', path: primaryItem?.path || '', type: primaryItem?.type || '' };
  return {
    name: primary.name || '',
    path: primary.path || '',
    type: primary.type || '',
    items: normalizedItems,
    sourceSurface: 'folder-tree',
  };
}

// ノードの色情報（localStorage で永続化）
// フォルダごとのソート設定
const SORT_SETTINGS_KEY = 'outliner-sort';
function getSortSettings() {
  try { return JSON.parse(localStorage.getItem(SORT_SETTINGS_KEY)) || {}; } catch { return {}; }
}
function setSortSetting(folderPath, sort, order) {
  const s = getSortSettings();
  const key = _pathToFileId(folderPath) || folderPath;
  s[key] = { sort, order };
  try { localStorage.setItem(SORT_SETTINGS_KEY, JSON.stringify(s)); } catch {}
}
let _folderSortSettingsRaw;
let _folderSortSettings = {};
function getSortForFolder(folderPath) {
  let settings = {};
  try {
    const raw = localStorage.getItem(SORT_SETTINGS_KEY);
    // ドラッグ中は同じ設定を何度も参照する。保存値が変わった時だけ解析する。
    if (raw !== _folderSortSettingsRaw) {
      _folderSortSettingsRaw = raw;
      _folderSortSettings = {};
      _folderSortSettings = JSON.parse(raw) || {};
    }
    settings = _folderSortSettings;
  } catch {}
  const fid = _pathToFileId(folderPath);
  const current = (fid && settings[fid]) || settings[folderPath] || settings._tree;
  return current ? { ...current } : { sort: 'manual', order: 'asc' };
}
// マニュアルソート順の保存/読込
const MANUAL_ORDER_KEY = 'outliner-manual-order';
function getManualOrder(folderPath) {
  try {
    const all = JSON.parse(localStorage.getItem(MANUAL_ORDER_KEY) || '{}');
    const fid = _pathToFileId(folderPath);
    return (fid && all[fid]) || all[folderPath] || [];
  } catch { return []; }
}
// 保存できたら true、保存領域に書き込めなかったら false を返す（呼び出し側で失敗を表示する）。
function setManualOrder(folderPath, names) {
  try {
    const all = JSON.parse(localStorage.getItem(MANUAL_ORDER_KEY) || '{}');
    const key = _pathToFileId(folderPath) || folderPath;
    all[key] = names;
    localStorage.setItem(MANUAL_ORDER_KEY, JSON.stringify(all));
    return true;
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[outliner] 手動並び順を保存できませんでした', error);
    return false;
  }
}
// 保存済みの手動並び順を破棄する。ルート直下（folderPath='_root'）はマニュアル順が
// 設定側（ソースフォルダの並べ替え）より優先されるため、設定側で並べ替えを保存した際に
// 呼び出して古い手動順を無効化する（呼び出さないと設定側の新しい順序がツリーへ反映されない）。
function clearManualOrder(folderPath) {
  try {
    const all = JSON.parse(localStorage.getItem(MANUAL_ORDER_KEY) || '{}');
    const key = _pathToFileId(folderPath) || folderPath;
    if (key in all) {
      delete all[key];
      localStorage.setItem(MANUAL_ORDER_KEY, JSON.stringify(all));
    }
  } catch {}
}
function applyManualSort(container, folderPath) {
  const order = getManualOrder(folderPath);
  if (order.length === 0) return;
  const nodes = [...container.querySelectorAll(':scope > .tree-node')];
  const remaining = nodes.slice();
  // 保存順にソート、未知のアイテムは末尾
  const sorted = [];
  order.forEach(key => {
    const index = remaining.findIndex(n => n._nodeData?.path === key || n._nodeData?.name === key);
    if (index >= 0) sorted.push(...remaining.splice(index, 1));
  });
  sorted.push(...remaining);
  sorted.forEach(n => container.appendChild(n));
}
function saveManualOrderFromDOM(container, folderPath) {
  const names = [...container.querySelectorAll(':scope > .tree-node')].map(n => n._nodeData?.name).filter(Boolean);
  return setManualOrder(folderPath, names);
}

// 配列そのものを保存済み手動順で並べ替える（仮想化コンテナはDOM順ではなく配列順が正なので、
// DOM追加前にこちらで確定させる。非仮想コンテナでも同じ結果になるため共通で使ってよい）。
function _sortItemsByManualOrder(items, folderPath) {
  const order = getManualOrder(folderPath);
  if (!Array.isArray(items) || !items.length || !order.length) return items;
  const remaining = items.slice();
  const sorted = [];
  order.forEach(key => {
    const index = remaining.findIndex(it => it?.path === key || it?.name === key);
    if (index >= 0) sorted.push(...remaining.splice(index, 1));
  });
  sorted.push(...remaining);
  return sorted;
}


// 編集ロック
const LOCKED_ITEMS_KEY = 'outliner-locked-items';
let _systemLockedItemPaths = [];
let _fileLockEntries = [];
let _fileLockLoaded = false;
let _fileLockLoadPromise = null;
let _fileLockRoleLoaded = false;
let _fileLockRolePromise = null;
let _currentRoleCache = null;
let _legacyFileLocksMigrated = false;
let _fileLockRefreshTimer = null;
const FILE_LOCK_SYSTEM_EXCLUDED = ['_chat', '_skills', '_models', '_knowledge', '.meldex', '_meldex', '.trash', '_trash'];

function _normalizeLockedItemPath(path) {
  let value = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  // Cloudの相対表記とソース仮想パスは、保存先とnamespaceを含めて照合する。
  // 別ソースの同名ファイルをロック対象に混ぜない。
  if (value && !/^dropbox:(?:home|team_root):\//i.test(value)
    && window.MeldexRuntimeAdapter?.isDropboxMode?.()
    && typeof window.MeldexSourceFolderRegistry?.resolveDropboxLocation === 'function') {
    try {
      const provider = window.MeldexStorageAdapter?.getProvider?.();
      const location = window.MeldexSourceFolderRegistry.resolveDropboxLocation(value, provider?.getVaultPath?.());
      value = 'dropbox:' + location.namespaceKind + ':' + location.path;
    } catch {}
  }
  return value.toLowerCase();
}
function _pathOrAncestorIn(entries, targetPath) {
  if (!entries?.length) return false;
  const target = _normalizeLockedItemPath(targetPath);
  if (!target) return false;
  return (entries || []).some(entry => {
    const raw = typeof entry === 'string' ? entry : (entry?.normalized_path || entry?.path || '');
    const base = _normalizeLockedItemPath(raw);
    return base && (target === base || target.startsWith(base + '/'));
  });
}
function setSystemLockedItems(paths) {
  _systemLockedItemPaths = Array.isArray(paths)
    ? paths.map(_normalizeLockedItemPath).filter(Boolean)
    : [];
  // ロック一覧が確定した時点で、閲覧専用ファイルに残っている未保存ドラフトを掃除する。
  // 起動直後（1.8秒）の時点ではまだここに到達していないことがあり、掃除が空振りしたまま
  // 「未保存の編集があります」が出ていた。
