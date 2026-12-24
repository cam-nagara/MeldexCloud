/**
 * Meldex Outliner
 * フォルダツリー、検索、フィルタ、お気に入り、サイドバー
 */

const _outlinerPendingRenames = new Map();
const _outlinerPendingCopyPreviews = new Set();
const _outlinerPendingRenameKey = path => String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
async function _outlinerAwaitPendingRename(item) {
  for (let depth = 0; depth < 16; depth++) {
    const key = _outlinerPendingRenameKey(item?.path);
    let pending = _outlinerPendingRenames.get(key);
    if (!pending) {
      const matches = [..._outlinerPendingRenames].filter(([path]) => path.endsWith('/' + key) || key.endsWith('/' + path));
      if (matches.length > 1) throw new Error('名前を変更中の項目を特定できません');
      pending = matches[0]?.[1];
    }
    if (!pending) return item;
    const result = await pending.promise;
    if (!result.ok) throw new Error('名前の変更を保存できなかったため、移動を中止しました');
    item.path = result.newPath;
    item.name = result.newName || item.name;
    if (result.fileId) item.file_id = result.fileId;
  }
  throw new Error('名前の変更の完了を確認できません');
}
// ドロップ先・貼り付け先のフォルダ（またはその親）の名前の変更が保存中なら、終わるまで待って今の場所を返す。
// 作ってすぐ名前を変えたフォルダへすぐドロップすると、古い名前の場所へ移動しようとして失敗していた（2026-11-24 利用者の報告）。
async function _outlinerAwaitPendingRenameForTarget(path) {
  let current = String(path || '');
  for (let depth = 0; depth < 16 && current; depth++) {
    const key = _outlinerPendingRenameKey(current);
    const hit = [..._outlinerPendingRenames].find(([old]) => key === old || key.startsWith(old + '/')
      || key.endsWith('/' + old) || old.endsWith('/' + key) || key.includes('/' + old + '/'));
    if (!hit) return current;
    const [oldKey, pending] = hit;
    const result = await pending.promise;
    if (!result?.ok) throw new Error('移動先の名前の変更を保存できなかったため、移動を中止しました');
    const segments = current.replace(/\\/g, '/').split('/');
    const oldName = oldKey.split('/').pop();
    const newName = String(result.newPath || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    // 名前の変更は同じフォルダの中で最後の名前だけが変わる。今の場所の中で、その古い名前の所を置き換える。
    let replaced = false;
    for (let i = segments.length - 1; i >= 0 && !replaced; i--) {
      const prefix = segments.slice(0, i + 1).join('/').toLowerCase();
      if (segments[i].toLowerCase() === oldName && (prefix === oldKey || prefix.endsWith('/' + oldKey) || oldKey.endsWith('/' + prefix))) {
        segments[i] = newName || segments[i];
        replaced = true;
      }
    }
    if (!replaced) return current;
    current = segments.join('/');
  }
  return current;
}

// サイドバー全体でブラウザ標準の右クリックメニューを抑制（captureフェーズで確実に）
document.addEventListener('contextmenu', (e) => {
  if (e.target?.closest?.('#sidebar')) e.preventDefault();
}, true);

/* ==============================
   フォルダツリー
   ============================== */


// 展開状態は今回の起動中だけ復元する。前回起動時の保存値では枝を開かない。
let _outlinerExpansionSessionStarted = false;
function getExpandedPaths() {
  if (!_outlinerExpansionSessionStarted) return [];
  try {
    const paths = JSON.parse(localStorage.getItem('outliner-expanded') || '[]');
    return Array.isArray(paths) ? paths.filter(path => typeof path === 'string') : [];
  } catch { return []; }
}
function saveExpandedState(path, expanded) {
  let paths = getExpandedPaths();
  _outlinerExpansionSessionStarted = true;
  const key = _pathToFileId(path) || path;
  if (expanded && !paths.includes(key)) paths.push(key);
  else if (!expanded) paths = paths.filter(p => p !== key && p !== path);
  try { localStorage.setItem('outliner-expanded', JSON.stringify(paths)); } catch {}
}
function isExpandedState(path) {
  const paths = getExpandedPaths();
  const fid = _pathToFileId(path);
  return (fid && paths.includes(fid)) || paths.includes(path);
}

const OUTLINER_AUTO_EXPAND_LIMIT = 40;
const OUTLINER_CHILD_RENDER_CHUNK_SIZE = 120;
let _outlinerAutoExpandQueue = [];
let _outlinerAutoExpandRunning = false;
let _outlinerAutoExpandScheduled = 0;
let _outlinerAutoExpandOverflowNotified = false;
// デスクトップ起動時は初回のみ自動展開を抑制するが、
// ユーザー操作の更新では直前の展開状態を必ず復元する
let _outlinerForceExpansionMode = false;
let _outlinerLoadGeneration = 0;
let _outlinerLoadInFlight = null;
let _outlinerLastLoadCompletedAt = 0;
const OUTLINER_RECENT_LOAD_REUSE_MS = 4000;
const _treeNodeCache = new Map();

function _outlinerNowMs() {
  return typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
}

function _outlinerHasRenderedTree() {
  const el = document.getElementById('outliner-tree');
  return !!el?.querySelector?.(':scope > .tree-node');
}

function _outlinerScheduleRenderFrame(callback) {
  if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
    requestAnimationFrame(callback);
    return;
  }
  setTimeout(callback, 0);
}

function _outlinerChildRenderChunkSize(total) {
  return total > OUTLINER_CHILD_RENDER_CHUNK_SIZE ? OUTLINER_CHILD_RENDER_CHUNK_SIZE : Math.max(1, total || 1);
}

function _outlinerNextFrame() {
  return new Promise(resolve => _outlinerScheduleRenderFrame(resolve));
}

async function _appendOutlinerChildrenChunked(container, children, rootPath) {
  if (!container || !Array.isArray(children) || !children.length) return;
  if (typeof _registerFileIds === 'function') _registerFileIds(children);
  const chunkSize = _outlinerChildRenderChunkSize(children.length);
  for (let i = 0; i < children.length; i += chunkSize) {
    const fragment = document.createDocumentFragment();
    children.slice(i, i + chunkSize).forEach(child => {
      fragment.appendChild(createTreeNodeFromBrowse(child, rootPath));
    });
    container.appendChild(fragment);
    if (i + chunkSize < children.length) await _outlinerNextFrame();
  }
}

// 大量の子（既定150件以上）を持つフォルダ/シートは、フォルダツリー改修Phase3の仮想スクロール
// （gb-outliner-virtual-render.js）へ委譲し、表示範囲+オーバースキャン分だけをDOM化する。
// しきい値未満、またはモジュール未読込時は従来通り全件DOM化する。
// リンクファイル・添付ファイル（参照）の印をアイコンに重ねる（M-024。gb-folder-link-actions.js の共通の印）
function _outlinerAppendLinkMark(iconEl, item) {
  if (!iconEl || !item || (!item.linked && !item.contained_reference)) return;
  const mark = window.MeldexLinkMarks?.linkMarkFor?.(item);
  const el = mark ? window.MeldexLinkMarks.createMarkElement(mark, { className: 'tree-link-mark', size: 8 }) : null;
  if (el) {
    el.style.cssText = 'position:relative;top:-4px;left:-2px;display:inline-flex;';
    iconEl.appendChild(el);
  } else if (typeof lucide === 'function') {
    iconEl.insertAdjacentHTML('beforeend', '<span class="tree-link-mark" role="img" aria-label="リンクファイル" title="リンクファイル" style="position:relative;top:-4px;left:-2px;">' + lucide('link', 8) + '</span>');
  }
}

