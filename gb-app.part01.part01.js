/* ==============================
   デバッグログ
   ============================== */
const _recentLogs = [];
const _RECENT_LOG_MAX = 50;

function _pushRecentLog(level, data) {
  _recentLogs.push({ level, time: new Date().toISOString(), ...data });
  if (_recentLogs.length > _RECENT_LOG_MAX) _recentLogs.shift();
}

function getRecentLogs() { return [..._recentLogs]; }

function _redactCrashLogData(data) {
  const safe = { ...(data || {}) };
  ['path', 'filePath', 'filename', 'fileName', 'targetPath', 'currentPath', 'currentPagePath', 'currentDbPath'].forEach((key) => {
    if (key in safe) safe[key] = '[redacted]';
  });
  return safe;
}

function _sendLog(level, data) {
  try {
    const safeData = _redactCrashLogData(data);
    _pushRecentLog(level, safeData);
    const payload = JSON.stringify({
      level,
      time: new Date().toISOString(),
      view: state?.view || '',
      ...safeData
    });
    if (window.MeldexBetaFeedback?.recordLog) {
      window.MeldexBetaFeedback.recordLog(level, JSON.parse(payload));
    }
    if (window.MeldexBetaFeedback && !window.MeldexBetaFeedback.isCrashReportEnabled()) return;
    if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) return;
    navigator.sendBeacon(API_BASE + '/debug-log',
      new Blob([payload], { type: 'text/plain' }));
  } catch {}
}

window.addEventListener('error', (e) => {
  _sendLog('error', {
    message: e.message,
    filename: e.filename,
    lineno: e.lineno,
    colno: e.colno,
    stack: e.error?.stack || ''
  });
});

// 利用者の操作の直後に起きた未処理の失敗は、ログ送信だけでなく画面にも出す。以前はログ送信
// だけで、メニューからの列名変更などが失敗しても画面に何も出なかった。背景処理の失敗で
// 通知が乱発しないよう、直前（5秒以内）に操作があった時だけ、同じ内容は10秒に1回に絞る。
let _lastUserGestureAt = 0;
const _recentUnhandledNotices = new Map();
['pointerdown', 'keydown'].forEach((type) => {
  window.addEventListener(type, () => { _lastUserGestureAt = Date.now(); }, true);
});

function _shouldNotifyUnhandledRejection(reason) {
  const name = String(reason?.name || '');
  if (name === 'AbortError' || reason?.cancelled === true || reason?.silent === true) return false;
  if (Date.now() - _lastUserGestureAt > 5000) return false;
  const key = String(reason?.message || reason || '');
  const last = _recentUnhandledNotices.get(key) || 0;
  if (Date.now() - last < 10000) return false;
  _recentUnhandledNotices.set(key, Date.now());
  if (_recentUnhandledNotices.size > 50) _recentUnhandledNotices.clear();
  return true;
}

window.addEventListener('unhandledrejection', (e) => {
  _sendLog('error', {
    message: e.reason?.message || String(e.reason),
    stack: e.reason?.stack || ''
  });
  try {
    if (typeof showStatus === 'function' && _shouldNotifyUnhandledRejection(e.reason)) {
      const message = String(e.reason?.message || e.reason || '').trim();
      showStatus('操作を完了できませんでした' + (message ? ': ' + message : ''), true);
    }
  } catch {}
});

/* ==============================
   状態管理
   ============================== */
// API_BASE は meldex-core.js で定義済み

/* ==============================
   file_id キャッシュ（同期参照専用、APIコール禁止）
   ============================== */
const _fileIdCache = {};  // { path: file_id }
const _pathCache = {};    // { file_id: path }
const FILE_ID_MAP_KEY = 'meldex-file-id-map';
let _storedFileIdMapCache = null;

