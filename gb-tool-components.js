/* ==============================
   gb-tool-components.js: 全ToolComponentアダプター（v5.0 Phase B）

   各コンポーネントは既存モジュールの関数を呼び出す薄いアダプター。
   Phase C以降で段階的に内部ロジックを移行する。
   ============================== */

function _paneStateRead(key, fallbackValue) {
  if (typeof GBPaneState !== 'undefined' && typeof GBPaneState.read === 'function') {
    return GBPaneState.read(null, key, fallbackValue);
  }
  return fallbackValue;
}

function _renderLegacyToolRedirect(container, toolType, label, hint) {
  const safeToolType = esc(String(toolType || 'tool'));
  const safeLabel = esc(String(label || ''));
  const safeHint = esc(String(hint || ''));
  container.innerHTML = `<div class="gb-empty-state gb-tool-legacy-redirect" data-gb-legacy-tool-type="${safeToolType}">
    <div class="gb-empty-message">${safeLabel}</div>
    <div class="gb-empty-hint">${safeHint}</div>
    <button type="button" class="gb-btn gb-btn-primary" data-action="focus-legacy-tool" data-e2e-id="${safeToolType}-legacy-tool-focus" aria-label="${safeLabel}の既存ペインを表示">既存ペインを表示</button>
  </div>`;
  container.querySelector('[data-action="focus-legacy-tool"]')?.addEventListener('click', () => {
    const existing = (typeof GBTabs !== 'undefined' && typeof GBTabs.findPaneWithTab === 'function')
      ? GBTabs.findPaneWithTab(toolType, '')
      : null;
    if (existing && typeof GBTabs.activateTab === 'function') {
      GBTabs.activateTab(existing.paneId, existing.tabId);
    } else if (typeof showStatus === 'function') {
      showStatus(`${label}の既存ペインが見つかりません`, true);
    }
  });
}

// === OutlinerComponent ===
class OutlinerComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-outliner';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    _renderLegacyToolRedirect(this.el, 'outliner', 'フォルダツリー', '固定IDを持つ既存ツリーを複製せず、既存ペインを再利用します。');
    return this.el;
  }

  activate() {
    super.activate();
    if (typeof loadOutliner === 'function') loadOutliner();
  }

  getDetailContent() { return null; }
}

// === DatabaseComponent ===
class DatabaseComponent extends ToolComponent {
  constructor(paneId, tabId, options) {
    super(paneId, tabId);
    this.options = options || {};
    this._embeddedSheet = null;
  }

  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-database';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  mount(container) {
    if (this.options.embedded && window.MeldexProductionSheetEmbed?.create) {
      this.el = document.createElement('div');
      this.el.className = 'gb-tool-database gb-tool-database-embedded';
      this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;';
      container.appendChild(this.el);
      this._mounted = true;
      this._embeddedSheet = window.MeldexProductionSheetEmbed.create({ idSuffix: this.tabId });
      this._embeddedSheet.mount(this.el);
      return;
    }
    super.mount(container);
  }

  activate() {
    super.activate();
    if (this._embeddedSheet && this.state.dbPath) {
      this._embeddedSheet.open(this.state.dbPath, { silent: true, skipViewPersistence: true });
      return;
    }
    if (this.state.dbPath && typeof selectDatabase === 'function') {
      selectDatabase(this.state.dbPath);
    }
  }

  restoreState(s) {
    super.restoreState(s);
    if (s && s.dbPath) this.state.dbPath = s.dbPath;
  }

  getState() {
    return { dbPath: this.state.dbPath || this._embeddedSheet?.getCurrentPath?.() || _paneStateRead('dbPath', '') };
  }

  destroy() {
    this._embeddedSheet?.destroy?.();
    this._embeddedSheet = null;
    super.destroy();
  }

  getDetailContent() {
    // アクティブエントリの情報を返す
    const entityPath = _paneStateRead('entityPath', '');
    if (entityPath) {
      return { type: 'entity', path: entityPath };
    }
    return null;
  }
}

// === EditorComponent ===
class EditorComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-editor';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  activate() {
    super.activate();
    if (this.state.pagePath && typeof openPage === 'function') {
      openPage(this.state.label || '', this.state.pagePath);
    }
  }

  restoreState(s) {
    super.restoreState(s);
    if (s) {
      this.state.pagePath = s.pagePath || '';
      this.state.label = s.label || '';
    }
  }

  getState() {
    return {
      pagePath: this.state.pagePath || _paneStateRead('pagePath', ''),
      label: this.state.label || '',
    };
  }
}

// === CanvasComponent → gb-tool-canvas.js に移行済み (Phase C) ===

// === CalendarComponent → gb-tool-calendar.js + gb-tool-calendar-views.js に移行済み (Phase C) ===

// === ChatComponent ===
class ChatComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-chat';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    _renderLegacyToolRedirect(this.el, 'chat', 'チャット', '既存のチャットペインを使う構成に揃え、重複IDのクローンを作りません。');
    return this.el;
  }
}

// === AnnotationComponent ===
class AnnotationComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-annotation';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  activate() {
    super.activate();
    if (typeof loadAnnotations === 'function') loadAnnotations();
  }
}

// === HistoryComponent ===
class HistoryComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-history';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  activate() {
    super.activate();
    if (typeof renderHistoryList === 'function') renderHistoryList();
  }
}

// === DetailComponent ===
class DetailComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-detail';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  activate() {
    super.activate();
    // アクティブペインのコンテンツに応じて詳細を表示
    this._updateFromActivePane();
  }

  _updateFromActivePane() {
    const activeTab = GBTabs.getActiveTab(GBLayout.activePane);
    if (!activeTab) return;
    const component = getComponentInstance(activeTab.id);
    if (component && typeof component.getDetailContent === 'function') {
      const detail = component.getDetailContent();
      if (detail && this.el) {
        // 詳細コンテンツをレンダリング
      }
    }
  }
}

function _railContextSnapshot() {
  const ctx = window.GBOptionTargetContext?.get?.() || { targets: [], selectionRevision: 0, origin: '' };
  return {
    ...ctx,
    targets: Array.isArray(ctx.targets) ? ctx.targets.map(target => ({ ...target })) : [],
  };
}

function _railTargetStyleContext(target) {
  const kind = String(target?.kind || '').toLowerCase();
  if (kind === 'database' || kind === 'entity' || kind === 'db') return 'db';
  if (kind === 'folder') return 'folder';
  if (kind === 'board') return 'board';
  if (kind === 'scriptnote' || kind === 'scenario') return 'scriptnote';
  if (kind === 'calendar') return 'calendar';
  if (kind === 'page' || kind === 'note') return 'page';
  const path = String(target?.contextPath || target?.path || '').toLowerCase();
  if (path.endsWith('.board') || path.endsWith('.board.json')) return 'board';
  if (path.endsWith('.scenario') || path.endsWith('.scenario.json')) return 'scriptnote';
  return null;
}

function _railNormalizeTargetPath(value) {
  const fileId = typeof _pathToFileId === 'function' ? _pathToFileId(value) : '';
  if (fileId) return fileId;
  return String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').toLocaleLowerCase();
}

function _railActiveStylePath(ctx) {
  const appState = typeof state !== 'undefined' ? state : null;
  if (ctx === 'page') return appState?.currentPagePath || document.getElementById('page-content')?.dataset?.path || '';
  if (ctx === 'folder') return typeof _folderPath !== 'undefined' ? _folderPath : '';
  if (ctx === 'board') return (typeof bd !== 'undefined' && bd?.path) || appState?.currentBoardPath || '';
  if (ctx === 'db') return appState?.currentDbPath || '';
  if (ctx === 'scriptnote') return typeof _getScriptNoteEditorForFileStyle === 'function'
    ? (_getScriptNoteEditorForFileStyle()?._path || '') : '';
  return '';
}

function _railStyleIsReadOnly(ctx) {
  if (ctx === 'board' && typeof bd !== 'undefined') return bd?.readOnly === true;
  if (ctx === 'scriptnote' && typeof _getScriptNoteEditorForFileStyle === 'function') {
    const editor = _getScriptNoteEditorForFileStyle();
    return editor?.readOnly === true || editor?._readOnly === true;
  }
  return false;
}

function _railTargetHeaderHtml(path, scopeLabel) {
  const descriptor = window.GBOptionTargetContext?.describe?.(
    path ? { targets: [{ path }], selectionRevision: 0, origin: 'version-tab' } : { targets: [] },
    scopeLabel ? { scopeLabel } : undefined,
  ) || {
    label: scopeLabel || (String(path || '').replace(/\\/g, '/').split('/').pop() || 'ファイルが選択されていません'),
    title: scopeLabel || path || 'ファイルが選択されていません',
    kind: scopeLabel ? 'scope' : (path ? 'file' : 'empty'),
  };
  return `<div class="gb-context-target-header" data-context-target-header="1" data-target-kind="${esc(descriptor.kind || 'file')}" title="${esc(descriptor.title || descriptor.label || '')}" aria-label="現在の対象: ${esc(descriptor.label || '')}"><span class="gb-context-target-header__caption">現在の対象</span><span class="gb-context-target-header__name">${esc(descriptor.label || '')}</span></div>`;
}

class ContextRailComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = `gb-tool-context-rail gb-tool-${this.constructor.toolType || 'context'}`;
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;';
    this.targetHeaderEl = document.createElement('div');
    this.targetHeaderEl.className = 'gb-context-target-header';
    this.targetHeaderEl.dataset.contextTargetHeader = '1';
    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'gb-context-target-body';
    this.el.append(this.targetHeaderEl, this.bodyEl);
    this._deferredWhileHidden = false;
    this._onTargetChanged = () => this.renderTarget();
    this._onRightRailRevealed = () => { if (this._deferredWhileHidden) this.renderTarget(); };
    document.addEventListener('meldex:option-target-changed', this._onTargetChanged);
    document.addEventListener('meldex:right-rail-revealed', this._onRightRailRevealed);
    return this.el;
  }

  _targetHeaderHtml(path, scopeLabel) {
    return _railTargetHeaderHtml(path, scopeLabel);
  }

  activate() {
    super.activate();
    this.renderTarget();
  }

  destroy() {
    document.removeEventListener('meldex:option-target-changed', this._onTargetChanged);
    document.removeEventListener('meldex:right-rail-revealed', this._onRightRailRevealed);
    this._onTargetChanged = null;
    this._onRightRailRevealed = null;
    super.destroy();
  }

  _renderTargetHeader(ctx, options) {
    if (!this.targetHeaderEl) return;
    if (this.constructor.hideTargetHeader) {
      this.targetHeaderEl.hidden = true;
      return;
    }
    const descriptor = window.GBOptionTargetContext?.describe?.(ctx, options) || {
      label: 'ファイルが選択されていません',
      title: 'ファイルが選択されていません',
      kind: 'empty',
      count: 0,
      path: '',
    };
    this.targetHeaderEl.hidden = false;
    this.targetHeaderEl.dataset.targetKind = descriptor.kind || 'file';
    this.targetHeaderEl.dataset.targetCount = String(descriptor.count || 0);
    this.targetHeaderEl.dataset.targetPath = descriptor.path || '';
    this.targetHeaderEl.title = descriptor.title || descriptor.label || '';
    this.targetHeaderEl.setAttribute('aria-label', `現在の対象: ${descriptor.label || ''}`);
    this.targetHeaderEl.innerHTML = `<span class="gb-context-target-header__caption">現在の対象</span><span class="gb-context-target-header__name">${esc(descriptor.label || '')}</span>`;
  }

  _empty(message) {
    if (this.bodyEl) this.bodyEl.innerHTML = `<div class="gb-empty-placeholder">${esc(message)}</div>`;
  }
}

class InformationComponent extends ContextRailComponent {
  static toolType = 'information';
  static hideTargetHeader = true;

  async renderTarget() {
    if (!this.el) return;
    if (this.el.isConnected && (
      this._active === false
      || !this.el.getClientRects().length
      || this.el.closest('#mn-right-drawer:not(.open)')
    )) {
      this._deferredWhileHidden = true;
      return;
    }
    this._deferredWhileHidden = false;
    const ctx = _railContextSnapshot();
    if (window.MeldexEmbeddedMetadata?.hasPendingMemos?.()) {
      if (await window.MeldexEmbeddedMetadata.flushPendingMemos() === false) return false;
      if (!this.el || window.GBOptionTargetContext?.isCurrentRevision?.(ctx.selectionRevision) === false) return false;
    }
    this._renderTargetHeader(ctx);
    window.MeldexFileInfoPanel?.cancel?.(this.bodyEl);
    const target = ctx.targets[0];
    if (!target) return this._empty('ファイルまたはフォルダを選択してください');
    if (ctx.targets.length > 1 && window.MeldexFolderMultiInfo?.renderInto) {
      return window.MeldexFolderMultiInfo.renderInto(this.bodyEl, ctx.targets.map(item => ({
        ...item, path: item.contextPath || item.path, type: item.kind || 'file',
      })), { includeFolders: true, isCurrent: () => window.GBOptionTargetContext?.isCurrentRevision?.(ctx.selectionRevision) !== false });
    }
    const path = target.contextPath || target.path;
    if (!window.MeldexFileInfoPanel?.renderInto) return this._empty('プロパティパネルを読み込めませんでした');
    const isCurrent = () => window.GBOptionTargetContext?.isCurrentRevision?.(ctx.selectionRevision) !== false;
    const rendered = window.MeldexFileInfoPanel.renderInto(this.bodyEl, path, {
      kind: target.kind || 'file',
      type: target.kind || 'file',
      isCurrent,
    });
    // ボードの時は、ボードのリンクを開く設定（ファイルを開く場所・選ぶとサブパネルに表示）も出す。
    if ((target.kind === 'board' || ctx.origin === 'board-selection') && window.MeldexBoardInfoPanel?.appendOpenTargetSettings) {
      const bodyEl = this.bodyEl;
      void Promise.resolve(rendered).catch(() => null).then(() => {
        if (this.bodyEl === bodyEl && bodyEl?.isConnected && isCurrent()) window.MeldexBoardInfoPanel.appendOpenTargetSettings(bodyEl);
      });
    }
  }
}

class BacklinksComponent extends ContextRailComponent {
  static toolType = 'backlinks';

  renderTarget() {
    // 折り畳んだドックはDOMに残り、対象変更イベントだけは届く。
    if (!this._active || !this.el?.isConnected || !this.el.getClientRects().length
        || this.el.closest('#mn-right-drawer:not(.open)')) {
      this._deferredWhileHidden = true;
      return;
    }
    this._deferredWhileHidden = false;
    const ctx = _railContextSnapshot();
    this._renderTargetHeader(ctx);
    if (ctx.targets[0]?.kind === 'folder') return this._empty('フォルダそのものはバックリンクの対象外です');
    if (!window.GbBacklinks?.render) return this._empty('バックリンクを読み込めませんでした');
    void window.GbBacklinks.render(ctx, this.bodyEl);
  }
}

class FileThemeComponent extends ContextRailComponent {
  static toolType = 'file-theme';

  renderTarget() {
    if (!this.el) return;
    const snapshot = _railContextSnapshot();
    const activeTab = typeof GBTabs !== 'undefined' && typeof GBLayout !== 'undefined'
      ? GBTabs.getActiveTab?.(GBLayout.activePane) : null;
    const calendarScope = (window.isCalendarStyleContextActive?.() || activeTab?.type === 'calendar') && !snapshot.targets.length;
    this._renderTargetHeader(snapshot, calendarScope ? { scopeLabel: 'スケジュール全体' } : undefined);
    const target = calendarScope ? { kind: 'calendar', path: '' } : snapshot.targets[0];
    this.el.dataset.fileThemeState = 'empty';
    this.el.dataset.fileThemeTargetPath = target?.contextPath || target?.path || '';
    this.el.dataset.fileThemeTargetKind = target?.kind || '';
    if (!calendarScope && snapshot.targets.length > 1) return this._empty('テーマを編集する対象を1件だけ選択してください');
    if (!target) return this._empty('テーマを設定するファイルまたはフォルダを選択してください');
    const ctx = _railTargetStyleContext(target);
    if (!ctx) return this._empty('この種類はファイル別テーマに対応していません。対応するノート、シート、ボード、シナリオ、カレンダー、フォルダを開いてください');
    const targetPath = target.contextPath || target.path || '';
    const activePath = _railActiveStylePath(ctx);
    if (activePath && targetPath && _railNormalizeTargetPath(activePath) !== _railNormalizeTargetPath(targetPath)) {
      this.el.dataset.fileThemeState = 'target-mismatch';
      return this._empty('選択対象が現在の編集画面と一致しません。対象を開いてからテーマを編集してください');
    }
    if (typeof window.renderFileStyleTab !== 'function') return this._empty('テーマ設定を読み込めませんでした。画面を再読み込みしてください');
    const noteHost = ctx === 'page' ? (window.GBEditorHost?.element('page-content') || document.getElementById('page-content')) : null;
    const databaseLoading = ctx === 'db' && typeof _currentPaneState === 'function' && !!_currentPaneState()?._selectDatabaseInFlight;
    const folderLoading = ctx === 'folder' && (typeof _folderPath === 'undefined' || !_folderPath
      || (typeof _folderGridEl === 'function' && _folderGridEl()?.getAttribute('aria-busy') === 'true'));
    const boardLoading = ctx === 'board' && (typeof bd === 'undefined' || !bd?.path
      || (typeof CanvasComponent !== 'undefined' && !!CanvasComponent._lastRuntimeOwner?._boardLoadPending));
    if ((ctx === 'page' && (!noteHost || noteHost.dataset.loadPending === '1'))
      || (ctx === 'db' && (!state?.dbMetadata || databaseLoading)) || boardLoading || folderLoading) {
      this.el.dataset.fileThemeState = 'loading';
      return this._empty('読み込み中...');
    }
    const readOnly = _railStyleIsReadOnly(ctx);
    const renderKey = `${ctx}:${_railNormalizeTargetPath(activePath || targetPath)}:${readOnly}`;
    const bindingCurrent = readOnly || [...this.bodyEl.querySelectorAll('.gb-fmt-popup-row')]
      .every(row => row._fsAdapter?.isCurrent?.() !== false);
    if (this._fileThemeRenderKey === renderKey && bindingCurrent && this.bodyEl.querySelector(`[data-file-theme-panel="${ctx}"]`)) {
      if (typeof _fsSyncThemeSelect === 'function') _fsSyncThemeSelect(ctx);
      this.el.dataset.fileThemeState = readOnly ? 'read-only' : 'ready';
      return;
    }
    try {
      window.renderFileStyleTab(ctx, this.bodyEl);
      if ((!calendarScope && !snapshot.targets.length) || window.GBOptionTargetContext?.isCurrentRevision?.(snapshot.selectionRevision) === false) return;
      const hasThemePanel = !!this.bodyEl.querySelector('[data-file-theme-panel]');
      const hasStyleFields = !!this.bodyEl.querySelector('.gb-section--detail, [data-fs-theme-select]');
      if (!hasThemePanel && !hasStyleFields) {
        this.el.dataset.fileThemeState = 'unavailable';
        return this._empty('現在の対象のテーマ設定を読み込めませんでした。対象を開き直すか、画面を再読み込みしてください');
      }
      this._fileThemeRenderKey = renderKey;
      if (readOnly) {
        const notice = document.createElement('div'); notice.className = 'gb-section-desc';
        notice.dataset.fileThemeReadOnly = '1'; notice.textContent = '読み取り専用のため、テーマ設定は表示のみです';
        this.bodyEl.firstElementChild?.prepend?.(notice);
        this.bodyEl.querySelectorAll('button, input, select, textarea').forEach(control => { control.disabled = true; });
        this.el.dataset.fileThemeState = 'read-only';
      } else {
        this.el.dataset.fileThemeState = 'ready';
      }
    } catch (error) {
      this.el.dataset.fileThemeState = 'error';
      this._empty(`テーマ設定を表示できませんでした: ${error?.message || '不明なエラー'}`);
    }
  }
}

