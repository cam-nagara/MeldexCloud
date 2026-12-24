    .filter(child => child && !(typeof isOutlinerDeletePendingPath === 'function' && isOutlinerDeletePendingPath(child.path)));
  registerFileTypes(list);
  _registerOutlinerConflictPaths(list);
  if (typeof _registerFileIds === 'function') _registerFileIds(list);
  list.forEach(child => { if (record.item.sourceId && !child.sourceId) child.sourceId = record.item.sourceId; });
  return list;
}

async function _outlinerLoadPagedFolderChildren(childrenDiv, item, folderNode, rootPath, apiSort, order, options = {}) {
  if (window.MeldexRuntimeAdapter?.isDropboxMode?.() || !item?.path) return false;
  if (globalThis.localStorage?.getItem?.('tree-layout') === 'grid') return false;
  const base = '/browse-page?path=' + encodeURIComponent(item.path) + '&sort=' + apiSort + '&order=' + order
    + (rootPath ? '&root=' + encodeURIComponent(rootPath) : '') + '&all_files=true' + (window.MeldexFolderListingPrefs?.browseParam?.() || '');
  const isCurrent = () => childrenDiv.isConnected;
  let probe;
  try { probe = await _outlinerFetchChildrenPage(base + '&limit=1&at=0&form_hierarchy=true' + (options.detail ? '&detail=true' : ''), isCurrent); } catch { return false; }
  // 最後まで受信済みなら、リンク・フォームを含む同じ一覧を読み直さず通常の描画へ渡す。
  if (probe?.pending === false && probe.at_end === true && Array.isArray(probe.items)) return { items: probe.items };
  if (!probe || !(Number(probe.total) > _outlinerPagedChildrenThreshold)) return false;
  const first = await _outlinerFetchChildrenPage(base + '&limit=' + OUTLINER_PAGED_CHILDREN_PAGE + '&at=0', isCurrent);
  if (!first) return false;
  // start = 読み込み済みの範囲の先頭の位置（サーバーの並びでの番号）、fetched = サーバーから受け取った行数
  // （削除待ちで外した行も数える。次のページの位置の計算に使う）、loaded = ツリーへ足した行数。
  const record = {
    childrenDiv, item, rootPath, base, total: Number(first.total) || 0, start: 0, fetched: 0, loaded: 0,
    lastPath: '', loading: false, failedAt: 0, atEnd: false, signature: String(first.signature || ''),
  };
  const items = _outlinerPreparePagedChildren(record, first.items);
  await _appendOrVirtualizeOutlinerChildren(childrenDiv, items, rootPath, { folderItem: item, folderNode, kind: 'folder' });
  record.fetched = Array.isArray(first.items) ? first.items.length : 0;
  record.loaded = items.length;
  record.lastPath = items.length ? items[items.length - 1].path : '';
  _outlinerPagedUpdateRecord(record, first);
  childrenDiv._outlinerPagedRecord = record;
  _outlinerPagedFolders.forEach(other => { if (other.childrenDiv === childrenDiv) _outlinerPagedFolders.delete(other); });
  if (!record.atEnd) {
    _outlinerPagedFolders.add(record);
    _outlinerBindPagedScroll();
    _outlinerQueuePagedCheck();
  }
  return true;
}

// 読み込み済みの範囲の後ろに残っている行数
function _outlinerPagedTailRows(record) {
  return Math.max(0, record.total - (record.start + record.fetched));
}

function _outlinerPagedUpdateRecord(record, result) {
  if (result && Number.isFinite(Number(result.total))) record.total = Number(result.total);
  record.atEnd = record.start === 0 && _outlinerPagedTailRows(record) === 0;
  record.childrenDiv.dataset.pagedTotal = String(record.total);
  record.childrenDiv.dataset.pagedLoaded = String(record.loaded);
  record.childrenDiv.dataset.pagedStart = String(record.start);
  _outlinerReservePagedRows(record);
}

// まだ読み込んでいない続きの分の高さを確保する（スクロールバーが、読み込み済みの分ではなく全体の長さを表す）
function _outlinerReservePagedRows(record) {
  window.GBOutlinerVirtualRender?.setPendingRows?.(record.childrenDiv, _outlinerPagedTailRows(record));
}

function _outlinerBindPagedScroll() {
  if (_outlinerPagedScrollBound) return;
  const scroller = document.getElementById('tree-scroll-container');
  if (!scroller) return;
  _outlinerPagedScrollBound = true;
  scroller.addEventListener('scroll', _outlinerQueuePagedCheck, { passive: true });
  window.addEventListener('resize', _outlinerQueuePagedCheck, { passive: true });
}

function _outlinerQueuePagedCheck() {
  if (_outlinerPagedCheckQueued) return;
  _outlinerPagedCheckQueued = true;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    _outlinerPagedCheckQueued = false;
    _outlinerCheckPagedFolders();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  setTimeout(run, 60);
}

function _outlinerPagedLoadedBottom(record) {
  const vr = window.GBOutlinerVirtualRender;
  if (vr?.isVirtualContainer?.(record.childrenDiv)) {
    const bottom = vr.bottomOfItem?.(record.childrenDiv, record.lastPath);
    if (bottom != null) return bottom;
  }
  return record.childrenDiv.getBoundingClientRect().bottom;
}