async function _appendOrVirtualizeOutlinerChildren(container, children, rootPath, meta) {
  if (!container || !Array.isArray(children)) return;
  if (typeof _registerFileIds === 'function') _registerFileIds(children);
  // 仮想スクロールは行を絶対配置するため、CSS Gridの複数列とは両立しない。
  // グリッド選択中はフレーム分割DOM描画を使い、実際の複数列を優先する。
  const useVirtualRows = globalThis.localStorage?.getItem?.('tree-layout') !== 'grid';
  if (useVirtualRows && window.GBOutlinerVirtualRender && window.GBOutlinerVirtualRender.attachNested(container, children)) {
    return;
  }
  if (!children.length) return;
  if (useVirtualRows && window.GBOutlinerVirtualRender && window.GBOutlinerVirtualRender.mount(container, children, rootPath, meta)) {
    return;
  }
  await _appendOutlinerChildrenChunked(container, children, rootPath);
}

function _treeNodeCacheKey(path) {
  return path == null ? '' : String(path);
}

function _compareTreeNodeDocumentOrder(a, b) {
  if (a === b) return 0;
  const pos = a.compareDocumentPosition(b);
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

function _registerTreeNode(el) {
  const path = _treeNodeCacheKey(el?._nodeData?.path || el?.dataset?.path || '');
  if (!path) return;
  let nodes = _treeNodeCache.get(path);
  if (!nodes) {
    nodes = new Set();
    _treeNodeCache.set(path, nodes);
  }
  nodes.add(el);
}

function _unregisterTreeNode(el, pathOverride) {
  const path = _treeNodeCacheKey(pathOverride || el?._nodeData?.path || el?.dataset?.path || '');
  if (!path) return;
  const nodes = _treeNodeCache.get(path);
  if (!nodes) return;
  nodes.delete(el);
  if (!nodes.size) _treeNodeCache.delete(path);
}

function _unregisterTreeSubtree(root) {
  if (!root) return;
  if (root.classList?.contains('tree-node')) _unregisterTreeNode(root);
  root.querySelectorAll?.('.tree-node').forEach(node => _unregisterTreeNode(node));
}

function _pruneTreeNodeCache(path) {
  const nodes = _treeNodeCache.get(path);
  if (!nodes) return [];
  const connected = [];
  for (const node of nodes) {
    if (node?.isConnected) connected.push(node);
    else nodes.delete(node);
  }
  if (!nodes.size) _treeNodeCache.delete(path);
  return connected;
}

function _findTreeNodeByPathFallback(path) {
  const found = [];
  document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node').forEach(node => {
    if (node._nodeData?.path === path) {
      _registerTreeNode(node);
      found.push(node);
    }
  });
  return found;
}

function _findTreeNodeByPath(path) {
  const key = _treeNodeCacheKey(path);
  if (!key) return null;
  let nodes = _pruneTreeNodeCache(key);
  if (!nodes.length) nodes = _findTreeNodeByPathFallback(key);
  if (!nodes.length) return null;
  nodes.sort(_compareTreeNodeDocumentOrder);
  return nodes.find(node => node.closest('#outliner-tree')) || nodes[0] || null;
}

function _isOutlinerDesktopLaunch() {
  try {
    const params = new URLSearchParams(window.location.search || '');
    return params.get('desktop') === '1' || document.documentElement?.dataset?.desktopLaunch === '1';
  } catch {
    return false;
  }
}

function _getOutlinerAutoExpandLimit() {
  if (_outlinerForceExpansionMode) return OUTLINER_AUTO_EXPAND_LIMIT;
  return _isOutlinerDesktopLaunch() && !_outlinerLastLoadCompletedAt ? 0 : OUTLINER_AUTO_EXPAND_LIMIT;
}

function _outlinerAutoExpandDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function _waitForOutlinerAutoExpandLoad(toggle) {
  const node = toggle?.closest?.('.tree-node');
  const childrenDiv = node?.querySelector?.(':scope > .tree-children');
  if (!childrenDiv || childrenDiv.dataset.loaded === 'true') {
    await _outlinerAutoExpandDelay(16);
    return;
  }
  for (let i = 0; i < 30; i++) {
    await _outlinerAutoExpandDelay(50);
    if (!toggle.isConnected || toggle.dataset.expanded !== 'true' || childrenDiv.dataset.loaded === 'true') return;
  }
}

function _notifyOutlinerAutoExpandLimit() {
  if (_outlinerAutoExpandOverflowNotified) return;
  _outlinerAutoExpandOverflowNotified = true;
  if (typeof showStatus === 'function') {
    showStatus('保存済みのフォルダ展開が多いため、一部だけ自動復元しました');
  }
}

async function _drainOutlinerAutoExpandQueue() {
  if (_outlinerAutoExpandRunning) return;
  _outlinerAutoExpandRunning = true;
  try {
    // createTreeNodeFromBrowse はまだ未接続のノードを返す。
    // 呼出元が fragment / 親コンテナへ追加し終えるまで復元を始めない。
    await _outlinerAutoExpandDelay(0);
    while (_outlinerAutoExpandQueue.length) {
      const toggle = _outlinerAutoExpandQueue.shift();
      if (toggle?.isConnected && toggle.dataset.expanded !== 'true') {
        toggle.click();
        await _waitForOutlinerAutoExpandLoad(toggle);
      } else {
        await _outlinerAutoExpandDelay(16);
      }
    }
  } finally {
    _outlinerAutoExpandRunning = false;
    // ホーム／ワークスペースだけの更新も独立した復元として扱う。
    // 前回の件数を持ち越すと、更新を繰り返しただけで上限に達して閉じてしまう。
    _outlinerAutoExpandScheduled = 0;
    _outlinerAutoExpandOverflowNotified = false;
    _outlinerForceExpansionMode = false;
  }
}

function _queueSavedOutlinerExpansion(item, toggle) {
  if (!item?.path || !toggle || toggle.dataset.expanded === undefined) return;
  if (!isExpandedState(item.path)) return;
  const limit = _getOutlinerAutoExpandLimit();
  if (limit <= 0) return;
  if (_outlinerAutoExpandScheduled >= limit) {
    _notifyOutlinerAutoExpandLimit();
    return;
  }
  _outlinerAutoExpandScheduled++;
  _outlinerAutoExpandQueue.push(toggle);
  _drainOutlinerAutoExpandQueue();
}

