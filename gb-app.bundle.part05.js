    const lockedPath = candidates.find(p => {
      try { return isItemLocked(p); } catch { return false; }
    });
    if (lockedPath) {
      const reason = typeof getItemLockReason === 'function' ? getItemLockReason(lockedPath) : '';
      const message = reason
        ? `編集ロック中のため編集できません（理由: ${reason}）`
        : '編集ロック中のため編集できません';
      if (typeof showStatus === 'function') showStatus(message, true);
      throw new Error(message);
    }
  }
  if (typeof window?.isItemDropboxReadOnly === 'function') {
    const readOnlyPath = candidates.find(p => {
      try { return !!window.isItemDropboxReadOnly(p); } catch { return false; }
    });
    if (readOnlyPath) {
      const message = 'Dropboxで閲覧専用のため編集できません';
      if (typeof showStatus === 'function') showStatus(message, true);
      throw Object.assign(new Error(message), { status: 403, code: 'dropbox_read_only', path: readOnlyPath });
    }
  }
  if (typeof window?.getItemDropboxLockInfo === 'function') {
    for (const candidate of candidates) {
      let info = null;
      try { info = window.getItemDropboxLockInfo(candidate); } catch { info = null; }
      if (!info) continue;
      const isLocked = info.is_locked === true || info.locked === true;
      const isHolder = info.is_lockholder === true || info.isLockholder === true;
      if (isLocked && !isHolder) {
        const holder = String(info.lockholder_name || info.lockholderName || '').trim();
        const message = holder
          ? `Dropboxで${holder}がロック中のため編集できません`
          : 'Dropboxで他のメンバーがロック中のため編集できません';
        if (typeof showStatus === 'function') showStatus(message, true);
        throw Object.assign(new Error(message), { status: 423, code: 'dropbox_file_locked', path: candidate, lock_info: info });
      }
    }
  }
  return false;
}