function _normalizeStoredFileIdMap(map) {
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

function _readLatestStoredFileIdMap() {
  // まとめ書きの途中の変更（下の _fileIdMapRewritePending）があれば、先に保存してから読む
  _flushFileIdMapRewrite();
  return _normalizeStoredFileIdMap(_readStorageJson(FILE_ID_MAP_KEY, {}));
}

// 名前の変更・移動に伴う「保存済みの file_id の対応表」の書き直しを、同じ処理の区切りの中では1回にまとめる。
// 多数の項目の移動（100 件の塊の結果を続けて反映する）で、1件ごとに表全体を読み直して書き直していた
// （表は件数に比例して大きくなるので、件数の2乗で遅くなる。3,000 件の移動で塊の間が 0.06 秒 → 4.5 秒へ伸びていた。2026-11-25 実測）。
// メモリ上の表は1件ごとにすぐ変える。保存は、区切りの直後（次のタスク）か、次に保存先を読む時に行う。
// その間に別の画面が保存先を書き換えていたら、保存先を読み直して、ためておいた変更を順に当ててから書く（別の画面の分を消さない）。
let _fileIdMapRewritePending = null;   // { baseRaw, ops: [[oldPath, newPath, fileId], ...] }

function _readFileIdMapRaw() {
  try { return localStorage.getItem(FILE_ID_MAP_KEY); } catch { return null; }
}

function _applyFileIdMapRename(map, oldPath, newPath, fileId) {
  let changed = false;
  const parent = _normalizeAppPathForCompare(oldPath);
  const prefix = parent + '/';
  Object.keys(map).forEach(path => {
    // 多くのキーは既に正規の形（区切りが「/」・前後の空白なし・末尾の「/」なし）。その時は文字列の比較だけで済ませる。
    const plain = path.indexOf('\\') < 0 && path.charCodeAt(path.length - 1) !== 47 && path === path.trim();
    if (plain ? !(parent && (path === parent || path.startsWith(prefix))) : !_isSameOrChildPath(path, oldPath)) return;
    const mapped = _mapRenamedPath(path, oldPath, newPath);
    const existingId = map[path];
    delete map[path];
    map[mapped] = (path === oldPath && fileId) ? fileId : existingId;
    changed = true;
  });
  if (fileId && map[newPath] !== fileId) {
    map[newPath] = fileId;
    changed = true;
  }
  return changed;
}

function _flushFileIdMapRewrite() {
  const pending = _fileIdMapRewritePending;
  if (!pending) return;
  _fileIdMapRewritePending = null;
  if (!pending.changed) return;
  if (_readFileIdMapRaw() === pending.baseRaw && _storedFileIdMapCache) {
    // 保存先は、読んだ時のまま。メモリ上の表（変更済み）をそのまま書く
    _writeStorageJson(FILE_ID_MAP_KEY, _storedFileIdMapCache);
    return;
  }
  // 別の画面が書き換えていた: 今の保存先の内容へ、ためておいた変更を順に当てる
  const latest = _normalizeStoredFileIdMap(_readStorageJson(FILE_ID_MAP_KEY, {}));
  pending.ops.forEach(([oldPath, newPath, fileId]) => { _applyFileIdMapRename(latest, oldPath, newPath, fileId); });
  _storedFileIdMapCache = latest;
  _writeStorageJson(FILE_ID_MAP_KEY, latest);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // 画面を離れる時は、まとめ書きの残りを保存してから離れる
  window.addEventListener('pagehide', _flushFileIdMapRewrite);
}

function _storedFileIdMap() {
  if (_storedFileIdMapCache) return _storedFileIdMapCache;
  _storedFileIdMapCache = _readLatestStoredFileIdMap();
  return _storedFileIdMapCache;
}

function _rememberFileId(path, fileId) {
  const previousId = _fileIdCache[path];
  if (previousId && previousId !== fileId && _pathCache[previousId] === path) delete _pathCache[previousId];
  _fileIdCache[path] = fileId;
  _pathCache[fileId] = path;
}

function _registerFileIds(items) {
  const entries = Array.isArray(items)
    ? items.map(item => [item?.path, item?.file_id || item?.fileId])
    : Object.entries(items || {});
  if (!entries.length) return 0;
  const validEntries = entries.filter(([path, fileId]) => !!(path && fileId));
  if (!validEntries.length) return 0;
  const hadStoredCache = _storedFileIdMapCache != null;
  let map = _storedFileIdMap();
  let changed = false;
  let registered = 0;
  for (const [path, fileId] of validEntries) {
    _rememberFileId(path, fileId);
    registered += 1;
    if (map[path] !== fileId) changed = true;
  }
  if (changed) {
    // 別ウィンドウが追加したキーを古いセッションキャッシュで消さないよう、
    // 変更バッチの書き込み直前にだけ最新値を再読込する。初回バッチは
    // _storedFileIdMap() の1回をそのまま使うため、I/Oは最大1 read + 1 write。
    if (hadStoredCache) map = _readLatestStoredFileIdMap();
    let persistedChanged = false;
    for (const [path, fileId] of validEntries) {
      if (map[path] === fileId) continue;
      map[path] = fileId;
      persistedChanged = true;
    }
    _storedFileIdMapCache = map;
    if (persistedChanged) {
      try { localStorage.setItem(FILE_ID_MAP_KEY, JSON.stringify(map)); } catch {}
    }
  }
  return registered;
}

function _registerFileId(path, fileId) {
  if (!path || !fileId) return;
  if (_fileIdCache[path] === fileId && _pathCache[fileId] === path) return;
  _registerFileIds([{ path, file_id: fileId }]);
}

function _pathToFileId(path) {
  if (!path) return '';
  if (_fileIdCache[path]) return _fileIdCache[path];
  const fileId = _storedFileIdMap()[path] || '';
  if (fileId) _rememberFileId(path, fileId);
  return fileId;
}

function _fileIdToPath(fileId) {
  return _pathCache[fileId] || '';
}

function _syncStoredFileIdMapFromStorageEvent(event) {
  if (!event || event.key !== FILE_ID_MAP_KEY) return;
  let next = {};
  try { next = _normalizeStoredFileIdMap(event.newValue ? JSON.parse(event.newValue) : {}); } catch {}
  const previous = _storedFileIdMapCache || {};
  Object.entries(previous).forEach(([path, fileId]) => {
    if (Object.prototype.hasOwnProperty.call(next, path)) return;
    if (_fileIdCache[path] === fileId) delete _fileIdCache[path];
    if (_pathCache[fileId] === path) delete _pathCache[fileId];
  });
  _storedFileIdMapCache = next;
  Object.entries(next).forEach(([path, fileId]) => {
    if (path && fileId) _rememberFileId(path, fileId);
  });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', _syncStoredFileIdMapFromStorageEvent);
}

function _readStorageJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function _readStorageArray(key) {
  const parsed = _readStorageJson(key, []);
  return Array.isArray(parsed) ? parsed : [];
}

function _writeStorageJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// 長押しの判定中だけ、ページのスクロールで取り消す。以前は呼び出しごとに window へスクロールの監視を足し、
// 外さないまま要素を捨てていた（フォルダのカードは開くたびに千件単位で増え、追加のたびの重複確認で
// 500項目のフォルダを開く時間が30回で0.2秒→1.2秒へ伸びた: M-025 2026-12-01）。監視は1つだけ置く。
const _longPressPendingClears = new Set();
let _longPressScrollBound = false;
function _longPressCancelPendingOnScroll() {
  for (const clear of Array.from(_longPressPendingClears)) clear();
}

function addLongPressHandler(element, handler, options = {}) {
  if (!element || typeof handler !== 'function') return () => {};
  const requestedDelayMs = Number.isFinite(options.duration) ? options.duration : options.delayMs;
  const requestedMoveTolerance = Number.isFinite(options.moveThreshold) ? options.moveThreshold : options.moveTolerance;
  const delayMs = Number.isFinite(requestedDelayMs) ? Math.max(20, requestedDelayMs) : 520;
  const moveTolerance = Number.isFinite(requestedMoveTolerance) ? Math.max(2, requestedMoveTolerance) : 10;
  let timer = null;
  let suppressTimer = null;
  let startX = 0;
  let startY = 0;
  let pointerId = null;
  let fired = false;
  let suppressNextActivation = false;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    pointerId = null;
    fired = false;
    _longPressPendingClears.delete(clear);
  };
  const clearSuppression = () => {
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = null;
    suppressNextActivation = false;
  };
  const scheduleSuppressionReset = () => {
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      suppressTimer = null;
      suppressNextActivation = false;
    }, 700);
  };
  const consumeSuppressedActivation = (event) => {
    if (!suppressNextActivation) return false;
    if (event.target?.closest?.('input[type="checkbox"], input[type="radio"], .row-select-cb, .row-select-all-cb')) {
      return false;
    }
    event.preventDefault();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    else event.stopPropagation();
    fired = false;
    clearSuppression();
    return true;
  };
  const createLongPressEvent = (event) => ({
    clientX: startX,
    clientY: startY,
    target: event.target || element,
    currentTarget: element,
    pointerType: event.pointerType || 'touch',
    pointerId: event.pointerId,
    originalEvent: event,
    preventDefault: () => event.preventDefault(),
    stopPropagation: () => event.stopPropagation(),
    stopImmediatePropagation: () => {
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      else event.stopPropagation();
    },
  });

  const cancelIfMoved = (event) => {
    if (pointerId == null || event.pointerId !== pointerId) return;
    if (Math.abs(event.clientX - startX) > moveTolerance || Math.abs(event.clientY - startY) > moveTolerance) clear();
  };

  const onDown = (event) => {
    if (event.pointerType === 'mouse' && options.mouse !== true) return;
    if (event.button != null && event.button !== 0) return;
    clear();
    clearSuppression();
    if (options.shouldStart?.(event) === false) return;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    _longPressPendingClears.add(clear);
    if (!_longPressScrollBound) {
      _longPressScrollBound = true;
      window.addEventListener('scroll', _longPressCancelPendingOnScroll, true);
    }
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      suppressNextActivation = true;
      try {
        event.preventDefault();
        event.stopPropagation();
        element.setPointerCapture?.(event.pointerId);
      } catch {}
      handler(createLongPressEvent(event));
    }, delayMs);
  };

  const onUp = (event) => {
    if (pointerId == null || event.pointerId !== pointerId) return;
    const shouldSuppressClick = fired || suppressNextActivation;
    clear();
    if (shouldSuppressClick) {
      suppressNextActivation = true;
      scheduleSuppressionReset();
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onClick = (event) => {
    consumeSuppressedActivation(event);
  };
  const onContextMenu = (event) => {
    if (!consumeSuppressedActivation(event)) clear();
  };

  element.addEventListener('pointerdown', onDown);
  element.addEventListener('pointermove', cancelIfMoved);
  element.addEventListener('pointerup', onUp);
  element.addEventListener('pointercancel', clear);
  element.addEventListener('pointerleave', clear);
  element.addEventListener('lostpointercapture', clear);
  element.addEventListener('click', onClick, true);
  element.addEventListener('contextmenu', onContextMenu, true);

  return () => {
    clear();
    clearSuppression();
    element.removeEventListener('pointerdown', onDown);
    element.removeEventListener('pointermove', cancelIfMoved);
    element.removeEventListener('pointerup', onUp);
    element.removeEventListener('pointercancel', clear);
    element.removeEventListener('pointerleave', clear);
    element.removeEventListener('lostpointercapture', clear);
    element.removeEventListener('click', onClick, true);
    element.removeEventListener('contextmenu', onContextMenu, true);
  };
}
window.addLongPressHandler = addLongPressHandler;

function _collectPathsNeedingFileIdMigration() {
  const allPaths = new Set();
  const prefixes = ['dbViewConfig:', 'validationRules:', 'entityTemplates:',
                    'gb-cal-mode-', 'gb-cal-date-', 'fv-panel-cfg:'];
  const allKeys = [];
  for (let i = 0; i < localStorage.length; i++) allKeys.push(localStorage.key(i));
  for (const key of allKeys) {
    if (!key) continue;
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) {
        const path = key.substring(prefix.length);
        if (path && path.length > 1 && !path.match(/^[0-9a-f]{16}$/)) allPaths.add(path);
      }
    }
  }
  const _collectPaths = (items) => {
    if (!Array.isArray(items)) return;
    items.forEach(item => {
      if (item.path) allPaths.add(item.path);
      if (item.children) _collectPaths(item.children);
    });
  };
  _collectPaths(_readStorageArray('meldex-favorites'));
  _collectPaths(_readStorageArray(RECENT_KEY));
  try { JSON.parse(localStorage.getItem('outliner-expanded') || '[]').forEach(p => { if (p && !p.match(/^[0-9a-f]{16}$/)) allPaths.add(p); }); } catch {}
  for (const key of ['outliner-sort', 'outliner-manual-order', 'outliner-locked-items', 'outliner-node-colors']) {
    try { Object.keys(JSON.parse(localStorage.getItem(key) || '{}')).forEach(p => { if (p && !p.match(/^[0-9a-f]{16}$/)) allPaths.add(p); }); } catch {}
  }
  const wf = localStorage.getItem('outliner-work-folder');
  if (wf) allPaths.add(wf);
  if (typeof getWorkFolders === 'function') getWorkFolders().forEach(record => allPaths.add(record.path));
  const mcp = localStorage.getItem('main-calendar-path');
  if (mcp) allPaths.add(mcp);
  const lastView = _readStorageJson('lastView', null);
  ['path', 'dbPath', 'entityPath'].forEach(key => { if (lastView?.[key]) allPaths.add(lastView[key]); });
  return { allPaths, wf, mcp, prefixes };
}

