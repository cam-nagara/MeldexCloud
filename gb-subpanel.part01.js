/* ==============================
   gb-subpanel.js: 右サイドバー常設「サブパネル」

   計画書: app/docs/subpanel-floatpanel-dialog-keyboard-plan_2026-07-31.md
     「確定仕様 > サブパネル」「実装構成 > 右レールとタブ」節

   右レールの固定タブ(`subpanel`)本体。パネル自体は常設だが、表示対象は
   一時状態（レイアウト保存・作品ファイルへは保存しない）。一度に1件表示し、
   別の対象を開くと置換する。同一セッション中の戻る/進む履歴を持つ。

   外枠(見出し・戻る/進む・「メインパネルで開く」・本文)は `createRootElement()`
   が生成する持続DOM（#gb-subpanel-root）で、gb-pane-bridge.part01.part01.js の
   `_createLegacyStorage()` から他の固定右レール項目(preview/detail等)と
   同じ仕組みで初回生成・退避・移動される。内容は右サイドバーの共通表示面へ
   「共通副画面ホスト」契約（`GBPaneBridge.mountVirtualPane(pane, contentEl,
   { surface: 'subpanel' })`）を使う仮想ペインマウントで行う。
   ============================== */

const GBSubPanel = (() => {
  const ROOT_ID = 'gb-subpanel-root';
  const CONTENT_ID = 'gb-subpanel-content';
  const INNER_PANE_ID = 'gb-subpanel-inner-pane';
  const EMPTY_MESSAGE = 'リンクのメニューから「サブパネルで開く」を選ぶと、ここに表示されます。';
  const DB_VIEW_TYPES = new Set(['database', 'db', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']);
  const MAX_HISTORY = 50;

  let _root = null;
  let _titleIconEl = null;
  let _titleTextEl = null;
  let _backBtn = null;
  let _forwardBtn = null;
  let _promoteBtn = null;
  let _closeContentBtn = null;
  let _parentLinkHost = null;
  let _contentEl = null;
  let _pane = null;
  let _current = null;
  let _navHistory = [];
  let _navIndex = -1;
  let _opSeq = 0;
  let _loadFailureObserver = null;
  let _sheetEmbed = null;
  let _sheetEmbedSeq = 0;
  let _toolbarSeq = 0;

  // メインパネルと同じツールバー（ノート・シート）をサブパネルにも置く。トピック内のエディタと同じく、
  // 本体のツールバーを複製し、ボタンの操作は操作対象のエディタ（GBEditorHost）へ向く。
  // 以前はサブパネルのノート・シートにはツールバーが無く、書式・並び替え・公開などができなかった。
  function _createEditorToolbar(templateId, label) {
    if (typeof window.GBEditorHost?.toolbar !== 'function') return null;
    let bar = null;
    try { bar = window.GBEditorHost.toolbar(templateId, 'subpanel-' + (++_toolbarSeq)); } catch { return null; }
    bar.classList.add('gb-subpanel-editor-toolbar');
    bar.dataset.testid = 'gb-subpanel-editor-toolbar';
    const title = bar.querySelector('[data-editor-local-id="toolbar-category"],[data-editor-local-id="page-title"]');
    if (title) title.textContent = label || '';
    return bar;
  }

  function _sheetToolbarCtx() {
    return _sheetEmbed?.ctx || (_pane?.id && typeof getPaneContext === 'function' ? getPaneContext(_pane.id) : null);
  }

  function _prependSheetToolbar(entry) {
    const bar = _createEditorToolbar('tb-db', entry.label || _basename(entry.path));
    if (!bar) return;
    Object.defineProperty(bar, '_dbPaneContext', { configurable: true, get: _sheetToolbarCtx });
    _contentEl.insertBefore(bar, _contentEl.firstChild);
  }
  let _sheetTheftObserver = null;
  let _editorOwnership = null;

  function _basename(path) {
    return String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function _toolLabel(type) {
    if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.toolLabel === 'function') {
      return GBPaneBridge.toolLabel(type) || type || '';
    }
    return type || '';
  }

  function _tabIcon(type) {
    if (typeof GBTabs !== 'undefined' && typeof GBTabs.tabIcon === 'function') return GBTabs.tabIcon(type);
    return 'panelRightDashed';
  }

  function _isMobileDrawerEnabled() {
    const drawer = window.MeldexCloudMobileSideDrawer;
    return !!(drawer && typeof drawer.isEnabled === 'function' && drawer.isEnabled());
  }

  // スマートフォンでは固定右レールを増やさず、同じ仮想ペインDOMを既存の
  // 右サイドドロワーへ一時移動する。旧 openBoardLink() プレビューへは委譲しない。
  function _openMobileDrawer(entry) {
    const drawer = window.MeldexCloudMobileSideDrawer;
    if (!_isMobileDrawerEnabled() || !entry?.path || typeof drawer.openElement !== 'function') return false;
    const root = _ensureRootInDocument();
    if (!root?.parentNode) return false;
    return drawer.openElement('サブパネル', root, {
      kind: 'panel',
      beforeClose: _closeForMobileDrawer,
    }) === true;
  }

  function _mainPaneId() {
    if (typeof GBPaneDefaultLayout !== 'undefined' && typeof GBPaneDefaultLayout.resolveMainPaneId === 'function') {
      const paneId = GBPaneDefaultLayout.resolveMainPaneId({ contentOnly: true });
      if (paneId) return paneId;
    }
    return (typeof GBLayout !== 'undefined' ? GBLayout.activePane : '') || '';
  }

  // ---- 対象の正規化（既に解決済みならそのまま使い、未解決ならルーターへ委ねる） ----
  function _moveFormOpenRead(from, to) {
    const read = from?._formOpenRead;
    if (!read || from === to) return;
    delete from._formOpenRead;
    if (read.path === to?.path) Object.defineProperty(to, '_formOpenRead', { value: read, configurable: true });
  }

  async function _normalizeTarget(target, fromDrop = false) {
    let entry;
    if (target && typeof target === 'object' && target.type) {
      const targetState = target.state && typeof target.state === 'object' ? target.state : {};
      entry = {
        type: target.type,
        path: String(target.path || '').trim(),
        label: target.label || _basename(target.path) || _toolLabel(target.type),
        state: {
          ...targetState,
          ...(target.calendarFile != null ? { calendarFile: !!target.calendarFile } : {}),
          ...(target.mediaType ? { mediaType: target.mediaType } : {}),
          ...(target.viewerUrl ? { viewerUrl: target.viewerUrl } : {}),
          ...(target.urlExternal != null ? { urlExternal: !!target.urlExternal } : {}),
        },
        external: !!target.external,
      };
    } else if (typeof GBLinkRouter === 'undefined' || typeof GBLinkRouter.resolveAsync !== 'function') {
      const path = (target && typeof target === 'object') ? String(target.path || '').trim() : String(target || '').trim();
      entry = { type: 'unsupported', path, label: _basename(path), state: {} };
    } else {
      entry = await GBLinkRouter.resolveAsync(target);
    }
    if (entry.path && typeof GBLinkRouter !== 'undefined' && typeof GBLinkRouter.isExternalUrl === 'function'
        && GBLinkRouter.isExternalUrl(entry.path)) {
      entry.external = true;
    }
    // 比較（compare）は合成パス、エントリ（entity）はSQLite上の論理.mdパスを取り得る。
    // フォームとフォルダは自身の読込で存在・権限を確認し、失敗時にエラーを表示する。
    // 各レンダラーの確認より前に、同じ実在確認の通信を直列で増やさない。
    if (!entry.external && entry.path && entry.type !== 'unsupported' && entry.type !== 'compare' && entry.type !== 'entity'
        && entry.type !== 'form-app' && entry.type !== 'folder'
        && typeof GBLinkRouter !== 'undefined' && typeof GBLinkRouter.checkAvailability === 'function') {
      // 本体で明示的に落としたノートは、保存ガード通過後の /file が実在・読取権限を
      // 確認する。失敗時だけ欠落かを調べる。前回開いたタブの欠落情報も持ち越さない。
      const readOnMount = fromDrop && entry.type === 'page' && /\.mnot$/i.test(entry.path)
        && typeof openPage === 'function' && window.MeldexRuntimeAdapter?.getMode?.() === 'legacy';
      // 専用エディタの /file が読取権限と存在を検証し、失敗時は再試行を表示する。
      // ドロップごとに同じファイルの /check-type を直列に挟まない。
      const editorRead = fromDrop && (
        (entry.type === 'scriptnote' && /\.mscn$/i.test(entry.path) && typeof ScriptNoteComponent !== 'undefined')
        || (entry.type === 'map' && /\.mmap$/i.test(entry.path) && typeof MapAppComponent !== 'undefined'));
      entry.availability = readOnMount || editorRead ? null : await GBLinkRouter.checkAvailability(entry.path);
    }
    if (!entry.external && entry.path && entry.type === 'form-app' && typeof FormAppComponent !== 'undefined' && typeof FormAppComponent.prepareOpenRead === 'function') {
      const read = FormAppComponent.prepareOpenRead(entry.path);
      if (read) Object.defineProperty(entry, '_formOpenRead', { value: read, configurable: true });
    }
    return entry;
  }

  function _captureSelection(root) {
    const selection = window.getSelection?.();
    if (!root || !selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const offsetOf = (node, offset) => {
      const probe = document.createRange();
      probe.selectNodeContents(root);
      probe.setEnd(node, offset);
      return probe.toString().length;
    };
    return { start: offsetOf(range.startContainer, range.startOffset), end: offsetOf(range.endContainer, range.endOffset) };
  }

  function _restoreSelection(root, saved) {
    if (!root || !saved || typeof document.createTreeWalker !== 'function') return;
    const locate = target => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let remaining = Math.max(0, Number(target) || 0);
      let node = walker.nextNode();
      while (node) {
        if (remaining <= node.data.length) return { node, offset: remaining };
        remaining -= node.data.length;
        node = walker.nextNode();
      }
      return { node: root, offset: root.childNodes.length };
    };
    try {
      const start = locate(saved.start);
      const end = locate(saved.end);
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      const selection = window.getSelection?.();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } catch { /* DOMが変わった場合はスクロールだけ復元する */ }
  }

  function _surfaceScrollState(root) {
    if (!root) return null;
    return { left: root.scrollLeft || 0, top: root.scrollTop || 0 };
  }

  function _applySurfaceScroll(root, state) {
    if (!root || !state) return;
    root.scrollLeft = Number(state.left) || 0;
    root.scrollTop = Number(state.top) || 0;
  }

  function _sheetViewElements(root) {
    if (!root) return [];
    return [...root.querySelectorAll('.pivot-view,.tree-view,.gallery-view,.kanban-view,.timeline-view,.chart-view,.graph-view,.form-view')];
  }

  function _captureViewerFrameState(frame) {
    try {
      const win = frame?.contentWindow;
      const scene = win?.MeldexViewerScene;
      if (!scene) return null;
      const media = win.MeldexViewerVideo?.getCurrentVideoElement?.()
        || win.MeldexViewerAudio?.getCurrentAudioElement?.();
      return {
        index: scene.getIndex?.() || 0,
        zoom: scene.getZoom?.() || 1,
        pdfAutoFit: !!scene.isPdf?.() && scene.isPdfAutoFit?.() === true,
        panX: scene.getPanX?.() || 0,
        panY: scene.getPanY?.() || 0,
        rotateDeg: scene.getRotateDeg?.() || 0,
        mediaTime: Number(media?.currentTime) || 0,
        mediaPlaying: !!media && !media.paused && !media.ended,
      };
    } catch { return null; }
  }

  function _captureCurrentEntryState() {
    if (!_current) return null;
    let live = {};
    const tabId = _pane?.tabs?.[0]?.id || '';
    if (tabId && typeof getComponentInstance === 'function') {
      try {
        const componentState = getComponentInstance(tabId)?.getState?.();
        if (componentState && typeof componentState === 'object') live = { ...live, ...componentState };
      } catch { /* 専用表示面の取得を続ける */ }
    }
    const noteRoot = _contentEl?.querySelector('.gb-subpanel-note-content');
    const csvRoot = _contentEl?.querySelector('.gb-subpanel-csv-root');
    const folderRoot = _contentEl?.querySelector('.gb-subpanel-folder-root');
    const viewerFrame = _contentEl?.querySelector('.gb-subpanel-viewer-frame');
    if (noteRoot) live._subpanelSurface = { scroll: _surfaceScrollState(noteRoot), selection: _captureSelection(noteRoot) };
    else if (csvRoot) live._subpanelSurface = { scroll: _surfaceScrollState(csvRoot) };
    else if (folderRoot) live._subpanelSurface = { scroll: _surfaceScrollState(folderRoot) };
    else if (_sheetEmbed?.ctx || DB_VIEW_TYPES.has(_current.type)) {
      const sheetCtx = _sheetEmbed?.ctx || (_pane?.id && typeof getPaneContext === 'function' ? getPaneContext(_pane.id) : null);
      live.viewMode = sheetCtx?.viewMode || live.viewMode || _current.type;
      live.selectedEntities = [...(sheetCtx?._selectedEntities || [])];
      live._subpanelSurface = {
        views: _sheetViewElements(_sheetEmbed?.containerEl || _contentEl).map(el => ({
          className: [...el.classList].find(name => name.endsWith('-view')) || '',
          scroll: _surfaceScrollState(el),
        })),
      };
    } else if (viewerFrame) {
      live._viewerState = _captureViewerFrameState(viewerFrame);
    }
    _current.state = { ...(_current.state || {}), ...live };
    if (_pane?.tabs?.[0]) _pane.tabs[0].state = { ..._current.state };
    if (_navIndex >= 0 && _navHistory[_navIndex]) _navHistory[_navIndex].state = { ..._current.state };
    return _current.state;
  }

  // ---- 保存キューのflush（対象置換・戻る/進む・閉じる・メイン昇格の前に必須） ----
  async function _flushBeforeTransition(entry) {
    if (!entry || !entry.path) return { ok: true };
    const type = entry.type || '';
    try {
      if (type === 'page' && typeof flushPendingEditorAutosave === 'function') {
        const editor = _contentEl?.querySelector('.gb-subpanel-note-content');
        if (editor?.dataset.path === entry.path && editor.dataset.loadFailed !== '1'
            && typeof _runNoteAutoSave === 'function' && window.MeldexNoteSaveAdapter) {
          if (editor.dataset.loadPending === '1') return { ok: true };
          const result = await _runNoteAutoSave(editor);
          return { ok: ['saved', 'unchanged', 'skipped'].includes(result?.outcome)
            && !window.MeldexNoteSaveAdapter.isConflictPending?.(entry.path)
            && window.MeldexNoteSaveAdapter.isUnchanged(editor, _noteMarkdownFromEditor(editor)) };
        }
        const settled = await Promise.resolve(flushPendingEditorAutosave());
        const failed = Array.isArray(settled) && settled.some(item => item?.status === 'rejected');
        return { ok: !failed };
      }
      if (type === 'entity' && _contentEl) {
        const entityRoot = _contentEl.querySelector('[data-meldex-entity-detail]');
        const controller = entityRoot?._meldexEntityDetailController;
        if (controller && typeof controller.flush === 'function') {
          const ok = await controller.flush();
          return { ok: ok !== false };
        }
        return { ok: true };
      }
      if (DB_VIEW_TYPES.has(type)) {
        if (typeof waitForPendingDbEntityCreates === 'function') await waitForPendingDbEntityCreates(entry.path);
        if (typeof waitForPendingDbValueMutations === 'function' && await waitForPendingDbValueMutations(entry.path) === false) return { ok: false };
        if (typeof flushPendingDbPropertySettings === 'function') await flushPendingDbPropertySettings(entry.path);
        if (typeof flushPendingDbViewConfigBackendSave === 'function') await flushPendingDbViewConfigBackendSave(entry.path);
        if (typeof waitForPendingDbValueMutations === 'function' && await waitForPendingDbValueMutations(entry.path) === false) return { ok: false };
        return { ok: true };
      }
      if (type === 'board') {
        if (typeof bd !== 'undefined' && bd?.dirty && bd?.path === entry.path && typeof bdSave === 'function') {
          if (window._bdTimer) clearTimeout(window._bdTimer);
          window._bdTimer = null;
          const ok = await Promise.resolve(bdSave());
          return { ok: ok !== false };
        }
        return { ok: true };
      }
      // CSV: 編集状態は面（メイン／サブパネル）ごとに持つ（gb-csv-viewer.js の _csvBindSurface）。
      // このサブパネルの面に未保存の編集があれば、対象を離れる前に保存を確定させる
      // （保留中の自動保存を待たない。メインパネルのCSVには触らない）。openCsvFile()自身の
      // 「前のCSVをflushしてから開く」経路が働かない対象外への遷移（閉じる等）を
      // ここで担う（board/scriptnoteと同じ理由）。
      if (type === 'csv') {
        const csvRoot = _contentEl?.querySelector('.gb-subpanel-csv-root');
        if (csvRoot && typeof _csvFlushContainerSurface === 'function') {
          const ok = await _csvFlushContainerSurface(csvRoot);
          return { ok: ok !== false };
        }
        return { ok: true };
      }
      // シナリオ: ScriptNoteComponent.flush()（gb-tool-scriptnote.js）が公開する
      // 遷移前flush契約。保留中の自動保存タイマーを即座に実行し保存する。
      // マップも同じ契約（MapAppComponent.flush()）。閉じる・対象の置き換えの前に、未保存の編集と、
      // 利用者が動かした表示位置を保存する（メインのタブを閉じる時と同じ）。
      if (type === 'scriptnote' || type === 'map') {
        const tabId = _pane?.tabs?.[0]?.id || '';
        if (tabId && typeof getComponentInstance === 'function') {
          const comp = getComponentInstance(tabId);
          if (comp && typeof comp.flush === 'function') {
            const ok = await comp.flush();
            return { ok: ok !== false };
          }
        }
        return { ok: true };
      }
    } catch (e) {
      return { ok: false };
    }
    return { ok: true };
  }

  // ---- 既存内容の破棄 ----
  function _retractCurrentContent(options) {
    const opts = options || {};
    if (!_contentEl) return Promise.resolve(true);
    const content = _contentEl;
    // 仮想ペインだけがメイン側の共有表示面を借りる。空状態や隔離iframeを
    // 閉じるだけで全ペインを再マウントすると、D&D直後で未保存のボードまで
    // 保存済み状態から作り直され、追加した画像が消える。
    const hadVirtualPane = !!_pane;
    const disposals = [...content.querySelectorAll('[data-meldex-entity-detail]')]
      .map(root => Promise.resolve(root._meldexEntityDetailController?.dispose?.()).catch(() => false));
    return Promise.all(disposals).then(results => {
      if (results.some(result => result === false)) return false;
      _editorOwnership?.dispose();
      _editorOwnership = null;
      _stopLoadFailureObserver();
      content.querySelectorAll('.gb-subpanel-compare-root').forEach(root => root._compareResizeCleanup?.());
      // Dispose listeners and pending loads only after every editor confirmed its save.
      if (_sheetEmbed) { _sheetEmbed.destroy(); _sheetEmbed = null; }
      _stopSheetTheftObserver();
      _teardownVirtualPane();
      // フォルダの面（専用の描画先）は、タブ切替・戻るで同じフォルダへ戻った時に作り直さないよう、取り外して
      // 保つ（直近の数件だけ。M-025: 戻るたびに一覧を取り直してカードを作り直していた）。保てない時は手放す。
      content.querySelectorAll('.gb-subpanel-folder-root').forEach(root => {
        if (!_keepFolderSurface(root)) _releaseKeptFolderRoot(root);
      });
      // CSVの面（専用の描画先）の状態を手放す（保存は確認済み。メインパネルのCSVの状態はそのまま残る）
      if (typeof _csvReleaseSurface === 'function') {
        content.querySelectorAll('.gb-subpanel-csv-root').forEach(root => _csvReleaseSurface(root));
      }
      content.replaceChildren();
      if (opts.remount && hadVirtualPane && typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.mountAllPanes === 'function') {
        GBPaneBridge.mountAllPanes();
      }
      return true;
    });
  }

  // サブパネルの仮想パネル登録（_mountVirtualEntry/_registerPaneMap）の後始末。
  // シートが共有コンテナをメインへ奪還された際の即時切替（_switchSheetToIndependent）と、
  // 通常の対象切替（_retractCurrentContent）の両方から呼ぶ2つ目の呼び出し元ができたため関数化した。
  function _teardownVirtualPane() {
    if (_pane) {
      if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.retractPaneContent === 'function') {
        GBPaneBridge.retractPaneContent(_pane.id);
      }
      const tabId = _pane.tabs?.[0]?.id || '';
      // _guardedTransition/_flushBeforeTransitionで保存成功を確認済み。
      if (tabId && typeof removeComponentInstance === 'function') {
        removeComponentInstance(tabId, { skipFlush: true });
      }
      if (typeof GBLayout !== 'undefined' && GBLayout.paneMap) delete GBLayout.paneMap[_pane.id];
    }
    _pane = null;
  }

  // flush → 中断判定 → 既存内容の破棄、を経てから fn() で次の状態を描画する共通ガード。
  // seq は「読込中に別対象が選択された」「操作が別の操作に追い越された」場合に
  // 古い方の続きを打ち切るための世代トークン。
  async function _guardedTransition(seq, fn, isCurrent) {
    const canTransition = () => seq === _opSeq && (!isCurrent || isCurrent());
    if (!canTransition()) return false;
    _captureCurrentEntryState();
    const flushResult = await _flushBeforeTransition(_current);
    if (!canTransition()) return false;
    if (!flushResult.ok) {
      if (typeof showStatus === 'function') showStatus('保存を確認できませんでした。もう一度お試しください', true);
      return false;
    }
    if (await _retractCurrentContent({ remount: true }) === false) return false;
    if (!canTransition()) return false;
    return fn();
  }

  function _pushHistory(entry) {
    _navHistory.length = _navIndex + 1;
    _navHistory.push(entry);
    _navIndex = _navHistory.length - 1;
    if (_navHistory.length > MAX_HISTORY) {
      const overflow = _navHistory.length - MAX_HISTORY;
      _navHistory.splice(0, overflow);
      _navIndex -= overflow;
    }
  }

  function _updateNavUi() {
    if (_backBtn) _backBtn.disabled = _navIndex <= 0;
    if (_forwardBtn) _forwardBtn.disabled = _navIndex >= _navHistory.length - 1;
    // タブ行の戻る/進む（メインパネルと同じ部品）へ反映する。
    try {
      const host = typeof GBLayout !== 'undefined' && typeof GBLayout.getAllPanes === 'function' && GBLayout.root
        ? GBLayout.getAllPanes(GBLayout.root).find(pane => pane?.meldexRole === 'subpanel-workspace') : null;
      if (host?.id && typeof GBLayout.updatePaneNavButtons === 'function') GBLayout.updatePaneNavButtons(host.id);
    } catch { /* タブ行が無い面（スマホのドロワー）では何もしない */ }
  }

  function _updateHeader(entry) {
    if (_titleIconEl) _titleIconEl.innerHTML = typeof lucide === 'function' ? lucide(_tabIcon(entry.type), 16) : '';
    if (_titleTextEl) _titleTextEl.textContent = entry.label || _toolLabel(entry.type);
    if (_promoteBtn) _promoteBtn.hidden = !entry.path || entry.type === 'unsupported';
    if (_closeContentBtn) _closeContentBtn.hidden = false;
    if (_titleTextEl) _titleTextEl.title = entry.path || '';
    if (_parentLinkHost) {
      if (entry.type !== 'entity') _parentLinkHost.replaceChildren();
      _parentLinkHost.hidden = entry.type !== 'entity';
    }
    if (typeof replaceIcons === 'function') replaceIcons();
  }

  function _renderErrorState(entry, message) {
    if (!_contentEl) return;
    _stopLoadFailureObserver();
    _contentEl.replaceChildren();
    const box = document.createElement('div');
    box.className = 'gb-subpanel-error';
    box.dataset.testid = 'gb-subpanel-error';
    const msg = document.createElement('div');
    msg.className = 'gb-subpanel-error-message';
    msg.textContent = message;
    box.appendChild(msg);
    if (entry.path) {
      const pathLine = document.createElement('div');
      pathLine.className = 'gb-subpanel-error-path';
      pathLine.textContent = entry.path;
      box.appendChild(pathLine);
    }
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'gb-subpanel-error-retry';
    retry.dataset.testid = 'gb-subpanel-retry';
    retry.dataset.e2eId = 'gb-subpanel-retry';
    retry.textContent = '再読み込み';
    retry.addEventListener('click', async () => {
      if (retry.disabled) return;
      retry.disabled = true;
      retry.setAttribute('aria-busy', 'true');
      const opened = await open(entry);
      // 成功時はエラーDOMごと置き換わる。保存失敗や別操作による中断で
      // このボタンが残った場合だけ、再操作できる状態へ戻す。
      if (opened === false && retry.isConnected) {
        retry.disabled = false;
        retry.removeAttribute('aria-busy');
      }
    });
    box.appendChild(retry);
    _contentEl.appendChild(box);
    if (typeof replaceIcons === 'function') replaceIcons();
  }

  function _createInnerPane(entry) {
    // マップ・フォームは自分のタブをレイアウトから探すが、この仮想ペインはレイアウトの外にあるため、
    // 開く対象のパスを状態にも入れておく（入れないと「作成するか開いてください」と表示されていた）。
    const pathState = entry.type === 'map' ? { mapPath: entry.path } : entry.type === 'form-app' ? { formPath: entry.path } : {};
    // 仮想ペインはレイアウトからタブを引けない。以前の表示状態に残る同名の
    // 別原稿を開かず、今回選んだタブの保存先を編集部品にも渡す。
    if (entry.type === 'scriptnote') pathState.scenarioPath = entry.path;
    // 仮想ペインだけでなく、履歴・再表示・メイン昇格が参照する元のタブにも同じ保存先を残す。
    if (entry.path && (pathState.formPath || pathState.mapPath || pathState.scenarioPath)) entry.state = { ...entry.state, ...pathState };
    const state = entry.path ? { ...entry.state } : (entry.state || null);
    const tab = typeof GBTabs !== 'undefined' && typeof GBTabs.createTab === 'function'
      ? GBTabs.createTab(entry.label, entry.type, entry.path || '', state)
      : {
        id: 'subpanel-tab-' + Date.now().toString(36),
        type: entry.type,
        label: entry.label || '(無題)',
        path: entry.path || '',
        state: entry.state || {},
      };
    _moveFormOpenRead(entry, tab);
    return { id: INNER_PANE_ID, type: 'pane', tabs: [tab], activeTabIndex: 0 };
  }

  function _registerPaneMap() {
    if (!_pane || !_contentEl || typeof GBLayout === 'undefined' || !GBLayout.paneMap) return;
    GBLayout.paneMap[_pane.id] = { node: _pane, el: _root, contentEl: _contentEl };
  }

  function _mountVirtualEntry(entry) {
    _pane = _createInnerPane(entry);
    _registerPaneMap();
    if (typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.mountVirtualPane !== 'function') return false;
    return GBPaneBridge.mountVirtualPane(_pane, _contentEl, { surface: 'subpanel' });
  }

  // CSVは専用の描画先（.gb-subpanel-csv-root）へ開く。CSVの状態（開いているファイル・表の内容・
  // 未保存の編集・保存の待ち行列・版）は面ごとに持つので（gb-csv-viewer.js の _csvBindSurface）、
  // メインパネルのCSVとサブパネルで別々のCSVを同時に表示・編集・保存できる（2026-11-25。以前は
  // 状態が1つで、メイン側が「切り替わりました」になり、タブへ戻った時に読み直していた）。
  // メインパネルの「最後に描いた内容」の記録は無効化しない（メインを読み直させない）。
  // 未保存の編集は _flushBeforeTransition() が保存し、内容を片付ける時
  // （_retractCurrentContent）に面の状態を手放す。
  function _csvSubpanelOpenOpts(root) {
    return {
      containerEl: root,
      skipShowView: true,
      skipGlobalUi: true,
      skipStateView: true,
      skipNavPush: true,
      skipSaveLastView: true,
      skipRecent: true,
      skipHighlight: true,
    };
  }

  function _mountCsv(entry) {
    if (typeof openCsvFile !== 'function') return false;
    const root = document.createElement('div');
    root.className = 'gb-subpanel-csv-root';
    root.dataset.testid = 'gb-subpanel-csv-root';
    root.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:auto;min-height:0;';
    _contentEl.appendChild(root);
    openCsvFile(entry.label || _basename(entry.path), entry.path, _csvSubpanelOpenOpts(root)).then(ok => {
      if (ok === false && _current === entry) _renderErrorState(entry, 'CSVを読み込めませんでした');
      else if (_current === entry) _applySurfaceScroll(root, entry.state?._subpanelSurface?.scroll);
    }).catch(() => {
      if (_current === entry) _renderErrorState(entry, 'CSVを読み込めませんでした');
    });
    return true;
  }

  // ノート（page-view/page-content）も「1つしかない表示領域」の1つ（Phase B-2）。
  // openPage()にopts.containerElを追加し、独立DOMへ直接描画・独立して編集イベント
  // （IME・貼り付け・自動保存）を配線するようにした（gb-editor.part01.part01.js の
  // _wireNoteEditableElement / _openPageLoadSeq のpc単位化を参照）。タイトルバー・
  // 目次・オプション対象等のメイン画面専用UIは触らない（縮小スコープ）。
  // window._noteAutoSaveTimer は引き続き単一のグローバルタイマーのため、メインと
  // サブパネルを同時に編集すると片方のdebounceが再スケジュールされることがあるが、
  // blur時保存が主経路のためデータ消失はしない（既知の制約）。
  function _mountNote(entry) {
    if (typeof openPage !== 'function') return false;
    const root = document.createElement('div');
    root.className = 'gb-subpanel-note-content';
    root.classList.add('meldex-entity-detail-editor');
    root.dataset.editorLocalId = 'page-content';
    root.dataset.testid = 'gb-subpanel-note-content';
    root.dataset.placeholder = 'ここにテキストを入力';
    root.setAttribute('role', 'textbox');
    root.setAttribute('aria-label', 'ノート本文');
    root.setAttribute('aria-multiline', 'true');
    root.contentEditable = 'false';
    root.style.cssText = 'flex:1;overflow-y:auto;overscroll-behavior:contain;min-height:0;padding:16px;line-height:1.7;outline:none;';
    // メインパネルのノートと同じ並び（ツールバー → 目次 + 本文）。目次と目次の幅の調整はこの面の中に持つ
    // （持たないと目次の操作がメインパネルの目次へ向く）。
    const view = document.createElement('div');
    view.className = 'gb-subpanel-note-view';
    view.dataset.editorLocalId = 'page-view';
    view.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;';
    const body = document.createElement('div');
    body.className = 'note-editor-body';
    body.style.cssText = 'display:flex;flex:1;min-height:0;overflow:hidden;';
    const suffix = 'subpanel-note-' + (++_toolbarSeq);
    const toc = document.createElement('div');
    toc.dataset.editorLocalId = 'note-toc'; toc.id = 'note-toc-' + suffix; toc.style.display = 'none';
    const resize = document.createElement('div');
    resize.dataset.editorLocalId = 'note-toc-resize'; resize.id = 'note-toc-resize-' + suffix; resize.style.display = 'none';
    resize.setAttribute('role', 'separator'); resize.setAttribute('aria-label', '目次幅を調整'); resize.tabIndex = 0;
    body.append(toc, resize, root);
    const toolbar = _createEditorToolbar('page-rt-toolbar', entry.label || _basename(entry.path));
    if (toolbar) view.appendChild(toolbar);
    view.appendChild(body);
    _contentEl.appendChild(view);
    const title = toolbar?.querySelector('[data-editor-local-id="page-title"]');
    if (title && typeof initPageTitle === 'function') {
      initPageTitle(title, {
        getPath: () => (_current === entry ? entry.path : ''),
        onRenamed: ({ newPath, label, result }) => {
          const oldPath = entry.path;
          if (typeof renameAppPathReferences === 'function') renameAppPathReferences(oldPath, newPath, { label, etag: result?.etag, titleOnly: !!result?.title_only, type: 'page' });
        },
      });
    }
    if (typeof initNoteTocResize === 'function') initNoteTocResize(view);
    window.MeldexNoteStatusFilter?.bindButtons?.(view);
    openPage(entry.label || _basename(entry.path), entry.path, {
      containerEl: root,
      skipShowView: true,
      skipGlobalUi: true,
      skipStateView: true,
      skipNavPush: true,
      skipSaveLastView: true,
      skipRecent: true,
      skipHighlight: true,
      skipHistoryScope: true,
    }).then(async ok => {
      if (_current !== entry || !root.isConnected) return;
      if (ok === false) {
        const availability = entry.availability === null && typeof GBLinkRouter !== 'undefined'
          ? await GBLinkRouter.checkAvailability?.(entry.path) : entry.availability;
        if (_current !== entry || !root.isConnected) return;
        _renderErrorState(entry, availability?.checked && availability.exists === false
          ? 'ファイルが見つかりません' : 'ノートを読み込めませんでした');
      } else {
        _applySurfaceScroll(root, entry.state?._subpanelSurface?.scroll);
        _restoreSelection(root, entry.state?._subpanelSurface?.selection);
      }
    }).catch(() => {
      if (_current === entry) _renderErrorState(entry, 'ノートを読み込めませんでした');
    });
    if (window.MeldexSetupEditableDropHandler) window.MeldexSetupEditableDropHandler(root);
    return true;
  }

  // フォルダは専用の描画先（.gb-subpanel-folder-root）へ開く。フォルダの状態
  // （開いているフォルダ・一覧・選択・スクロール・大きなフォルダの表示）は面ごとに持つので
  // （gb-folder.part01.part00.js の _folderBindSurface）、メインのフォルダパネルとサブパネルで
  // 別々のフォルダを同時に表示・操作できる（2026-11-24。以前は状態が1つで、メイン側が
  // 「切り替わりました」になっていた）。フォルダは削除・リネーム・タグ付け等の操作が
  // すべて即時のAPI呼び出しで完結し、保留中の自動保存やdirty状態を持たないため、
  // _flushBeforeTransition() にフォルダ用の分岐は追加していない（flushすべき
  // 保留編集が存在しない）。内容を片付ける時（_retractCurrentContent）に面の状態を手放す。
  // 取り外して保っているフォルダの描画先（タブ切替・戻るで同じフォルダへ戻った時に使い回す）
  const _keptFolderSurfaces = [];
  const KEPT_FOLDER_SURFACE_LIMIT = 4;
  function _releaseKeptFolderRoot(root) {
    if (!root) return;
    delete root._folderKeepAlive;
    if (typeof _folderReleaseSurface === 'function') _folderReleaseSurface(root);
    root.remove();
  }
  function _keepFolderSurface(root) {
    // 描画先が今表示しているフォルダ（中でサブフォルダへ移っていれば移った先）
    const path = typeof _folderOnSurface === 'function' && root?.isConnected
      ? String(_folderOnSurface(root, () => (typeof _folderPath !== 'undefined' ? _folderPath : '')) || '') : '';
    if (!path || typeof _folderReleaseSurface !== 'function') return false;
    const toolbar = root.previousElementSibling?.classList?.contains('gb-subpanel-folder-toolbar') ? root.previousElementSibling : null;
    root._folderKeepAlive = true;
    // つないだままの面なら、取り外す前に状態を面ごとの控えへ移す（外した後につなぎ替えると状態を捨てるため）
    if (typeof _folderBindSurface === 'function' && typeof _folderRenderContainerOverride !== 'undefined'
        && _folderRenderContainerOverride === root) _folderBindSurface(null);
    const index = _keptFolderSurfaces.findIndex(kept => kept.path === path);
    if (index >= 0) _releaseKeptFolderRoot(_keptFolderSurfaces.splice(index, 1)[0].root);
    const storage = document.getElementById('legacy-views');
    if (storage) {
      root.hidden = true;
      GBPaneKeepAlive.move(storage, root);
    }
    _keptFolderSurfaces.push({ path, root, toolbar });
    while (_keptFolderSurfaces.length > KEPT_FOLDER_SURFACE_LIMIT) _releaseKeptFolderRoot(_keptFolderSurfaces.shift().root);
    return true;
  }
  function _takeKeptFolderSurface(path) {
    const index = _keptFolderSurfaces.findIndex(kept => kept.path === path);
    return index >= 0 ? _keptFolderSurfaces.splice(index, 1)[0] : null;
  }

  function _mountFolder(entry) {
    if (typeof openFolder !== 'function') return false;
    const renamePath = entry.state?.renamePath;
    if (renamePath) delete entry.state.renamePath;
    const kept = !renamePath && entry.path ? _takeKeptFolderSurface(entry.path) : null;
    if (kept) {
      // 保っていた描画先を戻し、描き終えた一覧をそのまま使う（取り直さない。外部変更は表示中フォルダの監視が反映）
      delete kept.root._folderKeepAlive;
      if (kept.toolbar) _contentEl.appendChild(kept.toolbar);
      kept.root.hidden = false;
      GBPaneKeepAlive.move(_contentEl, kept.root);
      openFolder(entry.label || _basename(entry.path), entry.path, {
        containerEl: kept.root, reuseRendered: true,
        skipShowView: true, skipGlobalUi: true, skipNavPush: true, skipSaveLastView: true, skipHighlight: true, silent: true,
      }).then(ok => {
        if (ok === false && _current === entry) _renderErrorState(entry, 'フォルダを読み込めませんでした');
        else if (_current === entry) _applySurfaceScroll(kept.root, entry.state?._subpanelSurface?.scroll);
      }).catch(() => {
        if (_current === entry) _renderErrorState(entry, 'フォルダを読み込めませんでした');
      });
      return true;
    }
    const root = document.createElement('div');
    root.className = 'gb-subpanel-folder-root';
    root.dataset.testid = 'gb-subpanel-folder-root';
    // displayは指定しない: renderFolderGrid()（gb-folder.part01.part01.js）が
    // レイアウトmode class（grid-layout/list-layout/waterfall-layout/hflow-layout）を
    // container.classNameへ付与し、gb-subpanel.cssの対応ルールがdisplay:grid/flex等を
    // 決める。ここでinline displayを設定すると常勝してしまい、モード切替が効かなくなる。
    root.style.cssText = 'flex:1 1 auto;overflow:auto;min-height:0;';
    _contentEl.appendChild(root);
    window.mountSubpanelFolderToolbar?.(root);
    openFolder(entry.label || _basename(entry.path), entry.path, {
      containerEl: root,
      renamePath,
      skipShowView: true,
      skipGlobalUi: true,
      skipNavPush: true,
      skipSaveLastView: true,
      skipHighlight: true,
      silent: true,
    }).then(ok => {
      if (ok === false && _current === entry) _renderErrorState(entry, 'フォルダを読み込めませんでした');
      else if (_current === entry) _applySurfaceScroll(root, entry.state?._subpanelSurface?.scroll);
    }).catch(() => {
      if (_current === entry) _renderErrorState(entry, 'フォルダを読み込めませんでした');
    });
    return true;
  }

  // シート系はPhase B-2の縮小スコープ対象（比較・CSV・ノート・フォルダ）に含まれず、B-1は
  // 共有#db-view-container/#pivot-tableの再ドッキングまでしか対応していない。メインに
  // 別のシートが既に開いていると静止画＋引っ越し方式が働き操作不能になる（不採用・計画書
  // 確定済み）。取り合いが起きる場合だけ、制作管理の埋め込みシートが使う独立描画の仕組み
  // （MeldexProductionSheetEmbed、ctx.embedded=trueでstate.*へ一切触れない）へ切り替える。
  // 取り合いが無ければ既存のB-1機構（常に独立化すると既存テストのID固定と衝突する）。
  function _sheetSharedContainerClaimedElsewhere() {
    const existing = document.getElementById('db-view-container');
    if (!existing || !existing.isConnected) return false;
    if (_root && _root.contains(existing)) return false; // 既にサブパネル自身が所有中
    const storage = document.getElementById('legacy-views');
    if (storage && storage.contains(existing)) return false; // 誰も使っていない（退避先）
    const rect = existing.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0; // 他の面（メイン等）が実際に表示中
  }

  function _mountSheetIndependent(entry) {
    if (typeof window.MeldexProductionSheetEmbed?.create !== 'function') return false;
    const instance = window.MeldexProductionSheetEmbed.create({ idSuffix: 'subpanel-' + (++_sheetEmbedSeq) });
    const mounted = instance.mount(_contentEl);
    if (!mounted) return false;
    _sheetEmbed = instance;
    const requestedViewMode = entry.state?.calendarFile
      ? 'timeline'
      : (entry.state?.viewMode || (DB_VIEW_TYPES.has(entry.type) && !['database', 'db'].includes(entry.type) ? entry.type : ''));
    _prependSheetToolbar(entry);
    instance.open(entry.path, { requestedViewMode }).then(ok => {
      if (ok === false && _current === entry) _renderErrorState(entry, 'シートを読み込めませんでした');
      else if (_current === entry) {
        if (Array.isArray(entry.state?.selectedEntities)) {
          instance.ctx._selectedEntities = new Set(entry.state.selectedEntities);
        }
        for (const saved of (entry.state?._subpanelSurface?.views || [])) {
          const el = saved.className ? instance.containerEl?.querySelector('.' + saved.className) : null;
          _applySurfaceScroll(el, saved.scroll);
        }
      }
    }).catch(() => {
      if (_current === entry) _renderErrorState(entry, 'シートを読み込めませんでした');
    });
    return true;
  }

  function _stopSheetTheftObserver() {
    _sheetTheftObserver?.disconnect?.();
    _sheetTheftObserver = null;
  }

  // 絶対/相対のどちらで来ても末尾一致で同一ファイルとみなす（E2E側のpathMatchesと同じ考え方）。
  function _sheetPathsRefEqual(a, b) {
    const na = String(a || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const nb = String(b || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!na || !nb) return false;
    return na === nb || na.endsWith('/' + nb) || nb.endsWith('/' + na);
  }

  // 順序が逆（サブパネルが共有コンテナを先に使い、後からメインが同じシート系タブを
  // アクティブ化/再読込する）だと、メイン側 selectDatabase() の ctx は自分のパネル領域を
  // 指すが、その領域には#pivot-tableが物理的に存在しない（サブパネル側にある）ため、
  // 内部の _paneEl() が document.getElementById() へフォールバックし、DOMを動かさずに
  // サブパネル側の実体へ直接メインのデータを上書きする（実測で確認済み。db-view-container
  // 自体は移動しないため、単純なDOM離脱検知だけでは捕まらない）。この「動かないまま中身だけ
  // 奪われる」ケースを、共有のグローバル状態 state.currentDbPath が自分のentry.pathと
  // 食い違うことで検知する（フォルダ/CSVの単一グローバル変数と同じ考え方）。加えて
  // 通常の離脱（_sheetSharedContainerClaimedElsewhere）も引き続き見る。
  function _watchSheetContainerTheft(entry) {
    _stopSheetTheftObserver();
    if (typeof MutationObserver === 'undefined' || !_contentEl) return;
    const check = () => {
      if (_current !== entry) { _stopSheetTheftObserver(); return; }
      const stateStolen = typeof state !== 'undefined' && state.currentDbPath
        && !_sheetPathsRefEqual(state.currentDbPath, entry.path);
      if (!stateStolen && !_sheetSharedContainerClaimedElsewhere()) return;
      _stopSheetTheftObserver();
      _teardownVirtualPane();
      _contentEl.replaceChildren();
      // 共有コンテナを解放した直後にメイン側の再マウントを一度促す。メインの
      // selectDatabase()呼び出し自体は既に完了済み（正しいデータを取得済み）だが、
      // _paneElのグローバルフォールバックにより物理的に誤った場所（サブパネル側）へ
      // 描画されていたため、解放後にmountAllPanes()を呼ぶとメイン自身のペインが
      // _showLegacyViewInPane経由で共有コンテナ（＝取得済みの正しい内容）を
      // 正しく引き取り直せる。
      if (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.mountAllPanes === 'function') {
        GBPaneBridge.mountAllPanes();
      }
      if (!_mountSheetIndependent(entry)) _renderErrorState(entry, 'シートを読み込めませんでした');
    };
    _sheetTheftObserver = new MutationObserver(check);
    _sheetTheftObserver.observe(_contentEl, { childList: true, subtree: true });
  }

  function _mountSheet(entry) {
    if (_sheetSharedContainerClaimedElsewhere()) return _mountSheetIndependent(entry);
    const mounted = _mountVirtualEntry(entry);
    if (mounted) {
      _prependSheetToolbar(entry);
      _watchSheetContainerTheft(entry);
      [0, 80, 220].forEach(delay => setTimeout(() => {
        if (_current !== entry) return;
        const sheetCtx = _pane?.id && typeof getPaneContext === 'function' ? getPaneContext(_pane.id) : null;
        if (sheetCtx && Array.isArray(entry.state?.selectedEntities)) {
          sheetCtx._selectedEntities = new Set(entry.state.selectedEntities);
        }
        for (const saved of (entry.state?._subpanelSurface?.views || [])) {
          const el = saved.className ? _contentEl?.querySelector('.' + saved.className) : null;
          _applySurfaceScroll(el, saved.scroll);
        }
      }, delay));
    }
    return mounted;
  }

  function _mountEntity(entry) {
    const root = document.createElement('div');
    root.className = 'gb-subpanel-entity-root';
    root.dataset.gbSubpanelEntityRoot = 'true';
    _contentEl.appendChild(root);
    if (window.MeldexEntityDetail?.mount) {
      // パソコンではヘッダーはタブ行の1行だけなので、トピック名と親シートへのリンクは本文の先頭に出す
      // （メインパネルのトピックと同じ）。スマホのドロワーだけは見出しに出す。
      const inDrawer = _isMobileDrawerEnabled();
      window.MeldexEntityDetail.mount({ root, path: entry.path, surface: 'subpanel',
        selectedAttachmentId: entry.state?.selectedAttachmentId,
        titleEl: inDrawer ? _titleTextEl : null, parentHost: inDrawer ? _parentLinkHost : null,
        onOpenParent: async parent => {
          const source = entry.state?.parentSheetOrigin;
          if (source?.surface === 'main') {
            if (!(await _flushBeforeTransition(entry)).ok || _current !== entry) return;
            await window.MeldexEntityDetail.openParentInMain(parent, source);
            return;
          }
          await openParentSheet(parent, source);
        },
        onTitleChange: name => {
          entry.label = name;
          _navHistory.forEach(item => { if (item.path === entry.path) item.label = name; });
          _onEntryLabelChanged?.();
        }, onPathResolved: (path, name, previousPath) => {
          // タブが今の保存先ではない場所を指していた（トピックのIDや表示名のファイル）。今の保存先へ付け替え、
          // 次に起動した時もそこから開く（2026-11-27）。
          entry.path = path;
          if (name) entry.label = name;
          _navHistory.forEach(item => { if (item.path === previousPath) { item.path = path; if (name) item.label = name; } });
          _onEntryLabelChanged?.();
        } });
      return true;
    }
    root.textContent = 'トピックを表示できません';
    return false;
  }