// 見えている範囲に対して、次に取るもの。null = 取るものは無い。
//   { kind: 'jump', at }      読み込み済みの範囲から遠い: 飛んだ先を直接取って、範囲を入れ替える
//   { kind: 'append' }        末尾へ近い: 続きを継ぎ足す
//   { kind: 'prepend' }       先頭へ近い（前に読み込んでいない行がある）: 前を継ぎ足す
function _outlinerPagedNextStep(record) {
  const vr = window.GBOutlinerVirtualRender;
  const virtual = !!vr?.isVirtualContainer?.(record.childrenDiv);
  const tail = _outlinerPagedTailRows(record);
  const metrics = virtual ? vr.windowMetrics?.(record.childrenDiv) : null;
  if (!metrics) {
    // 仮想の一覧でない時（絞り込みで件数が少ない等）は、従来どおり末尾へ近づいたら続きを足すだけ
    if (!tail) return null;
    const scroller = document.getElementById('tree-scroll-container');
    if (!scroller || virtual) return null;
    return _outlinerPagedLoadedBottom(record) - scroller.getBoundingClientRect().bottom > OUTLINER_PAGED_CHILDREN_AHEAD_PX
      ? null : { kind: 'append' };
  }
  const row = metrics.rowHeight || 22;
  if (metrics.viewBottom < 0 || metrics.viewTop > metrics.height) return null; // 一覧が画面に掛かっていない
  const viewTop = Math.max(0, metrics.viewTop), viewBottom = Math.min(metrics.height, metrics.viewBottom);
  const jumpPx = OUTLINER_PAGED_CHILDREN_JUMP_ROWS * row;
  const jumpTo = () => {
    // 入れ替えた後は、読み込んでいない行はすべて同じ高さで並ぶ。見えている範囲の少し上から1ページ取る。
    const index = Math.floor(viewTop / row) - Math.floor(OUTLINER_PAGED_CHILDREN_PAGE / 4);
    return { kind: 'jump', at: Math.max(0, Math.min(Math.max(0, record.total - OUTLINER_PAGED_CHILDREN_PAGE), index)) };
  };
  if (tail && viewTop - metrics.loadedBottom > jumpPx) return jumpTo();
  if (record.start > 0 && metrics.loadedTop - viewBottom > jumpPx) return jumpTo();
  if (tail && metrics.loadedBottom - viewBottom <= OUTLINER_PAGED_CHILDREN_AHEAD_PX) return { kind: 'append' };
  if (record.start > 0 && viewTop - metrics.loadedTop <= OUTLINER_PAGED_CHILDREN_AHEAD_PX) return { kind: 'prepend' };
  return null;
}

function _outlinerCheckPagedFolders() {
  const scroller = document.getElementById('tree-scroll-container');
  if (!scroller) return;
  _outlinerPagedFolders.forEach(record => {
    if (!record.childrenDiv.isConnected || record.childrenDiv._outlinerPagedRecord !== record || record.atEnd) {
      if (!record.childrenDiv.isConnected || record.atEnd) _outlinerPagedFolders.delete(record);
      return;
    }
    if (record.loading || (record.failedAt && Date.now() - record.failedAt < 2000)) return;
    if (record.childrenDiv.closest('.collapsed')) return;
    const step = _outlinerPagedNextStep(record);
    if (step) void _outlinerLoadChildrenStep(record, step);
  });
}

async function _outlinerLoadChildrenStep(record, step) {
  record.loading = true;
  try {
    const isCurrent = () => record.childrenDiv.isConnected && record.childrenDiv._outlinerPagedRecord === record;
    const vr = window.GBOutlinerVirtualRender;
    const page = OUTLINER_PAGED_CHILDREN_PAGE;
    let at, limit;
    if (step.kind === 'jump') { at = step.at; limit = page; }
    else if (step.kind === 'prepend') { at = Math.max(0, record.start - page); limit = record.start - at; }
    else { at = record.start + record.fetched; limit = page; }
    const result = await _outlinerFetchChildrenPage(record.base + '&limit=' + limit + '&at=' + at, isCurrent);
    if (!result || !isCurrent()) return;
    const received = Array.isArray(result.items) ? result.items.length : 0;
    const startAt = Number.isFinite(Number(result.start)) ? Number(result.start) : at;
    const items = _outlinerPreparePagedChildren(record, result.items);
    const virtual = !!vr?.isVirtualContainer?.(record.childrenDiv);
    // 一覧が変わっていたら（他の操作で項目が増減した）、継ぎ足す位置がずれるので、受け取ったページで範囲を入れ替える
    const signature = String(result.signature || '');
    const changed = !!signature && !!record.signature && signature !== record.signature;
    record.signature = signature || record.signature;
    if (Number.isFinite(Number(result.total))) record.total = Number(result.total);
    if (virtual && (step.kind === 'jump' || changed)) {
      record.start = startAt;
      record.fetched = received;
      record.loaded = items.length;
      vr.replaceWindow(record.childrenDiv, items, record.start, _outlinerPagedTailRows(record));
    } else if (step.kind === 'prepend' && virtual) {
      record.start = startAt;
      record.fetched += received;
      record.loaded += items.length;
      vr.prependItems(record.childrenDiv, items, record.start);
    } else if (step.kind !== 'jump' && step.kind !== 'prepend') {
      if (virtual) vr.appendItems(record.childrenDiv, items);
      else await _appendOutlinerChildrenChunked(record.childrenDiv, items, record.rootPath);
      record.fetched += received;
      record.loaded += items.length;
    }
    if (items.length && step.kind !== 'prepend') record.lastPath = items[items.length - 1].path;
    _outlinerPagedUpdateRecord(record, result);
    record.failedAt = 0;
  } catch (error) {
    record.failedAt = Date.now();
    console.warn('[フォルダツリー] 続きの読み込みに失敗:', record.item.path, error);
  } finally {
    record.loading = false;
    if (!record.atEnd) _outlinerQueuePagedCheck();
  }
}

if (typeof window !== 'undefined') {
  window.MeldexOutlinerPagedChildren = {
    threshold: () => _outlinerPagedChildrenThreshold,
    setThreshold(value) { _outlinerPagedChildrenThreshold = Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 2000; },
    check: _outlinerCheckPagedFolders,
    records: () => Array.from(_outlinerPagedFolders, record => ({ path: record.item.path, total: record.total, start: record.start,
      loaded: record.loaded, atEnd: record.atEnd, loading: record.loading })),
    requests: () => _outlinerPagedStats.requests,
  };
}

