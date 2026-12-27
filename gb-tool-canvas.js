/* ==============================
   gb-tool-canvas.js: CanvasComponent (v5.0 Phase C)
   canvas.html → JSモジュール変換
   依存: gb-canvas-engine.js, gb-canvas-features.js, gb-canvas-interact.js
   ============================== */

class CanvasComponent extends ToolComponent {
  constructor(paneId, tabId, options) {
    super(paneId, tabId);
    this.options = options || {};
    this._interactionCleanup = null;
    this._keyboardCleanup = null;
    this._boardLoadPending = null;
    this.idSuffix = _bdComponentIdSuffix(tabId || paneId);
    // multi:true の複数キャンバスタブでグローバル bd を共有しないための dump slot
    this._bdDump = null;
  }

  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-canvas-root';
    this.el.dataset.bdIdSuffix = this.idSuffix;
    this.el.innerHTML = typeof bdBuildBoardShellMarkup === 'function' ? bdBuildBoardShellMarkup(this.idSuffix) : '';
    if (typeof bdInitBoardShell === 'function') bdInitBoardShell(this.el);
    // 右クリック無効化
    this.el.querySelector('[data-bd-role="canvas"]')?.addEventListener('contextmenu', (e) => e.preventDefault());
    return this.el;
  }

  _ownTab() {
    const paneInfo = (typeof GBLayout !== 'undefined')
      ? GBLayout.findNode?.(GBLayout.root, this.paneId)
      : null;
    return paneInfo?.node?.tabs?.find?.(tab => tab.id === this.tabId)
      || paneInfo?.node?.tabs?.[paneInfo?.node?.activeTabIndex]
      || null;
  }

  _isOwnPaneActive() {
    // TopicViewHost serializes embedded Board runtimes because the current
    // canvas engine still owns the global `bd` state.  The selected embed is
    // therefore its own active surface even though it is not a GBLayout pane.
    if (this.options?.embedded) return true;
    if (typeof GBLayout === 'undefined') return true;
    if (this.paneId === GBLayout.activePane) return true;
    const surface = GBLayout.paneMap?.[this.paneId]?.surface;
    return surface === 'subpanel';
  }

  _trackBoardLoad(result) {
    const pending = Promise.resolve(result);
    this._boardLoadPending = pending;
    pending.then((ok) => {
      if (!this.el) return;
      if (ok === false) this.el.dataset.loadFailed = '1';
      else {
        delete this.el.dataset.loadFailed;
        // 読み込んだのが自分のボードなら、操作中のパネルでなくてもビュータブ行を自分の画面へ取り付ける。
        if (typeof MeldexBoardTopicIntegration !== 'undefined'
            && (this._isOwnPaneActive() || (this.state?.boardPath && bd.path === this.state.boardPath))) {
          MeldexBoardTopicIntegration.mountToolbar(bd, { root: this.el });
        }
      }
    }).catch(() => {
      if (this.el) this.el.dataset.loadFailed = '1';
    }).finally(() => {
      if (this._boardLoadPending === pending) {
        this._boardLoadPending = null;
        if (CanvasComponent._lastRuntimeOwner === this && typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
      }
    });
  }

  activate() {
    if (!this.el) return false;
    super.activate();
    const isPaneActive = this._isOwnPaneActive();
    const runtimeUnchanged = CanvasComponent._lastRuntimeOwner === this;
    if (isPaneActive) {
      CanvasComponent._lastRuntimeOwner = this;
      // Visible split panes are not deactivated by the layout bridge. Hand off
      // the shared runtime before changing its root so each pane keeps its camera.
      const previous = CanvasComponent._runtimeOwner;
      if (previous && previous !== this && previous.el) {
        const display = previous.el.style.display;
        previous.deactivate();
        // Visible split editors retain their picture while the other owns input.
        previous.el.style.display = display;
      }
      CanvasComponent._runtimeOwner = this;
      _bdSetActiveBoardRootIds(this.el, this.idSuffix);
    }
    // 保存された背景色を復元
    const ownTab = this._ownTab();
    if (ownTab?.type === 'board') {
      this.state.boardPath = ownTab.state?.boardPath || ownTab.path || this.state.boardPath || '';
      this.state.label = ownTab.state?.label || ownTab.label || this.state.label || '';
    }
    if (typeof state !== 'undefined' && isPaneActive) {
      state.view = 'board';
      const activePath = this.state.boardPath || this._bdDump?.bd?.path || ((typeof bd !== 'undefined' && bd.path) ? bd.path : '');
      if (activePath) state.currentBoardPath = activePath;
      if (activePath && typeof startAutoVersion === 'function') startAutoVersion(activePath, 'file');
      // フェーズ3-3: タブがアクティブになったタイミングで取り消し履歴のアクティブスコープを
      // このボードへ切り替える（dump からの復元時は bdLoadState() 側でも同様に切り替わる）。
      if (activePath && typeof historySetScope === 'function') {
        historySetScope(typeof _bdHistoryScope === 'function' ? _bdHistoryScope(activePath) : ('board:' + String(activePath).replace(/\\/g, '/')));
      }
      if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
    }
    const canvas = this.el.querySelector('[data-bd-role="canvas"]');
    const world = this.el.querySelector('[data-bd-role="world"]') || document.getElementById('bd-world');
    if (typeof bdApplyBoardFileStyleAndTheme === 'function') {
      bdApplyBoardFileStyleAndTheme(canvas, world);
    } else if (typeof bdApplyCanvasBackground === 'function') {
      bdApplyCanvasBackground(canvas);
    }
    if (!isPaneActive) {
      // v0.5.338: ここで cleanup すると、pane-bridge の _mountAllPanes 経由で
      // activate() が呼ばれたタイミングで GBLayout.activePane がまだ更新前の場合
      // (= 本来アクティブなペインのはずが isPaneActive:false と判定される) に、
      // 正当な listener (特に dragover/drop) を剥がしてしまう不具合があった。
      // cleanup は必ず deactivate() / destroy() 側で実行されるため、ここでは何もしない。
      return;
    }
    // インタラクション初期化（マウス/キーボードハンドラ）
    if (typeof bdInitInteraction === 'function' && !this._interactionCleanup) {
      this._interactionCleanup = bdInitInteraction(this.el);
    }
    if (typeof bdInitKeyboard === 'function' && !this._keyboardCleanup) {
      this._keyboardCleanup = bdInitKeyboard(this.el);
    }
    // メモオーバーレイ初期化
    if (typeof initIframeMarkup === 'function') {
      const canvas = this.el.querySelector('[data-bd-role="canvas"]');
      if (canvas) initIframeMarkup(canvas);
    }
    // ボードを開く:
    //  - dump があれば restore（複数キャンバスタブ間の state 分離）
    //  - なければ通常の bdOpenBoard で読み込み
    // 他のボードへ実行状態を渡していないタブ往復では、既存のDOMと選択をそのまま使う。
    if (this._bdDump && runtimeUnchanged && bd.path === this._bdDump.bd?.path) this._bdDump = null;
    if (this._bdDump) {
      const dumpPath = this._bdDump?.bd?.path || '';
      if (dumpPath && typeof bd !== 'undefined' && bd.path === dumpPath && Array.isArray(bd.nodes)) {
        // 同じボードを2つのパネルで開いている時、共有の bd はいま離れたパネルの最新の中身と保存の版を持つ。
        // ここで自分の古い写し（古いトピックと古い保存の版）を戻すと、もう一方のパネルの追加が消えて見え、
        // 次の保存は「別の端末で更新されています」で拒否される（拒否されなければ相手の変更を上書きする）。
        // 中身は最新のまま使い、このパネルの表示位置だけを戻す（M-014 ボード網羅テストで発見）。
        const view = this._bdDump.bd;
        ['zoom', 'panX', 'panY', 'rotation'].forEach(key => { if (view[key] !== undefined) bd[key] = view[key]; });
        if (bd.editing && typeof bdFinishEdit === 'function') bdFinishEdit();
        bd.selected = new Set();
        if (typeof bdClearConnectionSelection === 'function') bdClearConnectionSelection();
        if (typeof bdTransform === 'function') bdTransform();
        if (typeof bdRunFullRender === 'function') bdRunFullRender('board-pane-switch-same-file');
        else if (typeof bdRender === 'function') bdRender();
      } else if (typeof bdLoadState === 'function') {
        bdLoadState(this._bdDump);
      }
      this._bdDump = null;
    } else if (!this._boardLoadPending && !this._activatingForReload
        && this.state.boardPath && bd.path !== this.state.boardPath) {
      this._trackBoardLoad(bdOpenBoard(this.state.label || '', this.state.boardPath));
    } else if (!this._boardLoadPending && this.state.boardPath === bd.path
        && bd.nodes?.length && !this.el.querySelector('[data-bd-role="nodes"]')?.children.length) {
      // openBoard can load the model before navigation replaces the canvas shell.
      // The matching path skips another download; mount the retained model here.
      // 別のパネルから移ってきたボードは、カードだけを先に描く。取っ手・ライン・枠・詳細欄・コメント数・ミニマップは
      // 次のコマへ回す（既存の「付随する描画を後へ回す」仕組み）。同じ処理の中で全部描くと、全カードの書き換えと
      // 大きさの読み取りが交互に起き、タブを移すドロップが約0.2秒止まっていた。
      const deferExtras = typeof bdBeginFastBoardMutation === 'function' && typeof bdEndFastBoardMutation === 'function'
        && typeof bdScheduleBoardUpdates === 'function';
      if (deferExtras) {
        bdBeginFastBoardMutation();
        // 続けて呼ばれる右サイドバーの詳細欄の組み立ても、同じ処理の中では行わず次のコマへ回す（_syncDetailPanel）。
        this._deferDetailSync = true;
        setTimeout(() => { this._deferDetailSync = false; }, 0);
      }
      try {
        if (typeof bdRender === 'function') bdRender();
      } finally {
        if (deferExtras) bdEndFastBoardMutation();
      }
      if (typeof bdTransform === 'function') bdTransform();
    }
    // Focus in an owned editor rebinds this runtime. Toolbar rebuilding commits
    // inline edits, so keep the current toolbar while the text owns focus.
    // ビュータブ行がまだ無い画面には、文字の編集中の印が残っていても取り付ける
    // （編集中のまま別のパネルへ移したボードで、行が無いままになるのを防ぐ）。
    const lacksViewTabs = !this.el.querySelector('[data-bd-role="view-tabs"]');
    if (!this._boardLoadPending && isPaneActive && (!bd.editing || lacksViewTabs)
        && typeof MeldexBoardTopicIntegration !== 'undefined') {
      MeldexBoardTopicIntegration.mountToolbar(bd, { root: this.el });
    }
  }

  onPathRename(oldPath, newPath, options = {}) {
    const saved = this._bdDump?.bd;
    if (!saved) return; // 表示中の実体は renameAppPathReferences が更新する。
    const mapPath = path => path === oldPath ? newPath
      : typeof path === 'string' && path.startsWith(oldPath + '/') ? newPath + path.slice(oldPath.length) : path;
    const exact = saved.path === oldPath;
    if (!exact && mapPath(saved.path) === saved.path) return;
    saved.path = mapPath(saved.path);
    saved._loadedBoardPath = mapPath(saved._loadedBoardPath);
    if (exact && options.label != null) {
      saved.label = options.label;
      const writer = window.GBPathUtils?.displayTitle;
      if (writer) {
        const header = writer.write('---\n' + (saved._preservedFrontmatter || '') + '\n---\n', options.label, saved.path);
        saved._preservedFrontmatter = header.replace(/^---\n/, '').replace(/\n---\n?$/, '');
      }
      const title = this.el?.querySelector('[data-bd-control="title"]');
      if (title && !title.querySelector?.('input')) title.textContent = options.label;
    }
    if (exact && options.etag) {
      saved.lastSavedEtag = options.etag;
      const coordinator = window.MeldexDocumentSaveCoordinator;
      saved.lastSavedTransportRevision = options.transport_revision
        || coordinator?.normalizeTransportRevision?.(coordinator.currentTransportName(), options.etag) || options.etag;
    }
  }

  _syncDetailPanel() {
    // pane-bridge の _syncDetailForActivePane から呼ばれる。
    // これを実装しておくことで _clearDetailPaneShell() → switchDetailTab(null)
    // の強制タブリセットを回避し、ボードアクティブ時にユーザーが選んでいた
    // オプションタブ (file-style / board-card / board-line 等) を保持する。
    // 他ツールのタブを非表示にする（board以外のタブを隠す）
    if (typeof showNoteTabs === 'function') showNoteTabs(false);
    if (typeof showDbTabs === 'function') showDbTabs(false);
    if (typeof showCalendarDetailTabs === 'function') showCalendarDetailTabs(false);
    if (typeof showPublishDetailTab === 'function') showPublishDetailTab(false);
    if (typeof showNoteRubyDetailTab === 'function') showNoteRubyDetailTab(false);
    if (typeof hideScriptnoteDetailTabs === 'function') hideScriptnoteDetailTabs();
    const ownTab = this._ownTab();
    const boardPath = this.state.boardPath || ownTab?.path
      || ((typeof bd !== 'undefined' && bd?.path) ? bd.path : '');
    if (boardPath) {
      window.GBOptionTargetContext?.set({ path: boardPath, kind: 'board' }, 'board-open');
    }
    if (typeof bdRefreshSelectionDetails !== 'function') return;
    if (this._deferDetailSync && typeof requestAnimationFrame === 'function') {
      // 別のパネルから移ってきた直後: カードを先に見せ、詳細欄は次のコマで組み立てる。
      this._deferDetailSync = false;
      const path = bd.path;
      requestAnimationFrame(() => {
        if (this.el?.isConnected && CanvasComponent._runtimeOwner === this && bd.path === path) bdRefreshSelectionDetails(true);
      });
      return;
    }
    bdRefreshSelectionDetails(true);
  }

  deactivate() {
    super.deactivate();
    // 未保存があれば保存
    if (bd.dirty && bd.path && bd.path === (this.state.boardPath || bd.path)) {
      bdSave();
    }
    // bd の state を自分のインスタンスに dump（次 activate 時に restore する）
    if (typeof bdDumpState === 'function' && bd.path === (this.state.boardPath || bd.path)) {
      this._bdDump = bdDumpState();
    }
    // インタラクション/キーボードハンドラをクリーンアップ（documentレベルのリスナー除去）
    if (this._interactionCleanup) { this._interactionCleanup(); this._interactionCleanup = null; }
    if (this._keyboardCleanup) { this._keyboardCleanup(); this._keyboardCleanup = null; }
    _bdRestoreBoardRootIds(this.el, this.idSuffix);
    if (CanvasComponent._runtimeOwner === this) CanvasComponent._runtimeOwner = null;
  }

  destroy() {
    // イベントリスナーのクリーンアップ
    if (this._interactionCleanup) { this._interactionCleanup(); this._interactionCleanup = null; }
    if (this._keyboardCleanup) { this._keyboardCleanup(); this._keyboardCleanup = null; }
    // 未保存があれば保存
    if (bd.dirty && bd.path && bd.path === (this.state.boardPath || bd.path)) {
      bdSave();
    }
    _bdRestoreBoardRootIds(this.el, this.idSuffix);
    if (CanvasComponent._runtimeOwner === this) CanvasComponent._runtimeOwner = null;
    super.destroy();
  }

  handleKeyDown(e) {
    // キャンバスがフォーカスされていない場合でも、アクティブコンポーネントならキーを処理
    if (bd.editing) return false; // 編集中はグローバルに委譲しない
    // Ctrl+S: 保存
    if (e.ctrlKey && e.key === 's') { e.preventDefault(); bdSave(); return true; }
    // Ctrl+Z: Undo
    if (e.ctrlKey && e.key === 'z') { e.preventDefault(); bdUndo(); return true; }
    // Ctrl+Y: Redo
    if (e.ctrlKey && e.key === 'y') { e.preventDefault(); bdRedo(); return true; }
    return false;
  }

  restoreState(s) {
    super.restoreState(s);
    if (s) {
      this.state.boardPath = s.boardPath || '';
      this.state.label = s.label || '';
    }
  }

  getState() {
    return {
      boardPath: this.state.boardPath || this._bdDump?.bd?.path || (this._active ? bd.path : ''),
      label: this.state.label || this._bdDump?.bd?.label || '',
    };
  }

  async reload() {
    const path = this.state.boardPath || this._bdDump?.bd?.path || (this._active ? bd.path : '');
    if (!path || typeof bdOpenBoard !== 'function') return false;
    if (!this._isOwnPaneActive() && typeof GBLayout !== 'undefined' && typeof GBLayout.setActivePane === 'function') {
      this._activatingForReload = true;
      try {
        GBLayout.setActivePane(this.paneId, { sync: true });
      } finally {
        this._activatingForReload = false;
      }
    }
    if (!this._isOwnPaneActive()) return false;
    if (this._isOwnPaneActive()) _bdSetActiveBoardRootIds(this.el, this.idSuffix);
    const opened = await bdOpenBoard(this.state.label || this._bdDump?.bd?.label || '', path);
    if (opened === false) {
      if (this.el) this.el.dataset.loadFailed = '1';
      return false;
    }
    if (this.el) delete this.el.dataset.loadFailed;
    this._bdDump = null;
    return true;
  }

  onEmbeddedWheel(detail, event) {
    if (!this.options.embedded || typeof bd === 'undefined') return false;
    this.activate();
    if (this._boardLoadPending) return false;
    if (detail.mode === 'zoom') {
      const oldZoom = Number(bd.zoom) || 1;
      const direction = detail.deltaY > 0 ? -0.1 : 0.1;
      bd.zoom = typeof bdClampZoom === 'function'
        ? bdClampZoom(Math.round((oldZoom + direction) * 10) / 10)
        : Math.max(0.1, Math.min(4, oldZoom + direction));
      const canvas = this.el?.querySelector?.('[data-bd-role="canvas"]');
      const rect = canvas?.getBoundingClientRect?.();
      const x = Number(event?.clientX) - Number(rect?.left || 0);
      const y = Number(event?.clientY) - Number(rect?.top || 0);
      bd.panX = x - (x - (Number(bd.panX) || 0)) * (bd.zoom / oldZoom);
      bd.panY = y - (y - (Number(bd.panY) || 0)) * (bd.zoom / oldZoom);
    } else {
      bd.panX = (Number(bd.panX) || 0) - Number(detail.deltaX || 0);
      bd.panY = (Number(bd.panY) || 0) - Number(detail.deltaY || 0);
    }
    if (typeof bdTransform === 'function') bdTransform();
    if (typeof bdDumpState === 'function') this._bdDump = bdDumpState();
    return true;
  }
}