function _apiIsSheetWideWrite(path, opts) {
  const method = String(opts?.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  let route = '';
  try { route = new URL(String(path || ''), window.location.origin).pathname.replace(/^\/api(?=\/|$)/, '') || '/'; }
  catch { return false; }
  if (route === '/db-property/rename') return 'schema';
  if (route !== '/db-metadata') return false;
  // 表示の設定だけの保存は行の中身を変えないので、ほかの人が入力中の行は待たない（シートを開いた時の自動保存もある）。
  const keys = Object.keys(_apiLockJsonBody(opts)).filter(key => !['view_config', 'operation_id', 'expected_schema_revision', 'path', 'db_path'].includes(key));
  return keys.length ? 'schema' : 'view';
}

function _apiUsesTransientActiveLock(_path) {
  // 2026-12-03 M-034決定: ファイル操作ごとの自動編集中ロック（active-lock）は廃止し、CASと原子移動に一本化する。
  return false;
}

// apiFetchをオーバーライドしてユーザー名を付加
const _origApiFetch = apiFetch;

// まとめての移動・削除（項目ごとに結果が返る要求）かどうか。該当すれば経路名を返す。
function _apiLockBatchRoute(path, opts) {
  if (String(opts?.method || 'GET').toUpperCase() !== 'POST') return '';
  let route = '';
  try { route = new URL(String(path || ''), window.location.origin).pathname.replace(/^\/api(?=\/|$)/, '') || '/'; }
  catch { return ''; }
  return route === '/outliner/move-batch' || route === '/outliner/delete-batch' || route === '/outliner/copy-batch' ? route : '';
}

// 編集中ロックを取れなかった項目を要求から外す。外した項目は、サーバーの項目ごとの失敗と同じ形で返す。
// 移動先フォルダのロックが取れない時は全体を止める（fatal）。
function _apiSplitLockRejectedItems(opts, failedLocks, route = '') {
  const normalize = window.MeldexActiveLocks?.normalizePath || (value => String(value || ''));
  const body = _apiLockJsonBody(opts) || {};
  const items = Array.isArray(body.items) ? body.items : [];
  const failedByPath = new Map((failedLocks || []).map(item => [item.path, item.error]));
  const destination = normalize(body.dest_folder || '');
  if (destination && failedByPath.has(destination)) return { fatal: failedByPath.get(destination) };
  const kept = [];
  const order = [];
  for (const item of items) {
    const rawPath = item && typeof item === 'object' ? item.path : item;
    // まとめての複製は元のフォルダをロックするので、取れなかったフォルダの中の項目を外す
    const error = failedByPath.get(normalize(rawPath))
      || (route === '/outliner/copy-batch' && body.operation === 'duplicate' ? failedByPath.get(normalize(_apiLockPathDir(rawPath))) : undefined);
    if (!error) {
      kept.push(item);
      order.push(null);
      continue;
    }
    const detail = error?.payload?.detail;
    order.push({
      ok: false, path: String(rawPath || ''), status: Number(error?.status) || 423,
      detail: detail || error?.message || 'ほかの端末で編集中のため操作できません', lock_rejected: true,
    });
  }
  if (!order.some(Boolean)) return { opts, order: null };
  return { opts: { ...opts, body: JSON.stringify({ ...body, items: kept }) }, order, keptCount: kept.length };
}

function _apiMergeLockRejectedResults(result, order) {
  const served = Array.isArray(result?.results) ? result.results.slice() : [];
  const results = order.map(rejected => rejected || served.shift()).filter(Boolean).concat(served);
  const failed = results.filter(item => !item?.ok);
  return { ...(result || {}), ok: !failed.length, results, failed };
}

apiFetch = async function(path, opts) {
  opts = opts || {};
  // ファイル移動の進捗に、送る直前の移動元と移動先を出す（全ての移動の入口が通る）。
  if (String(opts.method || 'GET').toUpperCase() === 'POST') {
    const moveRoute = String(path || '').split('?')[0].replace(/^\/api(?=\/|$)/, '');
    if (moveRoute === '/outliner/move' || moveRoute === '/outliner/move-batch') {
      try { window.MeldexImportProgress?.noteMoveRequest?.(moveRoute, _apiLockJsonBody(opts)); }
      catch (error) { console.warn('[Meldex] 移動の進捗表示を更新できませんでした', error); }
    }
  }
  // 2026-12-03 M-034決定: 通常操作では active-lock の事前取得・事後解放を行わず、
  // 手動編集ロック・Dropbox閲覧専用・他者ファイルロックの同期ブロックと CAS のみを通す。
  _apiLockBlockIfNeeded(path, opts);
  const useExplicitActiveLock = opts.useActiveLock === true;
  const activeLocks = useExplicitActiveLock ? window.MeldexActiveLocks : null;
  const lockCandidatePaths = useExplicitActiveLock ? _apiLockWriteCandidatePaths(path, opts) : [];
  let sentLockCandidatePaths = lockCandidatePaths;
  const lockBatchRoute = useExplicitActiveLock ? _apiLockBatchRoute(path, opts) : '';
  const sheetWide = useExplicitActiveLock ? _apiIsSheetWideWrite(path, opts) : false;
  const lockSpecs = sheetWide === 'schema'
    ? lockCandidatePaths.map(candidate => ({ path: candidate, includeDescendants: true, transaction: true }))
    : lockCandidatePaths.map(candidate => ({ path: candidate, transaction: true }));
  const transientLease = !(useExplicitActiveLock && activeLocks?.acquireMutationLocks) ? null
    : lockBatchRoute ? await activeLocks.acquireMutationLocks(lockSpecs, { partial: true, transaction: true })
    : await activeLocks.acquireMutationLocks(lockSpecs, { transaction: true });
  let releaseAfterResponse = false;
  let lockRejectedOrder = null;
  if (lockBatchRoute && transientLease?.failed?.length) {
    const split = _apiSplitLockRejectedItems(opts, transientLease.failed, lockBatchRoute);
    if (split.fatal || (split.order && !split.keptCount)) {
      await transientLease.release();
      if (split.fatal) throw split.fatal;
      return _apiMergeLockRejectedResults({ results: [] }, split.order);
    }
    if (split.order) {
      opts = split.opts;
      sentLockCandidatePaths = _apiLockWriteCandidatePaths(path, opts);
      lockRejectedOrder = split.order;
    }
  }
  try {
    if (useExplicitActiveLock && activeLocks?.beforeApiFetch) {
      opts = await activeLocks.beforeApiFetch(path, opts, {
        candidatePaths: sheetWide === 'schema' ? lockSpecs : sentLockCandidatePaths,
        transaction: true,
      });
    }
    // 移動・削除の後に、フォルダパネルの監視が自分の変更で一覧を読み直さないよう、表示中のフォルダの世代を付ける（M-029 方針8）
    const folderWatchHeader = window.MeldexFolderWatchSelfChanges?.header?.(String(path || '').split('?')[0].replace(/^\/api(?=\/|$)/, ''));
    if (folderWatchHeader) {
      const headers = new Headers(opts.headers || undefined);
      headers.set('X-Meldex-Folder-Watch', folderWatchHeader);
      opts = { ...opts, headers };
    }
    // 表示名と安定IDを自動付与（監査ログ・版履歴の編集者帰属用）
    const user = getUsername();
    const actorId = window.MeldexProfileIdentity?.getStableActorId?.() || '';
    const requestMethod = String(opts.method || 'GET').toUpperCase();
    const mutationRequest = requestMethod !== 'GET' && requestMethod !== 'HEAD';
    const identityParams = [];
    if (user && user !== 'anonymous' && !/[?&]_user=/.test(path)) identityParams.push('_user=' + encodeURIComponent(user));
    if (mutationRequest && actorId && !/[?&]_actor_id=/.test(path)) identityParams.push('_actor_id=' + encodeURIComponent(actorId));
    if (mutationRequest && !/[?&]_actor_kind=/.test(path)) identityParams.push('_actor_kind=human');
    if (identityParams.length) path += (path.includes('?') ? '&' : '?') + identityParams.join('&');
    let result = await _origApiFetch(path, opts);
    if (lockRejectedOrder) result = _apiMergeLockRejectedResults(result, lockRejectedOrder);
    if (sheetWide === 'schema' && opts.deferSchemaUnlock === true && result?.ok === true) {
      const body = _apiLockJsonBody(opts);
      releaseAfterResponse = typeof body?.operation_id === 'string' && !!body.operation_id
        && body.operation_id === result.operation_id
        && Number.isSafeInteger(body.expected_schema_revision) && body.expected_schema_revision >= 0
        && result.schema_revision === body.expected_schema_revision + 1;
    }
    if (result?.history_sync_pending) {
      if (typeof showStatus === 'function') showStatus('本文は保存しました。変更履歴は接続回復後に同期します', true);
    } else if (result?.history_recorded === false) {
      if (typeof showStatus === 'function') showStatus('本文は保存しましたが、変更履歴を記録できませんでした', true);
    }
    return result;
  } catch (error) {
    if (typeof opts.onMutationError === 'function'
      && !['GET', 'HEAD'].includes(String(opts.method || 'GET').toUpperCase())) {
      try { void Promise.resolve(opts.onMutationError(error)).catch(feedbackError => console.warn('保存失敗の表示に失敗:', feedbackError)); }
      catch (feedbackError) { console.warn('保存失敗の表示に失敗:', feedbackError); }
    }
    throw error;
  } finally {
    if (transientLease?.release) {
      // releaseLock registers pendingReleases before yielding. The next lease still waits.
      const cleanup = transientLease.release();
      if (releaseAfterResponse) {
        void Promise.resolve(cleanup).catch(error => console.warn('保存後のロック解除に失敗:', error));
      } else {
        await cleanup;
      }
    }
  }
};

// チームプロフィール同期（起動時に型付き管理領域へ自分を登録。source folderは変更しない）
// フォルダ別ロールを保持（DB列ロック等で参照）
let _myTeamRole = 'editor';  // デフォルト（ソースフォルダ未設定時）
const _myTeamRoles = {};     // { folderPath: role }

async function _syncMyTeamProfile(startupRoots) {
  if (document.documentElement?.dataset?.standaloneApp === 'chat' || window._gbStandaloneApp === 'chat') return;
  try { await window.MeldexDropboxProfileSync?.resolveStartupProfile?.(); } catch {}
  const name = getUsername();
  if (!name || name === 'anonymous') return;
  const avatar = localStorage.getItem('meldex-avatar') || '';
  const teamPayload = (extra) => window.MeldexDropboxProfileSync?.teamSyncPayload?.({ name, avatar, ...(extra || {}) }) || { name, avatar, ...(extra || {}) };
  const syncFolderProfile = async (folder) => {
    // Profile registration is best effort at startup. A read-only/virtual root
    // must not interrupt startup or prevent reading its existing role.
    try {
      await apiPost('/team/sync', teamPayload(folder ? { folder } : undefined), { silentError: true });
    } catch (error) {
      console.warn('[team-profile] 起動時のプロフィール同期を保留しました:', error);
    }
    try {
      const members = await apiFetch('/team' + (folder ? '?folder=' + encodeURIComponent(folder) : ''), { silentError: true });
      const me = members.find(member => member.name === name);
      return me ? me.role || 'editor' : undefined;
    } catch (error) {
      console.warn('[team-profile] チーム情報を読み込めませんでした:', error);
      return undefined;
    }
  };
  const syncWorkspaceProfiles = async () => {
    try {
      const workspaces = typeof window.MeldexWorkspaces?.load === 'function'
        ? await window.MeldexWorkspaces.load({ force: true })
        : [];
      for (const workspace of workspaces || []) {
        if (!workspace?.id) continue;
        try {
          await apiPost('/workspaces/' + encodeURIComponent(workspace.id) + '/sync-profile', teamPayload({ workspace_id: workspace.id }), { silentError: true });
        } catch (error) {
          console.warn('[team-profile] ワークスペースのプロフィール同期を保留しました:', error);
        }
      }
      await window.MeldexWorkspaces?.load?.({ force: true });
    } catch {}
  };
  // 全ソースフォルダに対応する管理レコードへ同期
  try {
    const roots = startupRoots ?? await apiFetch('/outliner-roots').catch(() => []);
    const visibleRoots = roots.filter(r => r.visible && r.path);
    if (visibleRoots.length === 0) {
      // ソースフォルダなし → デフォルトvaultに対応する管理レコードへ同期
      const role = await syncFolderProfile();
      if (role) _myTeamRole = role;
      await syncWorkspaceProfiles();
      return;
    }
    for (const root of visibleRoots) {
      const role = await syncFolderProfile(root.path);
      if (role) _myTeamRoles[root.path] = role;
    }
    // デフォルトロール = 最初の可視ソースフォルダのロール
    const firstRole = _myTeamRoles[visibleRoots[0].path];
    if (firstRole) _myTeamRole = firstRole;
    await syncWorkspaceProfiles();
  } catch {}
}

let _startupSplashHidden = false;
function _notifyStartupReady() {
  if (typeof apiPost !== 'function') return;
  void apiPost('/startup-ready', {}, { silentError: true }).catch(() => {});
}

function _hideStartupSplash() {
  if (_startupSplashHidden) return;
  _startupSplashHidden = true;
  _notifyStartupReady();
  window._meldexStartupReady = true;
  const splash = document.getElementById('gb-splash');
  if (splash) {
    splash.style.pointerEvents = 'none';
    splash.style.transition = 'opacity 0.3s';
    splash.style.opacity = '0';
    setTimeout(() => splash.remove(), 300);
  }
  window.dispatchEvent(new CustomEvent('meldex-startup-ready'));
}

function _withStartupTimeout(label, promise, timeoutMs, fallbackValue) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  if (!timeout) return Promise.resolve(promise);
  const startedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn(`[Meldex] startup timeout: ${label} (${timeout}ms)`);
      if (typeof _logPerfEvent === 'function') {
        _logPerfEvent('startup.timeout.' + label, startedAt, { timeoutMs: timeout });
      }
      if (typeof _sendLog === 'function') {
        _sendLog('warn', { message: `[startup-timeout] ${label}`, timeoutMs: timeout });
      }
      resolve(fallbackValue);
    }, timeout);
    Promise.resolve(promise).then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof _logPerfEvent === 'function') {
        _logPerfEvent('startup.ready.' + label, startedAt, { timeoutMs: timeout });
      }
      resolve(value);
    }).catch((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof _logPerfEvent === 'function') {
        _logPerfEvent('startup.error.' + label, startedAt, {
          timeoutMs: timeout,
          error: error?.message || String(error),
        });
      }
      reject(error);
    });
  });
}

