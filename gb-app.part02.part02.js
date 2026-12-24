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
  }
  const menu = document.createElement('div');
  menu.className = 'ab-dropdown ss-menu';
  menu.id = 'screenshot-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'スクリーンショット');
  if (btn?.setAttribute) {
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-controls', menu.id);
  }
  let closed = false;
  let pointerCloser = null;
  let keyCloser = null;
  const closeMenu = (restoreFocus = false) => {
    if (closed) return;
    closed = true;
    if (pointerCloser) document.removeEventListener('pointerdown', pointerCloser, true);
    if (keyCloser) document.removeEventListener('keydown', keyCloser, true);
    if (btn?.setAttribute) btn.setAttribute('aria-expanded', 'false');
    menu.remove();
    if (restoreFocus) btn?.focus?.();
  };
  function addItem(label, fn, mode) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ab-dropdown-item';
    item.setAttribute('role', 'menuitem');
    if (mode) item.dataset.screenshotMode = mode;
    item.textContent = label;
    item.addEventListener('click', () => { closeMenu(false); fn(); });
    menu.appendChild(item);
  }
  function addSep() {
    const s = document.createElement('div');
    s.className = 'ab-dropdown-sep';
    s.setAttribute('role', 'separator');
    menu.appendChild(s);
  }
  addItem('全画面キャプチャ', () => captureScreenshot('full'), 'full');
  addItem('範囲選択キャプチャ', () => captureScreenshot('region'), 'region');
  addItem('パネル単位で撮影', () => GBPanelScreenshot.start(), 'panel');
  addSep();
  addItem('全画面（GB非表示）', () => captureScreenshot('full-hide'), 'full-hide');
  addItem('範囲選択（GB非表示）', () => captureScreenshot('region-hide'), 'region-hide');
  addSep();
  addItem('トレイアプリから操作', () => showStatus('Ctrl+Shift+S (全画面) / Ctrl+Shift+R (範囲) / Ctrl+Shift+W (ウィンドウ)'));
  document.body.appendChild(menu);
  const placeMenu = () => {
    if (!btn?.getBoundingClientRect) return;
    const rect = btn.getBoundingClientRect();
    if (typeof positionPopup === 'function') {
      positionPopup(menu, rect, { prefer: 'right', gap: 4 });
      return;
    }
    const z = _getZoom();
    menu.style.left = (rect.right / z + 4) + 'px';
    menu.style.top = (rect.top / z) + 'px';
    requestAnimationFrame(() => {
      const mr = menu.getBoundingClientRect();
      if (mr.bottom > window.innerHeight) menu.style.top = ((window.innerHeight - mr.height - 4) / z) + 'px';
      if (mr.right > window.innerWidth) menu.style.left = ((rect.left - mr.width - 4) / z) + 'px';
    });
  };
  placeMenu();
  menu.addEventListener('keydown', (ev) => {
    const items = [...menu.querySelectorAll('.ab-dropdown-item')];
    const index = items.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      items[(index + delta + items.length) % items.length]?.focus();
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      items[0]?.focus();
    } else if (ev.key === 'End') {
      ev.preventDefault();
      items.at(-1)?.focus();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeMenu(true);
    }
  });
  pointerCloser = (ev) => {
    if (!menu.contains(ev.target) && !btn?.contains?.(ev.target)) closeMenu(false);
  };
  keyCloser = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeMenu(true);
    }
  };
  document.addEventListener('pointerdown', pointerCloser, true);
  document.addEventListener('keydown', keyCloser, true);
  requestAnimationFrame(() => menu.querySelector('.ab-dropdown-item')?.focus());
}

function _screenshotModeIsRegion(mode) {
  return String(mode || '').includes('region');
}