const _BD_CANONICAL_IDS = {
  canvas: 'bd-canvas',
  world: 'bd-world',
  svg: 'bd-svg',
  nodes: 'bd-nodes',
  'resize-layer': 'bd-resize-layer',
};

function _bdComponentIdSuffix(value) {
  const raw = String(value || ('bd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)));
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

function _bdCanonicalScopedId(id, suffix) {
  const raw = String(id || '');
  const scopedSuffix = suffix ? '-' + suffix : '';
  if (scopedSuffix && raw.endsWith(scopedSuffix)) return raw.slice(0, -scopedSuffix.length);
  return raw;
}

function _bdSetScopedId(el, suffix, active) {
  if (!el || !el.id) return;
  const baseId = el.dataset.bdBaseId || _bdCanonicalScopedId(el.id, suffix);
  if (!baseId || (!baseId.startsWith('bd-') && !baseId.startsWith('bdn-'))) return;
  el.dataset.bdBaseId = baseId;
  el.id = active ? baseId : (suffix ? `${baseId}-${suffix}` : baseId);
}

function _bdSetBoardRootIds(root, suffix, active) {
  if (!root) return;
  root.querySelectorAll?.('[id]')?.forEach(el => _bdSetScopedId(el, suffix, active));
  Object.entries(_BD_CANONICAL_IDS).forEach(([role, baseId]) => {
    const el = root.querySelector?.(`[data-bd-role="${role}"]`);
    if (!el) return;
    el.id = active ? baseId : `${baseId}-${suffix}`;
    el.dataset.bdBaseId = baseId;
  });
}

function _bdRestoreBoardRootIds(root, suffix) {
  _bdSetBoardRootIds(root, suffix || root?.dataset?.bdIdSuffix || '', false);
}

function _bdSetActiveBoardRootIds(root, suffix) {
  document.querySelectorAll('.gb-canvas-root').forEach(otherRoot => {
    if (otherRoot === root) return;
    _bdRestoreBoardRootIds(otherRoot, otherRoot.dataset.bdIdSuffix || '');
  });
  _bdSetBoardRootIds(root, suffix || root?.dataset?.bdIdSuffix || '', true);
}

// コンポーネントレジストリ更新（gb-tool-components.jsの定義を上書き）
registerToolComponent('board', { cls: CanvasComponent, icon: 'presentation', label: 'ボード', multi: true, requiresViewLock: false });