const _outlinerWarmQueue = [];
const _outlinerWarmKeys = new Set();
let _outlinerWarmRunning = false;

function _scheduleOutlinerChildWarmup(container, items, rootPath) {
  // Warm one level, at most four visible branches, one local read at a time.
  // Never initiate Dropbox API downloads/migrations while merely listing rows.
  if (window.MeldexRuntimeAdapter?.isDropboxMode?.()) return;
  const nodes = new Map(Array.from(container.querySelectorAll(':scope > .tree-node'), node => [node._nodeData?.path, node]));
  let added = 0;
  for (const item of items) {
    if (added >= 4 || _outlinerWarmQueue.length >= 12) break;
    const node = nodes.get(item.path);
    if (!node || node.style.display === 'none' || item.needsMapping === true || !['folder', 'database'].includes(item.type)) continue;
    let path;
    if (item.type === 'database') path = '/pivot?path=' + encodeURIComponent(item.path) + '&tree_only=true';
    else {
      const sortCfg = getSortForFolder(item.path);
      const serverSorts = new Set(['name', 'modified', 'created']);
      const apiSort = serverSorts.has(sortCfg.sort) ? sortCfg.sort : 'name';
      const detail = !serverSorts.has(sortCfg.sort) && sortCfg.sort !== 'manual' ? '&detail=true' : '';
      path = '/browse?path=' + encodeURIComponent(item.path) + '&sort=' + apiSort + '&order=' + sortCfg.order
        + (rootPath ? '&root=' + encodeURIComponent(rootPath) : '')
        + (item.sourceId ? '&sourceId=' + encodeURIComponent(item.sourceId) : '') + detail + '&all_files=true&form_hierarchy=true'
        + (window.MeldexFolderListingPrefs?.browseParam?.() || '');
    }
    if (_outlinerWarmKeys.has(path)) continue;
    _outlinerWarmKeys.add(path);
    _outlinerWarmQueue.push({ path, node });
    added++;
  }
  if (_outlinerWarmRunning) return;
  _outlinerWarmRunning = true;
  setTimeout(async () => {
    try {
      while (_outlinerWarmQueue.length) {
        const next = _outlinerWarmQueue.shift();
        try {
          // 子が多いフォルダは全件の読み取りを裏で始めない（開いた時にページごとに取る）
          if (next.path.startsWith('/browse?') && await _outlinerWarmTargetIsLarge(next.path)) continue;
          if (next.node.isConnected && next.node.style.display !== 'none') await apiFetch(next.path, {
            background: true, silentError: true,
            ...(next.path.startsWith('/pivot?') ? { headers: { 'X-Meldex-Tree-Preload': 'true' } } : {}),
          });
        } catch (_) { /* A foreground click retries through the normal error path. */ }
        finally { _outlinerWarmKeys.delete(next.path); }
      }
    } finally { _outlinerWarmRunning = false; }
  }, 0);
}

async function _outlinerWarmTargetIsLarge(browsePath) {
  try {
    const query = new URLSearchParams(browsePath.slice(browsePath.indexOf('?') + 1));
    const probe = await apiFetch('/browse-page?path=' + encodeURIComponent(query.get('path') || '')
      + (query.get('root') ? '&root=' + encodeURIComponent(query.get('root')) : '')
      + '&sort=' + (query.get('sort') || 'name') + '&order=' + (query.get('order') || 'asc') + '&limit=1&at=0&all_files=true'
      + (query.get('show_hidden') ? '&show_hidden=true' : ''),
    { background: true, silentError: true });
    return probe?.pending === true || Number(probe?.total) > _outlinerPagedChildrenThreshold;
  } catch (_) { return false; }
}