// file_id マイグレーション: 旧パスキーを file_id キーに一括変換（初回のみ）
async function _migratePathsToFileIds() {
  const { allPaths, wf, mcp, prefixes } = _collectPathsNeedingFileIdMigration();

  if (localStorage.getItem('_file-id-migrated') && allPaths.size === 0) return;
  if (allPaths.size === 0) { localStorage.setItem('_file-id-migrated', '1'); return; }

  // 解決待ちの間に別の経路でIDが確定しても、移行前に開いたシートを見落とさない。
  const previousIds = new Map();
  for (const path of allPaths) previousIds.set(path, _pathToFileId(path));

  // 2. サーバーに一括解決
  let idMap;
  try {
    idMap = await apiPost('/file-ids', { paths: [...allPaths] });
  } catch (e) {
    console.warn('[Meldex] file_id migration failed:', e);
    return; // 失敗時は次回再試行
  }

  const resolved = Object.entries(idMap);
  const affected = new Set();
  for (const [path, fileId] of resolved) {
    if (fileId && (previousIds.get(path) !== fileId || _pathToFileId(path) !== fileId)) {
      affected.add(fileId);
    }
  }

  // 3. プレフィックス付きキーを変換
  for (const prefix of prefixes) {
    for (const [path, fileId] of resolved) {
      if (!fileId) continue;
      const oldKey = prefix + path;
      const val = localStorage.getItem(oldKey);
      if (val) {
        localStorage.setItem(prefix + fileId, val);
        localStorage.removeItem(oldKey);
        affected.add(fileId);
      }
    }
  }

  // 4. favorites に file_id 付与
  const _addFileIds = (items) => {
    if (!Array.isArray(items)) return;
    items.forEach(item => {
      if (item.path && idMap[item.path] && !item.file_id) item.file_id = idMap[item.path];
      if (item.children) _addFileIds(item.children);
    });
  };
  try {
    const favs = JSON.parse(localStorage.getItem('meldex-favorites') || '[]');
    _addFileIds(favs);
    localStorage.setItem('meldex-favorites', JSON.stringify(favs));
  } catch {}

  // 5. recent に file_id 付与
  try {
    const recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    _addFileIds(recent);
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {}

  // 6. lastView に file_id 付与
  try {
    const lv = JSON.parse(localStorage.getItem('lastView') || 'null');
    const lastPath = lv?.path || lv?.dbPath || lv?.entityPath || '';
    if (lv && lastPath && idMap[lastPath]) { lv.file_id = idMap[lastPath]; localStorage.setItem('lastView', JSON.stringify(lv)); }
  } catch {}

  // 7. オブジェクトキーを変換（sort, manual-order, locked, colors）
  for (const key of ['outliner-sort', 'outliner-manual-order', 'outliner-locked-items', 'outliner-node-colors']) {
    try {
      const obj = JSON.parse(localStorage.getItem(key) || '{}');
      let changed = false;
      for (const [path, fileId] of resolved) {
        if (!fileId || !(path in obj)) continue;
        obj[fileId] = obj[path];
        delete obj[path];
        changed = true;
      }
      if (changed) localStorage.setItem(key, JSON.stringify(obj));
    } catch {}
  }

  // 8. expanded 配列のパスを変換
  try {
    let expanded = JSON.parse(localStorage.getItem('outliner-expanded') || '[]');
    let changed = false;
    expanded = expanded.map(p => {
      if (idMap[p]) { changed = true; return idMap[p]; }
      return p;
    });
    if (changed) localStorage.setItem('outliner-expanded', JSON.stringify(expanded));
  } catch {}

  // 9. work-folder, main-calendar-path
  if (wf && idMap[wf]) localStorage.setItem('outliner-work-folder-id', idMap[wf]);
  if (typeof getWorkFolders === 'function' && typeof _saveWorkFolders === 'function') {
    _saveWorkFolders(getWorkFolders().map(record => ({ ...record, fileId: idMap[record.path] || record.fileId })));
  }
  if (mcp && idMap[mcp]) localStorage.setItem('main-calendar-id', idMap[mcp]);

  // キャッシュにも登録
  _registerFileIds(idMap);

  localStorage.setItem('_file-id-migrated', '1');
  _refreshOutlinerStorageViewsAfterMigration();
  console.log('[Meldex] file_id migration completed:', Object.values(idMap).filter(Boolean).length, 'paths resolved');
  return affected;
}

function _refreshOutlinerStorageViewsAfterMigration() {
  try { if (typeof renderFavorites === 'function') renderFavorites(); } catch (e) { console.warn('renderFavorites failed after file_id migration', e); }
  try { if (typeof updateRecentItems === 'function') updateRecentItems(); } catch (e) { console.warn('updateRecentItems failed after file_id migration', e); }
}

// エクスプローラー履歴（戻る/進む — Phase 1 でエクスプローラー経由のオープンに限定）
const _legacyNavHistory = [];
let _legacyNavIndex = -1;
let navNavigating = false; // 戻る/進む操作中フラグ

// 最近使用したファイル
const RECENT_MAX = 8;
const RECENT_KEY = 'meldex-recent';

function _railAppType(type) {
  if (['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form', 'database'].includes(type)) return 'database';
  if (type === 'scenario') return 'scriptnote';
  return ['page', 'scriptnote', 'board', 'form-app', 'map'].includes(type) ? type : '';
}

function rememberRailAppFile(entry) {
  if (window._skipLastViewSave || window._gbSingleWindow) return;
  const type = entry?.calendarFile ? '' : _railAppType(entry?.type);
  const path = entry?.path || entry?.dbPath || '';
  if (!type || !path) return;
  const recent = _readStorageArray('meldex-rail-last-files').filter(item => _railAppType(item?.type) !== type);
  recent.unshift({ ...entry, path, type: entry.type === 'scenario' ? 'scriptnote' : (entry.calendarFile ? 'calendar' : entry.type) });
  try { localStorage.setItem('meldex-rail-last-files', JSON.stringify(recent)); }
  catch (err) { console.warn('アプリの起動履歴を保存できませんでした', err); }
}

function addRecent(label, path, type) {
  let recent = _readStorageArray(RECENT_KEY);
  recent = recent.filter(r => r.path !== path);
  const fid = _pathToFileId(path);
  recent.unshift({label, path, type, time: Date.now(), ...(fid ? { file_id: fid } : {})});
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
  localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  window.MeldexFolderNavigationSync?.schedule();
  rememberRailAppFile(recent[0]);
  if (typeof updateRecentItems === 'function') updateRecentItems({ reuseUnchanged: true });
}

function _mapRenamedPath(path, oldPath, newPath) {
  const current = String(path || '');
  if (!current || !oldPath || !newPath) return current;
  if (current === oldPath) return newPath;
  const oldPrefix = oldPath + '/';
  if (current.startsWith(oldPrefix)) return newPath + current.substring(oldPath.length);
  return current;
}

// 直近の名前の変更・移動の記録（古い場所 → 新しい場所）。画面に残った古い場所を、操作の直前に今の場所へ直すために使う。
// 例: フォルダを作ってすぐ名前を変え、すぐシートをドロップすると、ドロップ先のカードがまだ古い名前（「無題 2」）を
// 持っていて「移動先フォルダが見つかりません」で失敗していた（2026-11-24 利用者の報告）。取り消しで戻した変更も
// 同じく記録されるので、古い順に当てはめれば今の場所になる。
const _appRecentPathChanges = [];
const _APP_RECENT_PATH_CHANGE_MS = 2 * 60 * 1000;
function _appPathChangeNorm(path) { return String(path || '').replace(/\\/g, '/').replace(/\/+$/, ''); }
function _appPathIsAbs(path) { return /^(?:[a-z]:\/|\/)/i.test(path); }
function _appRememberPathChange(oldPath, newPath) {
  const from = _appPathChangeNorm(oldPath);
  const to = _appPathChangeNorm(newPath);
  if (!from || !to || from === to) return;
  const now = Date.now();
  while (_appRecentPathChanges.length && (now - _appRecentPathChanges[0].at > _APP_RECENT_PATH_CHANGE_MS || _appRecentPathChanges.length > 200)) {
    _appRecentPathChanges.shift();
  }
  _appRecentPathChanges.push({ from, to, at: now });
}
// path の先頭部分が from と同じ場所を指していれば、その部分を to へ置き換える。
// 絶対パス（ツリーの形）と保存先の相対パス（パネルの形）が混ざっていても、末尾がそろう所で突き合わせる。
function _appApplyPathChange(path, from, to) {
  const segments = path.split('/');
  for (let i = 1; i <= segments.length; i += 1) {
    const prefix = segments.slice(0, i).join('/');
    const lp = prefix.toLowerCase();
    const lf = from.toLowerCase();
    let replacement = null;
    if (lp === lf) replacement = to;
    else if (_appPathIsAbs(prefix) && !_appPathIsAbs(from) && lp.endsWith('/' + lf)) {
      const root = prefix.slice(0, prefix.length - from.length);
      replacement = _appPathIsAbs(to) ? to : root + to;
    } else if (!_appPathIsAbs(prefix) && _appPathIsAbs(from) && lf.endsWith('/' + lp)) {
      const root = from.slice(0, from.length - prefix.length);
      if (!_appPathIsAbs(to)) replacement = to;
      else if (to.toLowerCase().startsWith(root.toLowerCase())) replacement = to.slice(root.length);
    }
    if (replacement != null) {
      const rest = segments.slice(i).join('/');
      return rest ? replacement + '/' + rest : replacement;
    }
  }
  return path;
}
// 画面が持っている場所を、直近の名前の変更・移動を当てはめた今の場所にする（変わっていなければそのまま返す）。
// 同じ名前の項目が後から作り直されることがあるので、古い場所が「見つからない」と分かった時の補正にだけ使う。
function resolveCurrentAppPath(path, options = {}) {
  let current = _appPathChangeNorm(path);
  if (!current) return String(path || '');
  const since = Number(options.since) || 0;
  for (const change of _appRecentPathChanges) {
    if (change.at < since) continue;
    current = _appApplyPathChange(current, change.from, change.to);
  }
  return current === _appPathChangeNorm(path) ? String(path || '') : current;
}

const APP_PATH_REF_KEYS = [
  'path', 'dbPath', 'scenarioPath', 'scriptnotePath', 'boardPath', 'formPath',
  'pagePath', 'entityPath', 'folderPath', 'mediaPath', 'csvPath', 'versionPath',
  'calendarFile',
];

function _normalizeAppPathForCompare(path) {
  return String(path || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function _isSameOrChildPath(path, parentPath) {
  const current = _normalizeAppPathForCompare(path);
  const parent = _normalizeAppPathForCompare(parentPath);
  return !!current && !!parent && (current === parent || current.startsWith(parent + '/'));
}

function _matchesDeletedPaths(path, deletedPaths) {
  return deletedPaths.some(deletedPath => _isSameOrChildPath(path, deletedPath));
}

function _appPathRefs(entry) {
  if (!entry || typeof entry !== 'object') return [];
  return APP_PATH_REF_KEYS
    .map(key => entry[key])
    .filter(value => typeof value === 'string' && value.trim());
}

function _entryMatchesDeletedPaths(entry, deletedPaths) {
  return _appPathRefs(entry).some(path => _matchesDeletedPaths(path, deletedPaths));
}

const DELETED_PATH_FALLBACK_AVOID_TAB_TYPES = new Set(['outliner', 'preview', 'detail', 'chat', 'annotation', 'history', 'search', 'version']);

function _deletedPathTabTarget(tab) {
  return _appPathRefs(tab)[0] || _appPathRefs(tab?.state)[0] || '';
}

function _isRemainingContentTabAfterDeletion(tab, deletedPaths) {
  if (!tab || DELETED_PATH_FALLBACK_AVOID_TAB_TYPES.has(tab.type)) return false;
  if (_entryMatchesDeletedPaths(tab, deletedPaths) || _entryMatchesDeletedPaths(tab.state, deletedPaths)) return false;
  const targetPath = _deletedPathTabTarget(tab);
  return !!targetPath;
}

function _findRemainingContentTabAfterDeletion(deletedPaths) {
  if (typeof GBLayout === 'undefined' || typeof GBLayout.getAllPanes !== 'function' || !GBLayout.root) return null;
  const panes = GBLayout.getAllPanes(GBLayout.root).slice().sort((a, b) => {
    if (a.id === GBLayout.activePane) return -1;
    if (b.id === GBLayout.activePane) return 1;
    return 0;
  });
  for (const pane of panes) {
    const activeTab = pane.tabs?.[pane.activeTabIndex];
    if (_isRemainingContentTabAfterDeletion(activeTab, deletedPaths)) {
      return { paneId: pane.id, tabId: activeTab.id };
    }
  }
  for (const pane of panes) {
    for (const tab of pane.tabs || []) {
      if (_isRemainingContentTabAfterDeletion(tab, deletedPaths)) {
        return { paneId: pane.id, tabId: tab.id };
      }
    }
  }
  return null;
}

function _cancelDeletedPathAutosaves(deletedPaths) {
  const pageContent = document.getElementById('page-content');
  if (pageContent?.dataset?.path && _matchesDeletedPaths(pageContent.dataset.path, deletedPaths) && window._noteAutoSaveTimer) {
    clearTimeout(window._noteAutoSaveTimer);
    window._noteAutoSaveTimer = null;
  }
  const freeText = document.getElementById('entity-freetext');
  if (freeText?.dataset?.entityPath && _matchesDeletedPaths(freeText.dataset.entityPath, deletedPaths) && window._ftAutoSaveTimer) {
    clearTimeout(window._ftAutoSaveTimer);
    window._ftAutoSaveTimer = null;
  }
  if (typeof bd !== 'undefined' && bd?.path && _matchesDeletedPaths(bd.path, deletedPaths)) {
    if (window._bdTimer) {
      clearTimeout(window._bdTimer);
      window._bdTimer = null;
    }
    bd.dirty = false;
    bd.path = '';
  }
}

function _clearDeletedLegacyViewHosts(deletedPaths) {
  let cleared = false;
  document.querySelectorAll('[data-gb-legacy-path]').forEach(host => {
    if (!host?.dataset?.gbLegacyPath || !_matchesDeletedPaths(host.dataset.gbLegacyPath, deletedPaths)) return;
    host.dataset.gbLegacyPath = '';
    host.dataset.gbLegacyView = '';
    cleared = true;
  });
  return cleared;
}

function _updatePathRefs(entry, keys, oldPath, newPath) {
  if (!entry) return false;
  let changed = false;
  keys.forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) return;
    const mapped = _mapRenamedPath(entry[key], oldPath, newPath);
    if (mapped !== entry[key]) {
      entry[key] = mapped;
      changed = true;
    }
  });
  return changed;
}