function _runStartupBackground(label, promise, onReady) {
  Promise.resolve(promise)
    .then((value) => {
      if (typeof onReady === 'function') onReady(value);
      return value;
    })
    .catch((error) => {
      console.warn(`[Meldex] startup background task failed: ${label}`, error);
      if (typeof _sendLog === 'function') {
        _sendLog('warn', {
          message: `[startup-bg-failed] ${label}: ${error?.message || error}`,
          stack: error?.stack || '',
        });
      }
      return null;
    });
}

function _refreshOutlinerAfterStartupReady() {
  try {
    const outlinerOptions = {
      coalesce: true,
      skipIfRecentlyLoaded: true,
      preserveUnchangedRoots: true,
      reason: 'startup-ready',
    };
    if (typeof refreshOutliner === 'function') return refreshOutliner(outlinerOptions);
    const refreshJobs = [];
    if (typeof loadOutliner === 'function') refreshJobs.push(Promise.resolve().then(() => loadOutliner(outlinerOptions)));
    if (typeof renderFavorites === 'function') refreshJobs.push(Promise.resolve().then(() => renderFavorites()));
    if (typeof renderHomeFolderTree === 'function') refreshJobs.push(Promise.resolve().then(() => renderHomeFolderTree()));
    return Promise.allSettled(refreshJobs);
  } catch (error) {
    console.warn('[Meldex] startup outliner refresh failed:', error);
    return Promise.resolve(null);
  }
}