function _scheduleOutlinerSheetProjection(container, item, pivotData, rootPath, loadToken) {
  const signature = items => JSON.stringify(items.map(child => [child.path, child.type,
    child.entityData?._id || child.entityData?.topicRef || null]).sort((a, b) => a[0].localeCompare(b[0])));
  const initialSignature = signature(_outlinerSheetTreeItems(item, pivotData));
  // Navigation must paint before a migration reads/writes the entire Topic store.
  setTimeout(async () => {
    if (!container.isConnected || container._outlinerLoadToken !== loadToken) return;
    try {
      const result = await window.GbTopicLiveBridge?.migrateOpenedSheet?.(item.path, { reason: 'outliner-expand' });
      const refresh = () => {
      if (result?.ok === false || !container.isConnected || container._outlinerLoadToken !== loadToken
          || container.dataset.loaded !== 'true') return;
      if (container.querySelector('input, [contenteditable="true"]')) {
        container.addEventListener('focusout', () => setTimeout(refresh, 0), { once: true });
        return;
      }
      const lastClickedPath = treeSelection.lastClicked?._nodeData?.path;
      const restoreFocus = container.contains(document.activeElement);
      const vr = window.GBOutlinerVirtualRender;
      const currentItems = vr?.stateChildItemsFor?.(container, item.path)
        || Array.from(container.querySelectorAll(':scope > .tree-node'), node => node._nodeData).filter(Boolean);
      // A user rename/add/delete while migration was pending takes precedence.
      if (signature(currentItems) !== initialSignature) return;
      window.MeldexTopicPlacementUI?.projectSheetPivot?.(item.path, pivotData);
      const nextItems = _outlinerSheetTreeItems(item, pivotData);
      const byPath = new Map(currentItems.map(child => [child.path, child]));
      const nextPaths = new Set(nextItems.map(child => child.path));
      const merged = nextItems.map(child => {
        const existing = byPath.get(child.path);
        if (existing) { Object.assign(existing, child); return existing; }
        return child;
      });
      if (vr?.isVirtualContainer?.(container)) {
        currentItems.forEach(child => {
          if (!nextPaths.has(child.path)) vr.removeFromContainer(container, child.path);
        });
        vr.dropInto(container, merged);
      } else {
        const nodes = new Map(Array.from(container.querySelectorAll(':scope > .tree-node'), node => [node._nodeData?.path, node]));
        nodes.forEach((node, path) => {
          if (nextPaths.has(path)) return;
          treeSelection.remove(node);
          if (treeSelection.lastClicked === node) treeSelection.lastClicked = container.parentElement;
          _unregisterTreeSubtree(node);
          node.remove();
        });
        // Moving an existing row to the same parent still detaches it. Keep
        // unchanged rows in place so read-time projection preserves focus.
        let nextNode = container.querySelector(':scope > .tree-node');
        merged.forEach(child => {
          const node = nodes.get(child.path) || createTreeNodeFromBrowse(child, rootPath);
          if (node === nextNode) {
            nextNode = node.nextElementSibling;
            while (nextNode && !nextNode.matches('.tree-node')) nextNode = nextNode.nextElementSibling;
          } else {
            container.insertBefore(node, nextNode);
          }
        });
      }
      applyGlobalFilter();
      _snapshotBaseTreeVisibility();
      if (typeof applyTreeNameSearch === 'function') applyTreeNameSearch();
      const selectedNode = Array.from(container.querySelectorAll(':scope > .tree-node')).find(node => node._nodeData?.path === lastClickedPath);
      if (selectedNode) {
        treeSelection.lastClicked = selectedNode;
        if (restoreFocus) selectedNode.querySelector(':scope > .tree-node-row')?.focus({ preventScroll: true });
      }
      };
      refresh();
    } catch (error) {
      console.warn('[フォルダツリー] トピック情報の後追い読込に失敗:', item.path, error);
    }
  }, 0);
}

// DOMからツリー構造をJSON化
function domToTree(container) {
  const tree = [];
  container.querySelectorAll(':scope > .tree-node').forEach(nodeEl => {
    const data = nodeEl._nodeData;
    if (!data) return;
    const childrenContainer = nodeEl.querySelector(':scope > .tree-children');
    const node = { ...data };
    if (childrenContainer && childrenContainer.children.length > 0) {
      const childNodes = domToTree(childrenContainer).filter(c => c.type !== 'entity');
      if (data.type === 'folder' || data.type === 'database') {
        node.children = childNodes;

/* === gb-outliner.part02.js === */
      }
    } else if (data.children) {
      node.children = data.children;
    }
    if (data.type !== 'entity') {
      tree.push(node);
    }
  });
  return tree;
}

async function saveOutlinerTree() {
  // ルートフォルダベースではファイルシステムがツリー構造そのもの。
  // D&Dによる並べ替えは localStorage のマニュアル順として永続化する。
}

function _normalizeOutlinerPathForCompare(path) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _isOutlinerPathWithin(path, basePath) {
  const normalizedPath = _normalizeOutlinerPathForCompare(path);
  const normalizedBase = _normalizeOutlinerPathForCompare(basePath);
  if (!normalizedPath || !normalizedBase) return false;
  if (normalizedPath === normalizedBase || normalizedPath.startsWith(normalizedBase + '/')) return true;
  return false;
}

// /outliner-roots のGET直後に呼び、以後の in-place 書き換え（名前変更・パス変更）に
// 影響されないディープコピーの控えを作る。フォルダツリー右クリックの「名前を変更」
// 「パスを変更」は取得した root オブジェクトを直接書き換えるため、浅いコピーでは
// baseRoots が変更後の値と同じになってしまい、サーバー側の台帳削除印(tombstone)
// 判定の基準として使えない。
function _cloneOutlinerRootsForBase(roots) {
  try {
    return JSON.parse(JSON.stringify(Array.isArray(roots) ? roots : []));
  } catch {
    return [];
  }
}

// フォルダツリー右クリック（名前を変更・このソースフォルダの登録を解除・パスを変更）から
// /outliner-roots を保存する共通ヘルパー。baseRoots には直前のGETで実際に見ていた
// 一覧のディープコピー（_cloneOutlinerRootsForBase の戻り値）を渡すこと。
// これを送らないと、共有台帳合流分（他端末・クラウド版が追加したroot）の削除が
// サーバー側で検出できず、次回のフォルダツリー読み込みで復活してしまう。
async function _putOutlinerRootsWithBase(nextRoots, baseRoots) {
  return apiPut('/outliner-roots', { roots: nextRoots, baseRoots });
}

const _outlinerPendingDeletePaths = new Set();

function _isOutlinerFreeLayoutUiEnabled() {
  if (typeof GBLayout === 'undefined') return true;
  return typeof GBLayout.isFreeLayoutUiEnabled === 'function'
    ? !!GBLayout.isFreeLayoutUiEnabled()
    : true;
}

function isOutlinerDeletePendingPath(path) {
  const normalizedPath = _normalizeOutlinerPathForCompare(path);
  if (!normalizedPath || !_outlinerPendingDeletePaths.size) return false;
  for (const pendingPath of _outlinerPendingDeletePaths) {
    if (_isOutlinerPathWithin(normalizedPath, pendingPath)) return true;
  }
  return false;
}

function _setOutlinerDeletePending(paths, pending) {
  const normalizedPaths = (paths || []).map(_normalizeOutlinerPathForCompare).filter(Boolean);
  normalizedPaths.forEach(path => {
    if (pending) _outlinerPendingDeletePaths.add(path);
    else _outlinerPendingDeletePaths.delete(path);
  });
  return normalizedPaths;
}