function _outlinerResolvedType(type, path) {
  const rawType = String(type || '');
  const lowerPath = String(path || '').split(/[?#]/)[0].toLowerCase();
  if (!['folder', 'database', 'entity'].includes(rawType) && (lowerPath.endsWith('.mel-board') || lowerPath.endsWith('.board.md'))) return 'board';
  if (lowerPath.endsWith('.mel-form')) return 'form-app';
  if (lowerPath.endsWith('.mel-map')) return 'map';
  if (type === 'scriptnote' || (typeof isScriptNotePath === 'function' && isScriptNotePath(path))) return 'scriptnote';
  return type || 'page';
}

function _outlinerIconName(type, path, isSpecialFolder) {
  if (isSpecialFolder) return 'folderDot';
  const resolvedType = _outlinerResolvedType(type, path);
  if (resolvedType === 'folder') return 'folder';
  if (typeof uiTypeIconName === 'function') {
    const shared = uiTypeIconName(resolvedType);
    if (shared) return shared;
  }
  const fallback = {
    image: 'image',
    video: 'video',
    audio: 'audio',
    html: 'globe',
    csv: 'table',
    psd: 'brush',
    clip: 'penTool',
    '3d': 'box',
    document: 'fileText',
    archive: 'archive',
    app: 'settings',
    unknown: 'fileQuestion',
  };
  return fallback[resolvedType] || 'page';
}

function _outlinerIconMarkup(item, size) {
  const fallback = lucide(_outlinerIconName(item?.type, item?.path, item?.type === 'folder' && isWorkFolder(item?.path)), size || 18);
  return window.MeldexFileIcons?.render(item, size || 18, fallback) ?? fallback;
}

// ツリーの名前の入力欄（その場の名前の変更）が開いているか
function _outlinerInlineRenameActive() {
  return !!document.querySelector('#outliner-tree .tree-label > input, #body-home .tree-label > input, #body-workspaces .tree-label > input');
}

// 名前の入力中は、ツリーの作り直しを入力が終わった後へ回す（作り直すと入力欄ごと消えて、入力中の名前が
// 失われていた。取込の完了などの外部の変更の通知から直接呼ばれる経路で起きる: 2026-11-22 M-014 横断の検査）。
// 呼び出し元は待たせない（入力が長く続いても、ほかの処理が止まらないように）。後回しにした読み直しは1回にまとめる。
let _outlinerDeferredRefresh = null;
function _outlinerDeferUntilInlineRenameEnds(kind, opts) {
  const pending = _outlinerDeferredRefresh || (_outlinerDeferredRefresh = { kind, opts: { ...opts, ignoreInlineRename: true } });
  if (kind === 'refresh') { pending.kind = 'refresh'; pending.opts = { ...opts, ignoreInlineRename: true }; }
  if (!pending.timer) {
    pending.timer = setInterval(() => {
      if (_outlinerInlineRenameActive()) return;
      clearInterval(pending.timer);
      _outlinerDeferredRefresh = null;
      const run = pending.kind === 'refresh' ? refreshOutliner : loadOutliner;
      Promise.resolve().then(() => run(pending.opts)).catch(error => console.warn('[outliner] 後回しにした読み直しに失敗しました', error));
    }, 150);
  }
  return { deferred: true };
}

async function loadOutliner(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!opts.ignoreInlineRename && _outlinerInlineRenameActive()) return _outlinerDeferUntilInlineRenameEnds('load', opts);
  const perfStartedAt = _outlinerNowMs();
  if (!opts.force && opts.coalesce && _outlinerLoadInFlight) {
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('outliner.load.coalesced', perfStartedAt, { reason: opts.reason || '' });
    }
    return _outlinerLoadInFlight;
  }
  const recentMs = Number.isFinite(opts.recentMs) ? opts.recentMs : OUTLINER_RECENT_LOAD_REUSE_MS;
  if (!opts.force && opts.skipIfRecentlyLoaded && _outlinerLastLoadCompletedAt
      && (perfStartedAt - _outlinerLastLoadCompletedAt) < recentMs && _outlinerHasRenderedTree()) {
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('outliner.load.skip.recent', perfStartedAt, {
        ageMs: Math.round(perfStartedAt - _outlinerLastLoadCompletedAt),
        reason: opts.reason || '',
      });
    }
    return { skipped: true, reason: 'recent' };
  }

  if (typeof _outlinerInMemorySyncedFolders !== 'undefined' && _outlinerInMemorySyncedFolders?.clear) {
    _outlinerInMemorySyncedFolders.clear();
  }
  const loadGeneration = ++_outlinerLoadGeneration;
  const loadPromise = (async () => {
    const useLoadingIndicator = !opts.suppressLoading;
    const loading = useLoadingIndicator ? showLoading('フォルダを読み込み中...', { key: 'outliner' }) : null;
    let rendered = false;
    try {
      // フォルダツリー改修Phase4: 再読込前に未開始のサムネイル/形式アイコン取得と
      // 監視をすべて後始末する（設定OFF切替後の再読込もこの経路を通る）
      const prepareRender = () => {
        _outlinerAutoExpandScheduled = 0;
        _outlinerAutoExpandOverflowNotified = false;
        window.GBOutlinerThumbnails?.resetAll();
      };
      if (typeof _primeFileLockCacheFromStorage === 'function') _primeFileLockCacheFromStorage();
      // スクロール位置を保存してから再読み込み
      const tree = document.getElementById('tree-scroll-container');
      const scrollTop = tree ? tree.scrollTop : 0;
      try {
        const roots = await (opts.rootsRequest || apiFetch('/outliner-roots'));
        if (loadGeneration !== _outlinerLoadGeneration) {
          if (typeof _logPerfEvent === 'function') {
            _logPerfEvent('outliner.load.stale', perfStartedAt, { stage: 'roots', reason: opts.reason || '' });
          }
          return { stale: true };
        }
        const rootList = Array.isArray(roots) ? roots : [];
        // 起動の確認が遅れても、同じ根元の応答で操作中の枝と位置を作り直さない。
        if (opts.preserveUnchangedRoots && !opts.force && _outlinerHasUnchangedRoots(rootList)) {
          if (typeof _registerFileIds === 'function') _registerFileIds(_outlinerVisibleRoots(rootList));
          _outlinerLastLoadCompletedAt = _outlinerNowMs();
          return { reused: true };
        }
        prepareRender();
        renderOutlinerMultiRoot(rootList);
        rendered = true;
        if (typeof _logPerfEvent === 'function') {
          _logPerfEvent('outliner.load.roots', perfStartedAt, {
            rootsCount: Array.isArray(roots) ? roots.length : 0,
          });
        }
      } catch (e) {
        if (opts.preserveUnchangedRoots && !opts.force && _outlinerHasRenderedTree()) throw e;
        // フォールバック: 従来のルートフォルダルート
        try {
          const items = await apiFetch('/browse?all_files=true&form_hierarchy=true' + (window.MeldexFolderListingPrefs?.browseParam?.() || ''));
          if (loadGeneration !== _outlinerLoadGeneration) {
            if (typeof _logPerfEvent === 'function') {
              _logPerfEvent('outliner.load.stale', perfStartedAt, { stage: 'legacy', reason: opts.reason || '' });
            }
            return { stale: true };
          }
          prepareRender();
          renderOutlinerLegacy(items);
          rendered = true;
          if (typeof _logPerfEvent === 'function') {
            _logPerfEvent('outliner.load.legacy', perfStartedAt, {
              itemCount: Array.isArray(items) ? items.length : 0,
              fallback: true,
            });
          }
        } catch (e2) {
          if (loadGeneration === _outlinerLoadGeneration) {
            prepareRender();
            renderOutlinerLegacy([]);
            rendered = true;
          }
        }
      }
      if (loadGeneration !== _outlinerLoadGeneration) return { stale: true };
      if (typeof applyGlobalFilter === 'function') applyGlobalFilter();
      // スクロール位置を復元（DOM再構築後も確実に復元）
      if (tree) {
        tree.scrollTop = scrollTop;
        requestAnimationFrame(() => { tree.scrollTop = scrollTop; });
      }
      if (typeof _scheduleFileLockRefreshForOutliner === 'function') _scheduleFileLockRefreshForOutliner();
      if (rendered) _outlinerLastLoadCompletedAt = _outlinerNowMs();
      return { rendered };
    } finally {
      if (typeof _logPerfEvent === 'function') _logPerfEvent('outliner.load.total', perfStartedAt);
      if (useLoadingIndicator) hideLoading(loading);
    }
  })();
  _outlinerLoadInFlight = loadPromise;
  try {
    return await loadPromise;
  } finally {
    if (_outlinerLoadInFlight === loadPromise) _outlinerLoadInFlight = null;
  }
}

const _browseItemTypeResolutionInFlight = new Map();
const _browseItemResolvedTypes = new Map();
let _browseItemTypeResolutionQueue = Promise.resolve();
const BROWSE_ITEM_VISIBLE_WAIT_TIMEOUT_MS = 5000;
const BROWSE_ITEM_TYPE_CHECK_TIMEOUT_MS = 15000;
const BROWSE_ITEM_TYPE_POST_VISIBLE_DELAY_MS = 250;

function _browseItemNeedsTypeCheck(item) {
  return !!(item?.type_resolved !== true && item?.needs_type_check === true && item?.path);
}

function _clearBrowseItemResolvedTypeCache() {
  _browseItemResolvedTypes.clear();
}

function _browseItemPositiveTimeout(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(1, numeric) : fallback;
}

async function _requestBrowseItemTypeWithTimeout(path, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const fetchOptions = { silentError: true };
  if (controller) fetchOptions.signal = controller.signal;
  let timeoutId = 0;
  const requestOutcome = Promise.resolve()
    .then(() => apiFetch('/check-type?path=' + encodeURIComponent(path), fetchOptions))
    .then(result => ({ result }), error => ({ error }));
  const timeoutOutcome = new Promise(resolve => {
    timeoutId = setTimeout(() => {
      try { controller?.abort(); } catch {}
      resolve({ timedOut: true });
    }, timeoutMs);
  });
  const outcome = await Promise.race([requestOutcome, timeoutOutcome]);
  if (timeoutId) clearTimeout(timeoutId);
  if (outcome?.timedOut || outcome?.error) return { resolved: false, type: '' };
  const result = outcome?.result;
  const type = typeof result?.type === 'string' ? result.type : '';
  if (!type || result?.type_resolved === false || result?.needs_type_check === true) {
    return { resolved: false, type: '' };
  }
  return { resolved: true, type };
}

