/**
 * Meldex History & Version Management
 * アンドゥ・リドゥ + バージョン管理
 */

/* ==============================
   バージョン管理
   ============================== */
// テキストdiffエンジン（Myers diff アルゴリズム簡易版）
const HISTORY_MAX_DIFF_CELLS = 250000;

function _simpleLineDiff(oldLines, newLines) {
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++;
  let oldTail = oldLines.length - 1;
  let newTail = newLines.length - 1;
  while (oldTail >= head && newTail >= head && oldLines[oldTail] === newLines[newTail]) { oldTail--; newTail--; }
  const result = [];
  for (let i = 0; i < head; i++) result.push({ type: 'same', text: oldLines[i] });
  for (let i = head; i <= oldTail; i++) result.push({ type: 'del', text: oldLines[i] });
  for (let i = head; i <= newTail; i++) result.push({ type: 'add', text: newLines[i] });
  for (let i = oldTail + 1; i < oldLines.length; i++) result.push({ type: 'same', text: oldLines[i] });
  return result;
}

function textDiff(oldText, newText) {
  const oldLines = oldText.split('\n'), newLines = newText.split('\n');
  const m = oldLines.length, n = newLines.length;
  if (m * n > HISTORY_MAX_DIFF_CELLS) return _simpleLineDiff(oldLines, newLines);
  // LCS DP（2行のみ保持してメモリ節約）
  let cur = new Uint32Array(n + 1), prev = new Uint32Array(n + 1);
  // 全DP値を記録する必要があるため、方向配列を使用
  const dir = new Uint8Array(m * n); // 0=diag, 1=up, 2=left
  for (let i = m - 1; i >= 0; i--) {
    [cur, prev] = [prev, cur];
    cur.fill(0);
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) { cur[j] = prev[j + 1] + 1; dir[i * n + j] = 0; }
      else if (prev[j] >= cur[j + 1]) { cur[j] = prev[j]; dir[i * n + j] = 1; }
      else { cur[j] = cur[j + 1]; dir[i * n + j] = 2; }
    }
  }
  // diffを生成
  const result = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    const d = dir[i * n + j];
    if (d === 0) { result.push({type: 'same', text: oldLines[i]}); i++; j++; }
    else if (d === 1) { result.push({type: 'del', text: oldLines[i]}); i++; }
    else { result.push({type: 'add', text: newLines[j]}); j++; }
  }
  while (i < m) { result.push({type: 'del', text: oldLines[i]}); i++; }
  while (j < n) { result.push({type: 'add', text: newLines[j]}); j++; }
  return result;
}

// バージョン管理設定
function getVersionConfig() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem('version-config')) || {}; } catch {}
  return window.MeldexRestorePointPolicy?.normalize?.(stored) || stored;
}
function saveVersionConfig(cfg) {
  const normalized = window.MeldexRestorePointPolicy?.normalize?.(cfg) || cfg;
  localStorage.setItem('version-config', JSON.stringify(normalized));
  window.dispatchEvent(new CustomEvent('meldex:restore-point-policy-change', { detail: { config: normalized } }));
}
function getAutoInterval() {
  const cfg = getVersionConfig();
  if (!cfg.enabled) return 0;
  return cfg.cadence?.kind === 'hourly' ? Number(cfg.cadence.interval || 1) * 3600000 : 60000;
}
// 旧UI／呼出元の互換用。件数上限は削除指示に使わない。
function getMaxAutoVersions() { return 0; }

// 自動バージョン保存タイマー
// メイン/サブパネルで複数文書を同時編集できるため、dirty状態は文書単位で保持する。
// _autoVersionPath/_autoVersionType/_autoVersionDirty は既存設定UIとの互換用に
// 「最後に有効化した文書」を表す。
let _autoVersionTimer = null;
let _autoVersionTimerInterval = 0;
let _autoVersionPath = '';
let _autoVersionType = ''; // 'file' | 'db'
let _autoVersionDirty = false;
const _autoVersionTargets = new Map();
const AUTO_VERSION_SCHEDULE_STATE_KEY = 'meldex:restore-point-schedule-state:v1';
let _autoVersionRunPromise = null;