async function _setMeldexWindowVisibilityForScreenshot(action, hwnds) {
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) return null;
  try {
    const res = await fetch(API_BASE + '/app-window-visibility', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, hwnds: hwnds || [] }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function _hideMeldexWindowForScreenshot() {
  const state = await _setMeldexWindowVisibilityForScreenshot('hide');
  if (!state?.hidden) window.blur();
  await new Promise(r => setTimeout(r, 500));
  return state;
}

async function _restoreMeldexWindowForScreenshot(state) {
  if (state?.hidden) await _setMeldexWindowVisibilityForScreenshot('restore', state.hwnds || []);
  else window.focus();
}

function _cropScreenshotCanvas(canvas, region) {
  const cropped = document.createElement('canvas');
  cropped.width = Math.max(1, Math.round(region.width));
  cropped.height = Math.max(1, Math.round(region.height));
  cropped.getContext('2d').drawImage(
    canvas,
    Math.round(region.x),
    Math.round(region.y),
    cropped.width,
    cropped.height,
    0,
    0,
    cropped.width,
    cropped.height
  );
  return cropped;
}

function _selectScreenshotRegionFromCanvas(canvas) {
  return new Promise(resolve => {
    if (typeof window.GBUI?.createModal !== 'function') {
      resolve(null);
      return;
    }
    const restoreFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const stage = document.createElement('div');
    stage.className = 'screenshot-region-stage';
    stage.dataset.e2eId = 'screenshot-region-stage';
    stage.tabIndex = 0;
    stage.setAttribute('role', 'group');
    stage.setAttribute('aria-label', '保存する範囲');

    const preview = document.createElement('canvas');
    preview.className = 'screenshot-region-preview';
    preview.setAttribute('aria-hidden', 'true');
    preview.width = canvas.width;
    preview.height = canvas.height;
    preview.getContext('2d').drawImage(canvas, 0, 0);
    const maxW = Math.max(1, Math.floor(window.innerWidth * 0.94));
    const maxH = Math.max(1, Math.floor(window.innerHeight * 0.82));
    const scale = Math.min(maxW / canvas.width, maxH / canvas.height, 1);
    preview.style.width = Math.max(1, Math.round(canvas.width * scale)) + 'px';
    preview.style.height = Math.max(1, Math.round(canvas.height * scale)) + 'px';

    const selection = document.createElement('div');
    selection.className = 'screenshot-region-selection';
    selection.setAttribute('aria-hidden', 'true');
    selection.style.display = 'none';

    const actions = document.createElement('div');
    actions.className = 'screenshot-region-actions';
    actions.style.width = '100%';
    actions.style.minWidth = '0';
    actions.setAttribute('aria-label', '範囲選択の操作');

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'gb-btn gb-btn-sm';
    cancel.style.flex = '0.8 1 0';
    cancel.dataset.e2eId = 'screenshot-region-cancel';
    cancel.textContent = 'キャンセル';

    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'gb-btn gb-btn-sm gb-btn-primary';
    ok.style.flex = '1.5 1 0';
    ok.style.minWidth = '0';
    ok.dataset.e2eId = 'screenshot-region-save';
    ok.textContent = 'スクリーンショット撮影';

    stage.append(preview, selection);
    actions.append(cancel, ok);

    let start = null;
    let current = null;
    let activePointerId = null;
    let cleaned = false;
    let result = null;
    let modalApi = null;

    const cleanup = (value, reason = 'programmatic') => {
      if (cleaned) return;
      result = value;
      modalApi.close(reason);
    };
    const pointFromEvent = (ev) => {
      const rect = preview.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(rect.width, ev.clientX - rect.left)),
        y: Math.max(0, Math.min(rect.height, ev.clientY - rect.top)),
        rect,
      };
    };
    const visibleRect = () => {
      if (!start || !current) return null;
      const left = Math.min(start.x, current.x);
      const top = Math.min(start.y, current.y);
      const width = Math.abs(current.x - start.x);
      const height = Math.abs(current.y - start.y);
      return { left, top, width, height };
    };
    const updateSelection = () => {
      const rect = visibleRect();
      if (!rect || rect.width < 1 || rect.height < 1) {
        selection.style.display = 'none';
        return;
      }
      selection.style.display = 'block';
      selection.style.left = rect.left + 'px';
      selection.style.top = rect.top + 'px';
      selection.style.width = rect.width + 'px';
      selection.style.height = rect.height + 'px';
    };
    const canvasRegion = () => {
      const rect = visibleRect();
      if (!rect || rect.width < 4 || rect.height < 4) return null;
      const bounds = preview.getBoundingClientRect();
      const scaleX = canvas.width / bounds.width;
      const scaleY = canvas.height / bounds.height;
      const x = Math.max(0, Math.min(canvas.width - 1, rect.left * scaleX));
      const y = Math.max(0, Math.min(canvas.height - 1, rect.top * scaleY));
      return {
        x,
        y,
        width: Math.max(1, Math.min(canvas.width - x, rect.width * scaleX)),
        height: Math.max(1, Math.min(canvas.height - y, rect.height * scaleY)),
      };
    };
    function onKeyDown(ev) {
      if (ev.key === 'Enter') {
        const region = canvasRegion();
        if (region) cleanup(region, 'submit');
      }
    }
    stage.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      stage.focus?.();
      activePointerId = ev.pointerId;
      try { stage.setPointerCapture?.(ev.pointerId); } catch {}
      start = pointFromEvent(ev);
      current = start;
      updateSelection();
    });
    stage.addEventListener('pointermove', (ev) => {
      if (activePointerId == null || ev.pointerId !== activePointerId) return;
      current = pointFromEvent(ev);
      updateSelection();
    });
    stage.addEventListener('pointerup', (ev) => {
      if (activePointerId == null || ev.pointerId !== activePointerId) return;
      current = pointFromEvent(ev);
      try { stage.releasePointerCapture?.(ev.pointerId); } catch {}
      activePointerId = null;
      updateSelection();
    });
    stage.addEventListener('pointercancel', (ev) => {
      if (activePointerId != null && ev.pointerId === activePointerId) activePointerId = null;
    });
    cancel.addEventListener('click', () => cleanup(null, 'cancel'));
    ok.addEventListener('click', () => {
      const region = canvasRegion();
      if (!region) {
        showStatus('範囲を選択してください', true);
        return;
      }
      cleanup(region, 'submit');
    });
    document.addEventListener('keydown', onKeyDown);
    modalApi = window.GBUI.createModal({
      id: 'screenshot-region-selector',
      title: 'スクリーンショット撮影対象を選択',
      body: stage,
      footer: actions,
      variant: 'full-bleed',
      extraClass: 'screenshot-region-shell',
      geometryKey: 'screenshot-region-selector',
      minWidth: '0',
      initialFocus: stage,
      returnFocus: restoreFocusTo || undefined,
      closeLabel: '範囲選択を閉じる',
      closeOnEsc: true,
      closeOnOverlay: true,
      onClose: () => {
        if (cleaned) return;
        cleaned = true;
        document.removeEventListener('keydown', onKeyDown);
        resolve(result);
      },
    });
    const overlay = modalApi.overlay;
    overlay.classList.add('modal-overlay', 'screenshot-region-overlay');
    overlay.dataset.e2eId = 'screenshot-region-overlay';
    overlay.style.zIndex = '5000';
    overlay._screenshotRegionModalApi = modalApi;
    modalApi.modal.dataset.e2eId = 'screenshot-region-shell';
    modalApi.footer.classList.add('screenshot-region-actions');
    modalApi.open();
  });
}