async function _resolveBrowseItemTypeOnDemand(item, options) {
  if (!_browseItemNeedsTypeCheck(item)) return item?.type || 'folder';
  const path = String(item.path);
  if (_browseItemResolvedTypes.has(path)) {
    item.type = _browseItemResolvedTypes.get(path);
    item.needs_type_check = false;
    item.type_resolved = true;
    return item.type;
  }
  let request = _browseItemTypeResolutionInFlight.get(path);
  if (!request) {
    const timeoutMs = _browseItemPositiveTimeout(options?.timeoutMs, BROWSE_ITEM_TYPE_CHECK_TIMEOUT_MS);
    request = _requestBrowseItemTypeWithTimeout(path, timeoutMs);
    _browseItemTypeResolutionInFlight.set(path, request);
    request.finally(() => {
      if (_browseItemTypeResolutionInFlight.get(path) === request) _browseItemTypeResolutionInFlight.delete(path);
    });
  }
  const resolution = await request;
  if (!resolution?.resolved || !resolution.type) return item?.type || 'folder';
  _browseItemResolvedTypes.set(path, resolution.type);
  item.type = resolution.type;
  item.needs_type_check = false;
  item.type_resolved = true;
  if (typeof registerFileTypes === 'function') registerFileTypes([item]);
  return item.type;
}

function _applyCachedBrowseItemType(item) {
  if (!item?.path) return false;
  const path = String(item.path);
  if (item.type_resolved === true) {
    _browseItemResolvedTypes.delete(path);
    item.needs_type_check = false;
    return false;
  }
  if (!_browseItemResolvedTypes.has(path)) return false;
  item.type = _browseItemResolvedTypes.get(path);
  item.needs_type_check = false;
  item.type_resolved = true;
  return true;
}

function _normalizeBrowseItemPanePath(path) {
  return String(path || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function _captureBrowseItemPaneSnapshot(expectedPath, options) {
  const opts = options || {};
  const paneContext = opts.paneContext
    || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  let paneId = paneContext?.paneId
    || (typeof GBLayout !== 'undefined' ? (GBLayout.activePane || '') : '');
  // paneContext 由来の paneId は論理名（例: 'main'）のことがあり、レイアウトの実ノードID
  // （例: 'pane-main'）と一致しないと _browseItemPaneSnapshotIsCurrent の照合が常に失敗して
  // 型判定待ちのアクティベーションが無音で中断される。検証用IDは実IDへフォールバックする
  // （paneContext 自体はペインルーティング用にそのまま保持する）。
  if (paneId && typeof GBLayout !== 'undefined' && typeof GBLayout.findNode === 'function'
      && !GBLayout.findNode(GBLayout.root, paneId)) {
    paneId = GBLayout.activePane || '';
  }
  const activeTab = paneId && typeof GBTabs !== 'undefined' && typeof GBTabs.getActiveTab === 'function'
    ? GBTabs.getActiveTab(paneId)
    : null;
  return {
    paneContext,
    paneId,
    tabId: activeTab?.id || '',
    expectedPath: opts.requirePath === false ? '' : _normalizeBrowseItemPanePath(expectedPath || activeTab?.path || ''),
  };
}

function _browseItemPaneSnapshotIsCurrent(snapshot) {
  if (!snapshot) return true;
  const paneId = snapshot.paneId || snapshot.paneContext?.paneId || '';
  if (!paneId || typeof GBLayout === 'undefined' || typeof GBTabs === 'undefined') return true;
  if (typeof GBLayout.findNode === 'function' && !GBLayout.findNode(GBLayout.root, paneId)) return false;
  if (!snapshot.tabId && !snapshot.expectedPath) return true;
  if (typeof GBTabs.getActiveTab !== 'function') return true;
  const activeTab = GBTabs.getActiveTab(paneId);
  if (!activeTab) return false;
  if (snapshot.tabId && activeTab.id !== snapshot.tabId) return false;
  if (snapshot.expectedPath
      && _normalizeBrowseItemPanePath(activeTab.path) !== snapshot.expectedPath) return false;
  return true;
}

async function _openResolvedBrowseItemType(item, type, options) {
  const opts = options || {};
  const paneContext = opts.paneSnapshot?.paneContext || opts.paneContext || null;
  const openOpts = { fromExplorer: true, skipHighlight: true, ...(opts.openOptions || {}) };
  if (type === 'database' && typeof selectDatabase === 'function') {
    await selectDatabase(item.path, paneContext, openOpts);
    return true;
  }
  if (type === 'calendar' && typeof openCalendarFile === 'function') {
    await openCalendarFile(item.name, item.path, { ...openOpts, paneContext });
    return true;
  }
  return false;
}

function _browseItemResolutionIsStillActive(node, path, options) {
  if (typeof options?.isStillActive === 'function') {
    try { return options.isStillActive() === true; } catch { return false; }
  }
  const row = node?.querySelector?.(':scope > .tree-node-row');
  if (row) return !!(row.isConnected && row.classList.contains('active'));
  return typeof _folderPath !== 'undefined' && _folderPath === path;
}

async function _waitForBrowseItemVisible(afterVisiblePromise, timeoutMs) {
  let timeoutId = 0;
  const visibleOutcome = Promise.resolve(afterVisiblePromise).then(() => true, () => true);
  const timeoutOutcome = new Promise(resolve => {
    timeoutId = setTimeout(() => resolve(false), timeoutMs);
  });
  const visible = await Promise.race([visibleOutcome, timeoutOutcome]);
  if (timeoutId) clearTimeout(timeoutId);
  return visible;
}

function _scheduleBrowseItemTypeResolution(node, item, afterVisiblePromise, options) {
  if (!_browseItemNeedsTypeCheck(item)) return Promise.resolve({ skipped: 'not-needed' });
  const opts = options || {};
  const path = String(item.path);
  const visibleWaitTimeoutMs = _browseItemPositiveTimeout(
    opts.visibleWaitTimeoutMs,
    BROWSE_ITEM_VISIBLE_WAIT_TIMEOUT_MS,
  );
  const postVisibleDelayMs = Number.isFinite(Number(opts.postVisibleDelayMs))
    ? Math.max(0, Number(opts.postVisibleDelayMs))
    : BROWSE_ITEM_TYPE_POST_VISIBLE_DELAY_MS;
  return (async () => {
    if (!_browseItemResolutionIsStillActive(node, path, opts)) return { skipped: 'inactive' };
    // 表示待ちは直列キューの外。遅い/停止したフォルダが後続項目を塞がない。
    const visible = await _waitForBrowseItemVisible(afterVisiblePromise, visibleWaitTimeoutMs);
    if (!visible) return { skipped: 'visible-timeout' };
    if (postVisibleDelayMs) await new Promise(resolve => setTimeout(resolve, postVisibleDelayMs));
    if (!_browseItemResolutionIsStillActive(node, path, opts)) return { skipped: 'inactive' };

    const queued = _browseItemTypeResolutionQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (!_browseItemResolutionIsStillActive(node, path, opts)
              || !_browseItemNeedsTypeCheck(item)) return { skipped: 'inactive' };
          const type = await _resolveBrowseItemTypeOnDemand(item, { timeoutMs: opts.typeCheckTimeoutMs });
          if (_browseItemNeedsTypeCheck(item)) return { skipped: 'unresolved' };
          if (!_browseItemResolutionIsStillActive(node, path, opts)) return { skipped: 'inactive' };
          if (node) _syncOutlinerResolvedItemType(node, item);
          if (!_browseItemPaneSnapshotIsCurrent(opts.paneSnapshot)) return { skipped: 'pane-changed', type };
          if (typeof opts.onResolved === 'function') {
            const handled = await opts.onResolved({ item, type, paneSnapshot: opts.paneSnapshot || null });
            if (handled !== false) return { resolved: true, type, handled: true };
          }
          const opened = await _openResolvedBrowseItemType(item, type, opts);
          return { resolved: true, type, opened };
        } catch (error) {
          return { skipped: 'error', error: error?.message || String(error) };
        }
      });
    _browseItemTypeResolutionQueue = queued.then(() => undefined, () => undefined);
    return queued;
  })();
}