function _highlightLastOutlinerNodeAfterStartup() {
  setTimeout(() => {
    // プレビューがオフなら、最後に開いた画像と利用者が今選んだ行は別になる。
    // 遅れて終わる起動時の復元で選択中の行から強調を奪わない。
    if (document.querySelector('.tree-node-row.selected.active')) return;
    const last = _readLastViewFromStorage();
    if (!last) return;
    const p = last.path || last.dbPath || last.entityPath || '';
    if (p) highlightOutlinerNode(p);
  }, 500);
}

function _readLastViewFromStorage() {
  try {
    return JSON.parse(localStorage.getItem('lastView') || 'null');
  } catch {
    localStorage.removeItem('lastView');
    return null;
  }
}

async function _openCloudStartupHome(homeRes, isUrlOpen, onboardingShown) {
  // Explicit links keep their target; Desktop keeps its saved workspace.
  if (_isDesktopStartupLaunch() || isUrlOpen || onboardingShown || !homeRes?.exists || !homeRes.path) return false;
  // ホームから始めるのは Cloud（この端末内・Dropbox の保存先）だけ。本体のサーバーを普通のブラウザで
  // 開いた時は、デスクトップ版と同じく前回のタブを復元する（ここでホームを開くと、復元中のシートのタブが
  // 「ホームフォルダ」に置き換わり、タブ名と本文が食い違ったまま表が描かれなかった。2026-11-22 探索）。
  const runtime = typeof window !== 'undefined' ? window.MeldexRuntimeAdapter : null;
  if (!runtime?.isBrowserDataMode?.()) return false;
  const label = typeof HOME_FOLDER_DISPLAY_LABEL !== 'undefined' ? HOME_FOLDER_DISPLAY_LABEL : 'ホームフォルダ';
  _runStartupBackground('home-folder-view', openFolder(label, homeRes.path, {
    fromExplorer: true,
    skipAutoAppLayout: true,
    skipSaveLastView: true,
  }));
  return true;
}

function _repairStartupDatabaseViewTabs() {
  try {
    if (!state.currentDbPath || typeof _renderDbViewTabsSafely !== 'function') return;
    const tabs = document.getElementById('db-view-tabs') || document.querySelector('.db-view-tabs');
    if (!tabs) return;
    if (tabs.querySelector('[data-e2e-id^="db-view-add-"]')) return;
    _renderDbViewTabsSafely(typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  } catch {}
}

function _scheduleStartupDatabaseViewTabsRepair() {
  [0, 80, 250].forEach(delay => setTimeout(_repairStartupDatabaseViewTabs, delay));
}

async function _restoreStartupBoardView(label, path, opts) {
  const openOpts = opts || {};
  const boardLabel = label || String(path || '').split(/[\\/]/).pop() || '';
  if (typeof GBPaneBridge !== 'undefined'
    && GBPaneBridge?.initialized
    && typeof GBLayout !== 'undefined'
    && typeof GBTabs !== 'undefined'
    && typeof navPush === 'function') {
    state.view = 'board';
    state.currentBoardPath = path;
    navPush({ type: 'board', label: boardLabel, path });
    if (typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
      GBPaneBridge.refreshPaneAfterTabSwitch(GBLayout.activePane, { force: true });
    }
    if (!openOpts.skipSaveLastView) saveLastView({ type: 'board', label: boardLabel, path });
    if (!openOpts.skipRecent && typeof addRecent === 'function') addRecent(boardLabel, path, 'board');
    if (!openOpts.skipHighlight && typeof highlightOutlinerNode === 'function') highlightOutlinerNode(path);
    if (!openOpts.skipAutoVersion && typeof startAutoVersion === 'function') startAutoVersion(path, 'file');
    return true;
  }
  const opened = typeof openBoard === 'function' ? await openBoard(boardLabel, path, openOpts) : false;
  return opened !== false;
}

// 特定フォルダ内のパスに対するロールを取得
function getMyRoleForPath(filePath) {
  if (!filePath) return _myTeamRole;
  const normFile = String(filePath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  let matchedRole = '';
  let matchedLength = -1;
  for (const [folder, role] of Object.entries(_myTeamRoles)) {
    const norm = String(folder || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!norm) continue;
    if ((normFile === norm || normFile.startsWith(norm + '/')) && norm.length > matchedLength) {
      matchedRole = role;
      matchedLength = norm.length;
    }
  }
  return matchedRole || _myTeamRole;
}

// doLogin / ログイン画面は廃止（チーム方式に移行）

// localStorage移行（旧CrossFolio → Meldex、一度だけ実行）
(function migrateLocalStorage() {
  if (localStorage.getItem('gb:migrated')) return;
  const migrations = {
    'crossfolio-auth-token': 'meldex-auth-token',
    'crossfolio-user': 'meldex-user',
    'crossfolio-recent': 'meldex-recent',
    'crossfolio-theme-vars': 'meldex-theme-vars',
    'crossfolio-favorites': 'meldex-favorites',
    'cf-cal-start-day': 'gb-cal-start-day',
  };
  for (const [oldKey, newKey] of Object.entries(migrations)) {
    const val = localStorage.getItem(oldKey);
    if (val !== null && localStorage.getItem(newKey) === null) {
      localStorage.setItem(newKey, val);
    }
  }
  // cf-cal-mode-*, cf-cal-date-* のプレフィックス移行
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('cf-cal-')) {
      const newKey = key.replace('cf-cal-', 'gb-cal-');
      if (localStorage.getItem(newKey) === null) {
        localStorage.setItem(newKey, localStorage.getItem(key));
      }
    }
  }
  localStorage.setItem('gb:migrated', '1');
  if (typeof _refreshOutlinerStorageViewsAfterMigration === 'function') {
    _refreshOutlinerStorageViewsAfterMigration();
  }
})();