function _autoVersionScheduleState() {
  try {
    const value = JSON.parse(localStorage.getItem(AUTO_VERSION_SCHEDULE_STATE_KEY) || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

function _saveAutoVersionScheduleState(state) {
  localStorage.setItem(AUTO_VERSION_SCHEDULE_STATE_KEY, JSON.stringify(state || {}));
}

async function _runPeriodicRestorePoints(nowValue) {
  if (_autoVersionRunPromise) return _autoVersionRunPromise;
  _autoVersionRunPromise = (async () => {
    const policy = window.MeldexRestorePointPolicy;
    const config = getVersionConfig();
    if (!policy?.nextOccurrence) return;
    const now = nowValue instanceof Date ? nowValue : new Date(nowValue || Date.now());
    const state = _autoVersionScheduleState();
    const touched = new Set();
    const scheduleId = policy.scheduleId(config);
    for (const [key, target] of _autoVersionTargets.entries()) {
      const saved = state[key] || {};
      // 自動タイマーからの /version/list-db・/version/list による VERSIONS 全件走査は行わない。
      if (_autoVersionTargets.get(key) !== target) continue;
      if (!config.enabled) continue;
      const lastChecked = new Date(saved.last_checked_at || target.registeredAt || now.toISOString());
      const due = policy.nextOccurrence(config, lastChecked);
      if (!due || due.getTime() > now.getTime()) continue;
      const bucketId = policy.bucketId(config, due);
      if (!target.dirty && !saved.changed_after_last_point) {
        state[key] = { ...saved, last_checked_at: now.toISOString(), last_bucket_id: bucketId };
        touched.add(key);
        continue;
      }
      const endpoint = target.type === 'db' ? '/version/save-db' : '/version/save';
      const metadata = {
        metadata_schema_version: 2,
        restore_point_kind: 'periodic',
        stable_document_id: `${target.type}:${target.path}`,
        schedule_id: scheduleId,
        schedule_bucket_id: bucketId,
        transaction_id: `periodic:${scheduleId}:${bucketId}:${target.type}:${target.path}`,
        created_by: { actor_id: 'meldex-periodic-scheduler', actor_kind: 'system' },
      };
      try {
        // 裏で決まった時刻に取る版なので、失敗しても利用者向けの失敗通知は出さない（次の周期で取り直す）。
        await apiPost(endpoint, {
          path: target.path, auto: true, label: '周期復元ポイント', max_auto: 0, metadata,
        }, { silentError: true });
        target.dirty = false;
        if (target.path === _autoVersionPath && target.type === _autoVersionType) _autoVersionDirty = false;
        state[key] = {
          ...saved,
          last_checked_at: now.toISOString(), last_bucket_id: bucketId,
          changed_after_last_point: false,
        };
        touched.add(key);
      } catch (error) {
        // API待機中に対象が削除・移動された場合は、旧パスの失敗状態を復活させない。
        if (_autoVersionTargets.get(key) !== target) continue;
        // もう無いファイル（別の端末での削除・移動先も追えない）は、周期の対象から外す。
        // 外さないと周期ごとに同じ失敗を繰り返す。
        if (error?.status === 404 || error?.code === 'file_missing') {
          _autoVersionTargets.delete(key);
          delete state[key];
          touched.add(key);
          continue;
        }
        target.dirty = true;
        state[key] = { ...saved, changed_after_last_point: true, last_error_at: now.toISOString() };
        touched.add(key);
        if (target.path === _autoVersionPath && target.type === _autoVersionType) _autoVersionDirty = true;
      }
    }
    // 実行中に start/mark/delete/rebind が保存した最新状態へ、今も有効な対象分だけを合流する。
    // 古いスナップショットの一括保存で削除済み・旧パスを復活させない。
    const latestState = _autoVersionScheduleState();
    touched.forEach(key => {
      if (_autoVersionTargets.has(key)) latestState[key] = state[key];
      else delete latestState[key];
    });
    _saveAutoVersionScheduleState(latestState);
    _syncCurrentAutoVersionTarget();
  })().finally(() => { _autoVersionRunPromise = null; });
  return _autoVersionRunPromise;
}

function _autoVersionTargetKey(path, type) {
  return `${type || 'file'}:${String(path || '').replace(/\\/g, '/').replace(/^\/+/, '')}`;
}

function _normalizeAutoVersionPath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function _autoVersionPathWithin(path, root) {
  const normalizedPath = _normalizeAutoVersionPath(path);
  const normalizedRoot = _normalizeAutoVersionPath(root);
  return !!normalizedRoot && (normalizedPath === normalizedRoot || normalizedPath.startsWith(normalizedRoot + '/'));
}

function _syncCurrentAutoVersionTarget() {
  const current = _autoVersionTargets.get(_autoVersionTargetKey(_autoVersionPath, _autoVersionType));
  if (current) {
    _autoVersionDirty = !!current.dirty;
    return;
  }
  const fallback = Array.from(_autoVersionTargets.values()).pop() || null;
  _autoVersionPath = fallback?.path || '';
  _autoVersionType = fallback?.type || '';
  _autoVersionDirty = !!fallback?.dirty;
  if (_autoVersionTargets.size) return;
  if (_autoVersionTimer) clearInterval(_autoVersionTimer);
  _autoVersionTimer = null;
  _autoVersionTimerInterval = 0;
}

function stopAutoVersionsForPaths(paths) {
  const roots = (Array.isArray(paths) ? paths : [paths]).map(_normalizeAutoVersionPath).filter(Boolean);
  if (!roots.length) return 0;
  const state = _autoVersionScheduleState();
  let removed = 0;
  for (const [key, target] of Array.from(_autoVersionTargets.entries())) {
    if (!roots.some(root => _autoVersionPathWithin(target.path, root))) continue;
    _autoVersionTargets.delete(key);
    delete state[key];
    removed += 1;
  }
  // 対象が現在未登録でも、以前の異常終了等で残った永続状態を削除する。
  Object.keys(state).forEach(key => {
    const separator = key.indexOf(':');
    const storedPath = separator >= 0 ? key.slice(separator + 1) : '';
    if (roots.some(root => _autoVersionPathWithin(storedPath, root))) delete state[key];
  });
  _saveAutoVersionScheduleState(state);
  _syncCurrentAutoVersionTarget();
  return removed;
}

function rebindAutoVersionPathPrefix(oldPath, newPath) {
  const oldRoot = _normalizeAutoVersionPath(oldPath);
  const newRoot = _normalizeAutoVersionPath(newPath);
  if (!oldRoot || !newRoot || oldRoot === newRoot) return 0;
  const state = _autoVersionScheduleState();
  let rebound = 0;
  for (const [oldKey, target] of Array.from(_autoVersionTargets.entries())) {
    if (!_autoVersionPathWithin(target.path, oldRoot)) continue;
    const mappedPath = newRoot + _normalizeAutoVersionPath(target.path).slice(oldRoot.length);
    const newKey = _autoVersionTargetKey(mappedPath, target.type);
    const existing = _autoVersionTargets.get(newKey);
    _autoVersionTargets.delete(oldKey);
    _autoVersionTargets.set(newKey, {
      ...(existing || target),
      path: mappedPath,
      type: target.type,
      dirty: !!(target.dirty || existing?.dirty),
    });
    if (Object.prototype.hasOwnProperty.call(state, oldKey) || Object.prototype.hasOwnProperty.call(state, newKey)) {
      state[newKey] = {
        ...(state[oldKey] || {}),
        ...(state[newKey] || {}),
        changed_after_last_point: !!(state[oldKey]?.changed_after_last_point || state[newKey]?.changed_after_last_point),
      };
      delete state[oldKey];
    }
    rebound += 1;
  }
  if (_autoVersionPath && _autoVersionPathWithin(_autoVersionPath, oldRoot)) {
    _autoVersionPath = newRoot + _normalizeAutoVersionPath(_autoVersionPath).slice(oldRoot.length);
  }
  _saveAutoVersionScheduleState(state);
  _syncCurrentAutoVersionTarget();
  return rebound;
}

function _ensureAutoVersionTimer() {
  const config = getVersionConfig();
  if (!config.enabled) {
    if (_autoVersionTimer) clearInterval(_autoVersionTimer);
    _autoVersionTimer = null;
    _autoVersionTimerInterval = 0;
    return;
  }
  const interval = 60000;
  if (_autoVersionTimer && _autoVersionTimerInterval === interval) return;
  if (_autoVersionTimer) clearInterval(_autoVersionTimer);
  _autoVersionTimerInterval = interval;
  _autoVersionTimer = setInterval(() => { _runPeriodicRestorePoints(); }, interval);
  setTimeout(() => { _runPeriodicRestorePoints(); }, 0);
}

function _restorePointCreatedMs(version) {
  return Date.parse(version?.created_at || version?.created || version?.modified || '') || 0;
}

async function _retentionRowsForTarget(target) {
  const listRoute = target.type === 'db' ? '/version/list-db' : '/version/list';
  const rows = await apiFetch(listRoute + '?path=' + encodeURIComponent(target.path));
  return Array.isArray(rows) ? rows : [];
}

function _expiredRestorePointRows(rows, config, now = new Date()) {
  if (config?.retention?.mode !== 'days') return [];
  const days = Number(config.retention.days || 0);
  if (!Number.isFinite(days) || days < 1) return [];
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  return (rows || []).filter(row => {
    const created = _restorePointCreatedMs(row);
    return created > 0 && created < cutoff;
  });
}

async function previewRestorePointRetention(config) {
  const now = new Date();
  const summary = { count: 0, bytes: 0, oldest: '', targets: _autoVersionTargets.size, unavailable: 0 };
  for (const target of _autoVersionTargets.values()) {
    try {
      const rows = _expiredRestorePointRows(await _retentionRowsForTarget(target), config, now);
      summary.count += rows.length;
      summary.bytes += rows.reduce((total, row) => total + Math.max(0, Number(row?.size || 0)), 0);
      rows.forEach(row => {
        const created = row?.created_at || row?.created || row?.modified || '';
        if (created && (!summary.oldest || created < summary.oldest)) summary.oldest = created;
      });
    } catch { summary.unavailable += 1; }
  }
  return summary;
}

async function _applyRestorePointRetentionToTarget(target, config, now = new Date()) {
  try {
    const rows = _expiredRestorePointRows(await _retentionRowsForTarget(target), config, now);
    const deleteRoute = target.type === 'db' ? '/version/delete-db' : '/version/delete';
    for (const row of rows) {
      await apiPost(deleteRoute, {
        path: target.path,
        version: row.name,
        reason: `retention:${Number(config.retention.days)}d`,
      });
    }
    const key = _autoVersionTargetKey(target.path, target.type);
    const state = _autoVersionScheduleState();
    state[key] = { ...(state[key] || {}), last_retention_checked_at: now.toISOString() };
    _saveAutoVersionScheduleState(state);
    return { ok: true, deleted: rows.length };
  } catch (error) {
    if (typeof showStatus === 'function') showStatus('期限を過ぎた復元ポイントを整理できませんでした。後で再試行します', true);
    return { ok: false, deleted: 0, error };
  }
}

function startAutoVersion(path, type) {
  const normalizedPath = _normalizeAutoVersionPath(path);
  if (!normalizedPath) return;
  const normalizedType = type === 'db' ? 'db' : 'file';
  const key = _autoVersionTargetKey(normalizedPath, normalizedType);
  if (!_autoVersionTargets.has(key)) {
    const saved = _autoVersionScheduleState()[key] || {};
    _autoVersionTargets.set(key, {
      path: normalizedPath,
      type: normalizedType,
      dirty: Boolean(saved.changed_after_last_point),
      registeredAt: new Date().toISOString(),
    });
  }
  _autoVersionPath = normalizedPath;
  _autoVersionType = normalizedType;
  _autoVersionDirty = !!_autoVersionTargets.get(key)?.dirty;
  _ensureAutoVersionTimer();
}

function stopAutoVersion(path, type) {
  if (path) {
    _autoVersionTargets.delete(_autoVersionTargetKey(path, type));
  } else {
    _autoVersionTargets.clear();
  }
  _syncCurrentAutoVersionTarget();
}

function markAutoVersionDirty(path, type) {
  const targetPath = _normalizeAutoVersionPath(path || _autoVersionPath || '');
  const targetType = type || _autoVersionType || 'file';
  if (!targetPath) return;
  const key = _autoVersionTargetKey(targetPath, targetType);
  if (!_autoVersionTargets.has(key)) {
    _autoVersionTargets.set(key, { path: targetPath, type: targetType, dirty: false });
  }
  _autoVersionTargets.get(key).dirty = true;
  const state = _autoVersionScheduleState();
  state[key] = { ...(state[key] || {}), changed_after_last_point: true };
  _saveAutoVersionScheduleState(state);
  if (targetPath === _autoVersionPath && targetType === _autoVersionType) _autoVersionDirty = true;
  _ensureAutoVersionTimer();
}

function _historyActionAttrs(action, args = []) {
  return 'data-action="' + esc(action) + '" data-args="' + esc(JSON.stringify(args)) + '"';
}

function _versionDisplayDate(version) {
  const value = String(version?.created || version?.modified || '');
  return value ? value.substring(0, 19).replace('T', ' ') : '';
}

function _normalizeVersionComparePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function _sameVersionTargetPath(a, b) {
  return _normalizeVersionComparePath(a) === _normalizeVersionComparePath(b);
}

function _isScriptNoteVersionPath(path) {
  // 現行の .mel-scenario と旧拡張子 .scriptnote.json の両方がシナリオ（M-014 S6）。
  return /(?:\.mel-scenario|\.scriptnote\.json)$/i.test(_normalizeVersionComparePath(path));
}

async function _refreshOpenScriptNoteVersionTarget(path) {
  const normalized = _normalizeVersionComparePath(path);
  if (!normalized || typeof getComponentInstance !== 'function') return 0;
  const tasks = [];
  const seen = new Set();
  const reloadOptions = {
    skipNavPush: true,
    skipRecent: true,
    skipAutoVersion: true,
    skipSaveLastView: true,
    skipStatus: true,
  };

  if (typeof GBLayout !== 'undefined' && typeof GBLayout.getAllPanes === 'function') {
    const panes = GBLayout.getAllPanes(GBLayout.root) || [];
    for (const pane of panes) {
      for (const tab of (pane.tabs || [])) {
        if (tab.type !== 'scriptnote') continue;
        const comp = getComponentInstance(tab.id);
        if (!comp || typeof comp._loadScenario !== 'function') continue;
        const tabPath = tab.state?.scenarioPath || tab.path || comp.state?.scenarioPath || comp._editor?._path || '';
        if (!_sameVersionTargetPath(tabPath, normalized) || seen.has(tab.id)) continue;
        seen.add(tab.id);
        tasks.push(Promise.resolve().then(() => comp._loadScenario(path, reloadOptions)));
      }
    }
  }

  if (!tasks.length && typeof getActiveScriptNoteComponent === 'function') {
    const comp = getActiveScriptNoteComponent();
    const compPath = comp?.state?.scenarioPath || comp?._editor?._path || '';
    if (comp && typeof comp._loadScenario === 'function' && _sameVersionTargetPath(compPath, normalized)) {
      tasks.push(Promise.resolve().then(() => comp._loadScenario(path, reloadOptions)));
    }
  }

  if (!tasks.length) return 0;
  const results = await Promise.allSettled(tasks);
  if (results.some(result => result.status === 'rejected' || result.value === false)) {
    throw new Error('復元後のシナリオを再読込できませんでした');
  }
  return tasks.length;
}

async function _flushOpenScriptNoteVersionTarget(path) {
  const normalized = _normalizeVersionComparePath(path);
  if (!normalized || typeof getComponentInstance !== 'function') return 0;
  const tasks = [];
  const seen = new Set();

  if (typeof GBLayout !== 'undefined' && typeof GBLayout.getAllPanes === 'function') {
    const panes = GBLayout.getAllPanes(GBLayout.root) || [];
    for (const pane of panes) {
      for (const tab of (pane.tabs || [])) {
        if (tab.type !== 'scriptnote') continue;
        const comp = getComponentInstance(tab.id);
        const editor = comp?._editor;
        if (!editor || typeof editor.flush !== 'function') continue;
        const tabPath = tab.state?.scenarioPath || tab.path || comp.state?.scenarioPath || editor._path || '';
        if (!_sameVersionTargetPath(tabPath, normalized) || seen.has(tab.id)) continue;
        seen.add(tab.id);
        tasks.push(Promise.resolve().then(() => editor.flush()));
      }
    }
  }

  if (!tasks.length && typeof getActiveScriptNoteComponent === 'function') {
    const comp = getActiveScriptNoteComponent();
    const editor = comp?._editor;
    const compPath = comp?.state?.scenarioPath || editor?._path || '';
    if (editor && typeof editor.flush === 'function' && _sameVersionTargetPath(compPath, normalized)) {
      tasks.push(Promise.resolve().then(() => editor.flush()));
    }
  }

  if (!tasks.length) return 0;
  const results = await Promise.allSettled(tasks);
  const failed = results.some(result => result.status === 'rejected' || result.value === false);
  if (failed) throw new Error('シナリオの未保存内容を保存できませんでした');
  return tasks.length;
}

async function _flushOpenVersionTarget(path, type) {
  await globalThis.GBEditorHost?.flushPath?.(path);
  const flushed = await _flushOpenAppVersionTarget(path, '');
  // ボードのファイル保存後に遅延している共通トピック反映も確定する。
  // 復元前の比較元が古いと、復元した文字を「変更なし」とみなして編集後の文字を画面へ戻してしまう。
  if (typeof bd !== 'undefined' && bd?.path && _sameVersionTargetPath(bd.path, path)
      && globalThis.GbTopicLiveBridge?.flushOpenedSheet) {
    const synced = await globalThis.GbTopicLiveBridge.flushOpenedSheet(path, { owner: bd });
    if (synced?.ok === false && !['unregistered', 'destroyed'].includes(synced.status)) {
      throw synced.error || new Error('ボードの共通トピックを確定できませんでした');
    }
  }
  if (_isScriptNoteVersionPath(path)) {
    return flushed + await _flushOpenScriptNoteVersionTarget(path);
  }
  return flushed;
}

async function _refreshRestoredVersionTarget(path, type) {
  const targetType = type || 'file';
  const refreshedHosts = await globalThis.GBEditorHost?.reloadPath?.(path);
  const openBoardTarget = typeof bd !== 'undefined' && bd?.path && path && _sameVersionTargetPath(bd.path, path);
  if (refreshedHosts && !openBoardTarget) return;
  for (const adapter of [window.GBQuickMemoPanel]) {
    if (typeof adapter?.reloadVersionTarget === 'function' && await adapter.reloadVersionTarget(path)) return;
  }
  if (_isScriptNoteVersionPath(path)) {
    const refreshed = await _refreshOpenScriptNoteVersionTarget(path);
    if (refreshed) return;
  }

  if (targetType === 'db') {
    if (_sameVersionTargetPath(state.currentDbPath, path) && typeof selectDatabase === 'function') await Promise.resolve(selectDatabase(path));
    return;
  }

  // 開いているボードを復元した時は、右レールのバージョン管理を押した後でも（今の対象が別のものを指していても）
  // ボードを読み直す。読み直さないと画面が古いままで、次の編集で競合か上書きになる（M-014 ボード網羅テストで発見）。
  if (typeof bd !== 'undefined' && bd?.path && path && _sameVersionTargetPath(bd.path, path) && typeof bdOpenBoard === 'function') {
    const label = bd.label || path.split('/').pop()?.replace(/\.\w+$/, '') || '';
    // 復元は利用者が確認して選んだ上書きなので、復元より前の未保存の編集は保存せずに捨てる
    // （開き直しの前の保存は、復元した版と食い違って断られ、開き直しごと止まっていた）。
    clearTimeout(window._bdTimer);
    window._bdTimer = null;
    bd.dirty = false;
    if (bd.editing) bd.editing = null;
    await Promise.resolve(bdOpenBoard(label, bd.path));
    return;
  }

  const currentPath = typeof getCurrentFilePath === 'function'
    ? getCurrentFilePath()
    : '';
  if (path && currentPath && !_sameVersionTargetPath(path, currentPath)) return;

  if (state.view === 'page' && typeof openPage === 'function') {
    const label = path.split('/').pop()?.replace(/\.\w+$/, '') || '';
    await Promise.resolve(openPage(label, path));
  } else if (state.view === 'board' && typeof openBoard === 'function') {
    const label = path.split('/').pop()?.replace(/\.\w+$/, '') || '';
    await Promise.resolve(openBoard(label, path));
  } else if (state.view === 'entity' && state.currentEntityPath && typeof selectEntity === 'function') {
    await Promise.resolve(selectEntity(state.currentEntityPath));
  } else if (['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form', 'calendar', 'tasks', 'shifts'].includes(state.view) && state.currentDbPath && typeof selectDatabase === 'function') {
    await Promise.resolve(selectDatabase(state.currentDbPath));
  } else if (state.view === 'csv' && typeof _csvPath !== 'undefined' && _sameVersionTargetPath(_csvPath, path) && typeof openCsvFile === 'function') {
    await Promise.resolve(openCsvFile(path.split('/').pop() || '', path));
  }
}

// バージョン一覧モーダル
async function showVersionsModal(path, type) {
  const isDb = type === 'db';
  const versions = await apiFetch((isDb ? '/version/list-db' : '/version/list') + '?path=' + encodeURIComponent(path));

  let listHtml = '';
  if (versions.length === 0) {
    listHtml = `<div class="gb-empty-state" style="padding:24px;">
      <div class="gb-empty-icon">${typeof lucide === 'function' ? lucide('gitBranch', 48) : ''}</div>
      <div class="gb-empty-message">バージョンがありません</div>
      <div class="gb-empty-hint">「+ バージョンを保存」で保存してください</div>
    </div>`;
  } else {
    versions.forEach(v => {
      const dt = _versionDisplayDate(v);
      const badge = v.auto ? '<span class="gb-badge gb-badge-auto">自動</span>' : '<span class="gb-badge gb-badge-manual">手動</span>';
      const label = (v.label ? ' — ' + esc(v.label) : '') + _versionUnrestorableBadge(v);
      listHtml += `<div class="gb-history-row">
        ${badge}
        <span class="gb-history-label" style="flex:1;">${esc(dt)}${label}</span>
        <span class="gb-history-size">${esc(formatFileSize(v.size))}</span>
        <button class="gb-btn gb-btn-xs" ${_historyActionAttrs('previewVersion', [path, v.name, type])}>表示</button>
        <button class="gb-btn gb-btn-xs" ${_historyActionAttrs('compareVersion', [path, v.name, type])}>比較</button>
        ${_versionRestoreButton(path, v, type)}
        <button class="gb-btn gb-btn-xs gb-btn-danger" aria-label="この保存版を削除" title="この保存版を削除" ${_historyActionAttrs('deleteVersion', [path, v.name, type])}>${lucide('x', 12)}</button>
      </div>`;
    });
  }

  const body = document.createElement('div');
  body.innerHTML = `<div style="margin-bottom:var(--ui-space-4);">
    <button class="gb-btn gb-btn-sm gb-btn-primary" ${_historyActionAttrs('saveManualVersion', [path, type])}>+ バージョンを保存</button>
  </div>
  <div class="gb-history-list">${listHtml}</div>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-versions-close-footer';
  closeBtn.setAttribute('aria-label', '閉じる');
  closeBtn.title = '閉じる';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-versions-dialog',
    title: 'バージョン管理',
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-versions',
    initialFocus: '.gb-history-list button, .gb-modal-footer button',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.dataset.historyVersionModal = '1';
  o.dataset.versionPath = path || '';
  o.dataset.versionType = type || 'file';
  o._historyModalApi = modalApi;
  modalApi.modal.classList.add('history-versions-modal');
  modalApi.modal.style.width = 'min(600px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '90vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'history-versions-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  modalApi.open();
}

async function saveManualVersion(path, type) {
  const label = await cfPrompt('バージョンラベル（任意）:', '');
  if (label === null) return false;
  const loading = showLoading('バージョンを保存中...');
  try {
    const isDb = type === 'db';
    await _flushOpenVersionTarget(path, type || 'file');
    await apiPost(isDb ? '/version/save-db' : '/version/save', { path, label, auto: false });
    showStatus('バージョンを保存しました');
    _refreshVersionViews(path, type);
  } catch (err) {
    showStatus('バージョン保存に失敗しました: ' + (err.message || ''), true);
    return false;
  } finally { hideLoading(loading); }
}

async function deleteVersion(path, versionName, type) {
  const surfaces = globalThis.GBAnnotationSurfaces;
  const annotationScope = surfaces?.usesHistory?.() ? surfaces.historyScope?.() || '' : '';
  const normalizedPath = typeof _normalizeAnnotationTargetPath === 'function'
    ? _normalizeAnnotationTargetPath(path) : String(path || '').replace(/\\/g, '/');
  // 画像/PDFのUndo入口と同じ面へ登録する。他のファイルの面には混ぜない。
  const historyScope = normalizedPath && annotationScope.startsWith('annotation:' + normalizedPath + '#')
    ? annotationScope : _historyActiveScope || '';
  let currentName = versionName;
  let deletedToken = '';
  const versionType = type || 'file';
  const deleteRoute = versionType === 'db' ? '/version/delete-db' : '/version/delete';
  const undeleteRoute = versionType === 'db' ? '/version/undelete-db' : '/version/undelete';
  let result;
  try { result = await apiPost(deleteRoute, { path, version: currentName }); }
  catch {
    showStatus('バージョンを削除できませんでした。もう一度試してください', true);
    return false;
  }
  deletedToken = result?.token || '';
  if (deletedToken && typeof historyPush === 'function') {
    historyPush('バージョン削除: ' + versionName,
      async () => {
        if (!deletedToken) return;
        const restored = await apiPost(undeleteRoute, { path, token: deletedToken });
        currentName = restored?.version || currentName;
        deletedToken = '';
        _refreshVersionViews(path, versionType);
      },
      async () => {
        const deleted = await apiPost(deleteRoute, { path, version: currentName });
        deletedToken = deleted?.token || '';
        currentName = deleted?.version || currentName;
        _refreshVersionViews(path, versionType);
      },
      historyScope,
      path
    );
  }
  showStatus(deletedToken ? 'バージョンを削除しました（Undoで戻せます）' : 'バージョンを削除しました');
  _refreshVersionViews(path, type || 'file');
}

// バージョンパネル（タブ）とレガシーの詳細パネル両方を更新
function _refreshVersionViews(path, type) {
  const targetType = type || 'file';
  // バージョンタブのコンポーネントを更新
  if (typeof GBLayout !== 'undefined' && typeof GBTabs !== 'undefined') {
    const allPanes = GBLayout.getAllPanes(GBLayout.root);
    for (const pane of allPanes) {
      for (const tab of (pane.tabs || [])) {
        const tabPath = tab.state?.versionPath || tab.path || '';
        if (tab.type === 'version' && _sameVersionTargetPath(tabPath, path)) {
          const tabType = tab.state?.versionType || targetType;
          if (!tab.state || !tab.state.versionType) {
            tab.state = { ...(tab.state || {}), versionType: tabType };
          }
          const comp = typeof getComponentInstance === 'function' ? getComponentInstance(tab.id) : null;
          if (comp && comp._loadVersions) comp._loadVersions(tabPath || path, tabType);
        }
      }
    }
  }
  // レガシー詳細パネルも更新（表示中の場合のみ — モーダルを誤表示しないよう）
  const rpDetail = document.getElementById('rp-detail');
  const detailInPane = rpDetail && rpDetail.closest('.gb-pane-content');
  if (detailInPane && rpDetail.querySelector('.gb-history-panel')) {
    _showVersionsInPanel(path, type);
  }
  document.querySelectorAll('.modal-overlay[data-history-version-modal="1"]').forEach(modal => {
    const modalType = modal.dataset.versionType || 'file';
    if (modalType !== targetType || !_sameVersionTargetPath(modal.dataset.versionPath || '', path)) return;
    if (modal._historyModalApi?.close) modal._historyModalApi.close('refresh');
    else modal.remove();
    showVersionsModal(path, targetType).catch(() => {});
  });
}

// 復元できない版（標準の形式を以前の方法で文字として積んだ版）は、行に短い印を出し「復元」を押せなくする。理由はツールチップへ。
const VERSION_UNRESTORABLE_REASON = 'この版は以前の保存方法で内容が壊れているため復元できません';
// 持ち主を確かめられない版（識別番号を持たず、場所だけで結び付いた古い版）は、行に短い印を出す。理由はツールチップへ。
// 復元は、今の内容との比較を見て確かめた時だけ進める（_confirmUnverifiedVersionOwner）。
const VERSION_OWNER_UNVERIFIED_REASON = 'この版は場所だけで結び付いています。別のファイル・フォルダの版の可能性があります';
function _versionOwnerUnverifiedBadge(v) {
  return v?.owner_unverified ? ` <span class="gb-badge gb-badge-auto gb-badge-owner-unverified" title="${esc(VERSION_OWNER_UNVERIFIED_REASON)}">持ち主未確認</span>` : '';
}
function _versionUnrestorableBadge(v) {
  return (v?.unrestorable ? ` <span class="gb-badge gb-badge-auto gb-badge-unrestorable" title="${esc(VERSION_UNRESTORABLE_REASON)}">復元不可</span>` : '')
    + _versionOwnerUnverifiedBadge(v);
}

// フォルダの版: 今のフォルダの内容との違いを、ファイルごとの状態で示す（判定は読み取りの応答に入っている）
function _confirmUnverifiedFolderVersionOwner(meta) {
  const STATE = { same: '今の内容と同じ', different: '今の内容と違う（上書きされます）', missing: '今は無い（作られます）' };
  const node = document.createElement('div');
  node.className = 'gb-version-owner-compare';
  const caption = document.createElement('div');
  caption.textContent = '今の内容との違い（ファイルごと）';
  const list = document.createElement('pre');
  list.className = 'gb-version-owner-compare-lines';
  list.style.cssText = 'max-height:40vh;overflow:auto;white-space:pre-wrap;margin:8px 0 0;';
  const rows = Array.isArray(meta.restore_preview) ? meta.restore_preview : [];
  list.textContent = rows.slice(0, VERSION_OWNER_COMPARE_LINES).map(row => `${row.rel_path} — ${STATE[row.state] || ''}`).join('\n')
    + (rows.length > VERSION_OWNER_COMPARE_LINES ? `\n…（ほか ${rows.length - VERSION_OWNER_COMPARE_LINES} 件）` : '');
  node.append(caption, list);
  return cfConfirm(VERSION_OWNER_UNVERIFIED_REASON + '。\n内容を確かめてから復元してください。', {
    extraNode: node, okLabel: '確かめたので復元', danger: true,
  });
}

const VERSION_OWNER_COMPARE_LINES = 200;
async function _confirmUnverifiedVersionOwner(path, versionData) {
  const node = document.createElement('div');
  node.className = 'gb-version-owner-compare';
  if (versionData.binary || window.MeldexDocumentPackage?.formatForPath?.(path)) {
    node.textContent = 'この形式は内容の比較を表示できません';
  } else {
    const current = await apiFetch('/file?path=' + encodeURIComponent(path));
    const changed = textDiff(String(current?.content || ''), String(versionData.content || '')).filter(row => row.type !== 'same');
    const list = document.createElement('pre');
    list.className = 'gb-version-owner-compare-lines';
    list.style.cssText = 'max-height:40vh;overflow:auto;white-space:pre-wrap;margin:8px 0 0;';
    list.textContent = changed.length
      ? changed.slice(0, VERSION_OWNER_COMPARE_LINES).map(row => (row.type === 'add' ? '＋ ' : '－ ') + row.text).join('\n')
        + (changed.length > VERSION_OWNER_COMPARE_LINES ? `\n…（ほか ${changed.length - VERSION_OWNER_COMPARE_LINES} 行）` : '')
      : '今の内容と同じです';
    const caption = document.createElement('div');
    caption.textContent = '今の内容との違い（－ 今の内容だけにある行／＋ この版だけにある行）';
    node.append(caption, list);
  }
  return cfConfirm(VERSION_OWNER_UNVERIFIED_REASON + '。\n内容を確かめてから復元してください。', {
    extraNode: node, okLabel: '確かめたので復元', danger: true,
  });
}
function _versionRestoreButton(path, v, type) {
  if (v?.unrestorable) {
    return `<button class="gb-btn gb-btn-xs gb-btn-warn" disabled aria-disabled="true" title="${esc(VERSION_UNRESTORABLE_REASON)}">復元</button>`;
  }
  return `<button class="gb-btn gb-btn-xs gb-btn-warn" ${_historyActionAttrs('restoreVersion', [path, v.name, type])}>復元</button>`;
}

async function restoreVersion(path, versionName, type) {
  if (!await cfConfirm('このバージョンに復元しますか？\n（現在のバージョンは自動保存されます）')) return false;
  const loading = showLoading('復元中...');
  let restored = false;
  try {
    await _flushOpenVersionTarget(path, type || 'file');
    if (type === 'db') {
      const revisionState = await apiFetch('/version/read-db?path=' + encodeURIComponent(path)
        + '&version=' + encodeURIComponent(versionName));
      if (revisionState?.owner_unverified) {
        hideLoading(loading);
        if (!await _confirmUnverifiedFolderVersionOwner(revisionState)) return false;
      }
      await apiPost('/version/restore-db', { path, version: versionName, restore_revision: revisionState?.restore_revision || '', annotation_revision: revisionState?.annotation_revision || '',
        ...(revisionState?.owner_unverified ? { confirm_unverified_owner: true } : {}) });
    } else {
      const revisionState = await apiFetch('/version/read?path=' + encodeURIComponent(path)
        + '&version=' + encodeURIComponent(versionName));
      const transportRevision = revisionState?.transport_revision || null;
      const revisionToken = String(revisionState?.etag || transportRevision?.token || '').trim();
      if (!revisionToken || !transportRevision) {
        throw new Error('復元対象の最新revisionを確認できませんでした');
      }
      if (revisionState.owner_unverified) {
        hideLoading(loading);
        if (!await _confirmUnverifiedVersionOwner(path, revisionState)) return false;
      }
      await apiPost('/version/restore', {
        path,
        version: versionName,
        if_match_etag: revisionToken,
        transport_revision: transportRevision,
        annotation_revision: revisionState?.annotation_revision || '',
        ...(revisionState.owner_unverified ? { confirm_unverified_owner: true } : {}),
      });
    }
    restored = true;
    const versionModal = [...document.querySelectorAll('.modal-overlay[data-history-version-modal="1"]')]
      .find(modal => (modal.dataset.versionType || 'file') === (type || 'file')
        && _sameVersionTargetPath(modal.dataset.versionPath || '', path));
    if (versionModal?._historyModalApi?.close) versionModal._historyModalApi.close('restore');
    else versionModal?.remove();
    await _refreshRestoredVersionTarget(path, type || 'file');
    await window.GBAnnotationSurfaces?.reloadTarget?.(path);
    if (typeof loadRpAnnotationList === 'function') await loadRpAnnotationList();
    _refreshVersionViews(path, type || 'file');
    showStatus('復元しました');
  } catch (err) {
    showStatus((restored ? '保存内容は復元しましたが、表示の更新に失敗しました: ' : '復元に失敗しました: ') + (err.message || ''), true);
    return false;
  } finally { hideLoading(loading); }
}

// バージョンプレビュー
async function previewVersion(path, versionName, type) {
  if (type === 'db') {
    const data = await apiFetch('/version/read-db?path=' + encodeURIComponent(path) + '&version=' + encodeURIComponent(versionName));
    showDbSnapshotPreview(data, versionName);
    return;
  }
  const data = await apiFetch('/version/read?path=' + encodeURIComponent(path) + '&version=' + encodeURIComponent(versionName));
  showTextPreview((data.binary ? 'ファイルの保存版\n\nサイズ: ' + formatFileSize(data.size) + '\n内容の照合値: ' + data.sha256 : data.content)
    + _versionAnnotationText(data.annotation_snapshot), versionName, { binary: !!data.binary });
}

function _versionAnnotationText(snapshot) {
  return window.MeldexAnnotationSnapshotText.format(snapshot);
}

function showTextPreview(content, title, renderOptions = {}) {
  // フロントマター除去
  let md = content;
  const fmMatch = md.match(/^---\n[\s\S]*?\n---\n?/);
  if (fmMatch) md = md.substring(fmMatch[0].length);
  const html = md.trim() ? mdToHtml(md) : '<span class="gb-section-desc">(空)</span>';
  const body = document.createElement('div');
  body.className = 'gb-history-preview';
  if (renderOptions?.binary) body.classList.add('gb-history-binary');
  body.innerHTML = html;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-text-preview-close-footer';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-text-preview-dialog',
    title: String(title || ''),
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-text-preview',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.style.zIndex = '110';
  modalApi.modal.classList.add('history-text-preview-modal');
  modalApi.modal.style.width = 'min(700px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '90vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'history-text-preview-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  modalApi.open();
}

function showDbSnapshotPreview(data, title) {
  let tableHtml = '<table class="gb-history-table">';
  tableHtml += '<tr><th>エントリ</th><th>列</th><th>値</th><th>ステータス</th></tr>';
  for (const [entName, entData] of Object.entries(data.entities || {})) {
    for (const [propName, vals] of Object.entries(entData)) {
      if (propName === '_freetext') continue;
      if (!Array.isArray(vals)) continue;
      vals.forEach(v => {
        tableHtml += `<tr><td>${esc(entName)}</td><td>${esc(propName)}</td><td>${esc(v.value)}</td><td>${esc(v.status)}</td></tr>`;
      });
    }
  }
  tableHtml += '</table>';
  const body = document.createElement('div');
  body.innerHTML = `<div class="gb-section-desc" style="margin-bottom:var(--ui-space-2);">${esc(data.timestamp || '')}</div>
    <div style="overflow:auto;">${tableHtml}</div>`;
  if (data.annotation_snapshot) { const detail = document.createElement('pre'); detail.textContent = _versionAnnotationText(data.annotation_snapshot); body.append(detail); }
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-db-preview-close-footer';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-db-preview-dialog',
    title: `DB復元ポイント: ${title || ''}`,
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-db-preview',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.style.zIndex = '110';
  modalApi.modal.classList.add('history-db-preview-modal');
  modalApi.modal.style.width = 'min(700px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '90vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'history-db-preview-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  modalApi.open();
}

// diff比較モーダル
let _diffMode = localStorage.getItem('diff-mode') || 'side'; // 'side' | 'inline'

async function compareVersion(path, versionName, type) {
  await _flushOpenVersionTarget(path, type || 'file');
  if (type === 'db') {
    // DB diff: 現在のpivotデータとスナップショットを比較
    const snapshot = await apiFetch('/version/read-db?path=' + encodeURIComponent(path) + '&version=' + encodeURIComponent(versionName));
    const currentData = snapshot?.format === 'new-format-v1'
      ? await apiFetch('/version/current-db-snapshot?path=' + encodeURIComponent(path))
      : await apiFetch('/pivot?path=' + encodeURIComponent(path));
    showDbDiff(snapshot, versionName, currentData);
    return;
  }
  const verData = await apiFetch('/version/read?path=' + encodeURIComponent(path) + '&version=' + encodeURIComponent(versionName));
  const oldAnnotations = _versionAnnotationText(verData.annotation_snapshot);
  const currentAnnotations = verData.annotation_snapshot ? _versionAnnotationText(verData.current_annotation_snapshot) : '';
  if (verData.binary) {
    showDiffModal('内容の照合値: ' + verData.sha256 + oldAnnotations, '内容の照合値: ' + verData.current_sha256 + currentAnnotations, versionName, '現在', { binary: true });
    return;
  }
  const curData = await apiFetch('/file?path=' + encodeURIComponent(path));
  const oldText = (verData.content || '') + oldAnnotations;
  const newText = (curData.content || '') + currentAnnotations;
  // シナリオ（.mel-scenario / 旧 .scriptnote.json）の場合は構造化差分
  if (_isScriptNoteVersionPath(path)) {
    try {
      const oldDoc = JSON.parse(String(oldText).replace(/^\uFEFF/, ''));
      const newDoc = JSON.parse(String(newText).replace(/^\uFEFF/, ''));
      if (oldDoc.fileType === 'meldex-scriptnote' && newDoc.fileType === 'meldex-scriptnote') {
        showScriptNoteDiff(oldDoc, newDoc, versionName, '現在');
        return;
      }
    } catch {}
  }
  showDiffModal(oldText, newText, versionName, '現在');
}

// 台本の構造化差分表示
function _stableScriptNoteValue(value) {
  if (Array.isArray(value)) return value.map(_stableScriptNoteValue);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).sort().forEach(key => { out[key] = _stableScriptNoteValue(value[key]); });
    return out;
  }
  return value;
}

function _scriptNoteDiffLines(doc) {
  const rows = Array.isArray(doc.rows) ? doc.rows : [];
  const lines = [];
  Object.keys(doc || {}).filter(key => key !== 'rows').sort().forEach(key => {
    lines.push(`設定.${key}: ${JSON.stringify(_stableScriptNoteValue(doc[key]))}`);
  });
  rows.forEach((row, index) => {
    const role = row?.role ? row.role + '：' : '';
    const text = row?.text || '';
    lines.push(`行${index + 1}: ${role}${text} ${JSON.stringify(_stableScriptNoteValue(row || {}))}`);
  });
  return lines;
}

function showScriptNoteDiff(oldDoc, newDoc, oldTitle, newTitle) {
  const oldLines = _scriptNoteDiffLines(oldDoc);
  const newLines = _scriptNoteDiffLines(newDoc);
  const diff = textDiff(oldLines.join('\n'), newLines.join('\n'));

  // 統計
  let added = 0, removed = 0;
  diff.forEach(d => { if (d.type === 'add') added++; if (d.type === 'del') removed++; });

  let rowsHtml = '';
  diff.forEach(d => {
    const cls = d.type === 'add' ? 'gb-diff-add' : d.type === 'del' ? 'gb-diff-del' : '';
    const prefix = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
    // ロール部分とテキスト部分を分離表示
    const colonIdx = d.text.indexOf('：');
    let roleHtml = '', textHtml = '';
    if (colonIdx >= 0) {
      roleHtml = `<span class="gb-sn-diff-role">${esc(d.text.substring(0, colonIdx))}</span>`;
      textHtml = esc(d.text.substring(colonIdx + 1));
    } else {
      textHtml = esc(d.text);
    }
    rowsHtml += `<div class="gb-diff-line ${cls}"><span class="gb-diff-prefix">${prefix}</span>${roleHtml}${textHtml}</div>`;
  });

  const body = document.createElement('div');
  body.style.overflow = 'auto';
  body.innerHTML = `<div class="gb-diff-inline">${rowsHtml}</div>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-scriptnote-diff-close-footer';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-scriptnote-diff-dialog',
    title: `シナリオ差分: ${oldTitle || ''} ↔ ${newTitle || ''}`,
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-scriptnote-diff',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.style.zIndex = '110';
  modalApi.modal.classList.add('history-scriptnote-diff-modal');
  modalApi.modal.style.width = 'min(800px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '95vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) {
    headerClose.dataset.e2eId = 'history-scriptnote-diff-close-icon';
    const stats = document.createElement('span');
    stats.className = 'gb-section-desc';
    stats.textContent = `+${added} -${removed} 行`;
    modalApi.header.insertBefore(stats, headerClose);
  }
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  modalApi.open();
}

function showDiffModal(oldText, newText, oldTitle, newTitle, renderOptions = {}) {
  // フロントマター除去
  function stripFm(t) { const m = t.match(/^---\n[\s\S]*?\n---\n?/); return m ? t.substring(m[0].length) : t; }
  const diff = textDiff(stripFm(oldText), stripFm(newText));

  const body = document.createElement('div');
  if (renderOptions?.binary) body.classList.add('gb-history-binary');
  body.innerHTML = '<div class="gb-history-diff-container" data-diff-container></div>';
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'gb-btn gb-btn-xs';
  toggleBtn.dataset.diffToggle = '1';
  toggleBtn.dataset.e2eId = 'version-diff-toggle';
  toggleBtn.setAttribute('aria-label', '差分表示切替');
  toggleBtn.textContent = _diffMode === 'side' ? 'インライン表示' : '左右表示';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-file-diff-close-footer';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-file-diff-dialog',
    title: '差分比較',
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-file-diff',
    initialFocus: '[data-e2e-id="version-diff-toggle"]',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.style.zIndex = '110';
  modalApi.modal.classList.add('history-file-diff-modal');
  o._diffModeError = window.GBUI.createInlineError({ message: '' });
  body.prepend(o._diffModeError);
  modalApi.modal.style.width = 'min(800px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '95vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) {
    headerClose.dataset.e2eId = 'history-file-diff-close-icon';
    modalApi.header.insertBefore(toggleBtn, headerClose);
  }
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  toggleBtn.addEventListener('click', (ev) => toggleDiffMode(ev.currentTarget, o));
  modalApi.open();

  o._diffData = { diff, oldTitle, newTitle };
  renderDiff(o);
}

function toggleDiffMode(btn, modal = null) {
  const overlay = modal || btn.closest('.modal-overlay');
  const next = _diffMode === 'side' ? 'inline' : 'side';
  const errorMessage = '比較の表示方法を保存できませんでした。もう一度試してください';
  try { localStorage.setItem('diff-mode', next); }
  catch { overlay?._diffModeError?.setMessage(errorMessage); showStatus(errorMessage, true); return false; }
  _diffMode = next;
  overlay?._diffModeError?.setMessage('');
  btn.textContent = _diffMode === 'side' ? 'インライン表示' : '左右表示';
  renderDiff(overlay);
  if (document.getElementById('sb-msg')?.textContent === errorMessage) showStatus('比較の表示方法を保存しました');
}

function renderDiff(modal = null) {
  const container = modal?.querySelector?.('[data-diff-container]') || document.querySelector('[data-diff-container]');
  const data = modal?._diffData;
  if (!container || !data) return;
  const { diff, oldTitle, newTitle } = data;

  if (_diffMode === 'side') {
    let leftHtml = '', rightHtml = '';
    diff.forEach(d => {
      const cls = d.type === 'add' ? ' gb-diff-add' : d.type === 'del' ? ' gb-diff-del' : '';
      if (d.type === 'same') { leftHtml += `<div class="gb-diff-line">${esc(d.text)}</div>`; rightHtml += `<div class="gb-diff-line">${esc(d.text)}</div>`; }
      else if (d.type === 'del') { leftHtml += `<div class="gb-diff-line${cls}">${esc(d.text)}</div>`; rightHtml += `<div class="gb-diff-line"></div>`; }
      else { leftHtml += `<div class="gb-diff-line"></div>`; rightHtml += `<div class="gb-diff-line${cls}">${esc(d.text)}</div>`; }
    });
    container.innerHTML = `<div class="gb-diff-side">
      <div class="gb-diff-col">
        <div class="gb-diff-col-header">${esc(oldTitle)}</div>
        <div class="gb-diff-col-body">${leftHtml}</div>
      </div>
      <div class="gb-diff-col">
        <div class="gb-diff-col-header">${esc(newTitle)}</div>
        <div class="gb-diff-col-body">${rightHtml}</div>
      </div>
    </div>`;
  } else {
    let html = '';
    diff.forEach(d => {
      const prefix = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
      const cls = d.type === 'add' ? ' gb-diff-add' : d.type === 'del' ? ' gb-diff-del' : '';
      html += `<div class="gb-diff-line${cls}"><span class="gb-diff-prefix">${prefix}</span> ${esc(d.text)}</div>`;
    });
    container.innerHTML = `<div class="gb-diff-inline">${html}</div>`;
  }
}

// 現在のビューのパスとタイプを取得
function _getCurrentVersionTarget() {
  // サブパネルのビューワー等、メインパネル以外から開いたメインメニューの対象（gb-tool-menu.part01.js）
  const menuTarget = typeof _toolMenuCurrentTarget === 'function' ? _toolMenuCurrentTarget() : null;
  if (menuTarget?.path) return { path: menuTarget.path, type: 'file' };
  const editor = globalThis.GBEditorHost?.get();
  const entityTarget = globalThis._meldexEntityVersionTarget;
  const entityPath = editor?.kind === 'entity' ? editor.path : typeof state !== 'undefined' && state.view === 'entity' ? state.currentEntityPath : '';
  if (entityTarget?.path === entityPath && entityTarget.sequence === globalThis._selectEntityLoadSeq) {
    return { path: entityTarget.dbPath, type: 'db' };
  }
  if (editor) return { path: editor.path, type: ['database', 'calendar'].includes(editor.kind) ? 'db' : editor.kind === 'folder' ? 'folder' : 'file' };
  let path = '', type = 'file';
  let activeTab = (typeof GBTabs !== 'undefined' && typeof GBLayout !== 'undefined')
    ? GBTabs.getActiveTab(GBLayout.activePane)
    : null;
  if (activeTab?.type === 'version') {
    const mainPane = globalThis.GBPaneDefaultLayout?.resolveMainPaneId?.({ contentOnly: true });
    if (mainPane) activeTab = GBTabs.getActiveTab(mainPane);
  }
  if (activeTab?.type === 'folder') return { path: activeTab.path || '', type: 'folder' };
  if (activeTab?.type === 'scriptnote') {
    const component = typeof getComponentInstance === 'function' ? getComponentInstance(activeTab.id) : null;
    return { path: component?.state?.scenarioPath || activeTab.state?.scenarioPath || activeTab.path || '', type: 'file' };
  }
  if (state.view === 'page') { const pc = document.getElementById('page-content'); path = pc?.dataset?.path || ''; }
  else if (state.view === 'entity') { const ep = state.currentEntityPath; path = ep ? (ep.endsWith('.md') ? ep : ep + '/_freetext.md') : ''; }
  else if (state.view === 'board') { path = bd.path || ''; }
  else if ((state.view === 'pivot' || state.view === 'tree' || state.view === 'gallery' || state.view === 'blog' || state.view === 'kanban' || state.view === 'timeline') && state.currentDbPath) { path = state.currentDbPath; type = 'db'; }
  else if (state.view === 'csv') { path = (typeof _csvPath !== 'undefined') ? _csvPath : ''; }
  else if (state.view === 'scriptnote') {
    const comp = activeTab?.type === 'scriptnote' && typeof getComponentInstance === 'function'
      ? getComponentInstance(activeTab.id)
      : null;
    path = comp?.state?.scenarioPath || activeTab?.path || '';
  }
  else if (activeTab?.path) {
    path = activeTab.path;
    if (activeTab.type === 'database' || activeTab.type === 'calendar') type = 'db';
  }
  if (!path && typeof _splitPath !== 'undefined' && _splitPath) path = _splitPath;
  return { path, type };
}

// 現在のビューに応じてバージョン管理タブを開く（新方式）
// 対象アプリが無くても空タブとして開く（対象ができたら追従で自動反映される）
function openCurrentVersionsTab() {
  const { path, type } = _getCurrentVersionTarget();
  // メインパネル以外のファイルを対象に開いた時は、メインの現在のファイルへ追従させない
  const scoped = typeof _toolMenuCurrentTarget === 'function' && !!_toolMenuCurrentTarget()?.path;
  if (typeof openVersionTab === 'function') {
    openVersionTab(path || '', type, { follow: !scoped });
  } else if (path) {
    _showVersionsInPanel(path, type);
  }
}

function _buildVersionsPanelHtml(path, type, versions) {
  const safePath = esc(path);
  const list = Array.isArray(versions) ? versions : [];
  let listHtml = '';
  if (!list.length) {
    listHtml = `<div class="gb-empty-state" style="padding:16px;">
      <div class="gb-empty-icon">${typeof lucide === 'function' ? lucide('gitBranch', 36) : ''}</div>
      <div class="gb-empty-message">バージョンがありません</div>
      <div class="gb-empty-hint">「+ バージョンを保存」で保存してください</div>
    </div>`;
  } else {
    list.forEach(v => {
      const dt = _versionDisplayDate(v);
      const badge = v.auto ? '<span class="gb-badge gb-badge-auto">自動</span>' : '<span class="gb-badge gb-badge-manual">手動</span>';
      const label = (v.label ? ' — ' + esc(v.label) : '') + _versionUnrestorableBadge(v);
      listHtml += `<div class="gb-history-row gb-history-row-compact">
        ${badge}<span class="gb-history-label">${esc(dt)}${label}</span>
        <span class="gb-history-size">${esc(formatFileSize(v.size))}</span>
        <div class="gb-history-actions">
          <button class="gb-btn gb-btn-xs" ${_historyActionAttrs('previewVersion', [path, v.name, type])}>表示</button>
          <button class="gb-btn gb-btn-xs" ${_historyActionAttrs('compareVersion', [path, v.name, type])}>比較</button>
          ${_versionRestoreButton(path, v, type)}
          <button class="gb-btn gb-btn-xs gb-btn-danger" aria-label="この保存版を削除" title="この保存版を削除" ${_historyActionAttrs('deleteVersion', [path, v.name, type])}>${lucide('x', 12)}</button>
        </div>
      </div>`;
    });
  }
  return `<div class="gb-history-panel">
    <div class="gb-history-panel-header">
      <span class="gb-history-panel-title">${lucide('gitBranch',14)} バージョン管理</span>
      <button class="gb-btn gb-btn-xs gb-btn-primary" ${_historyActionAttrs('saveManualVersion', [path, type])}>+ 保存</button>
    </div>
    <div class="gb-history-panel-path" title="${safePath}">${esc(path.split('/').pop())}</div>
    <div class="gb-history-list">${listHtml}</div>
  </div>`;
}

async function _showVersionsInPanel(path, type) {
  // v5.0: 旧detail-panelは廃止。ペインシステムの#rp-detailがペインにマウントされていれば使う。
  const rpDetail = document.getElementById('rp-detail');
  const detailInPane = rpDetail && rpDetail.closest('.gb-pane-content');
  const pos = (typeof _getDetailPanelCfg === 'function') ? (_getDetailPanelCfg().position || 'right') : 'right';
  const panel = detailInPane ? rpDetail : document.getElementById('detail-panel-' + pos);
  if (!panel) { showVersionsModal(path, type); return; }
  if (!detailInPane && typeof _getDetailPanelCfg === 'function') {
    const cfg = _getDetailPanelCfg(); cfg.visible = true; _saveDetailPanelCfg(cfg);
  }
  panel.style.display = ''; panel.innerHTML = '<div class="gb-history-loading">読み込み中...</div>';

  const isDb = type === 'db';
  let versions = [];
  try { versions = await apiFetch((isDb ? '/version/list-db' : '/version/list') + '?path=' + encodeURIComponent(path)); } catch {}
  panel.innerHTML = _buildVersionsPanelHtml(path, type, versions);
}

function _dbComparisonEntities(data) {
  if (!data || typeof data !== 'object') return {};
  if (data.entities && typeof data.entities === 'object') return data.entities;

  const entities = {};
  if (Array.isArray(data.sqlite_entities)) {
    data.sqlite_entities.forEach(entry => {
      if (!entry || typeof entry !== 'object') return;
      const fm = entry.frontmatter && typeof entry.frontmatter === 'object' ? entry.frontmatter : {};
      // 表示名は重複できる。比較の対応付けには保存上の一意名またはIDを使う。
      const name = String(entry.file_name || entry.id || entry.name || '');
      if (!name) return;
      const entity = {};
      const properties = fm.properties && typeof fm.properties === 'object' ? fm.properties : {};
      Object.entries(properties).forEach(([prop, values]) => { entity[prop] = values; });
      Object.entries(fm).forEach(([field, value]) => {
        if (['properties', 'relations', 'type', 'id', 'created', 'modified', 'meldex_revision'].includes(field)) return;
        if (value == null || value === '') return;
        entity[field] = [{ value: typeof value === 'string' ? value : JSON.stringify(value), status: '採用' }];
      });
      if (String(entry.body || '')) entity._freetext = String(entry.body || '');
      entities[name] = entity;
    });
    return entities;
  }

  if (Array.isArray(data.files)) {
    data.files.forEach(file => {
      const name = String(file?.path || '');
      if (name) entities[name] = { _freetext: String(file?.text || '') };
    });
  }
  return entities;
}

function _dbComparisonValues(entity, prop) {
  const raw = entity?.[prop];
  if (prop === '_freetext') return raw == null || raw === '' ? [] : [{ value: String(raw), status: '' }];
  const values = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw]);
  return values.map(item => {
    if (item && typeof item === 'object') {
      return { value: String(item.value ?? ''), status: String(item.status ?? '') };
    }
    return { value: String(item), status: '' };
  });
}