function _prepareOutlinerDeleteTargets(items) {
  const seen = new Set();
  const unique = (Array.isArray(items) ? items : [])
    .filter(item => item && item.path)
    .map(item => ({
      name: item.name || item.label || String(item.path).split('/').pop() || '',
      path: item.path,
      type: item.type || 'page',
      ...((item.assetId || item.asset_id) ? { assetId: String(item.assetId || item.asset_id) } : {}),
      _comparePath: _normalizeOutlinerPathForCompare(item.path),
    }))
    .filter(item => {
      if (!item._comparePath || seen.has(item._comparePath)) return false;
      seen.add(item._comparePath);
      return true;
    })
    .sort((a, b) => a._comparePath.split('/').length - b._comparePath.split('/').length);
  const roots = [];
  unique.forEach(item => {
    if (roots.some(root => _isOutlinerPathWithin(item._comparePath, root._comparePath))) return;
    roots.push(item);
  });
  return roots.map(({ _comparePath, ...item }) => item);
}

async function _deleteOutlinerTargetsSequentially(targets, options = {}) {
  const batchTargets = (Array.isArray(targets) ? targets : []).filter(item => item && item.path);
  const confirmationPayload = typeof MeldexDeleteImpactWarning !== 'undefined'
    ? MeldexDeleteImpactWarning.confirmationPayload(options.confirmation)
    : {};
  if (batchTargets.length) {
    try {
      const payload = await apiPost('/outliner/delete-batch', {
        items: batchTargets.map(item => ({
          path: item.path,
          kind: item.kind === 'folder' || item.type === 'folder' ? 'folder' : 'file',
          ...(item.assetId ? { assetId: item.assetId } : {}),
          ...((item.entry_id || item.entryId) ? { expected_entry_id: item.entry_id || item.entryId,
            expected_entry_name: item.name || undefined } : {}),
        })),
        ...confirmationPayload,
      }, { silentError: options.silentError === true });
      const batchResults = Array.isArray(payload?.results) ? payload.results : [];
      if (batchResults.length === batchTargets.length) {
        return batchResults.map((entry, index) => {
          const item = batchTargets[index];
          if (entry?.ok) {
            const value = entry.value || { ok: true };
            const trashRef = _outlinerTrashRefFromResponse(value);
            if (trashRef && typeof options.onSuccess === 'function') {
              try { options.onSuccess(item, value); } catch {}
            }
            return { status: 'fulfilled', value };
          }
          const reason = entry?.detail || entry?.error || '削除に失敗しました';
          if (typeof options.onFailure === 'function') {
            try { options.onFailure(item, reason); } catch {}
          }
          return { status: 'rejected', reason };
        });
      }
      throw new Error('削除結果を確認できませんでした。フォルダツリーを更新して状態を確認してください。');
    } catch (reason) {
      // Only an absent legacy endpoint permits a single-item fallback. A token
      // may already be consumed after a conflict, timeout or uncertain response.
      if (![404, 405].includes(Number(reason?.status))) {
        return batchTargets.map(item => {
          try { options.onFailure?.(item, reason); } catch {}
          return { status: 'rejected', reason };
        });
      }
    }
  }
  const results = [];
  for (const item of targets) {
    try {
      const value = await apiPost('/outliner/delete', {
        path: item.path,
        kind: item.kind === 'folder' || item.type === 'folder' ? 'folder' : 'file',
        ...(item.assetId ? { assetId: item.assetId } : {}),
        ...((item.entry_id || item.entryId) ? { expected_entry_id: item.entry_id || item.entryId,
          expected_entry_name: item.name || undefined } : {}),
        ...confirmationPayload,
      }, { silentError: options.silentError === true });
      results.push({ status: 'fulfilled', value });
      const trashRef = _outlinerTrashRefFromResponse(value);
      if (trashRef && typeof options.onSuccess === 'function') {
        try { options.onSuccess(item, value); } catch {}
      }
    } catch (reason) {
      results.push({ status: 'rejected', reason });
      if (typeof options.onFailure === 'function') {
        try { options.onFailure(item, reason); } catch {}
      }
    }
  }
  return results;
}

function _removeOutlinerNodesForPaths(paths) {
  const deletedPaths = (paths || []).map(_normalizeOutlinerPathForCompare).filter(Boolean);
  if (!deletedPaths.length) return;
  // 同じ項目はホーム、ワークスペース、固定ソース、仮想化ツリーなど複数面に
  // 現れ得る。コンテナIDを限定すると削除中の複製だけが残るため、安定pathを
  // 持つ全ツリーノードを同時に隠す。
  if (typeof GBOutlinerVirtualRender !== 'undefined') {
    GBOutlinerVirtualRender.removeMatchingPaths?.(path => {
      const normalizedPath = _normalizeOutlinerPathForCompare(path);
      return deletedPaths.some(dp => _isOutlinerPathWithin(normalizedPath, dp)
        || normalizedPath.endsWith('/' + dp) || normalizedPath.includes('/' + dp + '/'));
    });
  }
  const allTreeNodes = document.querySelectorAll('.tree-node');
  allTreeNodes.forEach(nodeEl => {
    const path = nodeEl?._nodeData?.path || nodeEl?.dataset?.path || nodeEl?._virtualPath || '';
    if (!path) return;
    const normalizedPath = _normalizeOutlinerPathForCompare(path);
    if (deletedPaths.some(dp => (
      _isOutlinerPathWithin(normalizedPath, dp)
      || normalizedPath.endsWith('/' + dp)
      || normalizedPath.includes('/' + dp + '/')
    ))) {
      if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(nodeEl);
      nodeEl.remove();
    }
  });
}