function _readFileIdMap(options) {
  if (options?.fresh === true) {
    _storedFileIdMapCache = _readLatestStoredFileIdMap();
    return _storedFileIdMapCache;
  }
  return _storedFileIdMap();
}

function _rewriteStoredFileIdMapForRename(oldPath, newPath, fileId) {
  if (!_fileIdMapRewritePending) {
    // この区切りで最初の変更: 保存先の今の内容をメモリ上の表として読み、保存は次のタスクでまとめて行う
    const baseRaw = _readFileIdMapRaw();
    _readFileIdMap({ fresh: true });
    _fileIdMapRewritePending = { baseRaw, ops: [], changed: false };
    setTimeout(_flushFileIdMapRewrite, 0);
  }
  // メモリ上の表はすぐ変える（同じ区切りの中の読み取りが、新しい場所を見られるように）
  const pending = _fileIdMapRewritePending;
  pending.ops.push([oldPath, newPath, fileId]);
  if (_applyFileIdMapRename(_storedFileIdMap(), oldPath, newPath, fileId)) pending.changed = true;
}

function _purgeStoredFileIdMapForDeletedPaths(deletedPaths) {
  const map = _readFileIdMap({ fresh: true });
  let changed = false;
  Object.keys(map).forEach(path => {
    if (!_matchesDeletedPaths(path, deletedPaths)) return;
    delete map[path];
    changed = true;
  });
  if (changed) _writeStorageJson(FILE_ID_MAP_KEY, map);
}

