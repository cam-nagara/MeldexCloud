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
  }
  const tabIndex = (Number.isInteger(pane.activeTabIndex) && pane.activeTabIndex >= 0 && pane.activeTabIndex < pane.tabs.length)
    ? pane.activeTabIndex
    : 0;
  const tab = pane.tabs[tabIndex];
  if (!tab) return _legacyNavState();
  if (!Array.isArray(tab.navHistory)) tab.navHistory = [];
  if (!Number.isInteger(tab.navIndex)) tab.navIndex = tab.navHistory.length ? tab.navHistory.length - 1 : -1;
  if (tab.navIndex >= tab.navHistory.length) tab.navIndex = tab.navHistory.length - 1;
  return {
    kind: 'tab',
    paneId: resolvedPaneId,
    tabId: tab.id,
    history: tab.navHistory,
    get index() { return tab.navIndex; },
    set index(v) { tab.navIndex = v; },
  };
}

function _refreshPaneNavUi(paneId) {
  if (typeof GBLayout !== 'undefined' && typeof GBLayout.updatePaneNavButtons === 'function') {
    if (paneId) GBLayout.updatePaneNavButtons(paneId);
    else {
      const allPanes = typeof GBLayout.getAllPanes === 'function' ? GBLayout.getAllPanes(GBLayout.root) : [];
      allPanes.forEach(pane => GBLayout.updatePaneNavButtons(pane.id));
    }
  }
}

function _persistPaneNavState(navState) {
  if (navState?.kind === 'tab' && typeof GBLayout !== 'undefined' && typeof GBLayout.saveLayout === 'function') {
    GBLayout.saveLayout();
  }
}

// ナビゲーション履歴記録 + パネルタブ自動更新の起点
// gb-app.js の wrap1 と gb-pane-bridge.js の wrap2 でラップされる
function navPush(entry, paneId) {
  if (navNavigating) return;
  if (!entry || !entry.type) return;
  const navState = _getNavState(paneId);
  const top = navState.history[navState.index];
  if (top && top.type === entry.type && top.path === entry.path) return;
  navState.history.splice(navState.index + 1);
  navState.history.push(entry);
  if (navState.history.length > 50) {
    navState.history.shift();
  }
  navState.index = navState.history.length - 1;
  _refreshPaneNavUi(navState.paneId);
  _persistPaneNavState(navState);
}

function _forcedNavPush(entry, paneId) {
  if (!entry || !entry.type) return;
  const navState = _getNavState(paneId);
  navState.history.splice(navState.index + 1);
  navState.history.push(entry);
  if (navState.history.length > 50) navState.history.shift();
  navState.index = navState.history.length - 1;
  _refreshPaneNavUi(navState.paneId);
  _persistPaneNavState(navState);
}

function _getDbViewScrollContainer(ctx, viewMode) {
  const mode = ['calendar', 'tasks', 'shifts', 'gantt'].includes(viewMode) ? 'timeline' : (viewMode || 'pivot');
  const names = {
    pivot: 'pivot-view',
    tree: 'tree-view',
    gallery: 'gallery-view',
    blog: 'gallery-view',
    kanban: 'kanban-view',
    timeline: 'timeline-view',
    chart: 'chart-view',
    graph: 'graph-view',
    form: 'form-view',
  };
  const name = names[mode] || 'pivot-view';
  // メイン画面のビューコンテナは ID（#pivot-view 等。Meldex.html はクラスを持たない）、
  // 制作管理の埋め込みシートはクラス（.pivot-view 等 + 接尾辞付きID）で識別される。
  // クラスだけで探すと本体側が一度もヒットしない（スクロール保存が常に0・復元が素通り）。
  // ctx.containerEl 内を ID→クラスの順で探し、document 全体へのフォールバックでも
  // 埋め込み側の同クラス要素を誤って掴まないよう ID を優先する。
  const scoped = typeof _paneEl === 'function'
    ? (_paneEl(ctx, '#' + name) || _paneEl(ctx, '.' + name))
    : null;
  const view = scoped || document.getElementById(name) || document.querySelector('.' + name);
  const inner = { gallery: '.gallery-grid', blog: '.db-blog-feed', kanban: '.kanban-board' }[mode];
  return (inner && view?.querySelector?.(inner)) || view;
}