function _removeFolderItemsForPaths(paths) {
  const canonical = value => {
    const path = _normalizeOutlinerPathForCompare(value);
    const absolute = input => /^(?:[a-z]:\/|\/)/i.test(input);
    const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
    const resolved = path && !absolute(path) && base && absolute(base) ? base + '/' + path : path;
    return /^[a-z]:\//i.test(resolved) ? resolved.toLowerCase() : resolved;
  };
  const deletedPaths = (paths || []).map(canonical).filter(Boolean);
  if (!deletedPaths.length) return;
  const matches = path => deletedPaths.some(dp => _isOutlinerPathWithin(canonical(path), dp));

  // フォルダの表示は面（メイン／サブパネル）ごとに状態を持つ。削除した項目は、表示しているすべての面から外す。
  const applyToSurface = () => {
  const independentSurface = typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface();
  const surfaceCards = typeof _folderGridEl === 'function'
    ? (_folderGridEl()?.querySelectorAll('.fv-item') || [])
    : document.querySelectorAll('#folder-grid .fv-item');
  let removedCards = 0;
  surfaceCards.forEach(itemEl => {
    const path = itemEl?.dataset?.path || '';
    if (path && matches(path)) { itemEl.remove(); removedCards += 1; }
  });
  if (independentSurface && !removedCards
      && !(typeof _folderItems !== 'undefined' && Array.isArray(_folderItems) && _folderItems.some(item => matches(item?.path)))
      && !globalThis.MeldexFolderLarge?.active?.()) return;

  if (typeof _folderItems !== 'undefined' && Array.isArray(_folderItems)) {
    _folderItems = _folderItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderVisibleItems !== 'undefined' && Array.isArray(_folderVisibleItems)) {
    _folderVisibleItems = _folderVisibleItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderSelectedItems !== 'undefined' && Array.isArray(_folderSelectedItems)) {
    _folderSelectedItems = _folderSelectedItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderSelected !== 'undefined' && _folderSelected && matches(_folderSelected.path)) {
    _folderSelected = _folderSelectedItems?.[_folderSelectedItems.length - 1] || null;
  }

  const countEl = independentSurface ? null : document.getElementById('folder-item-count');
  if (countEl && typeof _folderVisibleItems !== 'undefined' && typeof _folderItems !== 'undefined') {
    countEl.textContent = _folderVisibleItems.length + (_folderItems.length !== _folderVisibleItems.length ? ' / ' + _folderItems.length : '') + ' 項目';
  }
  if (typeof _syncFolderCheckboxes === 'function') _syncFolderCheckboxes();
  if (typeof _updateFolderBulkBar === 'function') _updateFolderBulkBar();
  // 大きなフォルダの表示は位置で並べているので、外したカードの分は一覧を取り直して詰める
  if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.refresh(); return; }
  if (typeof _scheduleWaterfallLayout === 'function') _scheduleWaterfallLayout();
  };
  if (typeof _folderForEachSurface === 'function') _folderForEachSurface(applyToSurface);
  else applyToSurface();
}

function _markOutlinerDeletePending(paths, options = {}) {
  const pendingPaths = _setOutlinerDeletePending(paths, true);
  if (!pendingPaths.length) return pendingPaths;
  _removeOutlinerNodesForPaths(pendingPaths);
  _removeFolderItemsForPaths(pendingPaths);
  if (!options.preserveReferences && typeof purgeAppPathReferences === 'function') {
    purgeAppPathReferences(pendingPaths);
  }
  return pendingPaths;
}

function _clearOutlinerDeletePending(paths) {
  return _setOutlinerDeletePending(paths, false);
}

function _outlinerTrashRefFromResponse(response) {
  if (!response?.trash_name) return null;
  return { trash_name: response.trash_name, trash_root: response.trash_root || '' };
}

function _outlinerTrashRefsToNames(refs) {
  return (refs || []).map(ref => ref?.trash_name).filter(Boolean);
}

// ---- ゴミ箱からの復元 ----
// 戻し先に同じ名前の項目がある時、本体は黙って上書きも別名にもせず「競合」を返す（409 RESTORE_CONFLICT）。
// ここで利用者に「置き換え／スキップ／両方残す」を選んでもらい、選んだ扱いを付けて送り直す。
// 多数の復元（多数の削除の取り消し）は、この件数ずつに分けて /outliner/restore-batch へ送る。
const OUTLINER_RESTORE_BATCH_CHUNK = 100;
const OUTLINER_RESTORE_BATCH_MIN = 8;
let _outlinerRestoreBatchUnsupported = false;

function _outlinerRestoreConflictDetail(source) {
  const detail = source?.payload?.detail?.code ? source.payload.detail : source?.detail;
  if (detail && typeof detail === 'object' && detail.code === 'RESTORE_CONFLICT') return detail;
  // Cloud（Dropbox）の経路は、エラーそのものに種別を持たせて返す
  const code = source?.code || source?.meldexCode || source?.error?.code || source?.error?.meldexCode;
  if (code === 'RESTORE_CONFLICT') {
    return { code, message: String(source?.message || source?.error?.message || ''), choices: ['skip', 'keep_both'] };
  }
  return null;
}