function _rewriteStoredPathSettingForRename(pathKey, idKey, oldPath, newPath, fileId) {
  const current = localStorage.getItem(pathKey);
  if (!current || !_isSameOrChildPath(current, oldPath)) return;
  const mapped = _mapRenamedPath(current, oldPath, newPath);
  localStorage.setItem(pathKey, mapped);
  const mappedId = (current === oldPath && fileId) ? fileId : _pathToFileId(mapped);
  if (mappedId) localStorage.setItem(idKey, mappedId);
  else localStorage.removeItem(idKey);
}

function _purgeStoredPathSettingForDeletedPaths(pathKey, idKey, deletedPaths) {
  const current = localStorage.getItem(pathKey);
  if (!current || !_matchesDeletedPaths(current, deletedPaths)) return;
  localStorage.removeItem(pathKey);
  localStorage.removeItem(idKey);
}

const PUBLISH_CONFIG_STORAGE_PREFIX = 'gb:publish:';

function _rewritePublishStorageForRename(oldPath, newPath) {
  try {
    const updates = [];
    const removals = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(PUBLISH_CONFIG_STORAGE_PREFIX)) continue;
      const storedPath = key.substring(PUBLISH_CONFIG_STORAGE_PREFIX.length);
      if (!_isSameOrChildPath(storedPath, oldPath)) continue;
      const mappedPath = _mapRenamedPath(storedPath, oldPath, newPath);
      if (!mappedPath || mappedPath === storedPath) continue;
      updates.push({ key: PUBLISH_CONFIG_STORAGE_PREFIX + mappedPath, value: localStorage.getItem(key) });
      removals.push(key);
    }
    updates.forEach(item => {
      if (item.value != null) localStorage.setItem(item.key, item.value);
    });
    removals.forEach(key => localStorage.removeItem(key));
  } catch {}
}

function _purgePublishStorageForDeletedPaths(deletedPaths) {
  try {
    const removals = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(PUBLISH_CONFIG_STORAGE_PREFIX)) continue;
      const storedPath = key.substring(PUBLISH_CONFIG_STORAGE_PREFIX.length);
      if (_matchesDeletedPaths(storedPath, deletedPaths)) removals.push(key);
    }
    removals.forEach(key => localStorage.removeItem(key));
  } catch {}
}

function _refreshRenamedCurrentDatabase(previousDbPath, nextDbPath) {
  if (!previousDbPath || previousDbPath === nextDbPath || typeof selectDatabase !== 'function') return;
  const dbViews = new Set(['pivot', 'database', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'calendar', 'tasks', 'shifts', 'chart', 'graph', 'form']);
  if (!dbViews.has(state.view)) return;
  const ctx = typeof _currentPaneState === 'function' ? _currentPaneState() : undefined;
  Promise.resolve(selectDatabase(nextDbPath, ctx, {
    silent: true,
    skipRecent: true,
    skipNavPush: true,
    skipSaveLastView: true,
    skipAutoVersion: true,
  })).catch(() => {});
}

function _renameRuntimePathReferences(oldPath, newPath, exactLabel) {
  // Title-only renames keep the mounted editor and its unsaved input intact.
  // Refresh the visible title at the same boundary as the tab label.
  if (exactLabel != null) {
    const dbViews = new Set(['pivot', 'database', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'calendar', 'tasks', 'shifts', 'chart', 'graph', 'form']);
    if (state.currentDbPath === newPath && dbViews.has(state.view)) {
      for (const id of ['toolbar-category', 'current-title']) {
        const el = document.getElementById(id);
        if (el && !el.querySelector('input')) { el.textContent = exactLabel; window.MeldexFileLockBadge?.apply?.(el, newPath); }
      }
      window.GBStatusBar?.set(document.getElementById('db-view-container'), 'category', 'シート: ' + exactLabel);
      if (state.dbMetadata) state.dbMetadata.display_title = exactLabel;
    }
    if (state.currentPagePath === newPath && state.view === 'page') {
      const title = document.getElementById('page-title');
      if (title && document.activeElement !== title) { title.textContent = exactLabel; window.MeldexFileLockBadge?.apply?.(title, newPath); }
      if (typeof _pageTitleOld !== 'undefined') _pageTitleOld = exactLabel;
    }
    if (typeof bd !== 'undefined' && (bd.path === oldPath || bd.path === newPath)) {
      bd.label = exactLabel;
      const writer = window.GBPathUtils?.displayTitle;
      if (writer) {
        const header = writer.write('---\n' + (bd._preservedFrontmatter || '') + '\n---\n', exactLabel, newPath);
        bd._preservedFrontmatter = header.replace(/^---\n/, '').replace(/\n---\n?$/, '');
      }
      const title = document.getElementById('bd-title');
      if (title && document.activeElement !== title) title.textContent = exactLabel;
    }
  }
  if (typeof _csvPath !== 'undefined' && _csvPath) {
    _csvPath = _mapRenamedPath(_csvPath, oldPath, newPath);
  }
  // フォルダの表示は面（メイン／サブパネル）ごとに状態を持つ。開いているフォルダの場所は、すべての面で付け替える。
  const renameFolderSurfacePath = () => {
    if (typeof _folderPath === 'undefined' || !_folderPath) return;
    const previousFolderPath = _folderPath;
    _folderPath = _mapRenamedPath(_folderPath, oldPath, newPath);
    const mainSurface = !(typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface());
    if (mainSurface && _folderPath !== previousFolderPath && previousFolderPath === oldPath && exactLabel != null) {
      const folderTitle = document.getElementById('folder-title');
      if (folderTitle && !folderTitle.querySelector('input')) folderTitle.textContent = exactLabel;
    }
  };
  if (typeof _folderForEachSurface === 'function') _folderForEachSurface(renameFolderSurfacePath);
  else renameFolderSurfacePath();
  if (typeof bd !== 'undefined' && bd) {
    if (bd.path) bd.path = _mapRenamedPath(bd.path, oldPath, newPath);
    if (bd._loadedBoardPath) bd._loadedBoardPath = _mapRenamedPath(bd._loadedBoardPath, oldPath, newPath);
  }
}