// 起動時に正本「スタッフ管理シート」へ自分の行を fill-only 登録する
// （ユーザーアカウント一元管理 計画書 Phase 2、§5.6）。行が既に存在するなら
// 一切上書きしない（管理者がシートで編集した値は同期に負けない契約）。
// 正本シート自体が未設定の場合はここで無ダイアログ自動作成される
// （計画書§5.1「起動時同期」が自動作成のトリガーの一つ）。
async function _primeStaffRegistrySelfUpsert() {
  if (document.documentElement?.dataset?.standaloneApp === 'chat' || window._gbStandaloneApp === 'chat') return;
  if (!window.MeldexUserRegistry) return;
  const me = typeof getUsername === 'function' ? String(getUsername() || '').trim() : '';
  if (!me || me === 'anonymous') return;
  try {
    await window.MeldexUserRegistry.upsertStaff({ user: me, display: me }, { fillOnly: true, silentError: true });
  } catch (e) {
    // ソースフォルダ未設定・オフライン等では起動処理を止めない。
    console.warn('[staff-registry] 起動時のプロフィール登録を保留しました:', e);
  }
}

async function init() {
  const initStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
  const startupUrlParams = new URLSearchParams(window.location.search);
  const standaloneApp = String(startupUrlParams.get('standaloneApp') || '').trim().toLowerCase();
  const isChatStandalone = standaloneApp === 'chat';
  // A surface window uses the same authenticated local service, but must not
  // eagerly rebuild the shared folder tree, workspace roots, or history. The
  // selected tool opens lazily through standalone-entry-mode.js.
  const isStandaloneSurface = new Set([
    'chat', 'note', 'scenario', 'board', 'sheet', 'map', 'form', 'form-app',
    'calendar', 'schedule', 'folder', 'outliner', 'viewer',
  ]).has(standaloneApp);
  try {
    const initialFetchStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
    const rootRead = isStandaloneSurface ? Promise.resolve([]) : apiFetch('/outliner-roots');
    const [vault, roots, homeRes] = await Promise.all([
      _withStartupTimeout('vault', apiFetch('/vault'), 5000, { path: '', name: '' }),
      _withStartupTimeout('outliner-roots', rootRead.catch(() => []), 5000, []),
      isStandaloneSurface ? Promise.resolve({ exists: false }) : _withStartupTimeout('home-folder', apiFetch('/home-folder').catch(() => ({ exists: false })), 5000, { exists: false }),
    ]);
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('startup.initial-fetches', initialFetchStartedAt, {
        rootsCount: Array.isArray(roots) ? roots.length : 0,
        hasHome: !!homeRes?.exists,
      });
    }
    state.vaultPath = vault.path;
    window.MeldexRegisteredSourceRoots = Array.isArray(roots)
      ? roots.filter(root => root?.path).map(root => ({ ...root }))
      : [];
    try {
      if (homeRes?.path && typeof _homeFolderPath !== 'undefined') _homeFolderPath = homeRes.path;
    } catch (e) {}

    const hasRoots = roots.length > 0 && roots.some(r => r.visible);
    const hasHome = homeRes.exists;
    const onboardingShown = !!window.MeldexOnboarding?.handleStartupState?.({
      vaultPath: vault.path || '',
      hasRoots,
      hasHome,
      homePath: homeRes?.path || '',
    });
    if (!isStandaloneSurface && !vault.path && !hasRoots && !hasHome) {
      // ソースフォルダもルートもホームもない場合はウェルカム画面
      // ただしサイドバーは表示したまま（設定ボタンにアクセスできるように）
      showView('welcome');
    }

    // ホームフォルダの版間共有: 起動時の共有警告・引き継ぎ提案チェック。
    // オンボーディングウィザードが出る場合はダイアログの重なりを避けて後回しにする
    // （設定画面を開いた時に loadHomeFolderSharingStatusForSettings() 経由で再チェックされる）。
    if (!isStandaloneSurface && !onboardingShown && window.MeldexHomeFolderSharing?.loadHomeFolderSharingStatusForSettings) {
      _runStartupBackground(
        'home-folder-sharing-check',
        window.MeldexHomeFolderSharing.loadHomeFolderSharingStatusForSettings()
      );
    }

    document.getElementById('sb-work').textContent = vault.path ? ('ソースフォルダ: ' + vault.name) : '';
    document.getElementById('current-title').textContent = '';

    // file_id マイグレーションは初回のみだが、起動表示を止めないよう背景化する。
    const rawMigrationPromise = isStandaloneSurface ? Promise.resolve(null) : _migratePathsToFileIds();
    const migrationPromise = _withStartupTimeout('file-id-migration', rawMigrationPromise, 5000, null);

    // 廃止された非表示機能の localStorage を一度だけ除去
    if (!localStorage.getItem('_folder-hidden-removed')) {
      localStorage.removeItem('folder-files-hidden');
      localStorage.setItem('_folder-hidden-removed', '1');
    }

    // フォルダツリーとビュー復元を並行実行
    const outlinerStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
    const outlinerPromise = isStandaloneSurface ? Promise.resolve(null) : Promise.resolve(loadOutliner({ rootsRequest: rootRead, coalesce: true, preserveUnchangedRoots: true, reason: 'startup' })).finally(() => {
      if (typeof _logPerfEvent === 'function') _logPerfEvent('startup.loadOutliner.promise', outlinerStartedAt);
    });
    const linkDictPromise = isStandaloneSurface ? Promise.resolve(null) : loadLinkDict();

    // URLパラメータによる初期表示（新しいタブ/ウィンドウで開く用）
    let restored = isStandaloneSurface || onboardingShown;
    let openedCloudStartupHome = false;
    const restoredByPaneLayout = _paneLayoutRestoredFromStorage();
    const urlParams = startupUrlParams;
    const openType = urlParams.get('open');
    const openPath = urlParams.get('path');
    const openLabel = urlParams.get('label') || (openPath ? openPath.split('/').pop() : '');
    const isUrlOpen = !!(openType && openPath);
    if (isUrlOpen && _isCloudPhase1UnsupportedOpenType(openType)) {
      _showCloudPhase1UnsupportedOpen(openType);
      restored = true;
    } else if (isUrlOpen) {
      const _urlOpenOpts = { skipAutoAppLayout: true, skipSaveLastView: true };
      // URLパラメータ経由の場合、lastViewを上書きしないフラグを設定
      const previousSkipLastView = window._skipLastViewSave;
      window._skipLastViewSave = true;
      try {
        if (openType === 'page') { openPage(openLabel, openPath, _urlOpenOpts); restored = true; }
        else if (openType === 'board') { restored = await _restoreStartupBoardView(openLabel, openPath, _urlOpenOpts); }
        else if (openType === 'form-app') { restored = (await openFormApp(openPath, openLabel, _urlOpenOpts)) !== false; }
        else if (openType === 'map') { restored = (await openMapApp(openPath, openLabel, _urlOpenOpts)) !== false; }
        else if (openType === 'entity') { selectEntity(openPath, _urlOpenOpts); restored = true; }
        else if (openType === 'pivot' || openType === 'database') { await selectDatabase(openPath, null, _urlOpenOpts); restored = true; }
        else if (openType === 'media' || openType === 'image' || openType === 'video' || openType === 'audio') {
          const mt = urlParams.get('mediaType') || (openType === 'media' ? 'image' : openType);
          openMedia(openLabel, openPath, mt, _urlOpenOpts);
          restored = true;
        }
        else if (openType === 'document') {
          if (typeof openViewer === 'function') {
            const viewerUrl = /\.pdf(?:[?#]|$)/i.test(openPath)
              ? '/viewer?pdf=' + encodeURIComponent(openPath)
              : '/viewer?file=' + encodeURIComponent(openPath);
            openViewer(viewerUrl, _urlOpenOpts);
            restored = true;
          }
        }
        else if (openType === 'html') { openHtmlFile(openLabel, openPath, _urlOpenOpts); restored = true; }
        else if (openType === 'csv') { if (typeof openCsvFile === 'function') { openCsvFile(openLabel, openPath, _urlOpenOpts); restored = true; } }
        else if (openType === 'folder') { openFolder(openLabel, openPath, _urlOpenOpts); restored = true; }
        else if (openType === 'calendar') { await openCalendarFile(openLabel, openPath, _urlOpenOpts); restored = true; }
        else if (openType === 'chat') {
          if (typeof openSavedChat === 'function') {
            await openSavedChat(openPath);
            restored = true;
          }
        }
        else if (openType === 'scriptnote' || openType === 'scenario') {
          if (typeof openScenarioInScriptNote === 'function') {
            openScenarioInScriptNote(openPath, openLabel, _urlOpenOpts);
            restored = true;
          }
        }
      } finally {
        window._skipLastViewSave = previousSkipLastView;
      }
    }

    // Cloud starts at Home even when an older document/layout is remembered.
    // Keep saved tabs and unsaved drafts available for explicit recovery.
    if (!restored) {
      openedCloudStartupHome = await _openCloudStartupHome(homeRes, isUrlOpen, onboardingShown);
      restored = openedCloudStartupHome;
    }

    // v5.0 ペイン配置が復元済みなら、旧 lastView 復元でアクティブペインを上書きしない。
    if (!restored && restoredByPaneLayout) restored = true;

    // 前回のビューを即座に復元（URLパラメータがなかった場合）
    if (!restored) {
      const restoreStartedAt = typeof _perfNowMs === 'function' ? _perfNowMs() : Date.now();
      try {
        let last = _readLastViewFromStorage();
        if (last && _isCloudPhase1UnsupportedOpenType(last.type)) {
          localStorage.removeItem('lastView');
          _showCloudPhase1UnsupportedOpen(last.type);
          last = null;
        }
        const _expOpts = { fromExplorer: true, skipAutoAppLayout: true };
        if (last) {
          if (last.type === 'pivot' && last.dbPath) { await selectDatabase(last.dbPath, null, _expOpts); restored = true; }
          else if (last.type === 'entity' && last.entityPath) { selectEntity(last.entityPath, _expOpts); restored = true; }
          else if (last.type === 'page' && last.path) { openPage(last.label || '', last.path, _expOpts); restored = true; }
          else if (last.type === 'board' && last.path) { restored = await _restoreStartupBoardView(last.label || '', last.path, _expOpts); }
          else if (last.type === 'form-app' && last.path) { restored = (await openFormApp(last.path, last.label || '', _expOpts)) !== false; }
          else if (last.type === 'map' && last.path) { restored = (await openMapApp(last.path, last.label || '', _expOpts)) !== false; }
          else if (last.type === 'media' && last.path) { openMedia(last.label || '', last.path, last.mediaType || 'image', _expOpts); restored = true; }
          else if (last.type === 'html' && last.path) { openHtmlFile(last.label || '', last.path, _expOpts); restored = true; }
          else if (last.type === 'csv' && last.path) { if (typeof openCsvFile === 'function') { openCsvFile(last.label || '', last.path, _expOpts); restored = true; } }
          else if (last.type === 'scriptnote' && last.path && typeof openScenarioInScriptNote === 'function') { openScenarioInScriptNote(last.path, last.label || '', _expOpts); restored = true; }
          else if (last.type === 'folder' && last.path) { openFolder(last.label || '', last.path, _expOpts); restored = true; }
          else if (last.type === 'calendar' && last.path) { await openCalendarFile(last.label || '', last.path, _expOpts); restored = true; }
        }
      } catch (e) {}
      if (typeof _logPerfEvent === 'function') {
        _logPerfEvent('startup.restore-last-view', restoreStartedAt, { restored });
      }
    } // if (!restored) from URL params

    if (!restored && !_isDesktopStartupLaunch()) {
      const startupFolder = _startupFolderCandidate(roots, homeRes, vault);
      if (startupFolder?.path) {
        const _startupOpts = { fromExplorer: true, skipAutoAppLayout: true };
        await openFolder(startupFolder.label || _pathTailLabel(startupFolder.path, 'フォルダ'), startupFolder.path, _startupOpts);
        restored = true;
      }
    }

    // v5.0 ペインシステムがタブを復元している場合は welcome にフォールバックしない。
    // lastView ベースの復元が hit しなくても、ペイン配置が残っていれば画面は埋まっている。
    if (!restored) {
      const _paneHasTabs = _paneLayoutHasAnyTabs();
      if (!_paneHasTabs) showView('welcome');
    }

    // 起動後の重い補助処理は背景で継続し、表示を先に返す。
    if (!isStandaloneSurface) _scheduleStartupDatabaseViewTabsRepair();
    _hideStartupSplash();
    if (!isStandaloneSurface) {
      _runStartupBackground('team-profile-sync', _syncMyTeamProfile(roots));
      _runStartupBackground('staff-registry-self-upsert', _primeStaffRegistrySelfUpsert());
    }
    if (isChatStandalone) {
      if (typeof openRightPanelTab === 'function') openRightPanelTab('chat');
      if (typeof switchChatMode === 'function') switchChatMode('llm', { skipModePersist: true });
    }
    if (typeof _logPerfEvent === 'function') {
      _logPerfEvent('startup.visible', initStartedAt, { restored });
    }
    // 復元中に新しい旧形式キーが届くため二度目の確認は必要。設定の移行・ID変更が
    // あったシートだけ再読込する。待機中に別のシートへ移った場合も現在のIDで判定する。
    _runStartupBackground('file-id-migration-finalize', isStandaloneSurface ? Promise.resolve([]) : Promise.all([
      rawMigrationPromise, rawMigrationPromise.then(() => _migratePathsToFileIds()),
    ]), changes => {
      const path = state.currentDbPath;
      if (!path || typeof _refreshDbViewConfigAfterHistory !== 'function') return;
      if (changes.some(ids => ids?.has(_pathToFileId(path)))) _refreshDbViewConfigAfterHistory(path);
    });
    _runStartupBackground('post-init-ready', Promise.allSettled([migrationPromise, outlinerPromise, linkDictPromise]), () => {
      if (isChatStandalone) {
        // 起動の仕上げの知らせは状態の知らせ。その間に始まった処理の進行中の表示を終わらせない。
        showStatus('チャット準備完了', false, { keepProgress: true });
        return;
      }
      if (isStandaloneSurface) {
        showStatus('準備完了', false, { keepProgress: true });
        return;
      }
      initGlobalFilterBar();
      _runStartupBackground('outliner-startup-refresh', _refreshOutlinerAfterStartupReady(), () => {
        if (openedCloudStartupHome) highlightOutlinerNode(homeRes.path);
        else _highlightLastOutlinerNodeAfterStartup();
        showStatus('準備完了', false, { keepProgress: true });
      });
    });
  } catch (e) {
    showStatus('ソースフォルダ情報の取得に失敗しました', true);
  }
  _hideStartupSplash();
}
/* ==============================
   表示切替
   ============================== */
function showView(viewName, ctx) {
  if (!ctx?.embedded && typeof _captureDbNavigationBeforeLeave === 'function') _captureDbNavigationBeforeLeave(ctx?.paneId);
  const resolvedViewName = ['calendar', 'tasks', 'shifts', 'gantt'].includes(viewName) ? 'timeline' : viewName;
  const isDbViewName = (name) => ['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form', 'calendar', 'tasks', 'shifts'].includes(name);
  // スプリットペイン内のビュー切替（ctxにcontainerElがある場合）
  if (ctx && ctx.containerEl) {
    const isDbView = isDbViewName(viewName);
    const c = ctx.containerEl;
    const hasPaneViewSurfaces = !!c.querySelector('#pivot-view, #tree-view, #gallery-view, #kanban-view, #timeline-view, #chart-view, #graph-view, #form-view, .pivot-view, .tree-view, .gallery-view, .kanban-view, .timeline-view, .chart-view, .graph-view, .form-view:not(.gb-form-app-surface)');
    if (hasPaneViewSurfaces) {
      const _sv = (sel, show) => { const el = c.querySelector(sel); if (el) el.style.display = show; };
      _sv('#db-view-container, .db-view-container', isDbView ? 'flex' : 'none');
      _sv('#pivot-view, .pivot-view', resolvedViewName === 'pivot' ? '' : 'none');
      _sv('#tree-view, .tree-view', resolvedViewName === 'tree' ? 'flex' : 'none');
      _sv('#gallery-view, .gallery-view', ['gallery', 'blog'].includes(resolvedViewName) ? 'flex' : 'none');
      _sv('#kanban-view, .kanban-view', resolvedViewName === 'kanban' ? 'flex' : 'none');
      _sv('#timeline-view, .timeline-view', resolvedViewName === 'timeline' ? '' : 'none');
      _sv('#chart-view, .chart-view', resolvedViewName === 'chart' ? 'flex' : 'none');
      _sv('#graph-view, .graph-view', resolvedViewName === 'graph' ? 'flex' : 'none');
      _sv('#form-view, .form-view:not(.gb-form-app-surface)', resolvedViewName === 'form' ? 'flex' : 'none');
      ctx.viewMode = viewName;
      if (typeof _dbTreeSetOptionTabVisible === 'function') {
        _dbTreeSetOptionTabVisible(resolvedViewName === 'tree', ctx);
      }
      return;
    }
  }
  // ビュー切替前にボードの未保存を即時保存
  if (state.view === 'board' && viewName !== 'board' && typeof bd !== 'undefined' && bd.dirty && bd.path) {
    if (typeof bdSave === 'function') bdSave();
  }
  // ボードから離れたらノートタブを非表示
  if (state.view === 'board' && viewName !== 'board' && typeof hideBoardNoteTab === 'function') {
    hideBoardNoteTab();
  }
  if (state.view === 'board' && viewName !== 'board' && typeof clearBoardDetailTabs === 'function') {
    clearBoardDetailTabs();
  }
  // viewName: 'welcome' | 'pivot' | 'gallery' | 'kanban' | 'entity' | 'page' | 'board'
  const isDbView = isDbViewName(viewName);
  const _setDisplay = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.style.display = value;
  };
  _setDisplay('login-view', 'none');
  _setDisplay('welcome-view', resolvedViewName === 'welcome' ? 'flex' : 'none');
  _setDisplay('db-view-container', isDbView ? 'flex' : 'none');
  _setDisplay('pivot-view', resolvedViewName === 'pivot' ? '' : 'none');
  _setDisplay('tree-view', resolvedViewName === 'tree' ? 'flex' : 'none');
  _setDisplay('gallery-view', ['gallery', 'blog'].includes(resolvedViewName) ? 'flex' : 'none');
  _setDisplay('kanban-view', resolvedViewName === 'kanban' ? 'flex' : 'none');
  _setDisplay('timeline-view', resolvedViewName === 'timeline' ? '' : 'none');
  _setDisplay('chart-view', resolvedViewName === 'chart' ? 'flex' : 'none');
  _setDisplay('graph-view', resolvedViewName === 'graph' ? 'flex' : 'none');
  _setDisplay('form-view', resolvedViewName === 'form' ? 'flex' : 'none');
  _setDisplay('compare-view', resolvedViewName === 'compare' ? 'flex' : 'none');
  _setDisplay('entity-view', resolvedViewName === 'entity' ? 'flex' : 'none');
  _setDisplay('page-view', resolvedViewName === 'page' ? 'flex' : 'none');
  _setDisplay('media-view', resolvedViewName === 'media' ? 'flex' : 'none');
  _setDisplay('html-view', resolvedViewName === 'html' ? 'flex' : 'none');
  _setDisplay('csv-view', resolvedViewName === 'csv' ? 'flex' : 'none');
  _setDisplay('folder-view', resolvedViewName === 'folder' ? 'flex' : 'none');
  if (typeof _dbTreeSetOptionTabVisible === 'function') {
    _dbTreeSetOptionTabVisible(resolvedViewName === 'tree');
  }
  // app-toolbarの表示切替
  const appTb = document.getElementById('app-toolbar');
  _setDisplay('tb-db', isDbView ? 'contents' : 'none');
  // シートのツールバーを出しているかは目印の属性で見分ける。見た目の規則で「表示の書き方」（style属性）を
  // :has() の中から見ると、どの要素のstyleを変えても画面全体の見た目を計算し直し、列の多いシートでは
  // メニューを開くだけで1秒かかっていた（2026-11-27）。
  if (appTb) appTb.dataset.sheetToolbar = isDbView ? '1' : '0';
  // ページビュー: app-toolbarにリッチテキストツールバー表示
  const showRtInAppbar = (resolvedViewName === 'page');
  _setDisplay('rt-toolbar', showRtInAppbar ? '' : 'none');
  const hasAppTb = isDbView || showRtInAppbar;
  if (appTb) {
    appTb.classList.toggle('visible', hasAppTb);
    appTb.dataset.activeToolbar = isDbView ? 'sheet' : (showRtInAppbar ? 'rich-text' : '');
  }
  // エントリビュー: エントリ内ツールバー
  const entityRt = document.getElementById('entity-rt-toolbar');
  if (entityRt) entityRt.style.display = (resolvedViewName === 'entity') ? 'flex' : 'none';
  // ステータスバーのショートカットヘルプ
  const sc = document.getElementById('sb-shortcuts');
  if (isDbView) {
    const csvSheetActive = typeof isCsvSheetModeActive === 'function' && isCsvSheetModeActive();
    if (csvSheetActive && typeof updateCsvShortcutStatusbar === 'function') updateCsvShortcutStatusbar(sc);
    else if (typeof updateDatabaseShortcutStatusbar === 'function') updateDatabaseShortcutStatusbar(sc);
    else sc.textContent = '';
  } else if (resolvedViewName === 'entity' || resolvedViewName === 'page') {
    if (typeof updateNoteShortcutStatusbar === 'function') updateNoteShortcutStatusbar(sc);
    else sc.textContent = 'Ctrl+Alt+1〜3 見出し | Ctrl+Shift+N 本文 | Alt+Shift+←→ 段落レベル';
  } else if (resolvedViewName === 'scriptnote') {
    if (typeof updateScriptnoteShortcutStatusbar === 'function') updateScriptnoteShortcutStatusbar(sc);
    else sc.textContent = 'Enter 行追加 | Ctrl+Enter 同タイプ行追加 | Shift+Del 行削除 | Tab タイプ選択 | Ctrl+↑↓ 行移動 | Ctrl+R ルビ | Ctrl+Z Undo | Ctrl+Y Redo';
  } else if (resolvedViewName === 'media') {
    if (typeof updateMediaViewerShortcutStatusbar === 'function') updateMediaViewerShortcutStatusbar(sc);
    else sc.textContent = '';
  } else {
    sc.textContent = '';
  }

  state.view = viewName;

  // メモ: ビュー切替時にターゲット更新＋再読み込み＋スクロール同期
  if (typeof ann !== 'undefined') {
    const newTarget = typeof getAnnotationTarget === 'function' ? getAnnotationTarget() : '';
    if (newTarget !== ann.targetPath) {
      ann.targetPath = newTarget;
      // 埋め込みサーフェス (board/html) の場合は iframe/bridge 側でロードされるため、
      // スタンドアロン側の loadAnnotations を呼ぶと同じアノテートが二重に描画される
      const embedded = typeof _usesEmbeddedAnnotationSurface === 'function'
        && _usesEmbeddedAnnotationSurface(viewName);
      if (embedded) {
        // 旧ビューからの残留（スタンドアロン overlay の描画＋付箋）をクリア
        const layer = document.getElementById('ann-layer');
        if (layer) layer.innerHTML = '';
        if (typeof _forEachStandaloneAnnotationNote === 'function') {
          _forEachStandaloneAnnotationNote(el => el.remove());
        }
      } else if (typeof loadAnnotations === 'function') {
        loadAnnotations();
      }
    }
    if (typeof _setupOverlayScroll === 'function') _setupOverlayScroll(viewName);
  }
}
// スクリーンショットメニュー
function showScreenshotMenu(e) {
  const btn = e?.target?.closest?.('button') || e?.target;
  const existing = document.querySelector('.ab-dropdown.ss-menu');
  if (existing) {
    existing.remove();
    btn?.setAttribute?.('aria-expanded', 'false');
    return;