// 同じ名前の項目がある時の選択（共通のダイアログ部品）。{ policy: 'replace'|'skip'|'keep_both', applyAll } を返す。
// 閉じた・中止した時は null（呼び出し側は、残りを戻さずゴミ箱に残す）。
function askRestoreConflict(detail, remaining = 0) {
  if (typeof window.GBUI?.createModal !== 'function') return Promise.resolve(null);
  const choices = Array.isArray(detail?.choices) && detail.choices.length ? detail.choices : ['skip', 'keep_both'];
  return new Promise(resolve => {
    const opener = document.activeElement;
    const message = document.createElement('div');
    message.className = 'gb-restore-conflict-message';
    const conflictName = detail?.name || detail?.original_path || '';
    // シートのトピック（行）は、名前とIDのどちらかが重なると戻せない。扱いの説明もトピック用にする。
    const isRow = detail?.row === true;
    const unavailable = detail?.unavailable && typeof detail.unavailable === 'object' ? detail.unavailable : {};
    message.textContent = conflictName
      ? (isRow ? `復元先のシートに「${conflictName}」が既にあります。どうしますか？` : `復元先に「${conflictName}」が既にあります。どうしますか？`)
      : `${detail?.message || '復元先に同じ名前の項目があります'}。どうしますか？`;
    const where = document.createElement('div');
    where.className = 'gb-section-desc';
    where.textContent = String(detail?.original_path || '');
    const body = [message, where];
    let applyAll = null;
    if (remaining > 0) {
      const label = document.createElement('label');
      label.className = 'gb-restore-conflict-apply-all';
      applyAll = document.createElement('input');
      applyAll.type = 'checkbox';
      applyAll.dataset.e2eId = 'restore-conflict-apply-all';
      label.append(applyAll, document.createTextNode(` 残りの同じ名前の項目（${remaining} 件）にも同じ操作をする`));
      body.push(label);
    }
    let answer = null;
    let modalApi = null;
    const button = (policy, text, help, primary) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'gb-btn gb-btn-sm' + (primary ? ' gb-btn-primary' : '');
      element.textContent = text;
      element.dataset.e2eId = 'restore-conflict-' + policy;
      // 補足は共通のツールチップで出す（本文に長い説明を置かない）
      element.setAttribute('data-gb-tooltip', help);
      element.setAttribute('aria-label', `${text}（${help}）`);
      element.addEventListener('click', () => {
        answer = policy === 'cancel' ? null : { policy, applyAll: !!applyAll?.checked };
        modalApi.close(policy);
      });
      return element;
    };
    // 安全に選べない扱いは、押せないボタンとして残し、理由を共通のツールチップで示す
    const unavailableButton = (policy, text, reason) => {
      const wrap = document.createElement('span');
      wrap.className = 'gb-restore-conflict-unavailable';
      wrap.tabIndex = 0;
      wrap.dataset.e2eId = 'restore-conflict-' + policy + '-unavailable';
      wrap.setAttribute('role', 'note');
      wrap.setAttribute('data-gb-tooltip', reason);
      wrap.setAttribute('aria-label', `${text}は選べません（${reason}）`);
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'gb-btn gb-btn-sm';
      element.textContent = text;
      element.disabled = true;
      element.dataset.e2eId = 'restore-conflict-' + policy;
      wrap.append(element);
      return wrap;
    };
    const footer = [button('cancel', '中止', '残りは戻さず、ゴミ箱に残します')];
    footer.push(button('skip', 'スキップ', 'この項目は戻さず、ゴミ箱に残します'));
    if (choices.includes('replace')) {
      footer.push(button('replace', '置き換え', isRow ? '今あるトピックをゴミ箱へ移してから戻します' : '今ある方をゴミ箱へ移してから戻します'));
    } else if (unavailable.replace) footer.push(unavailableButton('replace', '置き換え', String(unavailable.replace)));
    if (choices.includes('keep_both')) {
      footer.push(button('keep_both', '両方残す', isRow ? '「名前_2」のような別の名前のトピックとして戻します' : '「名前 (2)」のような別の名前で戻します', true));
    } else if (unavailable.keep_both) footer.push(unavailableButton('keep_both', '両方残す', String(unavailable.keep_both)));
    modalApi = window.GBUI.createModal({
      id: 'gb-restore-conflict',
      title: '同じ名前の項目があります',
      body,
      footer,
      variant: 'standard',
      extraClass: 'gb-confirm',
      geometryKey: 'restore-conflict',
      initialFocus: () => [...footer].reverse().find(element => element.tagName === 'BUTTON') || footer[0],
      returnFocus: () => opener,
      closeLabel: '復元を中止',
      closeOnEsc: true,
      closeOnOverlay: false,
      onClose: () => resolve(answer),
    });
    modalApi.modal?.setAttribute?.('role', 'alertdialog');
    modalApi.open();
  });
}