function _refreshFileThemeTargetBindings() {
  if (typeof forEachComponent !== 'function') return;
  forEachComponent(component => {
    if (component?._active && component.constructor?.toolType === 'file-theme') component.renderTarget();
  });
}

// === FolderComponent ===
class FolderComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-folder';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  activate() {
    super.activate();
    if (this.state.folderPath && typeof openFolder === 'function') {
      openFolder(this.state.label || '', this.state.folderPath);
    }
  }

  restoreState(s) {
    super.restoreState(s);
    if (s) {
      this.state.folderPath = s.folderPath || '';
      this.state.label = s.label || '';
    }
  }

  getState() {
    return { folderPath: this.state.folderPath, label: this.state.label };
  }
}

// === MediaComponent ===
class MediaComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-media';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:auto;align-items:center;justify-content:center;background:var(--preview-bg,var(--content-bg,var(--bg)));padding:16px;';
    return this.el;
  }

  activate() {
    super.activate();
    if (this.state.mediaPath && typeof openMedia === 'function') {
      openMedia(this.state.label || '', this.state.mediaPath, this.state.mediaType || 'image');
    }
  }

  restoreState(s) {
    super.restoreState(s);
    if (s) {
      this.state.mediaPath = s.mediaPath || '';
      this.state.mediaType = s.mediaType || 'image';
      this.state.label = s.label || '';
    }
  }

  getState() {
    return { mediaPath: this.state.mediaPath, mediaType: this.state.mediaType, label: this.state.label };
  }
}

// === CompareComponent ===
class CompareComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-compare';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }
}

// === VersionComponent ===
// バージョン管理パネルの絞り込みのうち、制作進行の日次記録だけは対象ファイルではなく
// ワークスペースの記録を見る（制作タスク実績時間の計画書 §7.2）。
const PRODUCTION_DAILY_KIND = 'production-daily';

function _prepareFormVersionRead(path, state = {}, offset = 0) {
  if (!/\.mel-form$/i.test(String(path || ''))) return null;
  const kind = state.timelineKind || 'named,auto,edit';
  if (kind === PRODUCTION_DAILY_KIND) return null;
  const params = new URLSearchParams({ target_path: path, kinds: kind, limit: '200', offset: String(offset || 0) });
  if (state.timelineActorKind) params.set('actor_kind', state.timelineActorKind);
  const query = params.toString();
  // Begin before mounting the rail, retaining list -> timeline order because
  // listing may migrate legacy versions. Every rejection stays handled even
  // when the user leaves before the prepared result is consumed.
  const prepared = { path, query };
  if (globalThis.MeldexExportSave?.isBrowserDataContext?.()) {
    // Cloud's timeline reconciles pending edits before listing restore points.
    // Return that complete list with the filtered timeline, rather than reading
    // the same management documents once here and again inside the timeline.
    const shared = apiFetch('/version-panel/timeline?' + query + '&include_file_versions=1', { foreground: true });
    prepared.reads = Promise.allSettled([shared.then(value => {
      if (!Array.isArray(value?.file_versions)) throw new Error('フォームの保存版一覧を取得できません');
      return value.file_versions;
    }), shared]).then(results => prepared.results = results);
    return prepared;
  }
  prepared.reads = Promise.allSettled([
    apiFetch('/version/list?path=' + encodeURIComponent(path), { silentError: true, foreground: true }),
  ]).then(async ([versions]) => {
    const [timeline] = await Promise.allSettled([apiFetch('/version-panel/timeline?' + query, { foreground: true })]);
    return prepared.results = [versions, timeline];
  });
  return prepared;
}