function renameAppPathReferences(oldPath, newPath, opts) {
  if (!oldPath || !newPath || (oldPath === newPath && !Object.prototype.hasOwnProperty.call(opts || {}, 'label'))) return;
  if (oldPath !== newPath) _appRememberPathChange(oldPath, newPath);
  if (oldPath !== newPath && typeof rebindAutoVersionPathPrefix === 'function') {
    rebindAutoVersionPathPrefix(oldPath, newPath);
  }
  // 改名/移動後も、開いている各編集面のsingle-flight・競合保留・参加者を
  // 同じ安定文書IDへ束縛したままにする。フォルダ移動では配下aliasも一括更新。
  window.MeldexDocumentSaveCoordinator?.rebindDocumentPathPrefix?.(oldPath, newPath);
  const options = opts || {};
  if (typeof rebindPendingDbViewConfigBackendSave === 'function') {
    rebindPendingDbViewConfigBackendSave(oldPath, newPath, {
      isFolder: options.type === 'folder' || options.type === 'database',
    }).catch(error => console.warn('[Meldex] シート表示設定の保存先を更新できませんでした', error));
  }
  const exactLabel = Object.prototype.hasOwnProperty.call(options, 'label') ? options.label : null;
  const preResolvedId = options.fileId || _pathToFileId(newPath) || _pathToFileId(oldPath) || '';
  const previousDbPath = state.currentDbPath || '';
  if (_fileIdCache[oldPath]) {
    const oldFid = _fileIdCache[oldPath];
    delete _fileIdCache[oldPath];
    _fileIdCache[newPath] = oldFid;
    _pathCache[oldFid] = newPath;
  }
  if (options.fileId) {
    _fileIdCache[newPath] = options.fileId;
    _pathCache[options.fileId] = newPath;
  }
  const oldPrefix = oldPath + '/';
  const newPrefix = newPath + '/';
  Object.keys(_fileIdCache).forEach(cachedPath => {
    if (cachedPath === oldPath || !cachedPath.startsWith(oldPrefix)) return;
    const remapped = newPrefix + cachedPath.substring(oldPrefix.length);
    const fid = _fileIdCache[cachedPath];
    delete _fileIdCache[cachedPath];
    _fileIdCache[remapped] = fid;
    if (fid) _pathCache[fid] = remapped;
  });
  const fileId = preResolvedId || _pathToFileId(newPath) || '';
  _rewriteStoredFileIdMapForRename(oldPath, newPath, fileId);
  _rewriteStoredPathSettingForRename('outliner-work-folder', 'outliner-work-folder-id', oldPath, newPath, fileId);
  if (typeof getWorkFolders === 'function' && typeof _saveWorkFolders === 'function') {
    _saveWorkFolders(getWorkFolders().map(record => ({ ...record, path: _mapRenamedPath(record.path, oldPath, newPath) })));
  }
  _rewriteStoredPathSettingForRename('main-calendar-path', 'main-calendar-id', oldPath, newPath, fileId);
  _rewritePublishStorageForRename(oldPath, newPath);
  // 新規作成位置をパスで保存した手動順も、改名・フォルダ移動へ追従させる。
  try {
    const manual = JSON.parse(localStorage.getItem('outliner-manual-order') || '{}');
    let changed = false;
    Object.keys(manual).forEach(key => {
      if (!Array.isArray(manual[key])) return;
      const mappedKey = _mapRenamedPath(key, oldPath, newPath);
      const mappedOrder = manual[key].map(path => _mapRenamedPath(path, oldPath, newPath));
      if (mappedKey !== key || mappedOrder.some((path, index) => path !== manual[key][index])) {
        delete manual[key];
        manual[mappedKey] = mappedOrder;
        changed = true;
      }
    });
    if (changed) localStorage.setItem('outliner-manual-order', JSON.stringify(manual));
  } catch {}
  let recentChanged = false;
  let layoutChanged = false;
  let legacyTabsChanged = false;

  try {
    for (const recentKey of [RECENT_KEY, 'meldex-rail-last-files']) {
      const recent = _readStorageArray(recentKey);
      recent.forEach(entry => {
        if (_updatePathRefs(entry, APP_PATH_REF_KEYS, oldPath, newPath)) recentChanged = true;
        if (entry.path === newPath && exactLabel != null) {
          entry.label = exactLabel;
          recentChanged = true;
        }
        if (entry.path === newPath && fileId) {
          entry.file_id = fileId;
          recentChanged = true;
        }
      });
      if (recentChanged) {
        localStorage.setItem(recentKey, JSON.stringify(recent));
        if (typeof updateRecentItems === 'function') updateRecentItems();
      }
    }
  } catch {}

  try {
    const lastView = JSON.parse(localStorage.getItem('lastView') || 'null');
    if (lastView && _updatePathRefs(lastView, APP_PATH_REF_KEYS, oldPath, newPath)) {
      if (lastView.path === newPath && exactLabel != null) lastView.label = exactLabel;
      if (lastView.path === newPath && fileId) lastView.file_id = fileId;
      localStorage.setItem('lastView', JSON.stringify(lastView));
    }
  } catch {}

  _tabs.forEach(tab => {
    const wasExact = tab.path === oldPath;
    const mapped = _mapRenamedPath(tab.path, oldPath, newPath);
    if (mapped !== tab.path) {
      tab.path = mapped;
      legacyTabsChanged = true;
    }
    if (wasExact && exactLabel != null && tab.label !== exactLabel) {
      tab.label = exactLabel;
      legacyTabsChanged = true;
    }
  });

  _legacyNavHistory.forEach(entry => {
    if (_updatePathRefs(entry, APP_PATH_REF_KEYS, oldPath, newPath)) layoutChanged = true;
    if (entry.path === newPath && exactLabel != null) entry.label = exactLabel;
  });

  if (typeof GBLayout !== 'undefined' && typeof GBLayout.getAllPanes === 'function' && GBLayout.root) {
    GBLayout.getAllPanes(GBLayout.root).forEach(pane => {
      (pane.tabs || []).forEach(tab => {
        const wasExact = tab.path === oldPath;
        const mapped = _mapRenamedPath(tab.path, oldPath, newPath);
        if (mapped !== tab.path) {
          tab.path = mapped;
          layoutChanged = true;
        }
        if (wasExact && exactLabel != null && tab.label !== exactLabel) {
          tab.label = exactLabel;
          layoutChanged = true;
        }
        if (tab.state && typeof tab.state === 'object') {
          if (wasExact && exactLabel != null) tab.state.label = exactLabel;
          if (_updatePathRefs(tab.state, APP_PATH_REF_KEYS, oldPath, newPath)) {
            layoutChanged = true;
          }
        }
        // タブ単位の戻る/進む履歴（②タブ別ナビ履歴、2026-07-21）: 各タブの navHistory も追随させる
        if (Array.isArray(tab.navHistory)) {
          tab.navHistory.forEach(entry => {
            if (_updatePathRefs(entry, APP_PATH_REF_KEYS, oldPath, newPath)) layoutChanged = true;
            if (entry.path === newPath && exactLabel != null) entry.label = exactLabel;
          });
        }
      });
    });
  }

  if (typeof forEachComponent === 'function') {
    forEachComponent(component => {
      if (!component?.state || typeof component.state !== 'object') return;
      const exactDocument = ['path', 'dbPath', 'pagePath', 'boardPath'].some(key => component.state[key] === oldPath);
      _updatePathRefs(component.state, APP_PATH_REF_KEYS, oldPath, newPath);
      if (exactDocument && exactLabel != null) component.state.label = exactLabel;
      // A detached view must not interrupt rebinding the other open editors.
      try { component.onPathRename?.(oldPath, newPath, options); }
      catch (error) { console.warn('[Meldex] 移動後の表示更新に失敗しました', error); }
    });
  }

  ['currentDbPath', 'currentEntityPath', 'currentPagePath', 'currentBoardPath'].forEach(key => {
    state[key] = _mapRenamedPath(state[key], oldPath, newPath);
  });
  _renameRuntimePathReferences(oldPath, newPath, exactLabel);
  try { window.GBSubPanel?.onPathRename?.(oldPath, newPath, options); }
  catch (error) { console.warn('[Meldex] 移動後のサブパネル更新に失敗しました', error); }

  if (options.titleOnly && options.etag && exactLabel != null) {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    const key = coordinator?.documentKeyForPath?.(newPath);
    const hosts = new Set([document.getElementById('page-content'), ...(key ? coordinator.getParticipants?.(key) || [] : [])]);
    hosts.forEach(host => {
      if (host?.dataset?.path !== newPath || host.dataset.lastSavedMd == null) return;
      const titleHelper = window.GBPathUtils?.displayTitle;
      const savedMd = titleHelper ? titleHelper.write(host.dataset.lastSavedMd,exactLabel,newPath) : host.dataset.lastSavedMd;
      const fm = savedMd.match(/^(---\n[\s\S]*?\n---\n?)/);
      if (fm) host.dataset.frontmatter = fm[1];
      window.MeldexNoteSaveAdapter?.syncResolvedBaseline?.(newPath,host,savedMd,options.etag);
    });
    if (typeof bd !== 'undefined' && bd.path === newPath) {
      bd.lastSavedEtag = options.etag;
      bd.lastSavedTransportRevision = coordinator?.normalizeTransportRevision?.(coordinator.currentTransportName(),options.etag) || options.etag;
    }
  }

  // ペインを再マウントしない改名でも、各ノートの次回保存先を追従させる。
  document.querySelectorAll('[id="page-content"]').forEach(pageContent => {
    if (pageContent.dataset.path) {
      pageContent.dataset.path = _mapRenamedPath(pageContent.dataset.path, oldPath, newPath);
    }
  });
  // サブパネル・独立した表示面（openPage の containerEl）で開いたノートは #page-content では
  // ないため、以前は保存先が旧パスのまま残り、改名後の保存が旧パスへ新しいファイルを作って
  // いた（2回改名した後の保存で発覚）。保存の調整役に登録された編集面と、配線済みの
  // ノート編集面すべての保存先を追従させる。
  const renamedHosts = new Set();
  try {
    const saveCoordinator = window.MeldexDocumentSaveCoordinator;
    if (saveCoordinator?.documentKeyForPath && saveCoordinator.getParticipants) {
      [newPath, oldPath].forEach(path => {
        (saveCoordinator.getParticipants(saveCoordinator.documentKeyForPath(path)) || []).forEach(host => renamedHosts.add(host));
      });
    }
  } catch (error) {
    console.warn('[Meldex] 改名後の保存先の追従に失敗しました', error);
  }
  document.querySelectorAll('[data-path]').forEach(el => { if (el._noteEditableWired) renamedHosts.add(el); });
  renamedHosts.forEach(host => {
    if (host?.dataset?.path) host.dataset.path = _mapRenamedPath(host.dataset.path, oldPath, newPath);
  });
  // ファイル名を変える改名では、サーバーが表示タイトルや先頭の見出しを書き換えることがあり、
  // 開いているノートの「最後に保存した内容」が古くなる。そのまま保存すると競合（409）になる
  // ため、改名後の内容を読み直して基準を合わせる（編集中の本文はそのまま残す）。
  if (!options.titleOnly && options.etag && oldPath !== newPath) {
    const resyncHosts = new Set([document.getElementById('page-content'), ...renamedHosts]);
    resyncHosts.forEach(host => {
      if (host?.dataset?.path !== newPath || host.dataset.lastSavedMd == null) return;
      if (typeof apiFetch !== 'function' || !window.MeldexNoteSaveAdapter?.syncResolvedBaseline) return;
      apiFetch('/file?path=' + encodeURIComponent(newPath), { silentError: true })
        .then(loaded => {
          if (host.dataset.path !== newPath || typeof loaded?.content !== 'string') return;
          const fm = loaded.content.match(/^(---\n[\s\S]*?\n---\n?)/);
          if (fm) host.dataset.frontmatter = fm[1];
          window.MeldexNoteSaveAdapter.syncResolvedBaseline(newPath, host, loaded.content, loaded.etag || options.etag);
        })
        .catch(error => console.warn('[Meldex] 改名後のノートの保存基準を更新できませんでした', error));
    });
  }

  if (typeof _sn2Editors !== 'undefined' && _sn2Editors) {
    Object.keys(_sn2Editors).forEach(path => {
      const mapped = _mapRenamedPath(path, oldPath, newPath);
      if (mapped === path && !(path === oldPath && exactLabel != null)) return;
      const editor = _sn2Editors[path];
      delete _sn2Editors[path];
      if (editor) editor._path = mapped;
      _sn2Editors[mapped] = editor;
      // ファイル名とファイルタイトルの一致（2026-07-21）: ツールバーからのタイトル
      // 編集は既にリネームAPIと同期済みだが、ツリー側からの単独リネームでは
      // doc.title と表示中の #title-input が追随していなかったため、ここで揃える。
      // mapped === newPath は「このファイル自体がリネームされた」場合のみ真になり、
      // 親フォルダの移動/リネームでパスだけが変わった場合は除外される。
      if (editor && editor.doc && mapped === newPath && exactLabel != null && editor.doc.title !== exactLabel) {
        editor.doc.title = exactLabel;
        const scriptNoteRoot = editor.host && typeof editor.host.closest === 'function'
          ? editor.host.closest('.gb-scriptnote-root')
          : null;
        const titleInput = scriptNoteRoot ? scriptNoteRoot.querySelector('#title-input') : null;
        // プログラムによる value 代入は change イベントを発火しないため、
        // タイトル入力の change ハンドラ（リネームAPI再呼び出し）は起動しない。
        if (titleInput && titleInput.value !== exactLabel) titleInput.value = exactLabel;
      }
      if (editor && mapped === newPath && (options.etag || options.transport_revision)) {
        editor._lastSavedEtag = options.etag || options.transport_revision;
        if (editor._lastSavedTransportRevision) {
          editor._lastSavedTransportRevision = options.transport_revision || options.etag;
        }
      }
    });
  }

  if (legacyTabsChanged) renderTabs();
  if (layoutChanged && typeof GBLayout !== 'undefined') {
    // Title-only updates must not remount an editor or interrupt a Sheet load.
    if ((oldPath === newPath || options.preserveMountedViews) && typeof GBLayout.refreshPaneTabs === 'function') {
      GBLayout.getAllPanes(GBLayout.root).forEach(pane => {
        if (!GBLayout.refreshPaneTabLabels?.(pane.id)) GBLayout.refreshPaneTabs(pane.id);
      });
    } else if (typeof GBLayout.render === 'function') GBLayout.render();
    if (typeof GBLayout.saveLayout === 'function') GBLayout.saveLayout();
  }
  if (!options.skipDbReload) _refreshRenamedCurrentDatabase(previousDbPath, state.currentDbPath);
}