// ゴミ箱の項目（{trash_name, trash_root}）を元の場所へ戻す。結果は refs と同じ並びで、
// { ok:true, value } / { ok:true, skipped:true }（戻さなかった。ゴミ箱に残る）/ { ok:false, error, status, detail }。
// options:
//   allowMissingOriginal  元の場所の記録が無い古い項目も戻す（ゴミ箱の画面からの復元）
//   singleRequest(ref, policy)  1件ずつ送る時の要求 { path, body }（ゴミ箱の画面は従来の /trash/restore を使う）
//   onProgress(done, total)     まとめて送った塊が済むたび
async function restoreTrashRefsWithConflicts(refs, options = {}) {
  const list = Array.isArray(refs) ? refs : [];
  const outcomes = new Array(list.length).fill(null);
  const attempts = new Array(list.length).fill(0);
  const ask = typeof options.ask === 'function' ? options.ask : askRestoreConflict;
  const itemFor = (index, policy) => ({
    trash_name: list[index].trash_name,
    ...(list[index].trash_root ? { trash_root: list[index].trash_root } : {}),
    ...(policy ? { conflict_policy: policy } : {}),
    ...(options.allowMissingOriginal ? { allow_missing_original: true } : {}),
  });
  const singleRequestFor = (index, policy) => {
    const custom = typeof options.singleRequest === 'function' ? options.singleRequest(list[index], policy) : null;
    return custom?.path ? custom : { path: '/outliner/restore', body: itemFor(index, policy) };
  };
  const failed = (error, status, detail) => ({
    ok: false, status: status || error?.status || 0, detail: detail ?? error?.payload?.detail ?? null,
    error: error || new Error(String(detail?.message || detail || '復元できませんでした')),
  });
  const sendSingles = async (indexes, policyFor) => {
    for (const index of indexes) {
      try {
        const request = singleRequestFor(index, policyFor(index));
        const value = await apiPost(request.path, request.body, { silentError: true });
        outcomes[index] = { ok: true, value, skipped: !!value?.skipped };
      } catch (error) {
        outcomes[index] = failed(error);
      }
    }
  };
  const send = async (indexes, policyFor) => {
    indexes.forEach(index => { attempts[index] += 1; });
    const useBatch = () => !_outlinerRestoreBatchUnsupported
      && indexes.length >= (options.batchMinimum || OUTLINER_RESTORE_BATCH_MIN);
    if (!useBatch()) { await sendSingles(indexes, policyFor); return; }
    for (let start = 0; start < indexes.length; start += OUTLINER_RESTORE_BATCH_CHUNK) {
      const chunk = indexes.slice(start, start + OUTLINER_RESTORE_BATCH_CHUNK);
      if (_outlinerRestoreBatchUnsupported) { await sendSingles(chunk, policyFor); continue; }
      try {
        const payload = await apiPost('/outliner/restore-batch', {
          items: chunk.map(index => itemFor(index, policyFor(index))),
        }, { silentError: true, timeoutMs: 600000 });
        const results = Array.isArray(payload?.results) ? payload.results : [];
        chunk.forEach((index, offset) => {
          const row = results[offset];
          if (row?.ok) outcomes[index] = { ok: true, value: row.value || {}, skipped: !!row.skipped };
          else outcomes[index] = failed(null, row?.status, row?.detail ?? '復元の結果を確認できませんでした');
        });
        if (typeof options.onProgress === 'function') options.onProgress(Math.min(start + chunk.length, indexes.length), indexes.length);
      } catch (error) {
        if (error?.status === 404 || error?.status === 405) {
          // 古い本体: まとめての復元が無い。1件ずつ送る。
          _outlinerRestoreBatchUnsupported = true;
          await sendSingles(chunk, policyFor);
        } else {
          chunk.forEach(index => { outcomes[index] = failed(error); });
        }
      }
    }
  };

  await send(list.map((_, index) => index).filter(index => list[index]?.trash_name), () => '');
  let applyAllPolicy = '';
  for (;;) {
    const conflicts = outcomes
      .map((outcome, index) => (outcome && !outcome.ok && _outlinerRestoreConflictDetail(outcome) && attempts[index] < 4 ? index : -1))
      .filter(index => index >= 0);
    if (!conflicts.length) break;
    const decided = new Map();
    for (let position = 0; position < conflicts.length; position += 1) {
      const index = conflicts[position];
      const detail = _outlinerRestoreConflictDetail(outcomes[index]);
      const choices = Array.isArray(detail.choices) ? detail.choices : [];
      let policy = applyAllPolicy && choices.includes(applyAllPolicy) ? applyAllPolicy : '';
      if (!policy) {
        const answer = await ask(detail, conflicts.length - position - 1);
        if (!answer) {
          // 中止: 残りは戻さない（ゴミ箱に残る）
          conflicts.slice(position).forEach(rest => { outcomes[rest] = { ok: true, skipped: true, conflict: true }; });
          break;
        }
        policy = answer.policy;
        if (answer.applyAll) applyAllPolicy = policy;
      }
      if (policy === 'skip') outcomes[index] = { ok: true, skipped: true, conflict: true };
      else decided.set(index, policy);
    }
    if (!decided.size) break;
    await send([...decided.keys()], index => decided.get(index));
  }
  return outcomes;
}

if (typeof window !== 'undefined') {
  window.MeldexRestoreConflict = {
    ask: askRestoreConflict,
    detail: _outlinerRestoreConflictDetail,
    restoreTrashRefs: restoreTrashRefsWithConflicts,
  };
}

// 復元する行はまだ無いので、戻る先のフォルダの行を「処理中」にして受け付け済みと分かるようにする
// （保存の往復が終わるまで何も変わらず、0.1秒以内の初動表示が無かった: 2026-12-22 M-014 被リンク）。
// 戻る先の行は操作できるままにし、再描画された別の行には触れず、元の状態を戻す。
function _showOutlinerRestorePending(records) {
  const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
  const parents = new Set();
  for (const record of records) {
    const path = _normalizeOutlinerPathForCompare(record?.item?.path || record?.currentPath || '');
    if (path) parents.add(_normalizeOutlinerPathForCompare(_outlinerParentPath(path)) || base);
  }
  return _showOutlinerPathsPending(parents);
}

// 指定した場所のツリーの行を「処理中」にし、元へ戻す関数を返す（通信の前に呼び、終わったら戻す）。
function _showOutlinerPathsPending(paths) {
  const marked = [];
  const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
  for (const raw of new Set(paths)) {
    const path = _normalizeOutlinerPathForCompare(raw || '');
    if (!path || typeof _pruneTreeNodeCache !== 'function') continue;
    const keys = [path];
    if (base && path !== base && !/^(?:[a-z]:\/|\/)/i.test(path)) keys.push(base + '/' + path);
    for (const key of keys) {
      for (const node of _pruneTreeNodeCache(key)) {
        const row = node.querySelector(':scope > .tree-node-row');
        if (!row || node.getAttribute('aria-busy') === 'true') continue;
        marked.push({ node, row, busy: node.getAttribute('aria-busy'), opacity: row.style.opacity });
        node.setAttribute('aria-busy', 'true');
        row.style.opacity = '0.62';
      }
    }
  }
  return () => {
    for (const { node, row, busy, opacity } of marked) {
      row.style.opacity = opacity;
      if (busy == null) node.removeAttribute('aria-busy');
      else node.setAttribute('aria-busy', busy);
    }
  };
}

async function _restoreOutlinerDeleteRecords(records) {
  const restored = [];
  const reflectedByParent = new Map();