function showDbDiff(snapshot, title, currentData = null) {
  // 現在のDBデータとスナップショットを比較
  const data = currentData || state.pivotData;
  if (!data) { showStatus('DBデータがありません', true); return; }

  const snapshotEntities = _dbComparisonEntities(snapshot);
  const currentEntities = _dbComparisonEntities(data);

  let html = '<table class="gb-history-table">';
  html += '<tr><th>エントリ</th><th>列</th><th>旧値</th><th>旧ステータス</th><th>現在値</th><th>現在ステータス</th><th>変更</th></tr>';

  const allEntities = new Set([...Object.keys(snapshotEntities), ...Object.keys(currentEntities)]);
  const allProps = new Set(data.properties || []);
  // スナップショット側のプロパティも収集
  Object.values(snapshotEntities).forEach(ent => { Object.keys(ent || {}).forEach(p => allProps.add(p)); });
  Object.values(currentEntities).forEach(ent => { Object.keys(ent || {}).forEach(p => allProps.add(p)); });

  for (const ent of [...allEntities].sort()) {
    const snapEnt = snapshotEntities[ent] || {};
    const curEnt = currentEntities[ent] || {};
    for (const prop of [...allProps].sort()) {
      if (String(prop).startsWith('_') && prop !== '_freetext') continue;
      const snapVals = _dbComparisonValues(snapEnt, prop);
      const curVals = _dbComparisonValues(curEnt, prop);
      const snapStr = snapVals.map(v => v.value + '(' + v.status + ')').join(', ');
      const curStr = curVals.map(v => v.value + '(' + v.status + ')').join(', ');
      if (snapStr === curStr) continue; // 変更なしはスキップ
      const changeType = !snapStr ? '追加' : !curStr ? '削除' : '変更';
      const rowCls = changeType === '追加' ? 'gb-diff-row-add' : changeType === '削除' ? 'gb-diff-row-del' : 'gb-diff-row-mod';
      html += `<tr class="${rowCls}">
        <td>${esc(ent)}</td>
        <td>${esc(prop === '_freetext' ? '本文' : prop)}</td>
        <td>${esc(snapVals.map(v=>v.value).join(', '))}</td>
        <td>${esc(snapVals.map(v=>v.status).join(', '))}</td>
        <td>${esc(curVals.map(v=>v.value).join(', '))}</td>
        <td>${esc(curVals.map(v=>v.status).join(', '))}</td>
        <td style="font-weight:bold;">${changeType}</td>
      </tr>`;
    }
  }
  html += '</table>';

  const body = document.createElement('div');
  body.style.overflow = 'auto';
  body.innerHTML = html;
  if (snapshot.annotation_snapshot) {
    const detail = document.createElement('pre');
    detail.textContent = 'アノテートの比較\n保存版:\n' + _versionAnnotationText(snapshot.annotation_snapshot)
      + '\n現在:\n' + _versionAnnotationText(data.annotation_snapshot || snapshot.current_annotation_snapshot);
    body.append(detail);
  }
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'history-db-diff-close-footer';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'history-db-diff-dialog',
    title: `DB差分: ${title || ''} ↔ 現在`,
    body,
    footer: closeBtn,
    variant: 'standard',
    geometryKey: 'history-db-diff',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.style.zIndex = '110';
  modalApi.modal.classList.add('history-db-diff-modal');
  modalApi.modal.style.width = 'min(800px, calc(100vw - 24px))';
  modalApi.modal.style.maxWidth = '95vw';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'history-db-diff-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
  modalApi.open();
}

