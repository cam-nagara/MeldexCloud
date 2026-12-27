/* gb-current-reload.js: アクティブなアプリ表示をディスク上の最新状態へ再読み込み */
(function () {
  'use strict';

  const DB_VIEW_TYPES = new Set([
    'database', 'db', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt',
    'calendar', 'tasks', 'shifts', 'chart', 'graph', 'form',
  ]);
  const manualReloads = new Map();
  const LEGACY_CONTAINER_IDS = {
    board: 'bd-canvas',
    folder: 'folder-view',
    page: 'page-view',
    entity: 'entity-view',
    media: 'media-view',
    csv: 'csv-view',
    html: 'html-view',
    database: 'db-view-container',
    db: 'db-view-container',
    pivot: 'db-view-container',
    gallery: 'db-view-container',
    kanban: 'db-view-container',
    timeline: 'db-view-container',
    gantt: 'db-view-container',
    calendar: 'db-view-container',
    tasks: 'db-view-container',
    shifts: 'db-view-container',
    chart: 'db-view-container',
    graph: 'db-view-container',
    form: 'db-view-container',
  };

  function _activePaneId() {
    return (typeof GBLayout !== 'undefined' && GBLayout.activePane) ? GBLayout.activePane : '';
  }

  function _tabFromPaneId(paneId) {
    if (!paneId || typeof GBTabs === 'undefined' || typeof GBTabs.getActiveTab !== 'function') return null;
    try { return GBTabs.getActiveTab(paneId); } catch { return null; }
  }

  function _paneIdFromEvent(event) {
    const paneEl = event?.target?.closest?.('.gb-pane[data-pane-id]');
    return paneEl?.dataset?.paneId || '';
  }

  function _tabFromEvent(event) {
    return _tabFromPaneId(_paneIdFromEvent(event)) || null;
  }

  function _currentTarget(event) {
    const eventPaneId = _paneIdFromEvent(event);
    const eventTab = _tabFromEvent(event);
    if (eventTab) return { tab: eventTab, paneId: eventPaneId };
    const paneId = _activePaneId();
    return { tab: _tabFromPaneId(paneId), paneId };
  }

  function _tabPath(tab) {
    const state = tab?.state || {};
    return tab?.path || state.boardPath || state.folderPath || state.pagePath || state.scenarioPath
      || state.csvPath || state.dbPath || state.mediaPath || state.calendarPath || '';
  }

  function _tabLabel(tab, path) {
    const raw = tab?.label || tab?.state?.label || '';
    if (raw) return raw;
    return String(path || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || '';
  }

  function _bridgeOpts(paneId) {
    return {
      paneId: paneId || '',
      bridgeLoad: true,
      skipGlobalUi: true,
      skipHistoryScope: true,
      skipNavPush: true,
      skipRecent: true,
      skipAutoVersion: true,
      skipSaveLastView: true,
      skipHighlight: true,
      forceRefresh: true,
    };
  }

  async function _withTargetPane(paneId, fn) {
    if (paneId && typeof GBLayout !== 'undefined' && typeof GBLayout.setActivePane === 'function' && GBLayout.activePane !== paneId) {
      GBLayout.setActivePane(paneId, { sync: true });
    }
    return fn();
  }

  async function _handled(call) {
    const result = await call();
    if (result?.ok === false && result.error) throw result.error;
    return result !== false;
  }

  async function _flushPendingEditorBeforeReload(type, path) {
    if (type === 'page' || type === 'entity') {
      if (typeof flushPendingEditorAutosave === 'function') {
        await Promise.resolve(flushPendingEditorAutosave()).catch(() => {});
      }
      return;
    }
    if (!DB_VIEW_TYPES.has(type)) return;
    // click/focusout で開始したセル保存を追跡マップへ登録させてから待つ。
    await Promise.resolve();
    if (typeof waitForPendingDbValueMutations === 'function') {
      await waitForPendingDbValueMutations(path);
    }
    if (typeof flushPendingDbPropertySettings === 'function') {
      await flushPendingDbPropertySettings(path);
    }
    if (typeof flushPendingDbViewConfigBackendSave === 'function') {
      await flushPendingDbViewConfigBackendSave(path);
    }
    // 列設定の確定処理が値・双方向リレーション保存を派生させる場合に備え、最後に再確認する。
    if (typeof waitForPendingDbValueMutations === 'function') {
      await waitForPendingDbValueMutations(path);
    }
  }

  function _clearLegacyDataset(type) {
    const id = LEGACY_CONTAINER_IDS[type] || '';
    const el = id ? document.getElementById(id) : null;
    if (!el?.dataset) return;
    delete el.dataset.gbLegacyPath;
    delete el.dataset.gbLegacyView;
  }

  async function _reloadComponent(tab) {
    if (!tab?.id || typeof getComponentInstance !== 'function') return false;
    const component = getComponentInstance(tab.id);
    if (!component || typeof component.reload !== 'function') return false;
    const result = await component.reload();
    return result !== false;
  }

  async function _reloadLegacyTab(tab, path, label, paneId) {
    const type = tab?.type || '';
    const opts = _bridgeOpts(paneId);
    _clearLegacyDataset(type);
    return _withTargetPane(paneId, async () => {
      if (type === 'folder' && typeof openFolder === 'function') return _handled(() => openFolder(label, path, opts));
      if (type === 'page' && typeof openPage === 'function') return _handled(() => openPage(label, path, opts));
      if (type === 'entity' && typeof selectEntity === 'function') return _handled(() => selectEntity(path, opts));
      if (type === 'media' && typeof openMedia === 'function') return _handled(() => openMedia(label, path, tab?.state?.mediaType || 'image', opts));
      if (type === 'csv' && typeof openCsvFile === 'function') return _handled(() => openCsvFile(label, path, opts));
      if (type === 'board' && typeof openBoard === 'function') return _handled(() => openBoard(label, path, opts));
      if (type === 'html' && tab?.state?.urlExternal && typeof openViewer === 'function') {
        openViewer(path, opts);
        return true;
      }
      if (type === 'html' && typeof openHtmlFile === 'function') return _handled(() => openHtmlFile(label, path, opts));
      if (type === 'html' && typeof openViewer === 'function') {
        openViewer('/viewer?file=' + encodeURIComponent(path), opts);
        return true;
      }
      if (DB_VIEW_TYPES.has(type) && typeof selectDatabase === 'function') return _handled(() => selectDatabase(path, typeof _currentPaneState === 'function' ? _currentPaneState() : null, opts));
      if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.refreshPaneAfterTabSwitch === 'function') {
        GBPaneBridge.refreshPaneAfterTabSwitch(paneId || _activePaneId(), { force: true });
        return true;
      }
      return false;
    });
  }

  async function _reloadCurrentOpenFile(event, current) {
    const tab = current.tab;
    if (!tab) {
      if (typeof showStatus === 'function') showStatus('再読み込みできるファイルがありません', true);
      return false;
    }
    const path = _tabPath(tab);
    const label = _tabLabel(tab, path);
    if (window.GBPathUtils?.isBrokenOrBackupArtifact?.(path)) {
      if (typeof showStatus === 'function') showStatus('バックアップまたは壊れた旧形式ファイルは再読み込みできません', true);
      return false;
    }
    try {
      await _flushPendingEditorBeforeReload(tab?.type || '', path);
      let importResult = null, importError = null;
      if (event && DB_VIEW_TYPES.has(tab.type) && window.MeldexSheetImportRefresh) {
        if (typeof showStatus === 'function') showStatus('差分を確認しています…');
        try { importResult = await window.MeldexSheetImportRefresh.refresh(path); }
        catch (error) { importError = error; }
      }
      // 取得中に別タブへ移った場合、完了した元シートへ画面を戻さない。
      if (current.paneId && _tabFromPaneId(current.paneId)?.id !== tab.id) {
        if (importError) throw importError;
        return true;
      }
      const handled = await _withTextEditorsHeld(current.paneId, tab.type || '', async () => {
        const handled = await _reloadComponent(tab) || (path ? await _reloadLegacyTab(tab, path, label, current.paneId) : false);
        return handled;
      });
      if (!handled) {
        if (typeof showStatus === 'function') showStatus('この表示は再読み込み対象ではありません', true);
        return false;
      }
      if (tab?.type === 'folder' && typeof _folderRefreshTags === 'function') {
        await _folderRefreshTags(
          typeof _folderItems !== 'undefined' ? _folderItems : [],
          { rerender: true, all: true },
        );
      }
      if (importError) throw importError;
      if (typeof showStatus === 'function') showStatus(importResult?.cancelled
        ? '外部取得を中止し、保存済みデータを再読み込みしました'
        : importResult ? '差分を確認し、シートを更新しました' : '再読み込みしました');
      return true;
    } catch (error) {
      if (typeof showStatus === 'function') showStatus('再読み込みに失敗: ' + (error?.message || error), true);
      return false;
    }
  }

  async function reloadCurrentOpenFile(event) {
    const editor = window.GBEditorHost?.get();
    if (editor?.reload) {
      // 画面からの操作（再読み込みボタン）ではない読み直しは、本文を入力中なら入力を終えるまで待つ
      // （メインのノート・サブパネルのノート）。保存待ちの入力だけは先に保存する。
      if (!event && _hostBeingEdited(editor)) {
        if (typeof editor.flush === 'function') { try { await editor.flush(); } catch {} }
        _deferHostReloadUntilIdle(editor);
        return true;
      }
      return _reloadHost(editor);
    }
    const current = _currentTarget(event);
    const currentType = current.tab?.type || '';
    if (!event && current.tab && TEXT_EDITOR_TYPES.has(currentType) && _paneHasOpenTextEditor(current.paneId)) {
      await _saveBeforeDeferredReload(current);
      _deferReloadUntilEditorCloses(current, _paneHasOpenTextEditor);
      return true;
    }
    if (!event || !DB_VIEW_TYPES.has(current.tab?.type)) return _reloadCurrentOpenFile(event, current);
    const key = _tabPath(current.tab);
    if (manualReloads.has(key)) return manualReloads.get(key);
    const button = event.target?.closest?.('button');
    const wasDisabled = button?.disabled;
    if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
    const promise = _reloadCurrentOpenFile(event, current).finally(() => {
      manualReloads.delete(key);
      if (button) { button.disabled = wasDisabled; button.removeAttribute('aria-busy'); }
    });
    manualReloads.set(key, promise);
    return promise;
  }

  function _normalizedMutationPaths(paths) {
    return [...new Set((Array.isArray(paths) ? paths : [paths])
      .map(path => String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean))];
  }

  function _tabAffectedByPaths(tab, paths) {
    if (!paths.length) return true;
    const tabPath = String(_tabPath(tab) || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!tabPath) return false;
    return paths.some(path => path === tabPath || path.startsWith(tabPath + '/') || tabPath.startsWith(path + '/'));
  }

  // シートのセルや名前を入力中のパネルは、入力を終えるまで読み直さない（2026-11-21 報告: AIが同じシートを
  // 書き換えた後の読み直しで、表が描き直されて入力中の文字が消えていた）。入力欄から焦点が外れたら読み直す。
  function _paneHasOpenSheetEditor(paneId) {
    const pane = document.querySelector(`.gb-pane[data-pane-id="${MeldexEscape.cssIdent(String(paneId || ''))}"]`);
    const active = document.activeElement;
    if (!pane || !active || !pane.contains(active)) return false;
    const editing = active.isContentEditable || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT';
    return !!(editing && active.closest('td, th, .entity-rename-input, .db-form-view, .gb-form-field'));
  }

  // ノートとトピックの本文も、入力中（本文の欄に焦点がある間）は読み直さない。読み直しは本文を描き直すので、
  // キャレットと変換中の文字が外れ、遅い保存先では読み取りを待つ間に打った文字が描き直しで消えていた（2026-12-25）。
  const TEXT_EDITOR_TYPES = new Set(['page', 'entity']);
  function _paneElement(paneId) {
    const id = String(paneId || '');
    return id ? Array.from(document.querySelectorAll('.gb-pane[data-pane-id]')).find(pane => pane.dataset.paneId === id) || null : null;
  }
  function _paneHasOpenTextEditor(paneId) {
    const pane = _paneElement(paneId);
    const active = document.activeElement;
    return !!(pane && active && pane.contains(active) && active.isContentEditable);
  }

  // 待つ前に、保存待ちの入力だけは保存しておく（外部の内容と食い違えば、保存の側が競合として知らせる）。
  async function _saveBeforeDeferredReload(target) {
    await _flushPendingEditorBeforeReload(target.tab?.type || '', _tabPath(target.tab));
    try { await window.GBEditorHost?.get?.()?.flush?.(); } catch {}
    const detail = _paneElement(target.paneId)?.querySelector('.meldex-entity-detail');
    const saved = await Promise.resolve(detail?._meldexEntityDetailController?.flush?.()).catch(() => false);
    if (saved === false && typeof showStatus === 'function') {
      showStatus('トピックの未保存の変更を保存できないため、再読み込みを見送りました', true);
    }
  }

  // 読み直している間は、本文の欄を一時的に入力できない状態にする。読み取りが遅い時、その間に打った文字が
  // 後から来た描き直しで消えるのを防ぐ（入力中なら読み直しそのものを待つので、ここへ来るのは入力していない時）。
  async function _withTextEditorsHeld(paneId, type, run) {
    if (!TEXT_EDITOR_TYPES.has(type)) return run();
    const pane = _paneElement(paneId);
    const held = pane ? Array.from(pane.querySelectorAll('[contenteditable="true"]')).filter(el => !el.inert) : [];
    held.forEach(el => { el.inert = true; });
    try { return await run(); } finally { held.forEach(el => { el.inert = false; }); }
  }

  function _hostBeingEdited(host) {
    const active = document.activeElement;
    return !!(host?.root && active && host.root.contains(active) && active.isContentEditable);
  }

  // 保存待ちの入力を先に保存してから読み直す。保存の前に読み直すと、画面は古い内容に戻るのに
  // 保存だけは後から成功し、続けて入力すると保存済みの文字が古い画面の内容で上書きされて消えていた。
  async function _reloadHost(host) {
    const held = host.root ? Array.from(host.root.querySelectorAll('[contenteditable="true"]')).filter(el => !el.inert) : [];
    held.forEach(el => { el.inert = true; });
    try {
      if (typeof host.flush === 'function') { try { await host.flush(); } catch {} }
      return await host.reload();
    } finally { held.forEach(el => { el.inert = false; }); }
  }

  const deferredHostReloads = new WeakSet();
  function _deferHostReloadUntilIdle(host) {
    const root = host.root;
    if (!root || deferredHostReloads.has(root)) return;
    deferredHostReloads.add(root);
    const path = host.path;
    const check = () => {
      setTimeout(() => {
        if (_hostBeingEdited(host)) return;
        root.removeEventListener('focusout', check, true);
        deferredHostReloads.delete(root);
        // 別のファイルへ切り替えた（切り替えている途中を含む）時は、読み直さない。切り替えた先は開く時に読むので、
        // ここで前のファイルを読み直すと、開こうとしているファイルの表示を前のファイルで上書きしてしまう。
        const paneTab = _tabFromPaneId(root.closest('.gb-pane[data-pane-id]')?.dataset?.paneId || '');
        const switched = host.path !== path || (paneTab?.type === 'page' && _tabPath(paneTab) !== path)
          || root.querySelector('[data-load-pending="1"]');
        if (root.isConnected && !switched) Promise.resolve(_reloadHost(host)).catch(() => {});
      }, 0);
    };
    root.addEventListener('focusout', check, true);
  }

  const deferredExternalReloads = new Map();
  function _deferReloadUntilEditorCloses(target, isBusy = _paneHasOpenSheetEditor) {
    const key = target.paneId + '|' + _tabPath(target.tab);
    if (deferredExternalReloads.has(key)) return;
    const pane = document.querySelector(`.gb-pane[data-pane-id="${MeldexEscape.cssIdent(String(target.paneId || ''))}"]`);
    if (!pane) return;
    let timer = null;
    const check = () => {
      setTimeout(() => {
        if (isBusy(target.paneId)) return;
        pane.removeEventListener('focusout', check, true);
        clearInterval(timer);
        if (!deferredExternalReloads.has(key)) return;
        deferredExternalReloads.delete(key);
        const current = _tabFromPaneId(target.paneId);
        if (!current || current.id !== target.tab.id) return;
        _reloadExternalTarget({ paneId: target.paneId, tab: current }).catch(() => {});
      }, 0);
    };
    deferredExternalReloads.set(key, check);
    pane.addEventListener('focusout', check, true);
    // 入力欄が描き直しで取り除かれた時は焦点の移動の知らせが来ないことがあるため、待っている間だけ見回る。
    timer = setInterval(check, 500);
  }

  async function _reloadExternalTarget(target) {
    const path = _tabPath(target.tab);
    const label = _tabLabel(target.tab, path);
    return _withTextEditorsHeld(target.paneId, target.tab.type || '', async () => {
      await _flushPendingEditorBeforeReload(target.tab.type || '', path);
      return await _reloadComponent(target.tab)
        || (path ? await _reloadLegacyTab(target.tab, path, label, target.paneId) : false);
    });
  }

  async function reloadOpenFilesAfterExternalMutation(paths) {
    const normalized = _normalizedMutationPaths(paths);
    // AIなど画面の外で変わったファイルを、ノートに埋め込んだ表示へも知らせる（その埋め込みだけ描き直す）。
    window.MeldexNoteFileEmbed?.refreshPaths?.([...normalized]);
    const paneIds = [...new Set(Array.from(document.querySelectorAll('.gb-pane[data-pane-id]'))
      .map(pane => pane.dataset.paneId).filter(Boolean))];
    const targets = paneIds.map(paneId => ({ paneId, tab: _tabFromPaneId(paneId) }))
      .filter(target => target.tab && _tabAffectedByPaths(target.tab, normalized));
    const originalPane = _activePaneId();
    let refreshed = 0;
    try {
      for (const target of targets) {
        if (DB_VIEW_TYPES.has(target.tab.type || '') && _paneHasOpenSheetEditor(target.paneId)) {
          _deferReloadUntilEditorCloses(target);
          continue;
        }
        if (TEXT_EDITOR_TYPES.has(target.tab.type || '') && _paneHasOpenTextEditor(target.paneId)) {
          await _saveBeforeDeferredReload(target);
          _deferReloadUntilEditorCloses(target, _paneHasOpenTextEditor);
          continue;
        }
        const handled = await _reloadExternalTarget(target);
        if (handled) refreshed += 1;
      }
    } finally {
      if (originalPane && typeof GBLayout !== 'undefined' && typeof GBLayout.setActivePane === 'function'
        && GBLayout.activePane !== originalPane) {
        GBLayout.setActivePane(originalPane, { sync: true });
      }
    }
    return refreshed;
  }

  // --- 他の端末・スマホ（Cloud版）からのシート更新の見張り（デスクトップ版のみ） ---------
  // スマホのクイックメモ等は、シートの保管ファイル（_meldex_sheet.cloud.json）へ直接届く。
  // 取り込みはシートを読む時にだけ走るので、開いたままのシートには出なかった（2026-11-26）。
  // 開いているシートの保管ファイルが取り込み後に変わったかを数秒おきに（画面に戻った時も）
  // 確かめ、変わったシートだけを外部の変更の読み直しへ回す。入力中のセルがあれば入力を
  // 終えるまで待ち、保存待ちの入力は先に保存する（reloadOpenFilesAfterExternalMutation）。
  const sheetCloudWatch = { timer: null, busy: false };

  function _sheetCloudWatchInterval() {
    const override = Number(window.__MELDEX_SHEET_CLOUD_WATCH_MS__);
    return override > 0 ? override : 10000;
  }

  function _sheetCloudWatchEnabled() {
    if (document.body?.dataset?.cloudMode === 'dropbox') return false;
    try { if (window.MeldexRuntimeAdapter?.isDropboxMode?.()) return false; } catch {}
    return typeof apiFetch === 'function';
  }

  function _openSheetPaths() {
    const paths = new Set();
    for (const pane of document.querySelectorAll('.gb-pane[data-pane-id]')) {
      const tab = _tabFromPaneId(pane.dataset.paneId);
      if (!tab || !DB_VIEW_TYPES.has(tab.type || '')) continue;
      const path = String(_tabPath(tab) || '').trim();
      if (path) paths.add(path);
    }
    return [...paths];
  }

  async function checkOpenSheetsForCloudChanges() {
    if (sheetCloudWatch.busy || document.visibilityState === 'hidden' || !_sheetCloudWatchEnabled()) return 0;
    const paths = _openSheetPaths();
    if (!paths.length) return 0;
    sheetCloudWatch.busy = true;
    try {
      const result = await apiFetch('/sheet-cloud-changes?paths=' + encodeURIComponent(JSON.stringify(paths)), { silentError: true });
      const changed = Array.isArray(result?.changed) ? result.changed.filter(path => paths.includes(path)) : [];
      return changed.length ? await reloadOpenFilesAfterExternalMutation(changed) : 0;
    } catch {
      return 0;
    } finally {
      sheetCloudWatch.busy = false;
    }
  }

  function restartSheetCloudWatch() {
    if (sheetCloudWatch.timer) clearInterval(sheetCloudWatch.timer);
    sheetCloudWatch.timer = setInterval(checkOpenSheetsForCloudChanges, _sheetCloudWatchInterval());
  }

  restartSheetCloudWatch();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkOpenSheetsForCloudChanges();
  });
  window.addEventListener('focus', () => { checkOpenSheetsForCloudChanges(); });

  window.MeldexSheetCloudWatch = { check: checkOpenSheetsForCloudChanges, restart: restartSheetCloudWatch };
  window.reloadCurrentOpenFile = reloadCurrentOpenFile;
  window.reloadOpenFilesAfterExternalMutation = reloadOpenFilesAfterExternalMutation;
})();