async function captureScreenshot(mode) {
  let stream = null;
  let hideState = null;
  try {
    const hideFirst = mode.includes('hide');
    if (hideFirst) hideState = await _hideMeldexWindowForScreenshot();
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor' } });
    const video = document.createElement('video');
    const loaded = new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error('画面キャプチャ映像を読み込めませんでした'));
    });
    video.srcObject = stream;
    await video.play();
    await loaded;
    await new Promise(r => setTimeout(r, 200));
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    stream.getTracks().forEach(t => t.stop());
    stream = null;
    if (hideFirst) {
      await _restoreMeldexWindowForScreenshot(hideState);
      hideState = null;
    }
    let outputCanvas = canvas;
    if (_screenshotModeIsRegion(mode)) {
      const region = await _selectScreenshotRegionFromCanvas(canvas);
      if (!region) return;
      outputCanvas = _cropScreenshotCanvas(canvas, region);
    }
    const b64 = outputCanvas.toDataURL('image/png');
    const screenshotHome = ((typeof _homeFolderPath !== 'undefined' ? _homeFolderPath : '') || '').replace(/[\\/]$/, '');
    const defaultScreenshotFolder = screenshotHome ? screenshotHome + '/スクリーンショット' : 'スクリーンショット';
    const screenshotFolder = localStorage.getItem('meldex-screenshot-folder') || defaultScreenshotFolder;
    const currentTarget = (typeof getAnnotationTarget === 'function' ? getAnnotationTarget() : (typeof currentFilePath !== 'undefined' ? currentFilePath : '')) || '';
    const res = await apiPost('/annotation/screenshot', {
      data: b64,
      target_path: screenshotFolder,
      source_target: currentTarget,
      mode: mode,
      width: outputCanvas.width,
      height: outputCanvas.height,
    });
    if (res.path) {
      if (typeof loadRpAnnotationList === 'function') loadRpAnnotationList();
      showStatus('スクリーンショットを保存しました', false, { showSaveDialog: true });
    }
  } catch (e) {
    if (e.name !== 'NotAllowedError') showStatus('スクリーンショット失敗: ' + e.message, true);
  } finally {
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (hideState) await _restoreMeldexWindowForScreenshot(hideState);
  }
}