function _navPushWithViewState(ctx, entityName) {
  ctx = ctx || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const dbPath = ctx?.dbPath || state.currentDbPath;
  if (!dbPath) return;
  const cfg = getDbViewConfig(dbPath);
  const viewIdx = Number.isInteger(ctx?.currentViewIdx) ? ctx.currentViewIdx : cfg.currentViewIdx;
  const viewMode = ctx?.viewMode || getCurrentViewMode(dbPath, { ctx });
  const container = _getDbViewScrollContainer(ctx, viewMode);
  let savedView = null;
  try {
    const source = Array.isArray(cfg.savedViews) && Number.isInteger(viewIdx) ? cfg.savedViews[viewIdx] : null;
    savedView = source ? JSON.parse(JSON.stringify(source)) : null;
  } catch {}
  const snapshot = {
    type: 'pivot',
    path: dbPath,
    label: dbPath.split('/').pop() || dbPath,
    viewIdx,
    viewMode,
    viewSnapshot: savedView ? { viewIdx, savedView } : null,
    scrollState: {
      scrollLeft: container?.scrollLeft || 0,
      scrollTop: container?.scrollTop || 0,
      focusedEntity: entityName || null,
      nestedScrolls: ['.kanban-column-body', '.cal-week-grid', '.cal-day-grid'].flatMap(selector =>
        Array.from(container?.querySelectorAll?.(selector) || []).map((el, index) => ({ selector, index, scrollTop: el.scrollTop, scrollLeft: el.scrollLeft }))),
    },
  };
  const navState = _getNavState(ctx?.paneId);
  const current = navState.history[navState.index];
  if (current && current.path === dbPath && ['pivot', 'database', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form'].includes(current.type)) {
    navState.history[navState.index] = snapshot;
    _refreshPaneNavUi(navState.paneId);
    _persistPaneNavState(navState);
    return;
  }
  _forcedNavPush(snapshot, ctx?.paneId);
}

// Capture while the outgoing sheet is still visible, before its shared DOM moves.
function _captureDbNavigationBeforeLeave(paneId) {
  if (navNavigating) return;
  const nav = _getNavState(paneId);
  const entry = nav.history[nav.index];
  if (!entry?.path || entry.calendarFile || !['pivot', 'database', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form'].includes(entry.type)) return;
  const root = typeof GBLayout !== 'undefined' && nav.paneId
    ? GBLayout.paneMap?.[nav.paneId]?.contentEl : document;
  if (!root) return;
  const live = typeof getPaneContext === 'function' ? getPaneContext(nav.paneId) : null;
  // Focus can expose a stale shared root; the pane's current view owns its scroll.
  const modes = ['pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'chart', 'graph', 'form'];
  const liveMode = ['calendar', 'tasks', 'shifts', 'gantt'].includes(live?.viewMode) ? 'timeline' : live?.viewMode;
  const orderedModes = live?.dbPath === entry.path && modes.includes(liveMode)
    ? [liveMode, ...modes.filter(mode => mode !== liveMode)] : modes;
  for (const mode of orderedModes) {
    const container = root.querySelector('#' + mode + '-view, .' + mode + '-view');
    if (!container?.getClientRects().length) continue;
    _navPushWithViewState({ ...(live?.dbPath === entry.path ? live : {}),
      paneId: nav.paneId, containerEl: root, dbPath: entry.path,
      viewMode: mode === 'timeline' && ['calendar', 'tasks', 'shifts', 'gantt'].includes(live?.viewMode) ? live.viewMode : mode,
    // 直前にエントリを開く操作が記録した「戻った時に強調する行」を、離脱時の取り直しで消さない。
    }, entry.scrollState?.focusedEntity || null);
    return;
  }
}

function navOpen(entry, opts) {
  if (!entry) return;
  const o = opts || undefined;
  if (entry.type === 'page') return openPage(entry.label, entry.path, o);
  if (entry.type === 'csv') return (typeof openCsvFile === 'function') ? openCsvFile(entry.label, entry.path, o) : openPage(entry.label, entry.path, o);
  if (entry.type === 'form-app') return openFormApp(entry.path, entry.label, o);
  if (entry.type === 'map') return openMapApp(entry.path, entry.label, o);
  if (entry.type === 'board') return openBoard(entry.label, entry.path, o);
  if (entry.type === 'entity') return selectEntity(entry.path, o);
  if (entry.type === 'pivot' || entry.type === 'database' || ['tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form'].includes(entry.type)) {
    if (entry.calendarFile && entry.type === 'timeline' && typeof openCalendarFile === 'function') return openCalendarFile(entry.label, entry.path, o);
    return selectDatabase(entry.path, null, {
      ...(o || {}),
      restoreViewIdx: entry.viewIdx,
      restoreViewSnapshot: entry.viewSnapshot,
      restoreScrollState: entry.scrollState,
      requestedViewMode: entry.viewMode || (!['database'].includes(entry.type) ? entry.type : ''),
    });
  }
  if (entry.type === 'scriptnote' && typeof openScenarioInScriptNote === 'function') return openScenarioInScriptNote(entry.path, entry.label, o);
  if (entry.type === 'media' || entry.type === 'image' || entry.type === 'video' || entry.type === 'audio') {
    return openMedia(
      entry.label,
      entry.path,
      entry.mediaType || (entry.type === 'media' ? 'image' : entry.type),
      { ...(o || {}), viewerUrl: entry.viewerUrl || o?.viewerUrl },
    );
  }
  if (entry.type === 'html') {
    if (entry.urlExternal && typeof openViewer === 'function') return openViewer(entry.path);
    return openHtmlFile(entry.label, entry.path, o);
  }
  // 戻る・進むで同じフォルダへ戻る時は、描き終えた一覧をそのまま使う（読み直さない）
  if (entry.type === 'folder') return openFolder(entry.label, entry.path, { ...(o || {}), reuseRendered: true });
  if (entry.type === 'archive' && typeof openArchiveFolder === 'function') {
    return openArchiveFolder(entry.archivePath, entry.member || '', o);
  }
  if (entry.type === 'calendar') return openCalendarFile(entry.label, entry.path, o);
}
function _withNavFlag(result) {
  if (result && typeof result.then === 'function') {
    return result.finally(() => { navNavigating = false; });
  }
  navNavigating = false;
  return result;
}

// Phase 1: ブラウザ履歴 API（pushState/popstate/back/forward）の利用を廃止
// 戻る/進むは Alt+←/→ ショートカット、マウス戻る/進むボタン、
// 各パネルのタブバー上の履歴ボタンから呼ぶ
let state = {
  vaultPath: null,
  currentDbPath: null,   // 現在選択中のDBフォルダパス
  currentEntityPath: null, // 現在選択中のエントリパス
  currentPagePath: null, // 現在選択中のページパス
  currentBoardPath: null, // 現在選択中のボードパス
  pivotData: null,
  filter: 'disabled', // 'disabled' | 'all' | 'adopted' | 'nobotsu'
  view: 'pivot', // 'pivot' | 'entity' | 'page'
};

/* ==============================
   タブシステム
   ============================== */
const _tabs = []; // {id, label, type, path, icon}
let _activeTabId = null;
let _tabIdCounter = 0;

function _tabIcon(type) {
  if (typeof uiTypeIconName === 'function') {
    const shared = uiTypeIconName(type);
    if (shared) return shared;
  }
  const icons = {pivot:'db',tree:'listTree',gallery:'db',blog:'db',kanban:'db',timeline:'db',media:'galleryThumbnails',html:'globe'};
  return icons[type] || 'page';
}

function addTab(label, type, path) {
  // 同じパス+タイプのタブがあればそちらをアクティブに
  const existing = _tabs.find(t => t.path === path && t.type === type);
  if (existing) { activateTab(existing.id); return existing.id; }
  const id = 'tab-' + (++_tabIdCounter);
  _tabs.push({ id, label: label || '(無題)', type, path, icon: _tabIcon(type) });
  renderTabs();
  activateTab(id);
  return id;
}

function activateTab(tabId) {
  const tab = _tabs.find(t => t.id === tabId);
  if (!tab) return;
  _activeTabId = tabId;
  renderTabs();
  // タブの内容を表示
  navNavigating = true;
  _withNavFlag(navOpen({ type: tab.type, label: tab.label, path: tab.path }));
}

function closeTab(tabId) {
  const idx = _tabs.findIndex(t => t.id === tabId);
  if (idx < 0) return;
  _tabs.splice(idx, 1);
  if (_activeTabId === tabId) {
    // 隣のタブをアクティブに
    if (_tabs.length > 0) {
      const newIdx = Math.min(idx, _tabs.length - 1);
      activateTab(_tabs[newIdx].id);
    } else {
      _activeTabId = null;
      showView('welcome');
    }
  }
  renderTabs();
}

function renderTabs() {
  const bar = document.getElementById('tab-bar');
  if (!bar) return;
  bar.innerHTML = '';
  _tabs.forEach((tab, i) => {
    const el = document.createElement('div');
    el.className = 'tab-item' + (tab.id === _activeTabId ? ' active' : '');
    el.dataset.tabIdx = i;
    el.addEventListener('click', (e) => { if (!e.target.closest('.tab-close')) activateTab(tab.id); });
    el.onpointerdown = (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.id); } };
    const fallbackIcon = typeof lucide === 'function' ? lucide(tab.icon, 14) : '';
    const iconSvg = window.MeldexFileIcons?.tabIcon(tab, 14, fallbackIcon) ?? fallbackIcon;
    el.innerHTML = `${iconSvg}<span class="tab-label">${esc(tab.label)}</span><span class="tab-close" data-action="closeTab('${tab.id}')">${lucide('x', 12)}</span>`;

    // D&D: タブ順序入替+ウィンドウ分離
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-tab-idx', String(i));
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => { el.classList.remove('dragging'); _clearTabDragIndicators(); });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      _clearTabDragIndicators();
      const rect = el.getBoundingClientRect();
      if (e.clientX < rect.left + rect.width / 2) el.classList.add('drag-over-left');
      else el.classList.add('drag-over-right');
    });
    el.addEventListener('dragleave', () => { el.classList.remove('drag-over-left', 'drag-over-right'); });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      _clearTabDragIndicators();
      const fromIdx = parseInt(e.dataTransfer.getData('application/x-tab-idx'));
      if (isNaN(fromIdx) || fromIdx === i) return;
      const rect = el.getBoundingClientRect();
      const insertBefore = e.clientX < rect.left + rect.width / 2;
      const moved = _tabs.splice(fromIdx, 1)[0];
      let toIdx = insertBefore ? i : i + 1;
      if (fromIdx < i) toIdx--;
      _tabs.splice(toIdx, 0, moved);
      renderTabs();
    });

    bar.appendChild(el);
  });
}

function _clearTabDragIndicators() {
  document.querySelectorAll('.tab-item.drag-over-left,.tab-item.drag-over-right').forEach(el => {
    el.classList.remove('drag-over-left', 'drag-over-right');
  });
}

// Meldex内部タブとして開く
function _normalizeOpenTypeForNav(type) {
  if (type === 'database') return 'pivot';
  if (type === 'scenario') return 'scriptnote';
  return type || 'page';
}

function _openInNewTab(label, path, type) {