class VersionComponent extends ToolComponent {
  destroy() {
    this._destroyed = true;
    super.destroy();
  }

  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-version';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    return this.el;
  }

  _getTabPath() {
    // tabId からタブオブジェクトを探してパスを取得
    if (typeof GBLayout !== 'undefined') {
      const allPanes = GBLayout.getAllPanes(GBLayout.root);
      for (const pane of allPanes) {
        const tab = (pane.tabs || []).find(t => t.id === this.tabId);
        if (tab) return tab.path || '';
      }
    }
    return '';
  }

  activate() {
    super.activate();
    let path = this._getTabPath() || this.state.versionPath || '';
    // 開く入口（注釈の保存点など）がタブの記録へ書いた種類を優先する。部品自身の古い種類を使うと、
    // 「ファイル#page=N」の注釈対象をファイルの版として問い合わせ、見つからない通知を出していた。
    const ownTab = typeof GBLayout !== 'undefined'
      ? GBLayout.getAllPanes(GBLayout.root).flatMap(pane => pane.tabs || []).find(tab => tab.id === this.tabId) : null;
    let vType = ownTab?.state?.versionType || this.state.versionType || 'file';
    // The fixed rail starts with an untargeted tab. It follows the last editor,
    // while versions explicitly opened for a path retain their pinned target.
    if ((!path || this.state.versionFollow) && typeof _getCurrentVersionTarget === 'function') {
      const target = _getCurrentVersionTarget();
      // 同じファイルの間は、利用者が選んだ種類（注釈の保存点など）を保つ。表示し直すたびに
      // 既定の「ファイルの版」へ戻していた（2026-11-24。右サイドバーの追従と同じ扱い）。
      // PDFの注釈は「ファイル#page=N」を対象にするため、ページ指定を除いたファイルで比べる。
      const fileOf = value => String(value || '').replace(/#page=\d+$/i, '');
      const samePath = !!(target?.path && path && fileOf(target.path) === fileOf(path));
      const folderTypeChanged = (target?.type === 'folder') !== (vType === 'folder');
      if (target?.path && (!samePath || folderTypeChanged)) {
        path = target?.path || path;
        vType = target?.type || vType;
      }
      this.state.versionFollow = true;
      const tab = GBLayout.getAllPanes(GBLayout.root).flatMap(pane => pane.tabs || []).find(tab => tab.id === this.tabId);
      if (tab) {
        tab.path = path;
        tab.state = { ...(tab.state || {}), versionPath: path, versionType: vType, versionFollow: true };
      }
    }
    if (path) {
      this._loadVersions(path, vType);
    } else {
      this._renderNoTargetView();
    }
  }

  // 対象ファイルが無い状態の表示。制作進行の日次記録は対象ファイルに依存しないため、
  // その絞り込みを選んでいる間は対象未指定でも一覧を出す。
  _renderNoTargetView() {
    if (!this.el) return;
    this._loadSeq = (this._loadSeq || 0) + 1;
    this._timelineEntries = [];
    this._timelineTotal = 0;
    if ((this.state.timelineKind || '') === PRODUCTION_DAILY_KIND) {
      this._timelineEntries = [];
      this.el.innerHTML = `${_railTargetHeaderHtml('', '制作進行の日次記録')}<div class="gb-tool-version-body" style="padding:12px;overflow:auto;">
        ${this._buildTimelineHtml('', 'file', [])}
      </div>`;
      this._bindVersionActions();
      this._mountProductionDailyRecords();
      return;
    }
    this.el.innerHTML = `${_railTargetHeaderHtml('')}<div class="gb-tool-version-body" style="padding:12px;overflow:auto;">
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
        <span style="margin-left:auto;color:var(--fg2);display:inline-flex;align-items:center;gap:4px;">${typeof lucide === 'function' ? lucide('filter', 12) : ''}</span>
        ${this._buildKindFilterHtml(this.state.timelineKind || 'named,auto,edit')}
      </div>
      <div class="gb-empty-state" style="padding:24px;">
        <div class="gb-empty-icon">${typeof lucide === 'function' ? lucide('gitBranch', 48) : ''}</div>
        <div class="gb-empty-message">バージョン管理</div>
        <div class="gb-empty-hint">ファイルまたはフォルダを開いてからバージョン管理を使用してください（「制作進行の日次記録」はファイルを開かなくても見られます）</div>
      </div>
    </div>`;
    this._bindVersionActions();
  }

  _mountProductionDailyRecords() {
    const host = this.el?.querySelector('[data-production-daily-host]');
    if (!host) return;
    const Panel = typeof window !== 'undefined' ? window.MeldexProductionDailySnapshotPanel : null;
    if (typeof Panel !== 'function') {
      host.textContent = '制作進行の日次記録を読み込めませんでした';
      return;
    }
    if (!this._productionDailyPanel) this._productionDailyPanel = new Panel();
    const panel = this._productionDailyPanel;
    const showList = () => {
      panel.renderSnapshotList(host, {
        onSelectSnapshot: (snap, compareSnapshot) => {
          panel.renderDayView(host, snap, { compareSnapshot, onBack: showList });
        },
      });
    };
    showList();
  }

  async _loadVersions(path, vType, prefetched) {
    prefetched = prefetched || VersionComponent._preparedFormReads?.get(this.tabId);
    const loadSeq = (this._loadSeq || 0) + 1;
    this._loadSeq = loadSeq;
    // 旧レイアウトに残ったチャット用タブも履歴を取得しない。
    if (/(^|\/)_chat\/llm(?:\/|$)/i.test(String(path || '').replace(/\\/g, '/'))) {
      if (this.el) this.el.textContent = 'チャットはバージョン管理の対象外です';
      setTimeout(() => {
        if (typeof GBLayout === 'undefined' || typeof GBTabs === 'undefined') return;
        const pane = GBLayout.getAllPanes(GBLayout.root).find(item => (item.tabs || []).some(tab => tab.id === this.tabId));
        const tab = pane?.tabs.find(item => item.id === this.tabId);
        const currentPath = String(tab?.path || tab?.state?.versionPath || '').replace(/\\/g, '/');
        if (!pane || GBLayout.isFixedRailPane?.(pane.id) || GBLayout.isPaneLocked?.(pane.id)
            || !/(^|\/)_chat\/llm(?:\/|$)/i.test(currentPath)) return;
        Promise.resolve(GBTabs.closeTab(pane.id, this.tabId)).catch(() => {});
      }, 0);
      return;
    }
    if (this.state.versionPath !== path || this.state.versionType !== vType) this._timelineOffset = 0;
    this.state.versionPath = path;
    this.state.versionType = vType;
    if (!this.el || this._destroyed) return;
    this.el.innerHTML = `${_railTargetHeaderHtml(path)}<div class="gb-history-loading" style="padding:16px;color:var(--fg2);">読み込み中...</div>`;
    if (vType === 'annotations') {
      let versions = [];
      try {
        versions = await apiFetch('/annotations/versions?target=' + encodeURIComponent(path), { silentError: true });
      } catch (error) {
        if (this._destroyed || this._loadSeq !== loadSeq || !this.el) return;
        this.el.innerHTML = _railTargetHeaderHtml(path) + this._loadErrorHtml(path, vType, ['アノテートバージョン: ' + (error?.message || '取得失敗')]);
        this._bindVersionActions();
        return;
      }
      if (this._destroyed || this._loadSeq !== loadSeq || !this.el) return;
      this._timelineEntries = [];
      this.el.innerHTML = _railTargetHeaderHtml(path) + this._buildAnnotationVersionsHtml(path, versions);
      this._bindVersionActions();
      return;
    }
    const isFolder = vType === 'folder';
    const isDb = vType === 'db';
    const timelineKind = this.state.timelineKind || 'named,auto,edit';
    const timelineActorKind = this.state.timelineActorKind || '';
    const params = new URLSearchParams({ target_path: path, kinds: timelineKind, limit: '200', offset: String(this._timelineOffset || 0) });
    if (timelineActorKind) params.set('actor_kind', timelineActorKind);
    const prepared = vType === 'file' && prefetched?.path === path && prefetched.query === params.toString() ? prefetched : null;
    this._preparedFormRead = prepared;
    this._preparedFormReadSeq = prepared ? loadSeq : null;
    // ファイル編集中(file/db)はファイルバージョンのみ、フォルダ選択中はフォルダバージョンのみを取得・表示する
    let versions = [];
    let folderVersions = [];
    let timeline = { entries: [] };
    const errors = [];
    const folderPath = isFolder ? path : '';
    if (timelineKind === PRODUCTION_DAILY_KIND) {
      // 日次記録はファイル版の取得失敗や待ち時間に依存させない。
    } else if (isFolder) {
      try {
        folderVersions = await apiFetch('/version/list-folder?path=' + encodeURIComponent(path));
      } catch (error) { errors.push('フォルダバージョン: ' + (error?.message || '取得失敗')); }
    } else {
      try {
        if (prepared) {
          const result = (prepared.results || await prepared.reads)[0];
          if (result.status === 'rejected') throw result.reason;
          versions = result.value;
        } else versions = await apiFetch((isDb ? '/version/list-db' : '/version/list') + '?path=' + encodeURIComponent(path), { silentError: true });
      } catch (error) {
        // SQLite内のトピックは論理パスを持つが、個別のMarkdownファイルは無い。
        // 実在するトピックと確認できた場合だけ、保存先のシートの版を表示する。
        const selected = typeof state !== 'undefined' ? state.currentEntityPath : '';
        if (!isDb && error?.status === 404 && selected === path && /\.md$/i.test(path)) {
          try {
            const entity = await apiFetch('/entity?path=' + encodeURIComponent(path), { silentError: true });
            if (this._destroyed || this._loadSeq !== loadSeq || !this.el || state.currentEntityPath !== path) return;
            const parent = String(path).replace(/\\/g, '/').replace(/\/[^/]+$/, '');
            if (entity?.path === path && Number.isInteger(entity.revision) && entity.revision >= 0 && parent && parent !== path) {
              window._meldexEntityVersionTarget = { path, dbPath: parent, sequence: window._selectEntityLoadSeq };
              if (typeof GBLayout !== 'undefined') {
                const tab = GBLayout.getAllPanes(GBLayout.root).flatMap(pane => pane.tabs || []).find(item => item.id === this.tabId);
                if (tab) {
                  tab.path = parent;
                  tab.state = { ...(tab.state || {}), versionPath: parent, versionType: 'db' };
                }
              }
              return this._loadVersions(parent, 'db');
            }
          } catch (_) { /* 実際の不在・読込失敗は元のエラーとして表示する。 */ }
        }
        errors.push('ファイルバージョン: ' + (error?.message || '取得失敗'));
      }
    }
    if (this._destroyed || this._loadSeq !== loadSeq || !this.el) return;
    // 制作進行の日次記録は対象ファイルに紐づかないため、タイムラインAPIは呼ばない
    if (timelineKind !== PRODUCTION_DAILY_KIND) {
      try {
        if (prepared) {
          const result = (prepared.results || await prepared.reads)[1];
          if (result.status === 'rejected') throw result.reason;
          timeline = result.value;
        } else timeline = await apiFetch('/version-panel/timeline?' + params.toString());
      } catch (error) { errors.push('タイムライン: ' + (error?.message || '取得失敗')); }
    }
    if (this._destroyed || this._loadSeq !== loadSeq || !this.el) return;
    this._timelineEntries = Array.isArray(timeline?.entries) ? timeline.entries : [];
    this._timelineTotal = Number(timeline?.total || this._timelineEntries.length);
    this.el.innerHTML = _railTargetHeaderHtml(path, timelineKind === PRODUCTION_DAILY_KIND ? '制作進行の日次記録' : '')
      + (errors.length ? this._loadErrorHtml(path, vType, errors) : '')
      + this._buildHtml(path, vType, versions, folderPath, folderVersions, this._timelineEntries);
    this._bindVersionActions();
    if (timelineKind === PRODUCTION_DAILY_KIND) this._mountProductionDailyRecords();
  }

  _loadErrorHtml(path, vType, errors) {
    return `<div role="alert" class="gb-version-load-error" style="padding:8px;">一覧の一部を読み込めませんでした。<br>${errors.map(esc).join('<br>')}
      <button class="gb-btn gb-btn-sm" ${this._versionButtonAttrs('refresh', path, '', vType, 'retry')}>再読み込み</button></div>`;
  }

  _syncVersionBusy() {
    if (!this.el) return;
    this.el.setAttribute('aria-busy', String(!!this._actionBusy));
    this.el.querySelectorAll('[data-version-action]').forEach(button => { button.disabled = !!this._actionBusy; });
  }

  async _runVersionAction(action, path, versionName, vType) {
    if (this._actionBusy || this._destroyed) return;
    const calls = {
      showFolderFiles: () => showFolderVersionFiles(path, versionName),
      restoreFolder: () => restoreFolderVersion(path, versionName),
      deleteFolder: () => deleteFolderVersion(path, versionName),
      promoteFolder: () => this._promoteFolderVersion(path, versionName),
      timelineShowFolderFiles: () => showFolderVersionFiles(path, versionName),
      timelineRestoreFolder: () => restoreFolderVersion(path, versionName),
      timelineDeleteFolder: () => deleteFolderVersion(path, versionName),
      timelinePromoteFolder: () => this._promoteFolderVersion(path, versionName),
      saveFolder: () => saveFolderVersion(path),
      saveCurrent: () => (vType === 'folder' ? saveFolderVersion(path) : saveManualVersion(path, vType)),
      preview: () => previewVersion(path, versionName, vType),
      compare: () => compareVersion(path, versionName, vType),
      restore: () => restoreVersion(path, versionName, vType),
      delete: () => deleteVersion(path, versionName, vType),
      timelinePreview: () => previewVersion(path, versionName, vType),
      timelineCompare: () => compareVersion(path, versionName, vType),
      timelineRestore: () => restoreVersion(path, versionName, vType),
      timelineDelete: () => deleteVersion(path, versionName, vType),
      save: () => saveManualVersion(path, vType),
      refresh: () => this._loadVersions(this.state.versionPath || path, this.state.versionType || vType),
      timelinePrevious: () => { this._timelineOffset = Math.max(0, (this._timelineOffset || 0) - 200); return this._loadVersions(path, vType); },
      timelineNext: () => { this._timelineOffset = (this._timelineOffset || 0) + 200; return this._loadVersions(path, vType); },
      annotationSave: () => this._saveAnnotationVersion(path),
      annotationPreview: () => this._showAnnotationVersion(path, versionName, false),
      annotationCompare: () => this._showAnnotationVersion(path, versionName, true),
      annotationRestore: () => this._restoreAnnotationVersion(path, versionName),
      annotationDelete: () => this._deleteAnnotationVersion(path, versionName),
    };
    const fn = calls[action];
    if (!fn) return;
    this._actionBusy = true;
    this._syncVersionBusy();
    try {
      const result = await fn();
      const reloadActions = new Set([
        'save', 'saveCurrent', 'restore', 'delete', 'saveFolder', 'restoreFolder', 'deleteFolder', 'promoteFolder',
        'timelineRestore', 'timelineDelete', 'timelineRestoreFolder', 'timelineDeleteFolder', 'timelinePromoteFolder',
        'annotationSave', 'annotationRestore', 'annotationDelete',
      ]);
      if (reloadActions.has(action) && result !== false && !this._destroyed) {
        const reloadPath = this.state.versionPath || path;
        const reloadType = this.state.versionType || vType || 'file';
        if (reloadPath) await this._loadVersions(reloadPath, reloadType);
      }
    } catch (error) {
      if (typeof showStatus === 'function') {
        if (vType === 'annotations') showStatus('注釈の保存点を操作できませんでした。保存先や現在の対象を確認して、もう一度試してください', true);
        else showStatus('バージョン操作に失敗しました: ' + (error?.message || ''), true);
      }
    } finally {
      this._actionBusy = false;
      this._syncVersionBusy();
    }
  }

  async _saveAnnotationVersion(path) {
    const defaultLabel = '保存_' + new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    const label = await cfPrompt('アノテートバージョン名:', defaultLabel);
    if (label === null || !String(label).trim()) return false;
    await apiPost('/annotations/versions/save', { target: path, label: String(label).trim() }, { silentError: true, requireRemoteCommit: true });
    if (typeof showStatus === 'function') showStatus('アノテートバージョンを保存しました');
  }

  async _readAnnotationVersion(path, versionName) {
    return apiFetch('/annotations/versions/read?target=' + encodeURIComponent(path) + '&version=' + encodeURIComponent(versionName), { silentError: true });
  }

  async _showAnnotationVersion(path, versionName, compare) {
    const data = await this._readAnnotationVersion(path, versionName);
    const saved = Array.isArray(data?.savedAnnotations) ? data.savedAnnotations : [];
    const current = Array.isArray(data?.currentAnnotations) ? data.currentAnnotations : [];
    const describe = rows => typeof _versionAnnotationText === 'function'
      ? _versionAnnotationText({ targets: { [path]: rows } })
      : rows.map(row => String(row.body || '')).join('\n');
    const savedText = describe(saved);
    const label = data?.version?.label || '保存版';
    if (!compare && typeof showTextPreview === 'function') {
      showTextPreview(savedText, `${label}（${saved.length}件）`, { binary: true });
      return;
    }
    if (typeof showDiffModal === 'function') {
      if (compare) showDiffModal(savedText, describe(current), label, '現在のアノテート', { binary: true });
      else showDiffModal('', savedText, '', `${label}（${saved.length}件）`, { binary: true });
      return;
    }
    if (typeof cfAlert === 'function') await cfAlert(`${label}\n\n${savedText}`);
  }

  async _restoreAnnotationVersion(path, versionName) {
    const current = await this._readAnnotationVersion(path, versionName);
    if (!await cfConfirm('このアノテートバージョンに復元しますか？\n（現在のアノテートは自動保存されます）')) return false;
    const result = await apiPost('/annotations/versions/restore', {
      target: path,
      version: versionName,
      expectedRevision: current?.annotationWriteRevision || '',
    }, { silentError: true, requireRemoteCommit: true });
    if (typeof loadAnnotations === 'function') await loadAnnotations();
    if (typeof showStatus === 'function') showStatus(`${Number(result?.count || 0)}件のアノテートを復元しました`);
  }

  async _deleteAnnotationVersion(path, versionName) {
    const surfaces = globalThis.GBAnnotationSurfaces;
    const annotationScope = surfaces?.usesHistory?.() ? surfaces.historyScope?.() || '' : '';
    const normalizedPath = typeof _normalizeAnnotationTargetPath === 'function'
      ? _normalizeAnnotationTargetPath(path) : String(path || '').replace(/\\/g, '/');
    const documentPath = normalizedPath.replace(/(\.pdf)#page=\d+$/i, '$1');
    const scope = documentPath && annotationScope.startsWith('annotation:' + documentPath + '#')
      ? annotationScope : _historyActiveScope || '';
    const route = '/annotations/versions/' + encodeURIComponent(versionName) + '?target=' + encodeURIComponent(path);
    const options = { requireRemoteCommit: true, silentError: true };
    const deleted = await apiDelete(route, options);
    let token = deleted?.token || '';
    const refresh = () => !this._destroyed && this.state.versionType === 'annotations'
      && this.state.versionPath === path ? this._loadVersions(path, 'annotations') : undefined;
    if (token && typeof historyPush === 'function') {
      historyPush('注釈の保存点を削除', async () => {
        await apiPost('/annotations/versions/undelete', { target: path, version: versionName, token }, options);
        await refresh();
      }, async () => {
        const result = await apiDelete(route, options);
        token = result?.token || '';
        await refresh();
      }, scope, path);
    }
    if (typeof showStatus === 'function') showStatus('アノテートバージョンを削除しました（取り消しで戻せます）');
  }

  async _promoteFolderVersion(path, versionName) {
    const defaultLabel = '保存_' + new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    const label = await cfPrompt('手動復元ポイント名:', defaultLabel);
    if (label === null) return false;
    await apiPost('/version/promote', { path, version: versionName, type: 'folder', label });
    showStatus('手動復元ポイントとして保存しました');
  }

  _previewEditEntry(entry) {
    if (!entry) return;
    const existing = document.querySelector('.version-edit-record-preview-overlay');
    if (existing?._versionPreviewModalApi?.isOpen?.()) {
      existing._versionPreviewModalApi.modal.focus?.({ preventScroll: true });
      return existing._versionPreviewModalApi;
    }
    const time = this._formatTimelineDate(entry);
    const oldValue = entry.old_value || entry.old_status || '';
    const newValue = entry.new_value || entry.new_status || '';
    const summary = entry.body_diff_summary || '';
    const integrityWarning = entry.integrity_warning || '';
    if (typeof window.GBUI?.createModal !== 'function') {
      throw new Error('変更レコードを初期化できませんでした。');
    }
    const content = document.createElement('div');
    content.style.cssText = 'font-size:12px;line-height:1.5;';
    content.innerHTML = `
        <div class="gb-section-desc" style="margin-bottom:8px;">${esc(time)} / ${esc(entry.user || '')}${entry.actor_model ? ' / ' + esc(entry.actor_model) : ''}</div>
        ${integrityWarning ? `<div role="alert" style="margin-bottom:8px;padding:8px;border:1px solid var(--danger,#c33);border-radius:6px;color:var(--danger,#c33);">${esc(integrityWarning)}</div>` : ''}
        <div style="margin-bottom:8px;"><b>${esc(entry.action || '')}</b> ${esc(entry.entity_name || '')}${entry.property_name ? ' / ' + esc(entry.property_name) : ''}</div>
        ${summary ? `<pre style="white-space:pre-wrap;background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:8px;">${esc(summary)}</pre>` : ''}
        ${oldValue || newValue ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div><div class="gb-section-desc">変更前</div><pre style="white-space:pre-wrap;background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:8px;min-height:64px;">${esc(oldValue)}</pre></div>
          <div><div class="gb-section-desc">変更後</div><pre style="white-space:pre-wrap;background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:8px;min-height:64px;">${esc(newValue)}</pre></div>
        </div>` : ''}`;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'gb-btn gb-btn-sm';
    close.dataset.versionPreviewClose = '';
    close.textContent = '閉じる';
    const modalApi = window.GBUI.createModal({
      id: 'version-edit-record-preview',
      title: '変更レコード',
      body: content,
      footer: close,
      variant: 'standard',
      extraClass: 'version-edit-record-preview-modal',
      geometryKey: 'version-edit-record-preview',
      minWidth: '0',
      initialFocus: close,
      returnFocus: document.activeElement,
      closeLabel: '変更レコードを閉じる',
      closeOnEsc: true,
      closeOnOverlay: true,
    });
    modalApi.overlay.classList.add('modal-overlay', 'version-edit-record-preview-overlay');
    modalApi.overlay._versionPreviewModalApi = modalApi;
    modalApi.overlay.dataset.e2eId = 'version-edit-record-preview-overlay';
    modalApi.modal.dataset.e2eId = 'version-edit-record-preview-dialog';
    modalApi.modal.style.maxWidth = 'min(80vw, 920px)';
    close.addEventListener('click', () => modalApi.close('footer-close'));
    modalApi.open();
    return modalApi;
  }

  _bindVersionActions() {
    if (!this.el) return;
    this.el.querySelectorAll('[data-version-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const { versionAction, versionPath, versionName, versionType } = btn.dataset;
        if (versionAction === 'previewEdit') {
          const index = parseInt(btn.dataset.versionEntryIndex || '-1', 10);
          try { this._previewEditEntry(this._timelineEntries?.[index]); }
          catch (error) { showStatus(error?.message || '変更レコードを表示できませんでした', true); }
          return;
        }
        this._runVersionAction(versionAction, versionPath || '', versionName || '', versionType || this.state.versionType || 'file');
      });
    });
    this.el.querySelectorAll('[data-version-filter]').forEach(input => {
      input.addEventListener('change', () => {
        if (input.dataset.versionFilter === 'kind') this.state.timelineKind = input.value || 'named,auto,edit';
        if (input.dataset.versionFilter === 'actor') this.state.timelineActorKind = input.value || '';
        this._timelineOffset = 0;
        const reloadPath = this.state.versionPath || this._getTabPath() || '';
        if (reloadPath) this._loadVersions(reloadPath, this.state.versionType || 'file');
        else this._renderNoTargetView();
      });
    });
    this._syncVersionBusy();
    this.el.querySelectorAll('[data-version-integrity-recovery]').forEach(button => {
      button.addEventListener('click', () => {
        window.MeldexOwnerKeyRecovery?.showRecoveryDialog?.({
          reason: '変更レコードの整合性を確認するため、管理者鍵を復旧してください。',
          trigger: button,
        });
      });
    });
  }

  _getFolderPath(path, vType) {
    if (vType === 'db') return path; // DBのパスはフォルダ
    if (vType === 'folder') return path;
    // ファイルパスの親フォルダ
    const idx = path.lastIndexOf('/');
    return idx > 0 ? path.substring(0, idx) : '';
  }

  _formatVersionDate(version) {
    if (typeof _versionDisplayDate === 'function') return _versionDisplayDate(version);
    const value = String(version?.created || version?.modified || '');
    return value ? value.substring(0, 19).replace('T', ' ') : '';
  }

  _formatTimelineDate(entry) {
    const value = String(entry?.timestamp || entry?.created || entry?.modified || '');
    return value ? value.substring(0, 19).replace('T', ' ') : '';
  }

  _versionSelectOption(value, label, current) {
    return `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
  }

  _timelineIcon(entry) {
    if (entry.type === 'named') return 'tag';
    if (entry.type === 'auto') return 'history';
    return entry.actor_kind === 'llm' ? 'bot' : 'pencilLine';
  }

  _timelineLabel(entry) {
    if (entry.type === 'named') return entry.label ? `復元ポイント「${entry.label}」` : '復元ポイント';
    if (entry.type === 'auto') return entry.label && entry.label !== '自動復元ポイント' ? `自動復元ポイント: ${entry.label}` : '自動復元ポイント';
    return entry.label || entry.body_diff_summary || entry.action || '変更レコード';
  }

  _timelineIntegrityBadge(entry) {
    if (entry.type !== 'edit') return '';
    const status = String(entry.integrity_status || '');
    if (status === 'verified') return '<span class="gb-badge gb-badge-manual" title="管理者署名を検証済み">署名確認済み</span>';
    if (status === 'legacy-unsigned') return '<span class="gb-badge gb-badge-auto" title="署名機能導入前の変更レコード">旧記録・署名対象外</span>';
    if (status === 'pending-owner-signature') return '<span class="gb-badge gb-badge-auto" title="管理者端末での署名を待っています">管理者署名待ち</span>';
    if (status === 'owner-verification-required') return '<span class="gb-badge gb-badge-auto" title="署名鍵は管理者端末だけが保持します">管理者端末で確認</span>';
    if (status === 'tampered') return '<span class="gb-badge gb-badge-danger" role="alert" title="署名後に改変された可能性があります">改変の可能性</span>';
    if (status === 'owner-key-missing') return '<span class="gb-badge gb-badge-danger" role="alert" title="管理者鍵を復旧して検証してください">管理者鍵が必要</span>';
    return '';
  }

  _timelineActions(entry, index) {
    if (entry.type === 'edit') {
      const editId = ['version-edit-preview', entry.id || index, entry.path || this.state.versionPath || '']
        .map(value => this._versionE2eToken(value))
        .filter(Boolean)
        .join('-');
      return `<button class="gb-btn gb-btn-xs" data-e2e-id="${esc(editId)}" data-version-action="previewEdit" data-version-entry-index="${index}" title="詳細">${typeof lucide === 'function' ? lucide('eye', 12) : '表示'}</button>`;
    }
    const path = entry.path || this.state.versionPath || '';
    const version = entry.snapshot_version || '';
    const type = entry.version_type || entry.snapshot_kind || this.state.versionType || 'file';
    if (type === 'folder') {
      return `${this._versionOwnerUnverifiedBadge(entry)}<button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('timelineShowFolderFiles', path, version, 'folder')} title="一覧">${typeof lucide === 'function' ? lucide('eye', 12) : '一覧'}</button>
        ${entry.type === 'auto' ? `<button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('timelinePromoteFolder', path, version, 'folder')} title="手動復元ポイントとして保存">${typeof lucide === 'function' ? lucide('bookmarkPlus', 12) : '保存'}</button>` : ''}
        <button class="gb-btn gb-btn-xs gb-btn-warn" ${this._versionButtonAttrs('timelineRestoreFolder', path, version, 'folder')} title="復元">${typeof lucide === 'function' ? lucide('rotateCcw', 12) : '復元'}</button>
        ${entry.type === 'named' ? `<button class="gb-btn gb-btn-xs gb-btn-danger" ${this._versionButtonAttrs('timelineDeleteFolder', path, version, 'folder')} title="削除">${typeof lucide === 'function' ? lucide('trash2', 12) : '削除'}</button>` : ''}`;
    }
    return `<button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('timelinePreview', path, version, type)} title="表示">${typeof lucide === 'function' ? lucide('eye', 12) : '表示'}</button>
      <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('timelineCompare', path, version, type)} title="比較">${typeof lucide === 'function' ? lucide('gitCompare', 12) : '比較'}</button>
      ${this._versionOwnerUnverifiedBadge(entry)}${entry.unrestorable
        ? `<span class="gb-badge gb-badge-auto gb-badge-unrestorable" title="${esc(this._versionUnrestorableReason)}">復元不可</span>
      <button class="gb-btn gb-btn-xs gb-btn-warn" disabled aria-disabled="true" title="${esc(this._versionUnrestorableReason)}">${typeof lucide === 'function' ? lucide('rotateCcw', 12) : '復元'}</button>`
        : `<button class="gb-btn gb-btn-xs gb-btn-warn" ${this._versionButtonAttrs('timelineRestore', path, version, type)} title="復元">${typeof lucide === 'function' ? lucide('rotateCcw', 12) : '復元'}</button>`}
      ${entry.type === 'named' ? `<button class="gb-btn gb-btn-xs gb-btn-danger" ${this._versionButtonAttrs('timelineDelete', path, version, type)} title="削除">${typeof lucide === 'function' ? lucide('trash2', 12) : '削除'}</button>` : ''}`;
  }

  _buildTimelineHtml(path, vType, timelineEntries) {
    const entries = Array.isArray(timelineEntries) ? timelineEntries : [];
    const kind = this.state.timelineKind || 'named,auto,edit';
    const actor = this.state.timelineActorKind || '';
    if (kind === PRODUCTION_DAILY_KIND) return this._buildProductionDailyHtml(kind);
    const rows = entries.length ? entries.map((entry, index) => {
      const time = this._formatTimelineDate(entry);
      const actorBadge = entry.actor_kind === 'llm'
        ? `<span class="gb-badge gb-badge-auto">${typeof lucide === 'function' ? lucide('bot', 11) : ''}${esc(entry.actor_model || 'AI')}</span>`
        : entry.actor_kind ? `<span class="gb-badge gb-badge-manual">${esc(entry.user || entry.actor_kind)}</span>` : '';
      const typeBadge = entry.type === 'named'
        ? '<span class="gb-badge gb-badge-manual">手動復元ポイント</span>'
        : entry.type === 'auto'
          ? '<span class="gb-badge gb-badge-auto">自動</span>'
          : '<span class="gb-badge gb-badge-manual">変更</span>';
      const integrityBadge = this._timelineIntegrityBadge(entry);
      const recoveryButton = entry.integrity_recovery_action === 'open-owner-key-recovery'
        ? '<button class="gb-btn gb-btn-xs gb-btn-warn" data-version-integrity-recovery>管理者鍵を復旧</button>' : '';
      return `<div class="gb-history-row gb-history-row-compact" style="align-items:center;">
        <span style="width:18px;display:inline-flex;align-items:center;justify-content:center;color:var(--fg2);">${typeof lucide === 'function' ? lucide(this._timelineIcon(entry), 14) : ''}</span>
        ${typeBadge}
        ${integrityBadge}
        <span class="gb-history-label" title="${esc(entry.label || '')}"><span style="color:var(--fg2);">${esc(time)}</span> ${esc(this._timelineLabel(entry))}</span>
        ${actorBadge}
        <div class="gb-history-actions">${recoveryButton}${this._timelineActions(entry, index)}</div>
      </div>`;
    }).join('') : '<div class="gb-section-desc" style="padding:8px 0;">タイムラインに表示する項目がありません</div>';

    return `<section class="gb-version-timeline" style="margin-bottom:10px;">
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
        <button class="gb-btn gb-btn-xs gb-btn-primary" ${this._versionButtonAttrs('saveCurrent', path, '', vType)}>${typeof lucide === 'function' ? lucide('bookmarkPlus', 12) : '+'} 復元ポイントを作成</button>
        <span style="margin-left:auto;color:var(--fg2);display:inline-flex;align-items:center;gap:4px;">${typeof lucide === 'function' ? lucide('filter', 12) : ''}</span>
        ${this._buildKindFilterHtml(kind)}
        <select data-e2e-id="version-timeline-actor-filter" data-version-filter="actor" style="font-size:12px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:4px;padding:2px 4px;">
          ${this._versionSelectOption('', '全主体', actor)}
          ${this._versionSelectOption('human', '人間', actor)}
          ${this._versionSelectOption('llm', 'AI', actor)}
        </select>
      </div>
      <div class="gb-history-list">${rows}</div>
      ${this._timelineTotal > 200 || this._timelineOffset ? `<div class="gb-version-pagination" style="display:flex;gap:8px;align-items:center;">
        ${(this._timelineOffset || 0) > 0 ? `<button class="gb-btn gb-btn-sm" ${this._versionButtonAttrs('timelinePrevious', path, '', vType)}>前の200件</button>` : ''}
        <span>${(this._timelineOffset || 0) + 1}～${(this._timelineOffset || 0) + entries.length} / ${this._timelineTotal}件</span>
        ${(this._timelineOffset || 0) + entries.length < this._timelineTotal ? `<button class="gb-btn gb-btn-sm" ${this._versionButtonAttrs('timelineNext', path, '', vType)}>次の200件</button>` : ''}
      </div>` : ''}
    </section>`;
  }

  // 種類の絞り込み（対象ファイルの有無に関わらず同じ候補を出す）
  _buildKindFilterHtml(kind) {
    return `<select data-e2e-id="version-timeline-kind-filter" data-version-filter="kind" style="font-size:12px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:4px;padding:2px 4px;">
      ${this._versionSelectOption('named,auto,edit', '全て', kind)}
      ${this._versionSelectOption('named', '手動復元ポイント', kind)}
      ${this._versionSelectOption('auto', '復元ポイント', kind)}
      ${this._versionSelectOption('edit', '変更ログ', kind)}
      ${this._versionSelectOption(PRODUCTION_DAILY_KIND, '制作進行の日次記録', kind)}
    </select>`;
  }

  // 制作進行の日次記録の絞り込み。対象ファイルの版一覧ではなく、日次記録の一覧を出す。
  _buildProductionDailyHtml(kind) {
    return `<section class="gb-version-timeline gb-version-production-daily" style="margin-bottom:10px;">
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
        <span style="margin-left:auto;color:var(--fg2);display:inline-flex;align-items:center;gap:4px;">${typeof lucide === 'function' ? lucide('filter', 12) : ''}</span>
        ${this._buildKindFilterHtml(kind)}
      </div>
      <div data-production-daily-host data-e2e-id="version-production-daily-host"></div>
    </section>`;
  }

  _versionE2eToken(value) {
    // 区切り文字や日本語を落とすと、別の文書・版が同じ識別子になる。
    // エスケープ自身の「_」も符号化し、元の文字列を一意に保つ。
    return String(value == null ? '' : value)
      .replace(/[^a-zA-Z0-9]/g, char => '_' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  }

  // 復元できない版（標準の形式を以前の方法で文字として積んだ版）の理由。行には短い印だけを出し、理由はツールチップへ。
  // 持ち主を確かめられない版（場所だけで結び付いた古い版）の印。復元の時に、今の内容との比較つきで確かめる（gb-history）。
  _versionOwnerUnverifiedBadge(entry) {
    return entry?.owner_unverified
      ? ' <span class="gb-badge gb-badge-auto gb-badge-owner-unverified" title="この版は場所だけで結び付いています。別のファイル・フォルダの版の可能性があります">持ち主未確認</span>'
      : '';
  }

  get _versionUnrestorableReason() {
    return 'この版は以前の保存方法で内容が壊れているため復元できません';
  }

  _versionButtonAttrs(action, path, versionName = '', vType = '', location = '') {
    const id = ['version', vType, path, versionName, action, location]
      .map(value => this._versionE2eToken(value))
      .filter(Boolean)
      .join('-');
    let attrs = `data-e2e-id="${esc(id)}" data-version-action="${esc(action)}"`;
    if (path != null) attrs += ` data-version-path="${esc(path)}"`;
    if (versionName) attrs += ` data-version-name="${esc(versionName)}"`;
    if (vType) attrs += ` data-version-type="${esc(vType)}"`;
    return attrs;
  }

  _buildHtml(path, vType, versions, folderPath, folderVersions, timelineEntries) {
    const safePath = esc(path);
    const fileName = path.split('/').pop() || path;
    const isFolder = vType === 'folder';

    // フォルダバージョンセクション（フォルダ選択中のみ表示）
    let folderSection = '';
    if (isFolder && folderPath) {
      const safeFolderPath = esc(folderPath);
      const folderName = folderPath.split('/').pop() || folderPath;
      let folderListHtml = '';
      if (!folderVersions || !folderVersions.length) {
        folderListHtml = '<div class="gb-section-desc" style="padding:8px 0;">フォルダバージョンがありません</div>';
      } else {
        folderVersions.forEach(v => {
          const dt = this._formatVersionDate(v);
          const label = (v.label ? ' — ' + esc(v.label) : '') + this._versionOwnerUnverifiedBadge(v);
          const fileCount = v.file_count || 0;
          const totalSize = v.total_size ? formatFileSize(v.total_size) : '';
          const badge = v.auto ? '<span class="gb-badge gb-badge-auto">自動</span>' : '<span class="gb-badge gb-badge-manual">手動</span>';
          folderListHtml += `<div class="gb-history-row gb-history-row-compact">
            ${badge}
            <span class="gb-history-label">${esc(dt)}${label}</span>
            <span class="gb-history-size">${esc(fileCount)}ファイル${totalSize ? ', ' + esc(totalSize) : ''}</span>
            <div class="gb-history-actions">
              <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('showFolderFiles', folderPath, v.name, 'folder')} title="一覧">一覧</button>
              ${v.auto ? `<button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('promoteFolder', folderPath, v.name, 'folder')} title="手動復元ポイントとして保存">${typeof lucide === 'function' ? lucide('bookmarkPlus', 12) : ''}</button>` : ''}
              <button class="gb-btn gb-btn-xs gb-btn-warn" ${this._versionButtonAttrs('restoreFolder', folderPath, v.name, 'folder')} title="復元">復元</button>
              ${v.auto ? '' : `<button class="gb-btn gb-btn-xs gb-btn-danger" ${this._versionButtonAttrs('deleteFolder', folderPath, v.name, 'folder')} title="削除">${typeof lucide === 'function' ? lucide('x', 12) : '削除'}</button>`}
            </div>
          </div>`;
        });
      }
      folderSection = `<details class="gb-version-section" open>
        <summary class="gb-version-section-header">${typeof lucide === 'function' ? lucide('folder', 14) : ''} フォルダバージョン（${esc(folderName)}）</summary>
        <div class="gb-version-section-body">
          <div style="margin-bottom:8px;">
            <button class="gb-btn gb-btn-xs gb-btn-primary" ${this._versionButtonAttrs('saveFolder', folderPath, '', 'folder')} title="フォルダ版を保存">+ フォルダ版を保存</button>
          </div>
          ${folderListHtml}
        </div>
      </details>`;
    }

    // 個別ファイルバージョンセクション
    let fileListHtml = '';
    if (!versions.length) {
      fileListHtml = '<div class="gb-section-desc" style="padding:8px 0;">バージョンがありません</div>';
    } else {
      versions.forEach(v => {
        const dt = this._formatVersionDate(v);
        const badge = v.auto ? '<span class="gb-badge gb-badge-auto">自動</span>' : '<span class="gb-badge gb-badge-manual">手動</span>';
        const label = (v.label ? ' — ' + esc(v.label) : '') + (v.unrestorable
          ? ` <span class="gb-badge gb-badge-auto gb-badge-unrestorable" title="${esc(this._versionUnrestorableReason)}">復元不可</span>` : '')
          + this._versionOwnerUnverifiedBadge(v);
        fileListHtml += `<div class="gb-history-row gb-history-row-compact">
          ${badge}<span class="gb-history-label">${esc(dt)}${label}</span>
          <span class="gb-history-size">${esc(formatFileSize(v.size))}</span>
          <div class="gb-history-actions">
            <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('preview', path, v.name, vType)}>表示</button>
            <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('compare', path, v.name, vType)}>比較</button>
            ${v.unrestorable
              ? `<button class="gb-btn gb-btn-xs gb-btn-warn" disabled aria-disabled="true" title="${esc(this._versionUnrestorableReason)}">復元</button>`
              : `<button class="gb-btn gb-btn-xs gb-btn-warn" ${this._versionButtonAttrs('restore', path, v.name, vType)}>復元</button>`}
            <button class="gb-btn gb-btn-xs gb-btn-danger" ${this._versionButtonAttrs('delete', path, v.name, vType)}>${lucide('x', 12)}</button>
          </div>
        </div>`;
      });
    }
    const fileSection = `<details class="gb-version-section" open>
      <summary class="gb-version-section-header">${typeof lucide === 'function' ? lucide('file', 14) : ''} ファイルバージョン（${esc(fileName)}）</summary>
      <div class="gb-version-section-body">
        ${fileListHtml}
      </div>
    </details>`;

    return `<div class="gb-version-panel" style="overflow:auto;flex:1;padding:8px;">
      <div class="gb-version-panel-header" style="display:flex;align-items:center;gap:6px;padding-bottom:8px;border-bottom:1px solid var(--border);margin-bottom:8px;">
        ${typeof lucide === 'function' ? lucide('gitBranch', 16) : ''}
        <span style="font-weight:bold;font-size:13px;">バージョン管理</span>
        <button class="gb-btn gb-btn-xs gb-btn-quiet" ${this._versionButtonAttrs('refresh', path, '', vType)} title="更新">${typeof lucide === 'function' ? lucide('refreshCw', 12) : '↻'}</button>
      </div>
      ${this._buildTimelineHtml(path, vType, timelineEntries)}
      ${folderSection}
      ${isFolder ? '' : fileSection}
    </div>`;
  }

  _buildAnnotationVersionsHtml(path, versions) {
    const rows = Array.isArray(versions) && versions.length
      ? versions.map(version => {
          const badge = version.auto
            ? '<span class="gb-badge gb-badge-auto">自動</span>'
            : '<span class="gb-badge gb-badge-manual">手動</span>';
          const label = version.label ? ` — ${esc(version.label)}` : '';
          return `<div class="gb-history-row gb-history-row-compact">
            ${badge}
            <span class="gb-history-label">${esc(this._formatVersionDate(version))}${label}</span>
            <span class="gb-history-size">${Number(version.annotationCount || 0)}件</span>
            <div class="gb-history-actions">
              <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('annotationPreview', path, version.name, 'annotations')}>表示</button>
              <button class="gb-btn gb-btn-xs" ${this._versionButtonAttrs('annotationCompare', path, version.name, 'annotations')}>比較</button>
              <button class="gb-btn gb-btn-xs gb-btn-warn" ${this._versionButtonAttrs('annotationRestore', path, version.name, 'annotations')}>復元</button>
              ${version.auto ? '' : `<button class="gb-btn gb-btn-xs gb-btn-danger" aria-label="この注釈保存点を削除" title="この注釈保存点を削除" ${this._versionButtonAttrs('annotationDelete', path, version.name, 'annotations')}>${typeof lucide === 'function' ? lucide('x', 12) : '削除'}</button>`}
            </div>
          </div>`;
        }).join('')
      : '<div class="gb-section-desc" style="padding:8px 0;">アノテートバージョンがありません</div>';
    return `<div class="gb-version-panel" style="overflow:auto;flex:1;padding:8px;">
      <div class="gb-version-panel-header" style="display:flex;align-items:center;gap:6px;padding-bottom:8px;border-bottom:1px solid var(--border);margin-bottom:8px;">
        ${typeof lucide === 'function' ? lucide('gitBranch', 16) : ''}
        <span style="font-weight:bold;font-size:13px;">アノテートのバージョン管理</span>
        <button class="gb-btn gb-btn-xs gb-btn-primary" ${this._versionButtonAttrs('annotationSave', path, '', 'annotations')}>+ 復元ポイントを作成</button>
        <button class="gb-btn gb-btn-xs gb-btn-quiet" ${this._versionButtonAttrs('refresh', path, '', 'annotations')} title="更新">${typeof lucide === 'function' ? lucide('refreshCw', 12) : '↻'}</button>
      </div>
      <div class="gb-section-desc" style="padding-bottom:8px;">${esc(path)}</div>
      <div class="gb-history-list">${rows}</div>
    </div>`;
  }

  getState() {
    return {
      versionPath: this.state.versionPath || '',
      versionType: this.state.versionType || 'file',
      timelineKind: this.state.timelineKind || 'named,auto,edit',
      timelineActorKind: this.state.timelineActorKind || '',
      // 対象未指定で開いた（パネルメニュー/コマンドパレット/右レール由来の）タブは true。
      // openVersionTab(path, type) 等でファイルを明示して開いたタブは false のままピン留めする。
      // 保存済みレイアウトから復元される旧タブにはこのフィールドが無いため、
      // restoreState 側で未指定時は false（=ピン留め扱い）に倒して互換性を保つ。
      versionFollow: !!this.state.versionFollow,
    };
  }

  restoreState(s) {
    super.restoreState(s);
    if (s) {
      this.state.versionPath = s.versionPath || '';
      this.state.versionType = s.versionType || 'file';
      this.state.timelineKind = s.timelineKind || 'named,auto,edit';
      this.state.timelineActorKind = s.timelineActorKind || '';
      this.state.versionFollow = !!s.versionFollow;
    }
  }
}