function _syncOutlinerResolvedItemType(node, item) {
  const row = node?.querySelector?.(':scope > .tree-node-row');
  if (!row || !item) return;
  const previousType = row.dataset.itemType || '';
  row.dataset.itemType = item.type || '';
  const toggle = row.querySelector('.tree-toggle');
  const children = node.querySelector(':scope > .tree-children');
  const isExpandable = item.needsMapping !== true && (item.type === 'folder' || item.type === 'database' || item.type === 'form-app');
  if (previousType && previousType !== item.type && children) {
    children.replaceChildren();
    children.dataset.loaded = 'false';
    children.classList.add('collapsed');
    if (toggle) {
      toggle.classList.remove('expanded');
      toggle.dataset.expanded = 'false';
    }
  }
  if (toggle) {
    if (isExpandable) {
      if (!toggle.dataset.expanded) {
        toggle.innerHTML = lucide('chevronRight', 16);
        toggle.dataset.expanded = 'false';
      }
    } else {
      toggle.classList.remove('expanded');
      toggle.innerHTML = '';
      delete toggle.dataset.expanded;
      children?.classList.add('collapsed');
    }
  }
  const icon = row.querySelector('.tree-icon');
  if (icon) {
    icon.innerHTML = _outlinerIconMarkup(item, 18);
    if (item.linked) icon.innerHTML += '<span style="position:relative;top:-4px;left:-2px;">' + lucide('externalLink', 8) + '</span>';
  }
}

function renderOutlinerLegacy(items) {
  const el = document.getElementById('outliner-tree');
  _unregisterTreeSubtree(el);
  el.innerHTML = '';
  const visibleItems = (items || []).filter(item => !(typeof isOutlinerDeletePendingPath === 'function' && isOutlinerDeletePendingPath(item?.path)));
  OUTLINER_CONFLICT_PATHS.clear();
  _registerOutlinerConflictPaths(visibleItems);
  if (typeof _registerFileIds === 'function') _registerFileIds(visibleItems);
  const fragment = document.createDocumentFragment();
  visibleItems.forEach(item => fragment.appendChild(createTreeNodeFromBrowse(item)));
  el.appendChild(fragment);
  window.dispatchEvent(new CustomEvent('meldex:outliner-rendered'));
  // ルート直下のマニュアル並び順を復元（_root キーで保存される）
  const rootSort = getSortForFolder('_root');
  if (rootSort.sort === 'manual') applyManualSort(el, '_root');
  else {
    const nodes = [...el.querySelectorAll(':scope > .tree-node')];
    nodes.sort((a, b) => compareItemsForFolderSort(a._nodeData, b._nodeData, rootSort.sort, rootSort.order));
    nodes.forEach(node => el.appendChild(node));
  }
}

function _outlinerVisibleRoots(roots) {
  // ワークスペース由来のルートはワークスペースセクション側で表示するため、ソースフォルダセクションには描画しない
  return roots.filter(r => r.visible
    && !(r.kind === 'workspace' || r.workspaceId)
    && !(typeof isOutlinerDeletePendingPath === 'function' && isOutlinerDeletePendingPath(r.path)));
}

function _outlinerRootItems(roots) {
  return _outlinerVisibleRoots(roots).map(root => {
    const isWorkspaceRoot = root.kind === 'workspace' || !!root.workspaceId;
    return {
      name: root.name,
      type: 'folder',
      path: root.path,
      sourceId: isWorkspaceRoot ? '' : (root.sourceId || root.id || ''),
      provider: root.provider || '',
      dropboxPath: root.dropboxPath || '',
      needsMapping: root.needsMapping === true,
      rootKind: root.kind || '',
      workspaceId: root.workspaceId || '',
      file_id: root.file_id || '',
      _isRoot: true,
    };
  });
}

function _outlinerHasUnchangedRoots(roots) {
  const tree = document.getElementById('outliner-tree');
  const nodes = Array.from(tree?.querySelectorAll(':scope > .tree-node') || []);
  if (!nodes.length) return false;
  const items = _outlinerRootItems(roots);
  if (nodes.length !== items.length) return false;
  const keys = ['name', 'type', 'path', 'sourceId', 'provider', 'dropboxPath', 'needsMapping', 'rootKind', 'workspaceId', 'file_id', '_isRoot'];
  const signature = item => JSON.stringify(keys.map(key => item?.[key]));
  const current = nodes.map(node => signature(node._nodeData)).sort();
  const incoming = items.map(signature).sort();
  return current.every((value, index) => value === incoming[index]);
}