/* ==============================
   フォルダバージョン操作
   ============================== */

async function saveFolderVersion(folderPath) {
  const label = await cfPrompt('フォルダバージョンのラベル（任意）:', '');
  if (label === null) return false;
  const loading = showLoading('フォルダバージョンを保存中...');
  try {
    await _flushOpenFolderVersionTargets(folderPath);
    const result = await apiPost('/version/save-folder', { path: folderPath, label, auto: false });
    showStatus(`フォルダバージョンを保存しました（${result.file_count}ファイル）`);
    _refreshVersionViews(folderPath, 'folder');
  } catch (err) {
    showStatus('フォルダバージョン保存に失敗しました: ' + (err.message || ''), true);
    return false;
  } finally { hideLoading(loading); }
}

async function showFolderVersionFiles(folderPath, versionName) {
  const loading = showLoading('ファイル一覧を取得中...');
  try {
    const meta = await apiFetch('/version/read-folder?path=' + encodeURIComponent(folderPath) + '&version=' + encodeURIComponent(versionName));
    hideLoading(loading);
    const files = meta.files || [];
    let listHtml = '<div style="max-height:60vh;overflow:auto;">';
    files.forEach(f => {
      listHtml += `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid var(--border);">
        <span style="flex:1;font-size:12px;">${esc(f.rel_path)}</span>
        <span style="font-size:11px;color:var(--fg2);">${formatFileSize(f.size)}</span>
      </div>`;
    });
    listHtml += '</div>';
    const body = document.createElement('div');
    body.innerHTML = `<div class="gb-section-desc" style="margin-bottom:8px;">${files.length}ファイル</div>${listHtml}`;
    // initialFocus未指定だと共通ダイアログ既定のfallback（先頭のbutton要素）が
    // ヘッダーの閉じるアイコンへ合ってしまい、開いた直後にフォーカスイン→
    // gb-tooltip.jsのネイティブtitle抑制(suppressNativeTitle)が発火してtitleが
    // 消える（このダイアログを閉じるボタン以外に意味のある初期フォーカス先が
    // 無いため、内容領域自体をフォーカス対象にする。gb-detail-panel.part01.part01.js
    // の legacy modal と同じ手法）。
    body.tabIndex = -1;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gb-btn gb-btn-sm';
    closeBtn.dataset.e2eId = 'history-folder-files-close-footer';
    closeBtn.setAttribute('aria-label', '閉じる');
    closeBtn.title = '閉じる';
    closeBtn.textContent = '閉じる';
    const modalApi = window.GBUI.createModal({
      id: 'history-folder-files-dialog',
      titleId: 'history-folder-files-title',
      title: `フォルダバージョン: ${versionName || ''}${meta.label ? ' — ' + meta.label : ''}`,
      body,
      footer: closeBtn,
      variant: 'standard',
      geometryKey: 'history-folder-files',
      initialFocus: () => body,
    });
    const o = modalApi.overlay;
    o.classList.add('modal-overlay');
    o.style.zIndex = '110';
    modalApi.modal.classList.add('history-folder-files-modal');
    modalApi.modal.style.width = 'min(500px, calc(100vw - 24px))';
    modalApi.modal.style.maxWidth = '90vw';
    const headerClose = modalApi.header.querySelector('.gb-modal-close');
    if (headerClose) headerClose.dataset.e2eId = 'history-folder-files-close-icon';
    closeBtn.addEventListener('click', () => modalApi.close('footer-close'));
    modalApi.open();
  } catch (err) {
    hideLoading(loading);
    showStatus('ファイル一覧の取得に失敗しました', true);
  }
}