// モバイル: スワイプでサイドバー開閉
(function() {
  let touchStartX = 0, touchStartY = 0;
  document.addEventListener('touchstart', (e) => {
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (window.innerWidth > 768) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return; // 横スワイプのみ
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (dx > 0 && touchStartX < 40 && !sidebar.classList.contains('open')) {
      // 左端から右スワイプ → サイドバー開く
      sidebar.classList.add('open');
      if (backdrop) {
        backdrop.classList.add('open');
        backdrop.style.setProperty('display', 'block', 'important');
      }
    } else if (dx < 0 && sidebar.classList.contains('open')) {
      // 左スワイプ → サイドバー閉じる
      sidebar.classList.remove('open');
      if (backdrop) {
        backdrop.classList.remove('open');
        backdrop.style.setProperty('display', 'none', 'important');
      }
    }
  }, { passive: true });
})();

/* ==============================
   ステータスバー
   ============================== */
// メッセージ先頭行をタイトル、残りを本文として安全なDOMへ変換する。
// 単一行メッセージは従来通り本文だけ、複数行のみ先頭行を強調する。
function _buildCfDialogBodyNodes(message, idBase) {
  const text = String(message ?? '');
  if (!text) return [];
  const lines = text.split('\n');
  const entries = lines.length < 2
    ? [{ text, kind: 'body' }]
    : [
        { text: (lines.shift() || '').trim(), kind: 'title' },
        { text: lines.join('\n').trim(), kind: 'muted' },
      ];
  return entries.filter(entry => entry.text).map((entry, index) => {
    const node = document.createElement('div');
    node.className = 'gb-confirm-message';
    node.id = `${idBase}-message-${index}`;
    node.textContent = entry.text;
    if (entry.kind === 'title') node.style.fontWeight = '600';
    if (entry.kind === 'muted') node.style.color = 'var(--ui-fg-muted)';
    return node;
  });
}

// 短い問いかけ用の .gb-confirm 表示を保ちつつ、生成・閉鎖・フォーカス・
// モバイル変換を GBUI.createModal へ統一する。
// - OK ボタンは .gb-btn-primary 基準、message に「削除」が含まれる場合は .gb-btn-danger + ラベル「削除」に自動切替
// - options.danger で明示指定可、options.okLabel / options.cancelLabel で文言上書き可
function _cfIsDeleteMessage(text) {
  // 破壊的操作を示唆するキーワード。
  // 「元に戻す」(= undo) は破壊的でないため「デフォルト.*戻」のみ (リセット系) を拾う。
  // 「を空に」は「ゴミ箱を空にする/します/しますか」を両活用形でカバーする。
  return /削除|破棄|除去|消去|初期化|リセット|を空に|デフォルト.{0,8}戻/.test(String(text || ''));
}

let _cfDialogSeq = 0;
function _cfRestoreFocusTarget() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function _cfIsTopmostDialog(dialog) {
  const managed = window.GBDialogKeyboard?.topmostDialog?.();
  if (managed) return managed === dialog;
  const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')]
    .filter(node => node.isConnected && !node.hidden);
  return !dialogs.length || dialogs[dialogs.length - 1] === dialog;
}