function renderOutlinerMultiRoot(roots) {
  const el = document.getElementById('outliner-tree');
  _unregisterTreeSubtree(el);
  el.innerHTML = '';
  const visibleRoots = _outlinerVisibleRoots(roots);
  const rootItems = _outlinerRootItems(visibleRoots);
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
  try { window.MeldexDraftRecovery?.notifySystemLocksLoaded?.(); } catch (_) {}
}
function isSystemLockedItem(path) {
  return _pathOrAncestorIn(_systemLockedItemPaths, path);
}
function _legacyLockedItems() {
  try {
    const data = JSON.parse(localStorage.getItem(LOCKED_ITEMS_KEY) || '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}
function _isFileLockSystemExcluded(path) {
  const parts = _normalizeLockedItemPath(path).split('/').filter(Boolean);
  return parts.some(part => FILE_LOCK_SYSTEM_EXCLUDED.includes(part));
}
function _fileLockAuthHeaders() {
  let token = '';
  try { token = localStorage.getItem('meldex-auth-token') || localStorage.getItem('crossfolio-auth-token') || ''; } catch {}
  return token ? { Authorization: 'Bearer ' + token } : {};
}
async function _fileLockApi(path, opts = {}) {
  const headers = { ..._fileLockAuthHeaders(), ...(opts.headers || {}) };
  if (opts.body != null && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
    && typeof window.MeldexDataAccess?.requestJson === 'function') {
    return window.MeldexDataAccess.requestJson(path, { ...opts, headers });
  }
  const res = await fetch(API_BASE + path, { ...opts, headers });
  const text = await res.text();
  let payload = {};
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = { detail: text }; }
  }
  if (!res.ok) {
    const detail = payload?.detail?.message || payload?.detail || payload?.error || res.statusText;
    throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
  return payload;
}
async function _ensureRoleLoaded(force = false) {
  if (_fileLockRoleLoaded && !force) return _currentRoleCache;
  if (_fileLockRolePromise && !force) return _fileLockRolePromise;
  _fileLockRolePromise = (async () => {
    try {
      const me = await _fileLockApi('/auth/me');
      _currentRoleCache = me?.role || 'viewer';
    } catch {
      _currentRoleCache = 'viewer';
    }
    _fileLockRoleLoaded = true;
    return _currentRoleCache;
  })();
  try { return await _fileLockRolePromise; }
  finally { _fileLockRolePromise = null; }
}
function isFileLockOwner() {
  // 起動途中の役割キャッシュを、Cloud接続完了後や別ワークスペースへ持ち越さない。
  // ロック保存側のMeldexFileLockStoreと同じ現在の所有者情報で表示を判断する。
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
    return window.MeldexRuntimeAdapter.getWorkspaceState?.()?.isOwner === true;
  }
  return _currentRoleCache === 'owner';
}
function _writeFileLockCache(entries) {
  _fileLockEntries = Array.isArray(entries) ? entries : [];
  _fileLockLoaded = true;
  try {
    localStorage.setItem(LOCKED_ITEMS_KEY, JSON.stringify({ entries: _fileLockEntries, cachedAt: Date.now() }));
  } catch {}
}
function _readCachedFileLocks() {
  const data = _legacyLockedItems();
  return Array.isArray(data.entries) ? data.entries : [];
}
function _primeFileLockCacheFromStorage() {
  if (_fileLockLoaded || _fileLockEntries.length) return _fileLockEntries;
  _fileLockEntries = _readCachedFileLocks();
  return _fileLockEntries;
}
function _fileLockEntryFromEntries(entries, path) {
  if (!entries?.length) return null;
  const fid = typeof _pathToFileId === 'function' ? _pathToFileId(path) : '';
  const target = _normalizeLockedItemPath(path);
  return (entries || []).find(entry => {
    if (fid && entry?.file_id === fid) return true;
    // normalized_path はサーバーで解決した絶対パス、path は設定時の表示パス（ワークスペース相対）。
    // 画面のパスは相対なので両方と照合する（file_id の無いファイルのロックが見つからなかった。S4）
    return [entry?.normalized_path, entry?.path].some((raw) => {
      const base = _normalizeLockedItemPath(raw || '');
      return base && (target === base || target.startsWith(base + '/'));
    });
  }) || null;
}
async function _migrateLegacyLocksToServerIfOwner() {
  if (_legacyFileLocksMigrated) return;
  _legacyFileLocksMigrated = true;
  await _ensureRoleLoaded();
  if (!isFileLockOwner()) return;
  const legacy = _legacyLockedItems();
  if (!legacy || Array.isArray(legacy.entries)) return;
  const pairs = Object.entries(legacy).filter(([, value]) => value === true);
  if (!pairs.length) return;
  for (const [key] of pairs) {
    const path = (typeof _fileIdToPath === 'function' && _fileIdToPath(key)) || key;
    if (!path || _isFileLockSystemExcluded(path)) continue;
    try {
      await _fileLockApi('/file-lock', {
        method: 'PUT',
        body: JSON.stringify({ path, file_id: path === key ? '' : key }),
      });
    } catch {}
  }
}
async function _ensureLocksLoaded(options = {}) {
  const force = !!options.force;
  if (_fileLockLoaded && !force) return _fileLockEntries;
  if (_fileLockLoadPromise && !force) return _fileLockLoadPromise;
  const pending = (async () => {
    await _ensureRoleLoaded();
    await _migrateLegacyLocksToServerIfOwner();
    try {
      const data = await _fileLockApi(options.reuseVerified ? '/file-lock?verified=1' : '/file-lock');
      if (_fileLockLoadPromise === pending) _writeFileLockCache(data.entries || []);
    } catch {
      if (_fileLockLoadPromise === pending) _writeFileLockCache(_readCachedFileLocks());
    }
    if (!_fileLockRefreshTimer) {
      _fileLockRefreshTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        _ensureLocksLoaded({ force: true, reuseVerified: true })
          .then(() => window.MeldexFileLockBadge?.refreshAll?.())
          .catch(() => {});
      }, 5 * 60 * 1000);
    }
    return _fileLockEntries;
  })();
  _fileLockLoadPromise = pending;
  try { return await pending; }
  finally { if (_fileLockLoadPromise === pending) _fileLockLoadPromise = null; }
}
function getLockedItems() { return { entries: _fileLockEntries.slice() }; }
function _fileLockEntryForPath(path) {
  if (isSystemLockedItem(path)) return { system: true, path, lock_reason: 'システム保護' };
  if (_fileLockLoaded || _fileLockEntries.length) return _fileLockEntryFromEntries(_fileLockEntries, path);
  const fid = typeof _pathToFileId === 'function' ? _pathToFileId(path) : '';
  const legacy = _legacyLockedItems();
  if (fid && legacy[fid]) return { path, file_id: fid };
  return legacy[path] ? { path } : null;
}
function isItemLocked(path) {
  return !!getItemDropboxProtectionLabel(path) || !!_fileLockEntryForPath(path);
}
function getItemDropboxProtectionLabel(path) {
  if (window.isItemDropboxReadOnly?.(path)) return 'Dropboxで閲覧専用';
  const lock = window.getItemDropboxLockInfo?.(path);
  if (!lock?.is_locked || lock.is_lockholder) return '';
  return lock.lockholder_name ? 'Dropboxで編集中: ' + lock.lockholder_name : 'Dropboxで編集中';
}
function getItemLockReason(path) {
  const entry = _fileLockEntryForPath(path);
  return String(entry?.lock_reason || '').trim();
}

function _fileLockHistorySnapshot(path) {
  const entry = _fileLockEntryForPath(path);
  if (!entry || entry.system) return null;
  return {
    path: entry.path || path,
    file_id: entry.file_id || ((typeof _pathToFileId === 'function' && _pathToFileId(path)) || ''),
    lock_reason: entry.lock_reason || entry.reason || '',
  };
}

function _sameFileLockHistorySnapshot(a, b) {
  try { return JSON.stringify(a || null) === JSON.stringify(b || null); }
  catch { return false; }
}

async function _restoreFileLockHistorySnapshot(path, snapshot) {
  await _ensureRoleLoaded();
  if (!isFileLockOwner()) {
    if (typeof showStatus === 'function') showStatus('編集ロックの履歴復元は管理者のみ可能です', true);
    return false;
  }
  if (snapshot) {
    await _fileLockApi('/file-lock', {
      method: 'PUT',
      body: JSON.stringify({
        path: snapshot.path || path,
        file_id: snapshot.file_id || ((typeof _pathToFileId === 'function' && _pathToFileId(path)) || ''),
        reason: snapshot.lock_reason || '',
      }),
    });
  } else {
    await _fileLockApi('/file-lock?path=' + encodeURIComponent(path), { method: 'DELETE' });
  }
  await _ensureLocksLoaded({ force: true });
  await refreshOutliner();
  if (typeof refreshVisibleFolderLockState === 'function') refreshVisibleFolderLockState();
  return true;
}

function pushOutlinerFileLockHistory(path, beforeSnapshot, afterSnapshot) {
  if (typeof historyPush !== 'function') return false;
  if (_sameFileLockHistorySnapshot(beforeSnapshot, afterSnapshot)) return false;
  const label = afterSnapshot ? 'フォルダツリー: 編集ロック' : 'フォルダツリー: 編集ロック解除';
  historyPush(
    label,
    () => _restoreFileLockHistorySnapshot(path, beforeSnapshot),
    () => _restoreFileLockHistorySnapshot(path, afterSnapshot),
    // 共通の履歴に積む（フォルダツリーの移動・削除と同じ）。以前の専用の範囲はどの画面の Ctrl+Z からも届かず、
    // 編集ロックを取り消せなかった（2026-11-22 M-014 フォルダツリー網羅テスト）。
    '',
    path || ''
  );
  return true;
}

async function toggleItemLock(path) {
  try {
    if (isSystemLockedItem(path)) return false;
    if (_isFileLockSystemExcluded(path)) {
      if (typeof showStatus === 'function') showStatus('システムフォルダは編集ロックできません', true);
      return false;
    }
    await _ensureRoleLoaded();
    if (!isFileLockOwner()) {
      if (typeof showStatus === 'function') showStatus('編集ロックの設定は管理者のみ可能です', true);
      return false;
    }
    await _ensureLocksLoaded();
    const locked = !!_fileLockEntryForPath(path);
    const before = _fileLockHistorySnapshot(path);
    if (locked) {
      await _fileLockApi('/file-lock?path=' + encodeURIComponent(path), { method: 'DELETE' });
    } else {
      // ダイアログ禁止原則: window.prompt は使わない。
      // 編集ロックの理由は任意であり、後から付箋アノテート・履歴ノートで補足できるため、
      // ロック取得時点では空でセットし、必要なら後段で編集する運用にする。
      await _fileLockApi('/file-lock', {
        method: 'PUT',
        body: JSON.stringify({ path, file_id: (typeof _pathToFileId === 'function' && _pathToFileId(path)) || '', reason: '' }),
      });
    }
    await _ensureLocksLoaded({ force: true });
    const after = _fileLockHistorySnapshot(path);
    pushOutlinerFileLockHistory(path, before, after);
    await refreshOutliner();
    window.MeldexFileLockBadge?.refreshAll?.();
    return true;
  } catch (error) {
    const message = error?.message ? String(error.message) : '更新に失敗しました';
    if (typeof showStatus === 'function') showStatus('編集ロックの更新に失敗しました: ' + message, true);
    try { await _ensureLocksLoaded({ force: true }); } catch {}
    if (typeof refreshVisibleOutlinerLockState === 'function') refreshVisibleOutlinerLockState();
    if (typeof refreshVisibleFolderLockState === 'function') refreshVisibleFolderLockState();
    return false;
  }
}