async function restoreFolderVersion(folderPath, versionName) {
  // 復元前に影響範囲を確認
  const loading = showLoading('復元内容を確認中...');
  let meta;
  try {
    await _flushOpenFolderVersionTargets(folderPath);
    meta = await apiFetch('/version/read-folder?path=' + encodeURIComponent(folderPath) + '&version=' + encodeURIComponent(versionName));
  } catch (err) {
    hideLoading(loading);
    showStatus('バージョン情報の取得に失敗しました', true);
    return false;
  }
  hideLoading(loading);

  const files = meta.files || [];
  const label = meta.label ? `「${meta.label}」` : versionName;
  const msg = `${label} を復元しますか？\n\n` +
    `${files.length}ファイルが上書きされます。\n` +
    `⚠ 復元前に現在の状態が自動保存されます。`;
  if (!await cfConfirm(msg)) return false;
  if (meta.owner_unverified && !await _confirmUnverifiedFolderVersionOwner(meta)) return false;

  const restoreLoading = showLoading('フォルダバージョンを復元中...');
  let restored = false;
  try {
    await _flushOpenFolderVersionTargets(folderPath);
    const result = await apiPost('/version/restore-folder', { path: folderPath, version: versionName, restore_revision: meta.restore_revision || '',
      ...(meta.owner_unverified ? { confirm_unverified_owner: true } : {}) });
    restored = true;
    await _refreshRestoredFolderVersionTargets(folderPath, result?.restored_files || files.map(f => f.rel_path).filter(Boolean));
    _refreshVersionViews(folderPath, 'folder');
    showStatus(`復元しました（${result.restored_count}ファイル）`);
  } catch (err) {
    showStatus((restored ? '保存内容は復元しましたが、表示の更新に失敗しました: ' : 'フォルダバージョン復元に失敗しました: ') + (err.message || ''), true);
    return false;
  } finally { hideLoading(restoreLoading); }
}