function purgeAppPathReferences(paths) {
  const deletedPaths = (Array.isArray(paths) ? paths : [paths])
    .map(path => String(path || '').trim())
    .filter(Boolean);
  if (!deletedPaths.length) return;
  let recentChanged = false;
  let layoutChanged = false;
  let legacyTabsChanged = false;
  let clearedCurrentView = false;
  _cancelDeletedPathAutosaves(deletedPaths);
  if (typeof stopAutoVersionsForPaths === 'function') stopAutoVersionsForPaths(deletedPaths);
  const activePathKey = {
    pivot: 'currentDbPath',
    gallery: 'currentDbPath',
    kanban: 'currentDbPath',
    timeline: 'currentDbPath',
    calendar: 'currentDbPath',
    tasks: 'currentDbPath',
    shifts: 'currentDbPath',
    chart: 'currentDbPath',
    graph: 'currentDbPath',
    entity: 'currentEntityPath',
    page: 'currentPagePath',
    media: 'currentPagePath',
    board: 'currentBoardPath',
  }[state.view] || null;

  Object.keys(_fileIdCache).forEach(cachedPath => {
    if (!_matchesDeletedPaths(cachedPath, deletedPaths)) return;
    const fid = _fileIdCache[cachedPath];
    delete _fileIdCache[cachedPath];
    if (fid && _pathCache[fid] === cachedPath) delete _pathCache[fid];
  });
  _purgeStoredFileIdMapForDeletedPaths(deletedPaths);
  _purgeStoredPathSettingForDeletedPaths('outliner-work-folder', 'outliner-work-folder-id', deletedPaths);
  if (typeof getWorkFolders === 'function' && typeof _saveWorkFolders === 'function') {
    _saveWorkFolders(getWorkFolders().filter(record => !_matchesDeletedPaths(record.path, deletedPaths)));
  }
  _purgeStoredPathSettingForDeletedPaths('main-calendar-path', 'main-calendar-id', deletedPaths);
  _purgePublishStorageForDeletedPaths(deletedPaths);

  try {
    for (const recentKey of [RECENT_KEY, 'meldex-rail-last-files']) {
      const recent = _readStorageArray(recentKey);
      const nextRecent = recent.filter(entry => {
        return !_entryMatchesDeletedPaths(entry, deletedPaths);
      });
      if (nextRecent.length !== recent.length) {
        localStorage.setItem(recentKey, JSON.stringify(nextRecent));
        recentChanged = true;
      }
    }
  } catch {}

  try {
    const lastView = JSON.parse(localStorage.getItem('lastView') || 'null');
    if (lastView) {
      if (_entryMatchesDeletedPaths(lastView, deletedPaths)) {
        localStorage.removeItem('lastView');
      }
    }
  } catch {}

  for (let i = _tabs.length - 1; i >= 0; i -= 1) {
    const tab = _tabs[i];
    if (!_entryMatchesDeletedPaths(tab, deletedPaths)) continue;
    if (_activeTabId === tab.id) _activeTabId = null;
    _tabs.splice(i, 1);
    legacyTabsChanged = true;
  }
  if (!_activeTabId && _tabs.length > 0) {
    _activeTabId = _tabs[0].id;
    legacyTabsChanged = true;
  }

  for (let i = _legacyNavHistory.length - 1; i >= 0; i -= 1) {
    const entry = _legacyNavHistory[i];
    if (_entryMatchesDeletedPaths(entry, deletedPaths)) {
      _legacyNavHistory.splice(i, 1);
      if (_legacyNavIndex >= i) _legacyNavIndex = Math.max(-1, _legacyNavIndex - 1);
    }
  }

  const tabsToClose = [];
  if (typeof GBLayout !== 'undefined' && typeof GBLayout.getAllPanes === 'function' && GBLayout.root) {
    GBLayout.getAllPanes(GBLayout.root).forEach(pane => {
      (pane.tabs || []).forEach(tab => {
        if (_entryMatchesDeletedPaths(tab, deletedPaths) || _entryMatchesDeletedPaths(tab.state, deletedPaths)) {
          tabsToClose.push({ paneId: pane.id, tabId: tab.id });
        }
        // タブ単位の戻る/進む履歴（②タブ別ナビ履歴、2026-07-21）: 削除済みパスを参照する履歴エントリを除去
        if (Array.isArray(tab.navHistory)) {
          const prevLen = tab.navHistory.length;
          tab.navHistory = tab.navHistory.filter(entry => !_entryMatchesDeletedPaths(entry, deletedPaths));
          if (tab.navHistory.length !== prevLen) {
            tab.navIndex = tab.navHistory.length ? Math.min(tab.navIndex, tab.navHistory.length - 1) : -1;
            layoutChanged = true;
          }
        }
      });
    });
  }
  tabsToClose.forEach(({ paneId, tabId }) => {
    if (typeof GBTabs !== 'undefined' && typeof GBTabs.closeTab === 'function') {
      // 削除したファイルのタブを閉じるのは削除の後始末で、利用者のレイアウト操作ではない。履歴に「タブを閉じる」を積むと、
      // 削除の記録の上に乗って Ctrl+Z が削除ではなくタブを開き直し「項目が見つかりません」になっていた
      // （2026-11-22 M-014 フォルダツリー網羅テスト）。削除を取り消すと、ファイルは戻りタブは開き直さない。
      GBTabs.closeTab(paneId, tabId, { skipHistory: true });
    }
  });

  ['currentDbPath', 'currentEntityPath', 'currentPagePath', 'currentBoardPath'].forEach(key => {
    if (_matchesDeletedPaths(state[key], deletedPaths)) {
      state[key] = null;
      if (key === activePathKey) clearedCurrentView = true;
    }
  });
  if (!state.currentDbPath) {
    state.pivotData = null;
    state.dbMetadata = null;
  }
  if (_clearDeletedLegacyViewHosts(deletedPaths)) {
    clearedCurrentView = true;
  }

  const pageContent = document.getElementById('page-content');
  if (pageContent?.dataset?.path && _matchesDeletedPaths(pageContent.dataset.path, deletedPaths)) {
    pageContent.dataset.path = '';
    pageContent.contentEditable = 'false';
    pageContent.dataset.loadFailed = '1';
    clearedCurrentView = true;
  }
  const freeText = document.getElementById('entity-freetext');
  if (freeText?.dataset?.entityPath && _matchesDeletedPaths(freeText.dataset.entityPath, deletedPaths)) {
    freeText.dataset.entityPath = '';
    freeText.contentEditable = 'false';
    clearedCurrentView = true;
  }

  if (typeof _csvPath !== 'undefined' && _matchesDeletedPaths(_csvPath, deletedPaths)) {
    if (typeof _csvAutoSaveTimer !== 'undefined' && _csvAutoSaveTimer) {
      clearTimeout(_csvAutoSaveTimer);
      _csvAutoSaveTimer = null;
    }
    if (typeof _csvDirty !== 'undefined') _csvDirty = false;
    _csvPath = '';
    clearedCurrentView = true;
  }

  // フォルダの表示は面（メイン／サブパネル）ごとに状態を持つ。削除されたフォルダを開いている面は、すべて空にする。
  const clearDeletedFolderSurface = () => {
    if (typeof _folderPath === 'undefined' || !_matchesDeletedPaths(_folderPath, deletedPaths)) return;
    const independentSurface = typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface();
    globalThis.MeldexFolderLarge?.deactivate?.();
    _folderPath = '';
    if (typeof _folderItems !== 'undefined') _folderItems = [];
    if (typeof _folderSelected !== 'undefined') _folderSelected = null;
    if (typeof _folderSelectedItems !== 'undefined') _folderSelectedItems = [];
    if (independentSurface) {
      // サブパネル等の面は、その場で空の表示にする（メインは下の共通の後始末が画面を切り替える）
      const surfaceGrid = typeof _folderGridEl === 'function' ? _folderGridEl() : null;
      if (surfaceGrid) {
        surfaceGrid.innerHTML = '';
        const gone = document.createElement('div');
        gone.className = 'fv-empty-state';
        gone.textContent = 'このフォルダは削除されました';
        surfaceGrid.appendChild(gone);
      }
    } else if (state.view === 'folder') clearedCurrentView = true;
  };
  if (typeof _folderForEachSurface === 'function') _folderForEachSurface(clearDeletedFolderSurface);
  else clearDeletedFolderSurface();

  const htmlIframe = document.getElementById('html-iframe');
  if (htmlIframe) {
    const src = htmlIframe.getAttribute('src') || '';
    const decodedSrc = (() => {
      try { return decodeURIComponent(src); } catch { return src; }
    })();
    if (deletedPaths.some(path => decodedSrc.includes(path))) {
      htmlIframe.removeAttribute('src');
      if (state.view === 'html' || state.view === 'media') clearedCurrentView = true;
    }
  }

  const mediaContent = document.getElementById('media-content');
  if (state.view === 'media' && _matchesDeletedPaths(state.currentPagePath, deletedPaths)) {
    if (mediaContent) mediaContent.replaceChildren();
    clearedCurrentView = true;
  }

  if (typeof _sn2Editors !== 'undefined' && _sn2Editors) {
    Object.keys(_sn2Editors).forEach(path => {
      if (!_matchesDeletedPaths(path, deletedPaths)) return;
      const editor = _sn2Editors[path];
      if (editor?._saveTimer) {
        clearTimeout(editor._saveTimer);
        editor._saveTimer = null;
      }
      if (editor) {
        editor._dirty = false;
        editor._path = '';
      }
      delete _sn2Editors[path];
    });
  }

  if (legacyTabsChanged) renderTabs();
  if (recentChanged && typeof updateRecentItems === 'function') updateRecentItems();
  if (layoutChanged && typeof GBLayout !== 'undefined' && typeof GBLayout.saveLayout === 'function') {
    GBLayout.saveLayout();
  }

  if (clearedCurrentView) {
    const fallbackLayoutTab = _findRemainingContentTabAfterDeletion(deletedPaths);
    if (fallbackLayoutTab && typeof GBTabs !== 'undefined' && typeof GBTabs.activateTab === 'function') {
      GBTabs.activateTab(fallbackLayoutTab.paneId, fallbackLayoutTab.tabId);
      return;
    }
    const fallbackTab = _tabs.find(tab => tab.id === _activeTabId) || _tabs[0];
    if (fallbackTab) activateTab(fallbackTab.id);
    else showView('welcome');
  }
}