function _applyOutlinerLockStateToNode(nodeEl) {
  if (!nodeEl || !nodeEl._nodeData) return;
  const item = nodeEl._nodeData;
  const row = nodeEl.querySelector(':scope > .tree-node-row');
  const label = row?.querySelector('.tree-label');
  if (!row || !label || !item.path) return;
  row.querySelector('.tree-lock-badge')?.remove();
  const locked = isItemLocked(item.path);
  row.draggable = !locked && !item._isRoot;
  label.style.fontStyle = locked ? 'italic' : '';
  _syncOutlinerAddHoverButton(nodeEl, item, locked);
  if (!locked) {
    row.removeAttribute('title');
    delete row.dataset.gbTooltip;
    return;
  }
  const lockBadge = document.createElement('span');
  lockBadge.className = 'tree-lock-badge';
  lockBadge.innerHTML = lucide('lock', 12);
  const lockReason = typeof getItemLockReason === 'function' ? getItemLockReason(item.path) : '';
  lockBadge.title = getItemDropboxProtectionLabel(item.path)
    || (isSystemLockedItem(item.path) ? 'システム保護中です' : ('編集ロック中' + (lockReason ? ': ' + lockReason : '')));
  lockBadge.dataset.gbTooltip = lockBadge.title;
  lockBadge.style.cssText = 'display:inline-flex;align-items:center;opacity:0.65;margin-left:4px;flex-shrink:0;';
  row.title = lockBadge.title;
  row.dataset.gbTooltip = lockBadge.title;
  row.appendChild(lockBadge);
}

const OUTLINER_CONFLICT_PATHS = new Set();

function _normalizeOutlinerConflictPath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function _outlinerConflictBasename(path) {
  const normalized = _normalizeOutlinerConflictPath(path).replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function _isOutlinerDropboxConflictName(name) {
  const normalized = String(name || '').replace(/_/g, ' ');
  return /\bconflicted\s+copy\b/i.test(normalized) || /競合.*コピー/.test(normalized);
}

function _outlinerOriginalPathForConflictPath(path) {
  const normalized = _normalizeOutlinerConflictPath(path);
  const index = normalized.lastIndexOf('/');
  const dir = index >= 0 ? normalized.slice(0, index) : '';
  const name = index >= 0 ? normalized.slice(index + 1) : normalized;
  const match = /^(.*)\s+\((?:[^)]*conflicted\s+copy[^)]*|[^)]*競合[^)]*コピー[^)]*)\)(\.[^.]*)?$/i.exec(name);
  if (!match) return '';
  const originalName = `${match[1] || ''}${match[2] || ''}`.trim();
  if (!originalName) return '';
  return dir ? `${dir}/${originalName}` : originalName;
}

function _registerOutlinerConflictPaths(items) {
  if (!Array.isArray(items)) return;
  const paths = new Set(items.map(item => _normalizeOutlinerConflictPath(item?.path)).filter(Boolean));
  items.forEach(item => {
    const path = _normalizeOutlinerConflictPath(item?.path);
    if (!path || !_isOutlinerDropboxConflictName(_outlinerConflictBasename(path))) return;
    OUTLINER_CONFLICT_PATHS.add(path);
    const originalPath = _outlinerOriginalPathForConflictPath(path);
    if (originalPath && paths.has(originalPath)) OUTLINER_CONFLICT_PATHS.add(originalPath);
  });
}

function _isOutlinerConflictPath(path) {
  const normalized = _normalizeOutlinerConflictPath(path);
  if (!normalized) return false;
  return OUTLINER_CONFLICT_PATHS.has(normalized)
    || _isOutlinerDropboxConflictName(_outlinerConflictBasename(normalized))
    || !!window.MeldexSaveSafety?.isConflictPath?.(normalized);
}

function _syncOutlinerConflictBadgeToNode(nodeEl) {
  if (!nodeEl || !nodeEl._nodeData) return;
  const row = nodeEl.querySelector(':scope > .tree-node-row');
  const label = row?.querySelector('.tree-label');
  if (!row || !label) return;
  row.querySelector('.tree-conflict-badge')?.remove();
  row.classList.remove('has-conflict');
  if (!_isOutlinerConflictPath(nodeEl._nodeData.path)) return;
  row.classList.add('has-conflict');
  const badge = document.createElement('span');
  badge.className = 'tree-conflict-badge';
  badge.innerHTML = lucide('triangleAlert', 12);
  badge.title = '競合が発生しています。比較ビューまたは競合解消ダイアログで確認してください';
  badge.dataset.gbTooltip = badge.title;
  label.insertAdjacentElement('afterend', badge);
}

function refreshVisibleOutlinerConflictState() {
  document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node')
    .forEach(node => _syncOutlinerConflictBadgeToNode(node));
}

window.addEventListener('meldex-save-conflicts-change', () => {
  refreshVisibleOutlinerConflictState();
});

function _createOutlinerAddHoverButton(nodeEl, item) {
  const addBtn = document.createElement('span');
  addBtn.className = 'tree-hover-btn';
  addBtn.innerHTML = lucide('plus', 14);
  addBtn.title = '新規作成';
  addBtn.dataset.treeCreate = 'true';
  addBtn.dataset.gbTooltip = 'このフォルダ内に項目を新規作成します';
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = addBtn.getBoundingClientRect();
    const z = parseFloat(document.documentElement.style.zoom) || 1;
    _showTreeAddMenu(r.left / z, r.bottom / z, nodeEl, item);
  });
  return addBtn;
}

function _syncOutlinerAddHoverButton(nodeEl, item, locked) {
  const row = nodeEl?.querySelector?.(':scope > .tree-node-row');
  const hoverBtns = row?.querySelector?.('.tree-hover-btns');
  if (!hoverBtns || item?.type === 'entity') return;
  const addButton = hoverBtns.querySelector('[data-tree-create]');
  if (locked) {
    addButton?.remove();
    return;
  }
  if (!addButton) hoverBtns.appendChild(_createOutlinerAddHoverButton(nodeEl, item));
}

function refreshVisibleOutlinerLockState() {
  document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node')
    .forEach(node => _applyOutlinerLockStateToNode(node));
}

let _fileLockOutlinerRefreshPending = false;
function _scheduleFileLockRefreshForOutliner() {
  if (_fileLockOutlinerRefreshPending || typeof _ensureLocksLoaded !== 'function') return;
  _fileLockOutlinerRefreshPending = true;
  Promise.resolve(_ensureLocksLoaded({ force: !_fileLockLoaded }))
    .then(() => {
      refreshVisibleOutlinerLockState();
      if (typeof refreshVisibleFolderLockState === 'function') refreshVisibleFolderLockState();
      window.MeldexFileLockBadge?.refreshAll?.();
    })
    .catch(() => {})
    .finally(() => { _fileLockOutlinerRefreshPending = false; });
}

window.addEventListener?.('meldex:verified-file-lock-store-changed', () => {
  _ensureLocksLoaded({ force: true, reuseVerified: true }).then(() => {
    refreshVisibleOutlinerLockState();
    if (typeof refreshVisibleFolderLockState === 'function') refreshVisibleFolderLockState();
    window.MeldexFileLockBadge?.refreshAll?.();
  }).catch(() => {});
});

const NODE_COLORS_KEY = 'outliner-node-colors';
function getNodeColors() {
  try { return JSON.parse(localStorage.getItem(NODE_COLORS_KEY)) || {}; } catch { return {}; }
}
function getNodeColor(path) {
  const colors = getNodeColors();
  const fid = _pathToFileId(path);
  return (fid && colors[fid]) || colors[path] || '';
}
function setNodeColor(path, color) {
  const colors = getNodeColors();
  const key = _pathToFileId(path) || path;
  if (color) colors[key] = color; else delete colors[key];
  try { localStorage.setItem(NODE_COLORS_KEY, JSON.stringify(colors)); } catch {}
}