// === コンポーネントレジストリ登録 ===
// Audit-P2 H-7: requiresViewLock は計画書 §8.2 に基づく。
// 選択中ファイルの追従プレビューから独立した、空のビューワーアプリ。
class ViewerComponent extends ToolComponent {
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-viewer';
    this.el.style.cssText = 'display:flex;flex:1;min-width:0;min-height:0;overflow:hidden;';
    const frame = document.createElement('iframe');
    frame.className = 'gb-local-file-viewer-frame';
    frame.title = 'ビューワー';
    frame.src = 'viewer.html?embed=1&localFiles=1';
    frame.style.cssText = 'flex:1;width:100%;height:100%;border:0;min-width:0;min-height:0;';
    this.el.appendChild(frame);
    return this.el;
  }
}
registerToolComponent('preview',    { cls: ViewerComponent, icon: 'panelTop', label: 'ビューワー', multi: true });
registerToolComponent('outliner',   { cls: OutlinerComponent, icon: 'folderTree', label: 'フォルダ', multi: false });
registerToolComponent('db',         { cls: DatabaseComponent, icon: 'db', label: 'シート', multi: true, requiresViewLock: true });
registerToolComponent('page',       { cls: EditorComponent, icon: 'page', label: 'ページ', multi: true, requiresViewLock: true });
// CanvasComponent は gb-tool-canvas.js で登録済み (Phase C)。計画書 §8.2 より requiresViewLock=false。
// CalendarComponent は gb-tool-calendar.js で登録済み (Phase C)。requiresViewLock=true。
registerToolComponent('chat',       { cls: ChatComponent, icon: 'messagesSquare', label: 'チャット', multi: false });
registerToolComponent('annotation', { cls: AnnotationComponent, icon: 'squarePen', label: 'アノテート', multi: false });
registerToolComponent('history',    { cls: HistoryComponent, icon: 'history', label: 'ヒストリー', multi: false });
registerToolComponent('detail',     { cls: DetailComponent, icon: 'slidersHorizontal', label: 'オプション', multi: false });
registerToolComponent('information',{ cls: InformationComponent, icon: 'info', label: 'プロパティ', multi: false });
registerToolComponent('backlinks',  { cls: BacklinksComponent, icon: 'fileSymlink', label: 'バックリンク', multi: false });
registerToolComponent('file-theme', { cls: FileThemeComponent, icon: 'palette', label: 'テーマ', multi: false });
registerToolComponent('folder',     { cls: FolderComponent, icon: 'folder', label: 'フォルダビュー', multi: true, requiresViewLock: true });
registerToolComponent('media',      { cls: MediaComponent, icon: 'galleryThumbnails', label: 'メディア', multi: true, requiresViewLock: true });
registerToolComponent('compare',    { cls: CompareComponent, icon: 'columns', label: '比較', multi: true, requiresViewLock: true });
registerToolComponent('version',    { cls: VersionComponent, icon: 'gitBranch', label: 'バージョン管理', multi: true });