function _configureCfModal(modalApi, kind, label, role, messageNodes, idBase) {
  modalApi.overlay.classList.add('modal-overlay');
  modalApi.overlay.dataset.e2eId = `${kind}-overlay`;
  modalApi.modal.classList.add('gb-confirm');
  modalApi.modal.dataset.e2eId = `${kind}-dialog`;
  modalApi.modal.dataset.dialogType = kind;
  modalApi.modal.id = `${idBase}-dialog`;
  modalApi.modal.setAttribute('role', role);
  modalApi.modal.setAttribute('aria-label', label);
  const closeButton = modalApi.header.querySelector('.gb-modal-close');
  if (closeButton) closeButton.dataset.e2eId = `${kind}-close`;
  if (messageNodes.length) {
    modalApi.modal.setAttribute('aria-describedby', messageNodes.map(node => node.id).join(' '));
  }
  modalApi.footer.classList.add('gb-confirm-actions');
  return modalApi;
}

function _completeCfModalPromise(modalApi, resolve, value) {
  const settle = () => {
    if (modalApi?.overlay?.isConnected) {
      setTimeout(settle, 40);
      return;
    }
    // GBUI.createModal のフォーカス復帰は、モバイル下端シートの閉じるアニメーション後に
    // 同じ40ms周期で実行される。onClose時点で先にPromiseを解決すると、直後に開いた
    // ダイアログから旧ダイアログの復帰処理がフォーカスを奪うため、次タスクまで待つ。
    setTimeout(() => resolve(value), 0);
  };
  settle();
}

// カスタムalertダイアログ（alert()の代替、画面中央モーダル）
function cfAlert(message, options) {
  const opts = options || {};
  const okLabel = opts.okLabel || 'OK';
  const showSupport = opts.support !== false && /HTTP\s+\d{3}|Error|エラー|失敗|例外/.test(String(message || ''));
  if (typeof window.GBUI?.createModal !== 'function') {
    if (typeof window.alert === 'function') window.alert(String(message || ''));
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const restoreFocusTo = _cfRestoreFocusTarget();
    const idBase = `gb-cf-alert-${++_cfDialogSeq}`;
    const messageNodes = _buildCfDialogBodyNodes(message, idBase);
    const supportButton = document.createElement('button');
    supportButton.type = 'button';
    supportButton.id = '_gb-support';
    supportButton.className = 'gb-btn gb-btn-sm';
    supportButton.textContent = 'サポートに送信';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.id = '_gb-ok';
    ok.className = 'gb-btn gb-btn-sm gb-btn-primary';
    ok.textContent = okLabel;
    let modalApi = null;
    const onDocumentKeydown = event => {
      if (event.key !== 'Enter' || !_cfIsTopmostDialog(modalApi?.modal)) return;
      const active = document.activeElement;
      const interactive = active?.closest?.('button, a[href], input, select, textarea, [contenteditable="true"], [role="button"]');
      if (interactive && modalApi.modal.contains(interactive)) return;
      event.preventDefault();
      modalApi.close('submit');
    };
    modalApi = _configureCfModal(window.GBUI.createModal({
      id: idBase,
      titleId: `${idBase}-title`,
      title: 'お知らせ',
      body: messageNodes,
      footer: showSupport ? [supportButton, ok] : [ok],
      variant: 'standard',
      extraClass: 'gb-confirm',
      geometryKey: 'cf-alert',
      initialFocus: () => ok,
      returnFocus: () => restoreFocusTo,
      closeLabel: 'お知らせを閉じる',
      closeOnEsc: true,
      closeOnOverlay: true,
      onClose: () => {
        document.removeEventListener('keydown', onDocumentKeydown);
        _completeCfModalPromise(modalApi, resolve);
      },
    }), 'cf-alert', 'お知らせ', 'alertdialog', messageNodes, idBase);
    ok.addEventListener('click', () => modalApi.close('submit'));
    supportButton.addEventListener('click', () => {
      window.MeldexDiagnostics?.showSupportDialog?.(new Error(String(message || '')), { kind: 'cfAlert' });
    });
    document.addEventListener('keydown', onDocumentKeydown);
    modalApi.open();
  });
}

// デスクトップ版／クラウド版の片方でしか使えない機能を、もう片方で実行しようとした時の
// 共通のお知らせ。ステータスバーではなく cfAlert で、機能名と使える版だけを1行で示す。
// availableOn: 'desktop'（既定）| 'cloud'
function showSurfaceUnavailable(featureName, availableOn) {
  const where = availableOn === 'cloud' ? 'クラウド版' : 'デスクトップ版';
  const feature = String(featureName ?? '').trim() || 'この機能';
  return cfAlert(`${feature}は${where}で利用できます`, { support: false });
}
window.showSurfaceUnavailable = showSurfaceUnavailable;