async function deleteFolderVersion(folderPath, versionName) {
  if (!await cfConfirm('このフォルダバージョンを削除しますか？')) return false;
  const loading = showLoading('削除中...');
  try {
    let currentName = versionName;
    let deletedToken = '';
    const result = await apiPost('/version/delete-folder', { path: folderPath, version: currentName });
    deletedToken = result?.token || '';
    if (deletedToken && typeof historyPush === 'function') {
      historyPush('フォルダバージョン削除: ' + versionName,
        async () => {
          if (!deletedToken) return;
          const restored = await apiPost('/version/undelete-folder', { path: folderPath, token: deletedToken });
          currentName = restored?.version || currentName;
          deletedToken = '';
          _refreshVersionViews(folderPath, 'folder');
        },
        async () => {
          const deleted = await apiPost('/version/delete-folder', { path: folderPath, version: currentName });
          deletedToken = deleted?.token || '';
          currentName = deleted?.version || currentName;
          _refreshVersionViews(folderPath, 'folder');
        },
        _historyActiveScope || '',
        folderPath
      );
    }
    showStatus(deletedToken ? 'フォルダバージョンを削除しました（Undoで戻せます）' : 'フォルダバージョンを削除しました');
    _refreshVersionViews(folderPath, 'folder');
  } catch (err) {
    showStatus('フォルダバージョン削除に失敗しました: ' + (err.message || ''), true);
    return false;
  } finally { hideLoading(loading); }
}

// フォルダ用のバージョンタブを開く
function openFolderVersionTab(folderPath) {
  if (!folderPath) { showStatus('フォルダパスがありません', true); return; }
  if (typeof openVersionTab === 'function') {
    openVersionTab(folderPath, 'folder');
  }
}

/* ==============================
   スコープ付きヒストリー（Undo/Redo）
   - scope付き: 開いているファイル/DB単位のスタック（例: 'db:キャラ'）
   - scopeなし: グローバルスタック（フォルダツリー操作等）
   - Ctrl+Z/Y: アクティブなスコープのスタックを優先、なければグローバル
   ============================== */
const _historyStacks = {};  // scope → { undo: [], redo: [] }
const _historyGlobal = { undo: [], redo: [] }; // scopeなし用
let _historyActiveScope = ''; // 現在アクティブなスコープ

function getHistoryMax() {