const OUTLINER_SETTINGS_HISTORY_KEYS = [
  SORT_SETTINGS_KEY,
  MANUAL_ORDER_KEY,
  LOCKED_ITEMS_KEY,
  NODE_COLORS_KEY,
  'meldex-favorites',
];

function refreshOutlinerSettingsAfterHistory() {
  if (typeof renderFolderGrid === 'function' && typeof _folderPath !== 'undefined' && _folderPath) {
    renderFolderGrid({ preserveSelectedPaths: typeof _folderSelectedItems !== 'undefined' ? _folderSelectedItems.map(item => item.path) : [] });
  }
  if (typeof refreshOutliner === 'function') {
    refreshOutliner();
    return;
  }
  if (typeof loadOutliner === 'function') loadOutliner();
  if (typeof renderFavorites === 'function') renderFavorites();
  if (typeof renderHomeFolderTree === 'function') renderHomeFolderTree({ reason: 'settings-history' });
  if (typeof renderWorkspaceSidebar === 'function') renderWorkspaceSidebar();
}

async function refreshOutliner(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!opts.ignoreInlineRename && _outlinerInlineRenameActive()) return [_outlinerDeferUntilInlineRenameEnds('refresh', opts)];
  const refreshJobs = [];
  if (typeof loadOutliner === 'function') refreshJobs.push(Promise.resolve().then(() => loadOutliner(opts)));
  if (typeof renderFavorites === 'function') refreshJobs.push(Promise.resolve().then(() => renderFavorites()));
  if (typeof renderHomeFolderTree === 'function') refreshJobs.push(Promise.resolve().then(() => renderHomeFolderTree({ reason: opts.reason || 'refresh-outliner' })));
  if (typeof renderWorkspaceSidebar === 'function') refreshJobs.push(Promise.resolve().then(() => renderWorkspaceSidebar()));
  return Promise.allSettled(refreshJobs);
}

let _topicRecordsOutlinerRefreshTimer = null;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('meldex:topic-records-updated', (event) => {
    // シートの読み込み通知は表示データの投影用で、フォルダ構造の変更ではない。
    // 全ツリーを消して復元すると、別シートを開くだけで展開した枝が一旦閉じてしまう。
    // 列名変更前の最新化（column-confirm）と移動前の最新化（before-transfer）も同じく
    // トピック名やフォルダを変えない。以前は列名変更のたびにフォルダツリー全体を読み直していた。
    if (['open', 'outliner-expand', 'column-confirm', 'before-transfer'].includes(event.detail?.reason)) return;
    // セルの値だけを保存した通知もトピック名やフォルダを変えない。連続入力のたびに
    // ツリー全体を読み直していた（2026-11-19）。名前が変わる保存は structural のまま届く。
    if (event.detail?.reason === 'save' && event.detail?.structural === false) return;
    // ボードのトピック更新はフォルダ構造を変えない。旧ボードの移行・
    // 再照合や snapshot 更新は save 以外（reason なしを含む）でも通知する。
    // 通知理由に依存せず文書を判定し、別パネルを含む全ツリー再構築を避ける。
    const detail = event.detail || {};
    const boardDocument = detail.viewDocument?.defaultSurface === 'board'
      || /(?:\.mel-board|\.board\.md|\.board\.json|\.canvas\.json)$/i.test(detail.dbPath || detail.legacyPath || '');
    if (boardDocument) return;
    clearTimeout(_topicRecordsOutlinerRefreshTimer);
    _topicRecordsOutlinerRefreshTimer = setTimeout(async () => {
      const settled = await refreshOutliner({ force: true, reason: 'topic-records-updated' });
      const failures = settled.filter(result => result.status === 'rejected');
      if (!failures.length) return;
      const detail = {
        failures: failures.map(result => String(result.reason?.message || result.reason || '再読込に失敗しました')),
        retry: () => refreshOutliner({ force: true, reason: 'topic-records-retry' }),
      };
      window.dispatchEvent(new CustomEvent('meldex:topic-outliner-refresh-failed', { detail }));
      if (typeof showStatus === 'function') {
        showStatus('保存は完了しましたが、フォルダ／トピック一覧を更新できませんでした。更新ボタンで再試行してください', true);
      }
    }, 40);
  });
}

async function refreshOutlinerFromButton(event) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const btn = event?.currentTarget?.closest?.('.sidebar-section-btn, .cloud-mobile-tree-refresh')
    || event?.target?.closest?.('.sidebar-section-btn, .cloud-mobile-tree-refresh')
    || null;
  if (btn?.disabled) return;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  // 更新前の展開状態を維持するため、自動展開の制限とカウンタを初期化する
  _outlinerForceExpansionMode = true;
  _outlinerAutoExpandScheduled = 0;
  _outlinerAutoExpandOverflowNotified = false;
  try {
    const results = await refreshOutliner({ force: true, reason: 'manual-refresh' });
    const failedCount = (results || []).filter(result => result?.status === 'rejected').length;
    if (typeof showStatus === 'function') {
      showStatus(failedCount ? 'フォルダツリーの一部更新に失敗しました' : 'フォルダツリーを更新しました', !!failedCount);
    }
  } catch (error) {
    if (typeof showStatus === 'function') showStatus('フォルダツリーの更新に失敗しました', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
    if (!_outlinerAutoExpandQueue.length && !_outlinerAutoExpandRunning) {
      _outlinerForceExpansionMode = false;
    }
  }
}

function captureOutlinerSettingsHistory(keys) {
  const targetKeys = keys && keys.length ? keys : OUTLINER_SETTINGS_HISTORY_KEYS;
  if (typeof captureLocalStorageSettings === 'function') {
    return captureLocalStorageSettings(targetKeys);
  }
  const storage = {};
  targetKeys.forEach(key => {
    try { storage[key] = localStorage.getItem(key); }
    catch { storage[key] = null; }
  });
  return { keys: targetKeys.slice(), storage };
}

function pushOutlinerSettingsHistory(label, beforeSnapshot, detail, keys) {
  if (typeof pushLocalStorageSettingsHistory !== 'function') return false;
  const afterSnapshot = captureOutlinerSettingsHistory(keys);
  return pushLocalStorageSettingsHistory(
    label || 'フォルダツリー: 設定変更',
    beforeSnapshot,
    afterSnapshot,
    detail || '',
    refreshOutlinerSettingsAfterHistory
  );
}

function applyNodeColor(row, color) {
  const label = row.querySelector('.tree-label');
  const icon = row.querySelector('.tree-icon');
  if (color) {
    if (label) label.style.color = color;
    if (icon) icon.style.color = color;
  } else {
    if (label) label.style.color = '';
    if (icon) icon.style.color = '';
  }
}

function createTreeNodeFromBrowse(item, rootPath) {
  // item: {name, type: "folder"|"database"|"page"|"scenario", path}
  const div = document.createElement('div');
  div.className = 'tree-node';
  div._nodeData = item;
  if (item.path) div.dataset.path = item.path;
  if (typeof isOutlinerCopyPendingPath === 'function' && isOutlinerCopyPendingPath(item.path)) _outlinerSetCopyPendingNode(div, true);
  if (item.sourceId) div.dataset.sourceId = item.sourceId;
  if (item.rootKind) div.dataset.rootKind = item.rootKind;
  if (item.workspaceId) div.dataset.workspaceId = item.workspaceId;
  if (item.file_id) _registerFileId(item.path, item.file_id);

  const row = document.createElement('div');
  row.className = 'tree-node-row';
  row.dataset.itemType = item.type || '';
  if (item.sourceId) row.dataset.sourceId = item.sourceId;
  if (item.rootKind) row.dataset.rootKind = item.rootKind;
  if (item.workspaceId) row.dataset.workspaceId = item.workspaceId;
  const itemLocked = item.path && isItemLocked(item.path);