// カスタムconfirmダイアログ（confirm()の代替、画面中央モーダル）
// options: { danger?: boolean, okLabel?: string, cancelLabel?: string, extraNode?: Node }
// extraNode: メッセージ本文とボタン列の間に挿入する追加DOM要素（呼び出し元が
// textContent等で安全に組み立てたNodeを渡す想定。innerHTML文字列連結はしない。
// ファイル参照整合性計画 Phase 4: 削除確認ダイアログへの被参照警告表示に使う
// （app/gb-delete-impact-warning.js 参照）。
function cfConfirm(message, options) {
  if (typeof window.cfConfirm === 'function' && window.cfConfirm !== cfConfirm) {
    return window.cfConfirm(message, options);
  }
  const opts = options || {};
  const extraNode = opts.extraNode instanceof Node ? opts.extraNode : null;
  const autoDanger = _cfIsDeleteMessage(message);
  const isDanger = opts.danger !== undefined ? !!opts.danger : autoDanger;
  const defaultOk = isDanger ? (autoDanger && /削除/.test(String(message)) ? '削除' : '実行') : '決定';
  const okLabel = opts.okLabel || defaultOk;
  const cancelLabel = opts.cancelLabel || 'キャンセル';
  const okVariant = isDanger ? 'gb-btn-danger' : 'gb-btn-primary';
  if (typeof window.GBUI?.createModal !== 'function') {
    const nativeValue = typeof window.confirm === 'function' ? window.confirm(String(message || '')) : false;
    return Promise.resolve(nativeValue);
  }
  return new Promise(resolve => {
    const restoreFocusTo = _cfRestoreFocusTarget();
    const idBase = `gb-cf-confirm-${++_cfDialogSeq}`;
    const messageNodes = _buildCfDialogBodyNodes(message, idBase);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.id = '_gb-cancel';
    cancel.className = 'gb-btn gb-btn-sm';
    cancel.textContent = cancelLabel;
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.id = '_gb-ok';
    ok.className = `gb-btn gb-btn-sm ${okVariant}`;
    ok.textContent = okLabel;
    let result = false;
    let modalApi = null;
    let decisionTaken = false;
    const finish = (value, reason) => {
      if (decisionTaken) return;
      decisionTaken = true;
      result = value;
      if (value && typeof opts.onAccept === 'function') opts.onAccept();
      modalApi.close(reason);
    };
    const onDocumentKeydown = event => {
      // 通常モードは Enter = OK のショートカット。
      // danger モードは誤操作防止のため Enter のショートカットを無効化し、
      // フォーカスされたボタン (初期は cancel) の自然な Enter 起動に任せる。
      if (event.key === 'Enter' && !isDanger && _cfIsTopmostDialog(modalApi?.modal)) {
        const active = document.activeElement;
        const interactive = active?.closest?.('button, a[href], input, select, textarea, [contenteditable="true"], [role="button"]');
        if (interactive && modalApi.modal.contains(interactive)) return;
        event.preventDefault();
        finish(true, 'submit');
      }
    };
    modalApi = _configureCfModal(window.GBUI.createModal({
      id: idBase,
      titleId: `${idBase}-title`,
      title: '確認',
      body: extraNode ? [...messageNodes, extraNode] : messageNodes,
      footer: [cancel, ok],
      variant: 'standard',
      extraClass: 'gb-confirm',
      geometryKey: 'cf-confirm',
      initialFocus: () => isDanger ? cancel : ok,
      returnFocus: () => restoreFocusTo,
      closeLabel: '確認をキャンセル',
      closeOnEsc: true,
      closeOnOverlay: true,
      onClose: () => {
        document.removeEventListener('keydown', onDocumentKeydown);
        _completeCfModalPromise(modalApi, resolve, result);
      },
    }), 'cf-confirm', '確認', 'alertdialog', messageNodes, idBase);
    ok.addEventListener('click', () => finish(true, 'submit'));
    cancel.addEventListener('click', () => finish(false, 'cancel'));
    document.addEventListener('keydown', onDocumentKeydown);
    modalApi.open();
  });
}