function _resolveNavHistoryPaneId(paneId) {
  if (typeof GBLayout === 'undefined' || !GBLayout.root) return null;
  // GBLayout に実在しないペインID（旧split用フォールバックctxの 'main'、制作管理
  // 埋め込みシートの未登録合成ID、閉じたペインの残存ID等）は、truthy のまま通すと
  // 後段の findNode 失敗でレガシー共有履歴へ静かに迷子になる。無指定と同じ扱いへ
  // 降格し、アクティブペイン（→先頭ペイン）で解決する。
  const paneExists = !!(paneId && typeof GBLayout.findNode === 'function' && GBLayout.findNode(GBLayout.root, paneId)?.node);
  return (paneExists ? paneId : null) || GBLayout.activePane || GBLayout.findFirstPane?.(GBLayout.root)?.id || null;
}

// タブ単位の履歴へ解決できない場合（GBLayout未初期化・対象ペイン無し・タブ0枚等）の
// フォールバック。旧フラットタブ配列（_tabs）時代の共有履歴を引き続き使う（現状維持）。
function _legacyNavState() {
  return {
    kind: 'legacy',
    paneId: null,
    tabId: null,
    history: _legacyNavHistory,
    get index() { return _legacyNavIndex; },
    set index(v) { _legacyNavIndex = v; },
  };
}

// 戻る/進む履歴はタブ単位（②タブ別ナビ履歴、2026-07-21）。ペインではなく
// 「対象ペインの、今アクティブなタブ」の navHistory/navIndex を解決して返す。
function _getNavState(paneId) {
  const resolvedPaneId = _resolveNavHistoryPaneId(paneId);
  if (!resolvedPaneId || typeof GBLayout === 'undefined' || !GBLayout.root) {
    return _legacyNavState();
  }
  const pane = GBLayout.findNode?.(GBLayout.root, resolvedPaneId)?.node || null;
  if (!pane || !Array.isArray(pane.tabs) || pane.tabs.length === 0) {
    return _legacyNavState();
