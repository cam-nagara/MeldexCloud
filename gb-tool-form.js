/* First-class Meldex form. Definitions belong to this tab; records to its sheet. */
class FormAppComponent extends ToolComponent {
  static prepareOpenRead(path) {
    const target = String(path || '').trim();
    if (!target || FormAppComponent._pendingCopyCommits?.has(target) || FormAppComponent._copyOpen?.has(target)) return null;
    const settle = run => {
      try { return Promise.resolve(run()).then(value => ({ value }), error => ({ error })); }
      catch (error) { return Promise.resolve({ error }); }
    };
    const read = { path: target,
      file: settle(() => apiFetch('/file?path=' + encodeURIComponent(target))),
      access: settle(() => MeldexEntityDetail.resolveReadOnly(target, false)),
    };
    let hint = null;
    if (typeof forEachComponent === 'function') forEachComponent(component => {
      if (!hint && component instanceof FormAppComponent && component.path === target && component.store?.doc?.sheet?.path
          && !component.store.dirty && !component.store.pending) hint = component;
    });
    const sheetHint = hint?.store.doc.sheet || FormAppComponent._closedSheetHints?.get(target);
    if (sheetHint) {
      // 手掛かりだけを保持し、回答・権限は毎回取得する。本文の参照先と一致するかは
      // _loadSheet で改めて検証し、外部で参照先が変更されていた時は採用しない。
      read.sheetSource = MeldexFormDocument.clone(sheetHint);
      read.sheet = settle(() => FormAppComponent.prototype._readSheet.call(hint, read.sheetSource, { foreground: true }));
    }
    (FormAppComponent._preparedOpenReads ||= new WeakSet()).add(read);
    return read;
  }
  create() {
    this.el = document.createElement('section');
    this.el.className = 'gb-form-app';
    this.el.setAttribute('aria-label', 'フォーム');
    this.el.dataset.e2eId = 'form-app';
    this.el._gbFormApp = this;
    this.el.addEventListener('focusin', event => {
      const field = event.target?.closest?.('[data-form-field]')?.dataset?.formField || '';
      if (!field || field === this._selectedField) return;
      this._selectedField = field;
      this._renderFieldInspector();
    });
    this._draftOwner = globalThis.crypto?.randomUUID?.() || _elGenId('form-draft');
    this.el.addEventListener('keydown', event => {
      if (this.handleKeyDown(event)) { event.preventDefault(); event.stopPropagation(); }
    });
    this._generation = 0;
    this._beforeUnload = event => {
      if (this.store?.dirty || this.el.querySelector('[data-form-dirty="true"],[data-form-has-pending]')
        || [...this.el.querySelectorAll('form')].some(form => form._dbFormSubmitting)) {
        event.preventDefault(); event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', this._beforeUnload);
    return this.el;
  }
  // 単独で開いたフォームも、ファイルごとの履歴範囲を持つ（共通履歴へ積むと別ファイルのCtrl+Zで戻ってしまう）。
  // 形式は共通の解決表 _meldexFormAppTabHistoryScope と一致させる。
  _historyScope() {
    if (this._embedded) return 'form:' + (this.store?.doc?.meldex?.document_id || this.path || this.state.formPath);
    if (typeof _meldexFormAppTabHistoryScope === 'function') return _meldexFormAppTabHistoryScope({ path: this.path || this._tab()?.path, state: this.state });
    const path = String(this.path || this._tab()?.path || this.state.formPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return path ? 'form-app:' + path : '';
  }
  // サブパネル等のレイアウト外の仮想ペインでも自分のタブを見つける。
  _tab() { return (GBLayout.findNode(GBLayout.root, this.paneId)?.node || GBLayout.paneMap?.[this.paneId]?.node)?.tabs?.find(tab => tab.id === this.tabId); }
  activate() {
    super.activate();
    const tab = this._tab();
    const path = tab?.path || this.state.formPath;
    if (!path || path === this.path && this.store && this.surface?.isConnected && !this.el?.inert) this._syncDetailPanel();
    if ((this._embedded || this.paneId === GBLayout.activePane) && typeof historySetScope === 'function'
      && (typeof _historyActiveScope === 'undefined' || _historyActiveScope !== this._historyScope())) historySetScope(this._historyScope());
    if (path && path !== this.path) {
      const copyOpen = FormAppComponent._copyOpen?.get(path);
      FormAppComponent._copyOpen?.delete(path);
      this.ready = this.load(path, { copyOpen });
    }
    else if (!path && !this.store) {
      this.el.textContent = tab?.state?.pendingCreate ? '作成しています…' : 'フォームを新規作成するか、フォルダツリーから開いてください。';
      if (!tab?.state?.pendingCreate) this.el.appendChild(this._button('フォームを作成', async () => {
        const home = await apiFetch('/home-folder');
        const result = await apiPost('/outliner/add', { type: 'form-app', label: '無題', parent: home.path });
        GBTabs.updateTab(this.paneId, this.tabId, { path: result.node.path, label: result.node.label, state: { formPath: result.node.path } });
        this.ready = this.load(result.node.path); await this.ready;
        if (typeof loadOutliner === 'function') loadOutliner();
      }));
      if (!tab?.state?.pendingCreate) this.el.appendChild(this._button('既存のフォームを開く', async () => {
        let path;
        if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
          const picker = window.GBFolderPicker;
          const selected = await picker.pickFolder({
            title: 'フォームファイルを開く', selectFiles: true, selectFolders: false, fileTypes: ['form-app'],
          });
          path = selected?.path || '';
        } else {
          const selected = await apiPost('/open-file-dialog', {
            title: 'フォームファイルを開く',
            filetypes: [['Meldexフォーム', '*.mfrm'], ['Meldexフォーム（旧形式）', '*.mel-form'], ['すべてのファイル', '*.*']],
          }, { silentError: true });
          path = selected?.path || '';
        }
        if (!path) return;
        const label = String(path).split(/[\\/]/).pop() || 'フォーム';
        const opened = await openFormApp(path, label, { paneId: this.paneId, skipNavPush: true });
        if (opened !== false) GBTabs.closeTab(this.paneId, this.tabId, { skipHistory: true });
      }));
    }
  }
  async load(path, options = {}) {
    const tab = typeof GBLayout !== 'undefined' ? this._tab() : null;
    const prepared = tab?._formOpenRead;
    if (tab && Object.prototype.hasOwnProperty.call(tab, '_formOpenRead')) delete tab._formOpenRead;
    const trustedRead = FormAppComponent._preparedOpenReads?.has(prepared);
    if (trustedRead) FormAppComponent._preparedOpenReads.delete(prepared);
    const openRead = trustedRead && prepared.path === path && !options.copyOpen ? prepared : null;
    const generation = ++this._generation;
    if (this.path && path !== this.path && !await this.flush()) {
      if (this.el && this._generation === generation) this._scheduleResponseIntake();
      return false;
    }
    if (this.store?.pending) await this.store.pending;
    if (generation !== this._generation || !this.el) return false;
    this._intakeNotice = '';
    this._pendingIntake = null;
    this._annotationContentGeneration = generation;
    this._annotationReadyGeneration = null;
    clearTimeout(this._saveTimer);
    if (options.discardDraft) this._removeOwnDraft();
    this.path = path;
    this.store = null;
    if (this.el.inert) {
      this.el.inert = false;
      this.el.removeAttribute('aria-busy');
    }
    this.el.textContent = 'フォームを読み込んでいます…';
    try {
      const preloaded = options.copyOpen?.file;
      const commitReady = options.copyOpen?.commitReady || FormAppComponent._pendingCopyCommits?.get(path);
      let copyCommitted = !commitReady;
      const copyReady = commitReady ? Promise.resolve(commitReady).then(result => {
        if (result?.error) return result;
        copyCommitted = true;
        return {};
      }) : Promise.resolve({});
      let settledAccess;
      const unwrap = result => { if (result.error) throw result.error; return result.value; };
      const readAccess = openRead ? openRead.access.then(unwrap).then(value => this._embeddedReadOnly === true ? { ...value, readOnly: true } : value)
        : MeldexEntityDetail.resolveReadOnly(path, this._embeddedReadOnly === true);
      const accessReady = Promise.all([readAccess, copyReady])
        .then(([value, commit]) => (settledAccess = commit.error ? { error: commit.error } : { value }), error => (settledAccess = { error }));
      const hasSavedCopy = preloaded?.path === path && typeof preloaded.content === 'string' && preloaded.etag;
      const loaded = hasSavedCopy ? preloaded : openRead ? unwrap(await openRead.file) : await apiFetch('/file?path=' + encodeURIComponent(path));
      if (generation !== this._generation || !this.el) return false;
      const doc = MeldexFormDocument.parse(loaded.content);
      this._mode = null;
      this._pendingSheetSwitch = false;
      this._referenceRenames = [];
      this.definitionReadOnly = true;
      const store = this.store = new MeldexFormDocument.Store(doc, loaded.etag, async (content, etag) => {
        if (!copyCommitted || commitReady?.abandoned) throw new Error('フォームの複製処理が確定していないため、保存できません');
        const target = this.path;
        const access = await MeldexEntityDetail.resolveReadOnly(target, false);
        if (commitReady?.abandoned) throw new Error('接続先が変わったため、保存を中止しました');
        if (access.readOnly) throw new Error('フォームは読み取り専用です');
        return apiPut('/file?path=' + encodeURIComponent(target), { content, if_match_etag: etag });
      }, () => this._changed());
      const cached = this._readDraft();
      let sheetLoaded = false;
      const previewSheet = hasSavedCopy && options.copyOpen?.previewData && options.copyOpen.isCurrent?.();
      // A successful copy already supplies its saved definition. Show that
      // content while checking edit access, with every interaction blocked.
      if (hasSavedCopy && !cached) {
        await this._loadSheet(previewSheet ? { ...options.copyOpen, ready: Promise.resolve({ data: options.copyOpen.previewData }) } : options.copyOpen, { foreground: true });
        if (generation !== this._generation || !this.el) return false;
        sheetLoaded = !previewSheet;
        if (!settledAccess || previewSheet) {
          this.ctx.writeBlocked = true;
          this.el.inert = true;
          this.el.setAttribute('aria-busy', 'true');
          this._render();
        }
      }
      const checkedAccess = await accessReady;
      if (generation !== this._generation || !this.el) return false;
      if (checkedAccess.error) throw checkedAccess.error;
      if (commitReady?.abandoned) throw new Error('接続先が変わったため、複製の表示を中止しました');
      if (previewSheet) {
        await this._loadSheet(options.copyOpen, { preserveContextUntilReady: true, foreground: true });
        if (generation !== this._generation || !this.el) return false;
        sheetLoaded = true;
      }
      if (commitReady?.abandoned) throw new Error('接続先が変わったため、複製の表示を中止しました');
      this.definitionReadOnly = !!checkedAccess.value.readOnly;
      if (this.el.inert) {
        this.ctx.writeBlocked = false;
        this.el.inert = false;
        this.el.removeAttribute('aria-busy');
      }
      const recover = cached && !this.definitionReadOnly && await cfConfirm('保存できていないフォームの下書きを復元しますか？');
      if (generation !== this._generation || !this.el) return false;
      if (recover) {
        this._recoveredDraft = cached.recovery;
        const recovered = MeldexFormDocument.parse(cached.doc);
        if (JSON.stringify(recovered) !== JSON.stringify(store.doc)) {
          // Preserve its base revision and record recovery itself, even after
          // a restart has removed all earlier editing history.
          store.etag = cached.etag;
          this._update(doc => { Object.keys(doc).forEach(key => delete doc[key]); Object.assign(doc, recovered); });
          clearTimeout(this._saveTimer);
        }
      }
      this.state = { ...this.state, formPath: path, label: doc.display_title || doc.title };
      if (this._tab()) this._tab().state = { ...this._tab().state, ...this.state };
      if (typeof addRecent === 'function') addRecent(this.state.label, path, 'form-app');
      if (recover && JSON.stringify(store.doc.sheet) !== JSON.stringify(doc.sheet)) {
        this._pendingSheetSwitch = true;
        if (await store.save()) this._pendingSheetSwitch = false;
        if (generation !== this._generation || this.store !== store) return false;
      }
      if (this._pendingSheetSwitch) this._blockSheetSwitch(store.doc.sheet.path);
      else if (!sheetLoaded) await this._loadSheet(options.copyOpen, { openRead, foreground: true });
      if (generation !== this._generation) return false;
      this._render(); this._changed();
      // Mount annotation geometry after the first content frame, rather than
      // measuring a loading placeholder and forcing layout twice on each open.
      const mountAnnotations = () => {
        if (generation !== this._annotationContentGeneration || !this.el?.isConnected) return;
        this._annotationReadyGeneration = generation;
        window.GBAnnotationSurfaces?.sync?.();
        if (hasSavedCopy && globalThis.requestAnimationFrame) this._syncDetailPanel();
      };
      if (globalThis.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(mountAnnotations));
      else mountAnnotations();
      this._scheduleResponseIntake();
      if (!hasSavedCopy || !globalThis.requestAnimationFrame) this._syncDetailPanel();
      if (this.store.dirty && !this.definitionReadOnly && !this._pendingSheetSwitch) {
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this.store.save(), 250);
      }
      return true;
    } catch (error) {
      if (generation !== this._generation || !this.el) return false;
      if (this.el.inert) {
        this.el.inert = false;
        this.el.removeAttribute('aria-busy');
      }
      this.el.replaceChildren();
      const message = document.createElement('p'); message.textContent = 'フォームを開けません: ' + (error.userMessage || error.message);
      this.el.append(message, this._button('再読込', () => this.load(path)));
      this._syncDetailPanel();
      return false;
    }
  }
  _draftPrefix() { return 'meldex-form-draft:' + this.path; }
  _draftKey() { return this._draftPrefix() + ':' + (this._draftOwner || this.tabId); }
  _removeOwnDraft() {
    try {
      localStorage.removeItem(this._draftKey());
      const recovered = this._recoveredDraft;
      if (recovered && localStorage.getItem(recovered.key) === recovered.raw) localStorage.removeItem(recovered.key);
    } catch (_) { /* Keep the recovery copy when storage is unavailable. */ }
    this._recoveredDraft = null;
  }
  _readDraft() {
    const candidates = [];
    try {
      const prefix = this._draftPrefix();
      const nativeScope = typeof _meldexFormAppTabHistoryScope === 'function'
        && typeof MeldexRuntimeAdapter !== 'undefined' && MeldexRuntimeAdapter.isBrowserDataMode?.() === false
        ? _meldexFormAppTabHistoryScope({ path: this.path }) : '';
      const matchesKey = key => {
        if (key === prefix || key?.startsWith(prefix + ':')) return true;
        if (!nativeScope || !key?.startsWith('meldex-form-draft:')) return false;
        const path = key.slice('meldex-form-draft:'.length), separator = path.lastIndexOf(':');
        const matches = value => _meldexFormAppTabHistoryScope({ path: value }) === nativeScope;
        return matches(path) || separator > 1 && matches(path.slice(0, separator));
      };
      const live = new Set();
      if (typeof forEachComponent === 'function') forEachComponent(component => {
        if (component !== this && component.el) live.add(component._draftKey?.());
      });
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (live.has(key) || !matchesKey(key)) continue;
        try {
          const raw = localStorage.getItem(key), draft = JSON.parse(raw);
          if (!draft?.doc || !draft.etag) continue;
          const doc = MeldexFormDocument.parse(draft.doc);
          if (doc.meldex?.document_id && this.store.doc.meldex?.document_id
            && doc.meldex.document_id !== this.store.doc.meldex.document_id) continue;
          candidates.push({ ...draft, recovery: { key, raw } });
        } catch (_) { /* Ignore malformed entries independently. */ }
      }
    } catch (_) { /* A malformed recovery entry never replaces the file. */ }
    return candidates.find(draft => draft.recovery.key === this._draftKey())
      || candidates.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0] || null;
  }
  _changed() {
    if (!this.store) return;
    if (this.titleElement) {
      const title = this.state.label || this.store.doc.display_title || this.store.doc.title || 'フォーム';
      if (this.titleElement.textContent !== title) this.titleElement.textContent = title;
      if (this.titleElement.title !== title) this.titleElement.title = title;
    }
    try {
      if (this.store.dirty) {
        // 保存待ちや再試行の通知で、古い入力の日時を進めない。実際の保存結果は読み戻して確かめる。
        const key = this._draftKey(), content = JSON.stringify({ doc: this.store.doc, etag: this.store.etag });
        const previous = this._draftWriteCache;
        const draft = previous?.key === key && previous.content === content ? previous
          : { key, content, raw: JSON.stringify({ doc: this.store.doc, etag: this.store.etag, savedAt: Date.now() }) };
        this._draftWriteCache = draft;
        if (typeof localStorage.getItem !== 'function' || localStorage.getItem(key) !== draft.raw) localStorage.setItem(key, draft.raw);
      } else { this._removeOwnDraft(); this._draftWriteCache = null; }
    } catch (_) { /* beforeunload and flush still guard the in-memory draft. */ }
    this._renderSaveStatus();
  }
  _renderSaveStatus() {
    let statusText = this.store.error
      ? '保存できません: ' + (this.store.error.userMessage || this.store.error.message)
      : this.store.pending ? '保存しています…' : this.store.dirty ? '未保存の変更があります' : '保存済み';
    if (this._sourceMoved) statusText += ' — 参照先シートが移動しました。入力を確認して再読込してください。';
    // 定義の保存通知で同じフォームの未反映回答を隠さない。
    if (this._intakeNotice) statusText = statusText === '保存済み' ? this._intakeNotice : statusText + ' — ' + this._intakeNotice;
    if (this.status && this.status.textContent !== statusText) this.status.textContent = statusText;
    if (this.retry && this.retry.hidden !== !this.store.error) this.retry.hidden = !this.store.error;
    if (this.exportDraft && this.exportDraft.disabled !== !this.store.dirty) this.exportDraft.disabled = !this.store.dirty;
  }
  _update(mutator, options = {}) {
    if (this.definitionReadOnly || !this.store) return false;
    const before = MeldexFormDocument.clone(this.store.doc);
    if (!this.store.update(mutator)) return false;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.store.save(), 250);
    if (options.history !== false && typeof historyPush === 'function') {
      let owner = this.store;
      let app = this;
      const ownerPath = this.path;
      const scope = this._historyScope();
      const after = MeldexFormDocument.clone(this.store.doc);
      const restore = async (snapshot, expected) => {
        // 同じフォームを再読込した後や、タブを開き直した後（別の表示の部品になる）も、
        // 定義が操作の直後のままなら取り消せる。開き直すたびに履歴が効かなくなると、取り消しが失敗する。
        if (!app.el || app.store !== owner) {
          const live = FormAppComponent._liveForHistory(scope, ownerPath, expected);
          if (live) { app = live; owner = live.store; }
        }
        if (!app.el || app.store !== owner) throw new Error('フォームを開き直したため、この操作は取り消せません');
        if (!await app._leave() || app.store !== owner) throw new Error('フォームの入力を確認してから取り消してください');
        const restored = MeldexFormDocument.clone(snapshot);
        restored.title = owner.doc.title;
        if (owner.doc.display_title != null) restored.display_title = owner.doc.display_title;
        if (owner.doc.meldex) restored.meldex = MeldexFormDocument.clone(owner.doc.meldex);
        // Publication permissions and decryption keys are independent of field/layout history.
        // Undoing a design edit must never revive a revoked publication.
        if (owner.doc.publish) restored.publish = MeldexFormDocument.clone(owner.doc.publish);
        else delete restored.publish;
        for (const [from, to] of app._referenceRenames || []) restored.sheet.path = app._mapReferenceRename(restored.sheet.path, from, to);
        if (restored.sheet.path === owner.doc.sheet.path) restored.sheet = MeldexFormDocument.clone(owner.doc.sheet);
        else if (restored.publish?.form_submit_enabled) restored.publish = { ...restored.publish,
          form_submit_enabled: false, form_submit_token: crypto.randomUUID().replace(/-/g, '') };
        const previousPath = app.ctx?.dbPath;
        if (!app._update(doc => { Object.keys(doc).forEach(key => delete doc[key]); Object.assign(doc, restored); }, { history: false }))
          throw new Error('フォームを変更できません');
        app._mode = restored.formConfig?.mode;
        if (previousPath !== restored.sheet.path) {
          app._pendingSheetSwitch = true;
          clearTimeout(app._saveTimer);
          const saved = await app._saveDefinitionAndSheet();
          if (app.store !== owner) throw new Error('フォームを開き直したため、この操作は取り消せません');
          if (!saved) {
            app._blockSheetSwitch(restored.sheet.path); app._render();
            throw new Error(app.sheetError);
          }
          return;
        }
        if (app._designRender && previousPath === restored.sheet.path) app._designRender(); else app._render();
      };
      historyPush('フォーム: 定義を編集', () => restore(before, after), () => restore(after, before), scope, this.state.label || 'フォーム');
    }
    return true;
  }
  // 履歴を積んだ時の表示の部品が再読込・開き直しで変わった時に、同じフォームを表示中の部品を探す。
  // 同じ履歴の範囲・同じファイルで、未保存・保存中の変更が無く、定義（題名・管理情報を除く）が
  // 期待どおり（取り消しなら操作の直後、やり直しなら取り消しの直後）の時だけ引き継ぐ。
  static _liveForHistory(scope, ownerPath, expected) {
    if (!scope || !ownerPath || !expected) return null;
    const norm = value => typeof _meldexFormAppTabHistoryScope === 'function'
      ? _meldexFormAppTabHistoryScope({ path: value }) : String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const comparable = doc => {
      const copy = MeldexFormDocument.clone(doc || {});
      delete copy.title; delete copy.display_title; delete copy.meldex;
      delete copy.publish;
      return JSON.stringify(copy);
    };
    const want = comparable(expected);
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    for (const el of document.querySelectorAll('.gb-form-app')) {
      const app = el._gbFormApp;
      const store = app?.store;
      if (!app?.el || !store || app.definitionReadOnly || store.dirty || store.pending) continue;
      if (norm(app.path) !== norm(ownerPath) || app._historyScope() !== scope) continue;
      if (expected.meldex?.document_id && expected.meldex.document_id !== store.doc.meldex?.document_id) continue;
      if (comparable(store.doc) === want) return app;
    }
    return null;
  }
  static async copyWithPreview(path, copyOpen, { historyPending } = {}) {
    const route = '/outliner/duplicate', body = { path, include_form_content: true };
    const ids = window.MeldexStableCopyOperationIds;
    const prepared = ids?.prepare?.(route, body) || { body: { ...body, operation_id: crypto.randomUUID() }, key: '' };
    const origin = typeof state !== 'undefined' ? state.vaultPath : '';
    let abandoned = false, previewPath = '', commitReady, settleCommit, previewReady;
    const finish = error => {
      settleCommit?.(error ? { error } : {});
      if (!error && commitReady) {
        const clear = () => { if (FormAppComponent._pendingCopyCommits?.get(previewPath) === commitReady) FormAppComponent._pendingCopyCommits.delete(previewPath); };
        if (commitReady.historyReady) Promise.resolve(commitReady.historyReady).then(clear, clear); else clear();
      }
    };
    const abandon = () => {
      abandoned = true;
      if (commitReady) commitReady.abandoned = true;
      finish(new Error('接続先が変わったため、複製の表示を中止しました'));
      if (commitReady && FormAppComponent._pendingCopyCommits?.get(previewPath) === commitReady) FormAppComponent._pendingCopyCommits.delete(previewPath);
    };
    const published = event => {
      const detail = event.detail || {}, file = detail.form_content;
      if (abandoned || previewPath || detail.operation_id !== prepared.body.operation_id || detail.source_path !== path
        || !detail.new_path || file?.path !== detail.new_path || typeof file.content !== 'string' || !file.etag) return;
      if ((typeof state !== 'undefined' ? state.vaultPath : '') !== origin) { abandon(); return; }
      previewPath = detail.new_path;
      commitReady = new Promise(resolve => { settleCommit = resolve; });
      commitReady.historyReady = historyPending;
      (FormAppComponent._pendingCopyCommits ||= new Map()).set(previewPath, commitReady);
      try {
        previewReady = Promise.resolve(navOpen({ type: 'form-app', path: previewPath, label: detail.new_name || 'フォーム' },
          { forceNewTab: true, formCopyOpen: { ...copyOpen, file, commitReady } })).catch(() => false);
      } catch (_) { previewReady = Promise.resolve(false); }
    };
    window.addEventListener('meldex:copy-published', published);
    window.addEventListener('meldex:dropbox-auth-session-changed', abandon);
    window.addEventListener('meldex:mode-changed', abandon);
    try {
      const result = await apiPost(route, prepared.body);
      if (abandoned) throw new Error('接続先が変わったため、複製の表示を中止しました');
      if (result?.ok === false) throw new Error('フォームの複製を確定できません');
      finish();
      await previewReady;
      if (abandoned) throw new Error('接続先が変わったため、複製の表示を中止しました');
      ids?.complete?.(prepared.key);
      return { ...result, form_previewed: !!previewPath };
    } catch (error) {
      finish(error);
      await previewReady;
      throw error;
    } finally {
      window.removeEventListener('meldex:copy-published', published);
      window.removeEventListener('meldex:dropbox-auth-session-changed', abandon);
      window.removeEventListener('meldex:mode-changed', abandon);
    }
  }
  static prepareCopyOpen(path, { preloadSheet = true } = {}) {
    const activeTab = typeof GBTabs !== 'undefined' && typeof GBLayout !== 'undefined' ? GBTabs.getActiveTab(GBLayout.activePane) : null;
    const active = activeTab && typeof getComponentInstance === 'function' ? getComponentInstance(activeTab.id) : null;
    const matches = app => app?.path === path && app.store && typeof app._readSheet === 'function' && typeof app.flush === 'function';
    const app = matches(active) ? active : [...document.querySelectorAll('.gb-form-app')].map(el => el._gbFormApp).find(matches);
    if (!app) return null;
    const source = MeldexFormDocument.clone(app.store.doc.sheet);
    const generation = app._generation, owner = app.ctx, key = JSON.stringify(source);
    // A copy can contend with the mutation locks used by a fresh pivot read. Start
    // that read after publication, while showing only the existing definition
    // schema. Answers are loaded afresh before any interaction is enabled.
    const previewData = preloadSheet && !app.sheetError
      && !owner?.destroyed && !owner?.writeBlocked && owner?.dbPath && owner.dbMetadata && owner.pivotData
      ? MeldexFormDocument.clone({ dbPath: owner.dbPath, dbMetadata: owner.dbMetadata,
        pivotData: { ...owner.pivotData, entities: {}, _stubQueue: [], _unhydratedCount: 0 }, readOnly: !!owner.readOnly }) : null;
    const read = () => app._readSheet(source).then(data => ({ data }), error => ({ error }));
    let ready = preloadSheet && !previewData ? read() : null;
    return { source, previewData,
      flush: async () => app.path === path && await app.flush() && app.path === path,
      isCurrent: () => !!app.el && app._generation === generation && app.ctx === owner
        && !owner?.destroyed && !owner?.writeBlocked && !app._sourceMoved && JSON.stringify(app.store?.doc.sheet) === key,
      get ready() {
        if (!preloadSheet) return null;
        return ready ||= previewData && globalThis.requestAnimationFrame
          ? new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(read())))) : read();
      } };
  }
  async _readSheet(source, { foreground = false } = {}) {
    if (!source.path) return {};
    let path = source.path;
    const browserData = globalThis.MeldexExportSave?.isBrowserDataContext?.();
    // M-026: シートは両版とも番号（sheet.cloud_id＝Dropboxの番号）を先に引く。sheet.id は端末ごとの値なので
    // デスクトップ版の読み取りの互換だけに使う。Cloud版で番号から見つからない時は従来どおり開かない
    // （同じパスの別のシートへ結び付けない）。
    const referenceIds = globalThis.MeldexReferenceIds;
    const cloudId = referenceIds?.isDropboxId?.(source.cloud_id) ? source.cloud_id : '';
    let sheetCloudId = '';
    if (cloudId) {
      const kind = /\.mel-sheet$/i.test(source.path) ? 'file' : 'directory';
      const resolved = await referenceIds.resolveRef({ id: cloudId, path: source.path, kind });
      if (resolved && (resolved.via === 'id' || resolved.via === 'cache') && resolved.path) {
        path = resolved.path;
        sheetCloudId = cloudId;
      } else if (browserData) throw new Error('シートの識別番号を確認できません');
    }
    const identity = sheetCloudId ? '' : (browserData ? source.cloud_id : source.id);
    if (identity) {
      const resolved = await apiFetch('/file-path?id=' + encodeURIComponent(identity) + '&hint=' + encodeURIComponent(source.path), { silentError: true, ...(foreground ? { foreground: true } : {}) });
      if (!resolved?.path) throw new Error('シートの識別番号を確認できません');
      path = resolved.path;
    }
    const readOptions = foreground ? { foreground: true } : undefined;
    const [metadata, pivot, access, knownCloudId] = await Promise.all([
      apiFetch('/db-metadata?path=' + encodeURIComponent(path), readOptions),
      // 所属シートは丸ごと読まない。シートを開く時と同じ段階読み込み（最初の分＋全部の行の名前とID）で読み、
      // 残りの行の値は _loadSheet が裏で読む。回答そのものは、選んだ時に1件ずつ読む。
      apiFetch('/pivot?path=' + encodeURIComponent(path)
        + (typeof _dbExpandWindowedPivotStubs === 'function' && typeof _dbStartBackgroundPivotHydration === 'function' ? '&window_limit=240' : ''), readOptions),
      MeldexEntityDetail.resolveReadOnly(path, false),
      // 番号の無いフォームは、開いたシートの番号を通信せずに引いておく（次に利用者が保存した時に書く）。
      sheetCloudId || cloudId || typeof referenceIds?.lookupId !== 'function' ? sheetCloudId : referenceIds.lookupId(path),
    ]);
    // フォームの中のリレーション列も、参照先シートを番号で先に引く（覚えていれば照会しない）。
    if (metadata?.property_types && typeof _dbPrimeRelationTargetIds === 'function') {
      await _dbPrimeRelationTargetIds(path, metadata.property_types).catch(() => 0);
    }
    if (pivot?.windowed && typeof _dbExpandWindowedPivotStubs === 'function') _dbExpandWindowedPivotStubs(pivot);
    return { dbPath: path, dbMetadata: metadata, pivotData: pivot, readOnly: !!access.readOnly,
      sheetCloudId: referenceIds?.isDropboxId?.(knownCloudId) ? knownCloudId : '' };
  }
  // M-026: 番号で分かったシートの今の場所と番号（cloud_id）を、定義のメモリ上だけへ写す。
  // 保存も「変更あり」の印も付けない。次に利用者が定義を保存した時に今のパスと番号が書き込まれる。
  _adoptResolvedSheet(source, dbPath, sheetCloudId) {
    const store = this.store;
    if (!store || this.definitionReadOnly || store.doc.sheet !== source || !dbPath) return;
    const cloudId = source.cloud_id || sheetCloudId || '';
    const nativeId = !sheetCloudId && source.id && !globalThis.MeldexExportSave?.isBrowserDataContext?.();
    const path = nativeId || (sheetCloudId && sheetCloudId === source.cloud_id) ? dbPath : source.path;
    if (path === source.path && (source.cloud_id || '') === cloudId) return;
    const doc = MeldexFormDocument.clone(store.doc);
    doc.sheet.path = path;
    if (cloudId) doc.sheet.cloud_id = cloudId;
    store.doc = doc;
  }
  async _loadSheet(copyOpen, { preserveContextUntilReady = false, openRead = null, foreground = false } = {}) {
    this.sheetError = '';
    this._sourceMoved = false;
    const source = this.store.doc.sheet;
    const previous = this.ctx;
    const ctx = { paneId: this.paneId, tabId: this.tabId, containerEl: this.el, dbPath: source.path, filter: 'disabled', formApp: this, writeBlocked: !!this.el?.inert };
    const current = () => preserveContextUntilReady ? this.ctx === previous && !previous?.destroyed : this.ctx === ctx && !ctx.destroyed;
    const activate = () => {
      if (previous) { previous.destroyed = true; previous.writeBlocked = true; }
      this.ctx = ctx;
    };
    if (!preserveContextUntilReady) activate();
    if (!source.path) { if (preserveContextUntilReady) activate(); return; }
    try {
      let data;
      if (openRead?.sheet && JSON.stringify(openRead.sheetSource) === JSON.stringify(source)) {
        const result = await openRead.sheet;
        if (result.error) throw result.error;
        data = result.value;
      } else if (copyOpen?.ready && copyOpen.isCurrent?.() && JSON.stringify(copyOpen.source) === JSON.stringify(source)) {
        const result = await copyOpen.ready;
        if (result.error) throw result.error;
        data = result.data;
      } else data = await this._readSheet(source, { foreground });
      if (!current()) return;
      const { sheetCloudId, ...sheetData } = data || {};
      Object.assign(ctx, sheetData, { readOnly: !!data.readOnly || this._embeddedReadOnly === true });
      this._adoptResolvedSheet(source, data.dbPath, sheetCloudId);
      if (typeof _stampPivotValueEntityPaths === 'function') _stampPivotValueEntityPaths(data.dbPath, data.pivotData);
      // まだ値を読んでいない行は、シートと同じ仕組みで裏で読む（全部の値が要る操作は、同じ仕組みで読み終わりを待つ）。
      if (ctx.pivotData?._unhydratedCount > 0 && typeof _dbStartBackgroundPivotHydration === 'function') {
        _dbStartBackgroundPivotHydration(ctx, data.dbPath, '', ctx._dbLoadSeq);
      }
    } catch (error) { if (current()) this.sheetError = '参照先シートを開けません: ' + (error.userMessage || error.message); }
    finally { if (preserveContextUntilReady && current()) activate(); }
  }
  getLayout() { return this.store?.doc.layout; }
  getConfig(props, propTypes) {
    const doc = this.store.doc, layout = doc.layout;
    // Editor controls mutate their working config before calling saveConfig.
    // Nested labels/descriptions/rules must not mutate the Store's before snapshot.
    const cfg = MeldexFormDocument.clone({ ...doc.formConfig, ...(layout ? MeldexDbFormModel.forLayout(layout, doc.formConfig) : {}) });
    return normalizeDbFormConfig({ ...cfg, layoutId: layout?.id || '', mode: this._mode || (this.definitionReadOnly ? 'entry' : doc.formConfig?.mode) || 'entry' },
      [...props, ...MeldexDbFormModel.layoutFields(layout)], propTypes);
  }
  saveConfig(config, options = {}) {
    this._mode = config.mode;
    if (options.shared === false) return true;
    if (this.definitionReadOnly) return true;
    const previous = { ...this.store.doc.formConfig, mode: config.mode, layoutId: config.layoutId };
    return this._update(doc => {
      doc.formConfig = MeldexFormDocument.clone(config);
      if (doc.layout) {
        doc.layout.formConfig = MeldexDbFormModel.normalize(config, MeldexDbFormModel.layoutFields(doc.layout));
        delete doc.layout.formConfig.mode; delete doc.layout.formConfig.layoutId;
      }
    }, { history: JSON.stringify(previous) !== JSON.stringify(config) });
  }
  _button(label, run) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'gb-btn'; button.textContent = label;
    button.dataset.e2eId = `form-${this.tabId}-${label}`;
    button.addEventListener('click', async event => {
      try { await run(event); } catch (error) { showStatus(error.userMessage || error.message, true); }
    }); return button;
  }
  async _leave() { return !this.el || await MeldexDbFormRuntime.confirmLeave(this.el); }
  _blockSheetSwitch(path) {
    if (this.ctx) { this.ctx.destroyed = true; this.ctx.writeBlocked = true; }
    this.ctx = { dbPath: path, writeBlocked: true };
    this.sheetError = '保存先の変更を保存できませんでした。「保存を再試行」で保存してから入力してください。';
  }
  async _saveDefinitionAndSheet() {
    const store = this.store, generation = this._generation;
    const saved = !store || await store.save();
    if (saved && this.store === store && this._generation === generation && this._pendingSheetSwitch) {
      this._pendingSheetSwitch = false;
      await this._loadSheet();
      if (this.store === store && this._generation === generation) this._render();
    }
    return saved;
  }
  async _chooseSheet() {
    const select = this.sheetSelect;
    const path = select.value;
    const store = this.store, generation = this._generation;
    const current = () => this.store === store && this._generation === generation && this.el;
    if (path === this.ctx.dbPath) return;
    if (!await this._leave()) { select.value = this.ctx.dbPath; return; }
    if (!current()) return;
    if (this.definitionReadOnly) return;
    const controls = [...select.closest('.gb-form-app-toolbar').querySelectorAll('button,select')]
      .map(control => [control, control.disabled]);
    controls.forEach(([control]) => { control.disabled = true; });
    this.surface.inert = true;
    try {
      // M-026: シートの番号（Dropboxの番号）は両版で sheet.cloud_id に書く（分かる時だけ）。sheet.id は端末ごとの値。
      const lookupCloudId = globalThis.MeldexReferenceIds?.lookupId;
      const [id, cloudId] = path ? await Promise.all([
        apiFetch('/file-id?path=' + encodeURIComponent(path), { silentError: true }).catch(() => null),
        typeof lookupCloudId === 'function' ? Promise.resolve(lookupCloudId(path)).catch(() => '') : '',
      ]) : [null, ''];
      if (!current()) return;
      this._update(doc => {
        doc.sheet = { path, id: id?.file_id || '' };
        if (globalThis.MeldexReferenceIds?.isDropboxId?.(cloudId)) doc.sheet.cloud_id = cloudId;
        if (doc.publish?.form_submit_enabled) doc.publish = { ...doc.publish, form_submit_enabled: false,
          form_submit_token: crypto.randomUUID().replace(/-/g, '') };
      });
      clearTimeout(this._saveTimer);
      this._pendingSheetSwitch = true;
      const saved = await this._saveDefinitionAndSheet();
      if (!current()) return;
      if (!saved) {
        this._blockSheetSwitch(path);
        this._render();
      }
    } finally {
      controls.forEach(([control, disabled]) => { control.disabled = disabled; });
      if (current() && this.surface) this.surface.inert = false;
    }
  }
  _scheduleToolbarChoices(control, read) {
    const store = this.store, generation = this._generation;
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      control.removeEventListener('pointerdown', start);
      control.removeEventListener('focus', start);
      if (!control.isConnected || this.store !== store || this._generation !== generation) return;
      read();
    };
    // Current sheet and fields are already available. Prefetch other choices
    // after the first content frame; user interaction can start them sooner.
    control.addEventListener('pointerdown', start, { once: true });
    control.addEventListener('focus', start, { once: true });
    if (globalThis.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(start));
    else start();
  }
  async _fillSheets(select) {
    try {
      const data = await apiFetch('/databases');
      if (!select.isConnected) return;
      const items = Array.isArray(data) ? data : data.databases || [];
      items.filter(item => item.type !== 'calendar').forEach(item => {
        if ([...select.options].some(option => option.value === item.path)) return;
        const option = document.createElement('option'); option.value = item.path; option.textContent = item.name + ' — ' + (item.relPath || item.path);
        select.appendChild(option);
      });
      select.value = this.ctx.dbPath || '';
    } catch (error) { this.status.textContent = 'シート一覧を取得できません: ' + error.message; }
  }
  async _collectPresetChoices() {
    const choices = [];
    const add = (categoryLabel, category, items, layouts = false, builtin = false) => {
      (Array.isArray(items) ? items : []).forEach(item => {
        const name = layouts ? item?.name : item?.layout?.name;
        if (!item || !name) return;
        choices.push({ item, layout: layouts, name, category, categoryLabel, builtin });
      });
    };
    add('標準', 'standard', MeldexDbTopicLayoutPresets.getTemplates(), false, true);
    add('シートのレイアウト', 'sheet', this.ctx.dbMetadata?.view_config?.entityLayouts || [], true, false);
    try {
      const library = await MeldexDbTopicLayoutStyle.loadSharedTemplateLibrary();
      add('マイテンプレート', 'custom', library.templates || [], false, false);
    } catch (_) { /* Built-in and sheet layouts remain available offline. */ }
    return choices;
  }
  async _presetOptions(select) {
    const choices = await this._collectPresetChoices();
    if (!select.isConnected) return;
    select.querySelectorAll('optgroup').forEach(group => group.remove());
    select._templateChoices = choices;
    const groups = new Map();
    choices.forEach((choice, index) => {
      let group = groups.get(choice.category);
      if (!group) {
        group = document.createElement('optgroup');
        group.label = choice.categoryLabel;
        groups.set(choice.category, group);
        select.appendChild(group);
      }
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = choice.name;
      group.appendChild(option);
    });
  }
  async _usePreset(select) {
    if (select.value === '') return;
    const choice = select._templateChoices?.[Number(select.value)]; select.value = '';
    await this._applyPresetChoice(choice);
  }
  async _applyPresetChoice(choice) {
    const store = this.store, generation = this._generation;
    if (!choice || !await this._leave() || store !== this.store || generation !== this._generation || this.definitionReadOnly) return false;
    this._mode = 'entry';
    let layout;
    if (choice.layout) layout = _elNormalizeLayout(MeldexFormDocument.clone(choice.item));
    else {
      const columns = Object.entries(getPropertyTypes(this.ctx.dbPath, this.ctx)).map(([name, column]) => ({ ...column, name, id: column.property_id || '' }));
      layout = _elNormalizeLayout(MeldexDbTopicLayoutStyle.importTemplate(choice.item, [], columns).layout);
    }
    layout.formConfig = MeldexDbFormModel.forLayout(layout);
    this._update(doc => { doc.layout = layout; doc.formConfig = { ...doc.formConfig, ...layout.formConfig, mode: 'entry' }; });
    this._render();
    return true;
  }
  async _openTemplatePicker(returnFocus) {
    if (!window.MeldexTemplatePicker?.open) throw new Error('テンプレート画面を読み込めませんでした');
    const owner = returnFocus?.focus ? returnFocus : document.activeElement;
    const loadItems = async () => {
      const seen = new Map();
      return (await this._collectPresetChoices()).map(choice => {
        const source = choice.layout ? choice.item : (choice.item?.layout || choice.item);
        const baseId = choice.item?.id || choice.item?.template_id || source?.id || choice.name;
        const stem = `${choice.category}:${String(baseId)}`;
        const suffix = seen.get(stem) || 0;
        seen.set(stem, suffix + 1);
        const id = suffix ? `${stem}:${suffix + 1}` : stem;
        return {
          id,
          name: choice.name,
          category: choice.category,
          categoryLabel: choice.categoryLabel,
          builtin: choice.builtin,
          badge: choice.categoryLabel,
          createdAt: choice.item?.createdAt || choice.item?.created_at || choice.item?.created,
          updatedAt: choice.item?.updatedAt || choice.item?.updated_at || choice.item?.modifiedAt || choice.item?.modified_at,
          description: '配置・書式・入力設定を現在のフォームへ適用します。',
          renderThumbnail: host => {
            const preview = document.createElement('div');
            preview.className = 'gb-tpl-form-preview';
            const cells = Array.isArray(source?.cells) ? source.cells.filter(cell => cell?.type === 'field').slice(0, 4) : [];
            (cells.length ? cells : [{ prop: choice.name }]).forEach(cell => {
              const row = document.createElement('div');
              row.className = 'gb-tpl-form-row';
              row.textContent = cell.prop || cell.label || cell.name || '入力項目';
              preview.appendChild(row);
            });
            host.appendChild(preview);
          },
          details: host => { host.textContent = `${choice.categoryLabel}。適用前のフォーム内容は履歴から元に戻せます。`; },
          _choice: choice,
        };
      });
    };
    return window.MeldexTemplatePicker.open({
      id: 'form-template-picker',
      title: 'フォームテンプレート',
      loadItems,
      returnFocus: owner,
      primaryAction: { label: '適用', run: item => this._applyPresetChoice(item._choice) },
      e2e: {
        dialog: `form-${this.tabId}-template-dialog`,
        grid: `form-${this.tabId}-template-grid`,
        preview: `form-${this.tabId}-template-preview`,
        search: `form-${this.tabId}-template-search`,
        card: `form-${this.tabId}-template-card`,
        apply: `form-${this.tabId}-template-apply`,
      },
    });
  }
  async _automaticLayout() {
    const store = this.store, generation = this._generation;
    if (!await this._leave() || store !== this.store || generation !== this._generation) return;
    const fields = this.getConfig(this.ctx.pivotData?.properties || [], getPropertyTypes(this.ctx.dbPath, this.ctx)).fields;
    this._update(doc => {
      doc.layout = _elNormalizeLayout({ id: _elGenId('form'), name: 'フォーム', canvasSize: { w: 1000, h: Math.max(700, fields.length * 140 + 40) },
        cells: fields.map((prop, index) => ({ id: _elGenId('field'), type: 'field', prop, x: 20, y: 20 + index * 140, w: 940, h: 120 })) });
      doc.layout.formConfig = MeldexDbFormModel.forLayout(doc.layout, doc.formConfig);
    }); this._render();
  }
  _recordTemplateRegistration(template) {
    if (typeof historyPush !== 'function') return;
    const captured = MeldexFormDocument.clone(template);
    historyPush('フォーム: テンプレートに登録',
      () => MeldexDbTopicLayoutStyle.changeSharedTemplateInLibrary(captured, null),
      () => MeldexDbTopicLayoutStyle.changeSharedTemplateInLibrary(null, captured), this._historyScope());
  }
  async registerTemplate() {
    this._commitFocusedControl();
    const store = this.store;
    if (!store) return;
    // A definition snapshot deliberately excludes the destination sheet and response values.
    const fields = this.getConfig(this.ctx.pivotData?.properties || [], getPropertyTypes(this.ctx.dbPath, this.ctx)).fields;
    const layout = MeldexFormDocument.clone(this.getLayout() || {
      id: _elGenId('form'), canvasSize: { w: 1000, h: Math.max(700, fields.length * 140 + 40) },
      cells: fields.map((prop, i) => ({ id: _elGenId('field'), type: 'field', prop, x: 20, y: 20 + i * 140, w: 940, h: 120 })),
    });
    layout.formConfig = MeldexDbFormModel.forLayout(layout, store.doc.formConfig);
    const columns = Object.entries(getPropertyTypes(this.ctx.dbPath, this.ctx)).map(([name, column]) => ({ ...column, name, id: column.property_id || '' }));
    // Keep stable column identities even when the source uses an automatic layout.
    layout.cells.filter(cell => cell.type === 'field').forEach(cell => { cell.columnId = columns.find(column => column.name === cell.prop)?.id || cell.columnId || ''; });
    const name = document.createElement('input'); name.className = 'gb-input'; name.setAttribute('aria-label', 'テンプレート名'); name.dataset.e2eId = 'form-register-template-name'; name.value = store.doc.title || layout.name || 'フォーム';
    const body = document.createElement('div');
    body.appendChild(GBUI.createField({ label: 'テンプレート名', input: name }));
    const hint = document.createElement('p'); hint.textContent = '配置・書式・入力設定を登録します。他のフォームの「テンプレートを適用」から選べます。入力済みの値や参照先シートは含みません。'; body.appendChild(hint);
    const status = document.createElement('p'); status.setAttribute('role', 'status'); body.appendChild(status);
    const save = document.createElement('button'); save.type = 'button'; save.className = 'gb-btn gb-btn-primary'; save.textContent = '登録'; save.dataset.e2eId = 'form-register-template-save';
    let busy = false;
    const modal = GBUI.createModal({ id: 'form-register-template', title: 'テンプレートに登録', body, footer: [save], initialFocus: name,
      onBeforeClose: () => !busy });
    save.addEventListener('click', async () => {
      if (busy) return;
      if (!name.value.trim()) { status.textContent = 'テンプレート名を入力してください'; name.focus(); return; }
      busy = true; save.disabled = true; name.disabled = true;
      try {
        layout.name = name.value.trim();
        const template = MeldexDbTopicLayoutStyle.exportTemplate(layout, columns);
        const result = await MeldexDbTopicLayoutStyle.saveSharedTemplateToLibrary(template);
        if (!result.saved) throw new Error('同名のテンプレートがあります。別の名前で登録してください');
        this._recordTemplateRegistration(template);
        status.textContent = result.shared === false ? 'この端末に登録しました。共有先が利用できるときに他の端末へ同期できます。'
          : result.cacheSaved === false ? 'テンプレートに登録しました。この端末への控えは保存できませんでした。' : 'テンプレートに登録しました';
        if (this.store === store && this.el?.isConnected) {
          const select = this.el.querySelector('[data-form-templates]');
          if (select) { select.replaceChildren(new Option(this.getLayout() ? '現在の配置: ' + this.getLayout().name : 'テンプレートを選択', '')); this._presetOptions(select); }
        }
      } catch (error) { status.textContent = error.userMessage || error.message; }
      finally { busy = false; save.disabled = false; name.disabled = false; }
    });
    modal.open();
  }
  async _design() {
    const owner = this.store, version = this._generation;
    if (!await this._leave() || owner !== this.store || version !== this._generation || !this.getLayout()) return;
    const root = this.surface, session = { editMode: true }, store = this.store, generation = this._generation;
    const render = () => {
      _elCloseEditPopups();
      root.replaceChildren(this._button('配置編集を終了', () => this._render()));
      const editor = document.createElement('div'); root.appendChild(editor);
      const layout = this.getLayout();
      const types = getPropertyTypes(this.ctx.dbPath, this.ctx);
      _elRenderLayoutBody(editor, { properties: Object.fromEntries(Object.keys(types).map(name => [name, []])) }, '', {
        ctx: this.ctx, propTypes: types, layoutDraft: { layout, session, persist: mutator => {
          if (!editor.isConnected || store !== this.store || generation !== this._generation) return false;
          return this._update(doc => mutator(doc.layout));
        } },
      }, this.ctx.dbPath, layout.id, render);
    }; this._designRender = render; render();
  }
  async _openSheet() {
    const path = this.ctx?.dbPath;
    if (!path) return false;
    const paneId = typeof _getFileOpenPane === 'function' ? _getFileOpenPane(GBLayout.activePane) : GBLayout.activePane;
    const store = this.store, generation = this._generation;
    const activeTabId = GBTabs.getActiveTab(paneId)?.id;
    if (!await this.flush() || !this.el || this.store !== store || this._generation !== generation ||
        this.ctx?.dbPath !== path || GBTabs.getActiveTab(paneId)?.id !== activeTabId) return false;
    const label = this.ctx.dbMetadata?.display_title || path.split(/[\\/]/).pop();
    return GBTabs.addTab(paneId, label, 'pivot', path, { dbPath: path }, { preferTargetPane: true });
  }
  _render() {
    if (!this.el || !this.store) return;
    if (this._designRender) _elCloseEditPopups();
    this._designRender = null;
    this.el.replaceChildren();
    const bar = document.createElement('div');
    bar.className = 'gb-form-app-toolbar gb-toolbar gb-toolbar-main';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'フォームの操作');
    this.el.appendChild(bar);
    const iconButton = (label, iconName, run) => {
      const button = this._button(label, run);
      button.className = 'tb-icon-btn';
      button.innerHTML = lucide(iconName, 16);
      button.title = label;
      button.setAttribute('aria-label', label);
      return button;
    };
    const textButton = (label, run) => {
      const button = this._button(label, run);
      button.className = 'tb-text-btn';
      return button;
    };
    // 左端のアプリアイコンがメインメニューボタン（UI共通ルール19）。☰と「フォルダツリーで表示」は置かない。
    if (typeof toolbarAppIconElement === 'function') {
      bar.appendChild(toolbarAppIconElement('form-app', { onClick: event => showToolMenu(event, 'form-app', this) }));
    }
    this.titleElement = document.createElement('span');
    this.titleElement.className = 'tb-title tb-file-title';
    this.titleElement.textContent = this.state.label || this.store.doc.display_title || this.store.doc.title || 'フォーム';
    this.titleElement.title = this.titleElement.textContent;
    const fileIcon = window.MeldexFileIcons?.toolbarIconHtml?.('form-app');
    if (fileIcon) bar.insertAdjacentHTML('beforeend', fileIcon);
    bar.appendChild(this.titleElement);
    const separator = document.createElement('div'); separator.className = 'sep'; bar.appendChild(separator);
    const source = document.createElement('label'); source.className = 'gb-form-source-sheet'; source.textContent = '参照先シート';
    const select = document.createElement('select'); select.className = 'gb-select tb-select'; select.setAttribute('aria-label', '参照先シート');
    select.dataset.e2eId = `form-${this.tabId}-source-sheet`;
    const empty = document.createElement('option'); empty.value = ''; empty.textContent = 'シートを選択'; select.appendChild(empty);
    if (this.ctx.dbPath) {
      const option = document.createElement('option'); option.value = this.ctx.dbPath;
      option.textContent = this.ctx.dbMetadata?.display_title || this.ctx.dbPath.split(/[\\/]/).pop(); select.appendChild(option); select.value = option.value;
    }
    this.sheetSelect = select; source.appendChild(select); bar.appendChild(source);
    select.disabled = this.definitionReadOnly; select.addEventListener('change', () => this._chooseSheet().catch(error => showStatus(error.message, true)));
    this._scheduleToolbarChoices(select, () => this._fillSheets(select));
    if (this.ctx.dbPath && !this.sheetError) {
      bar.appendChild(textButton('シートを開く', () => this._openSheet()));
      const templateButton = iconButton('テンプレート', 'layoutTemplate', event => this._openTemplatePicker(event.currentTarget));
      templateButton.dataset.e2eId = `form-${this.tabId}-templates`;
      templateButton.disabled = this.definitionReadOnly;
      bar.appendChild(templateButton);
      const presets = document.createElement('select'); presets.className = 'gb-select tb-select'; presets.setAttribute('aria-label', 'テンプレートを適用'); presets.dataset.formTemplates = '1';
      presets.dataset.e2eId = `form-${this.tabId}-layout`;
      presets.hidden = true; presets.tabIndex = -1; presets.setAttribute('aria-hidden', 'true');
      const current = document.createElement('option'); current.value = ''; current.textContent = this.getLayout() ? '現在の配置: ' + this.getLayout().name : 'テンプレートを選択'; presets.appendChild(current);
      presets.disabled = this.definitionReadOnly; presets.addEventListener('change', () => this._usePreset(presets).catch(error => showStatus(error.message, true))); bar.appendChild(presets);
      this._scheduleToolbarChoices(presets, () => this._presetOptions(presets));
      const automatic = textButton('現在の列から配置を作成', () => this._automaticLayout()); automatic.disabled = this.definitionReadOnly; bar.appendChild(automatic);
      const design = textButton('配置を編集', () => this._design()); design.disabled = this.definitionReadOnly || !this.getLayout(); bar.appendChild(design);
    }
    bar.appendChild(textButton('再読込', async () => {
      if (!await this._leave()) return;
      if (this.store.dirty && !await cfConfirm('未保存のフォーム定義を破棄して読み直しますか？')) return;
      await this.load(this.path, { discardDraft: true });
    }));
    // 参照先シートはフォームの中心となる操作なので、幅が狭くても「隠れている操作（▼）」へ移さない。
    window.MeldexToolbarOverflow?.setup?.({ toolbar: bar, keep: ['.gb-form-source-sheet'], stableGeometry: true });
    const saveBar = document.createElement('div'); saveBar.className = 'gb-form-app-save'; this.el.appendChild(saveBar);
    this.status = document.createElement('span'); this.status.setAttribute('role', 'status'); saveBar.appendChild(this.status);
    this.retry = this._button('保存を再試行', () => this._saveDefinitionAndSheet()); saveBar.appendChild(this.retry);
    this.exportDraft = this._button('下書きを書き出す', () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(this.store.doc, null, 2)], { type: 'application/json' }));
      try {
        const link = document.createElement('a'); link.href = url;
        link.download = (GBPathUtils.displayTitle.storageName(this.store.doc.title || 'フォーム')) + '.mel-form';
        link.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    }); saveBar.appendChild(this.exportDraft);
    if (this.definitionReadOnly) saveBar.appendChild(document.createTextNode('（フォーム定義は読み取り専用）'));
    this.surface = document.createElement('div'); this.surface.className = 'form-view gb-form-app-surface'; this.el.appendChild(this.surface);
    if (this.sheetError || !this.ctx.dbPath) {
      const hint = document.createElement('p'); hint.textContent = this.sheetError || '入力先のシートを選択してください。入力したトピックはシートへ保存され、配置と入力設定はこのフォームに保存されます。'; this.surface.appendChild(hint);
    } else {
      const rendered = renderDbFormView(this.ctx);
      Promise.resolve(rendered).then(() => window.CommentBadges?.refreshForm?.(this)).catch(() => {});
    }
    this._changed();
  }
  // アノテート一覧からフォームの項目へ移動する。
  revealAnnotationTarget(ref = {}) {
    const field = ref.field;
    if (!field) return false;
    const target = [...(this.surface?.querySelectorAll?.('[data-form-field]') || [])].find(el => el.dataset.formField === field);
    if (!target) return false;
    window.MeldexMobileNotionUi?.closeRightDrawer?.();
    target.scrollIntoView?.({ block: 'center' });
    const input = target.matches?.('input,textarea,select') ? target : target.querySelector('input,textarea,select,[tabindex]');
    input?.focus?.({ preventScroll: true });
    return true;
  }
  async flush() {
    this._commitFocusedControl();
    if (!await this._leave()) return false;
    clearTimeout(this._saveTimer);
    return this._saveDefinitionAndSheet();
  }
  async reload() {
    if (!await this.flush()) return false;
    return this.load(this.path);
  }
  handleKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return false;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      this.saveDefinition(); return true;
    }
    return false;
  }
  _scheduleResponseIntake() {
    clearTimeout(this._responseTimer);
    if (!globalThis.MeldexCloudFormRelay?.drainApp || !this.store?.doc.publish?.intake_channel) return;
    const store = this.store, generation = this._generation, path = this.path;
    let timer;
    const current = () => this.el && this.store === store && this._generation === generation
      && this.path === path && timer === this._responseTimer;
    const run = async () => {
      if (!current()) return;
      const cfg = store.doc.publish;
      const channel = cfg?.intake_channel?.id;
      const { form_source_id, form_submit_token, form_submit_enabled, html_vault_path } = cfg || {};
      const samePublication = () => {
        const active = store.doc.publish;
        return active?.intake_channel?.id === channel && active?.form_source_id === form_source_id
          && active?.form_submit_token === form_submit_token && active?.form_submit_enabled === form_submit_enabled
          && active?.html_vault_path === html_vault_path;
      };
      const outcomes = new Map();
      try {
        const result = await MeldexCloudFormRelay.drainApp(this, outcomes);
        // busy・準備待ちでは未反映の回答が解消したとはいえない。
        if (result && current() && samePublication()) {
          this._applyIntakeResult(channel, result, outcomes);
          this._renderSaveStatus();
        }
      } catch (error) {
        if (current() && samePublication()) {
          this._intakeNotice = '回答を取り込めません: ' + (error.userMessage || error.message);
          this._renderSaveStatus();
        }
      } finally {
        if (current()) timer = this._responseTimer = setTimeout(run, 30000);
      }
    };
    timer = this._responseTimer = setTimeout(run, 1000);
  }

  _applyIntakeResult(channel, result, outcomes) {
    // 一覧は最大100件ずつ。空の一覧や別の回答の取込で未解決の警告を消さない。
    if (!this._pendingIntake || this._pendingIntake.channel !== channel) {
      this._pendingIntake = { channel, failed: new Set(), queued: new Set() };
    }
    const { failed, queued } = this._pendingIntake;
    // 別のタブで同じ受付番号が受領済みになった場合も照合する。
    if (failed.size || queued.size) {
      const io = MeldexCloudFormRelay.appIo(channel);
      for (const ids of [failed, queued]) {
        for (const id of ids) if (!outcomes.has(id) && io.hasReceipt(id)) ids.delete(id);
      }
    }
    for (const [id, state] of outcomes) {
      failed.delete(id);
      queued.delete(id);
      if (state === 'queued') queued.add(id);
      else if (state !== 'received') failed.add(id);
    }
    if (result.failed || result.blocked || failed.size) {
      this._intakeNotice = '未反映の回答があります。保存先・共有権限・受付設定を確認してください。';
    } else if (result.queued || queued.size) {
      this._intakeNotice = (result.imported ? '回答を' + result.imported + '件取り込みました。' : '')
        + '回答' + (queued.size || result.queued) + '件は受付待ちです。保存先を編集できる状態になると再試行します。';
    } else if (result.imported) this._intakeNotice = '回答を' + result.imported + '件取り込みました。参照先シートで確認できます。';
    else if (result.replayed) this._intakeNotice = '受領済みの回答を確認しました。';
    else this._intakeNotice = '';
  }

  _ownsDetailPanel() {
    return !this._embedded && this.paneId === GBLayout.activePane
      && GBTabs.getActiveTab(this.paneId)?.id === this.tabId;
  }
  _syncDetailPanel() {
    const path = this.path || this._tab()?.path || this.state.formPath;
    if (!this._ownsDetailPanel()) return;
    // 作成途中（まだファイルが無い）の時は、前に開いたファイルのプロパティを出し続けない。
    if (!path) { window.GBOptionTargetContext?.clear?.('form-new'); return; }
    if (typeof _syncDetailPanel === 'function') {
      if (this._detailSyncInFlight?.path === path) return this._detailSyncInFlight.promise;
      const pending = { path };
      pending.promise = Promise.resolve(_syncDetailPanel(this.state.label || 'フォーム', path, 'form-app')).then(result => {
        if (result === false || !this._ownsDetailPanel() || path !== (this.path || this._tab()?.path || this.state.formPath)) return result;
        this._renderFieldInspector();
        if (this.paneId === GBLayout.activePane && typeof switchDetailTab === 'function' && typeof _resolveDetailTabForType === 'function') {
          // 利用者が別のタブ（プロパティ等）を選んでいる時は切り替えない。何も選ばれていない時か、表示されないタブの時だけ。
          const current = typeof _currentDetailTab !== 'undefined' ? _currentDetailTab : null;
          const currentButton = current ? document.querySelector(`[data-detail-tab="${current}"]`) : null;
          if (!current || (currentButton && currentButton.hidden)) switchDetailTab(_resolveDetailTabForType('form-app', 'form-field'));
        }
        return result;
      }).finally(() => {
        if (this._detailSyncInFlight === pending) this._detailSyncInFlight = null;
      });
      this._detailSyncInFlight = pending;
      return pending.promise;
    }
    window.GBOptionTargetContext?.set({ path, kind:'form-app', fileType:'form-app' }, 'form-open');
  }
  // オプションパネルの「項目」タブ: 選択中（入力中）の項目の設定と操作を出す。
  _renderFieldInspector() {
    if (!this._ownsDetailPanel()) return;
    const root = document.getElementById('detail-tab-form-field');
    if (!root) return;
    root.replaceChildren();
    const title = document.createElement('h3'); title.textContent = '選択項目'; root.appendChild(title);
    const field = this._selectedField;
    const layout = this.getLayout?.();
    const types = this.ctx?.dbPath && typeof getPropertyTypes === 'function' ? getPropertyTypes(this.ctx.dbPath, this.ctx) || {} : {};
    const config = this.store?.doc ? this.getConfig(this.ctx?.pivotData?.properties || [], types) : null;
    if (!field || !config?.fields?.includes(field)) {
      const hint = document.createElement('p'); hint.textContent = '項目を選ぶと設定と操作が出ます。'; root.appendChild(hint);
      return;
    }
    const rule = MeldexDbFormModel.ruleFor?.(config, field, typeof getValidationRules === 'function' ? getValidationRules(this.ctx?.dbPath) : []) || {};
    const rows = [
      ['列', field],
      ['表示名', config.labels?.[field] || field],
      ['列タイプ', typeof getPropertyTypeLabel === 'function' ? getPropertyTypeLabel(types[field]?.type || 'text') : (types[field]?.type || 'text')],
      ['入力必須', rule.required ? 'はい' : 'いいえ'],
      ['参照先シート', this.ctx?.dbMetadata?.display_title || String(this.ctx?.dbPath || '').split(/[\\/]/).pop() || '未選択'],
    ];
    const list = document.createElement('dl'); list.className = 'gb-form-field-inspector';
    for (const [name, value] of rows) {
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      list.append(dt, dd);
    }
    root.appendChild(list);
    const annotate = this._button('アノテートを追加', event => {
      const target = [...(this.surface?.querySelectorAll?.('[data-form-field]') || [])].find(el => el.dataset.formField === field);
      window.CommentBadges?.addCommentHere?.({ targetKind: 'form_field', filePath: this.path, targetRef: { file: this.path, field }, snapshot: field }, { anchorEl: target || event.currentTarget, retainOnFailure: true, returnSavedRow: true, includeAnnotationRevision: false });
    });
    annotate.dataset.e2eId = 'form-field-add-annotation';
    root.appendChild(annotate);
    const design = this._button('配置を編集', () => this._design());
    design.disabled = this.definitionReadOnly || !layout;
    root.appendChild(design);
  }
  saveDefinition() {
    this._commitFocusedControl();
    clearTimeout(this._saveTimer);
    return this._saveDefinitionAndSheet();
  }
  _commitFocusedControl() {
    const control = document.activeElement;
    if (this.el?.contains(control) && control.matches('input,textarea,select,[contenteditable=true]')) control.blur();
  }
  _mapReferenceRename(path, oldPath, newPath) {
    const direct = _mapRenamedPath(path, oldPath, newPath);
    if (direct === path && typeof MeldexRuntimeAdapter !== 'undefined' && MeldexRuntimeAdapter.isBrowserDataMode?.() === true) {
      const provider = typeof MeldexStorageAdapter !== 'undefined' ? MeldexStorageAdapter.getProvider?.() : null;
      if (typeof provider?._dropboxLocation !== 'function') return direct;
      try {
        const current = provider._dropboxLocation(path), before = provider._dropboxLocation(oldPath), after = provider._dropboxLocation(newPath);
        const normalized = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
        const from = normalized(before.path), value = normalized(current.path);
        if (current.namespaceKind !== before.namespaceKind || before.namespaceKind !== after.namespaceKind) return direct;
        if (value.toLowerCase() === from.toLowerCase() || value.toLowerCase().startsWith(from.toLowerCase() + '/'))
          return normalized(newPath) + value.slice(from.length);
      } catch (_) { /* Unknown roots cannot establish that the reference moved. */ }
      return direct;
    }
    if (direct !== path || typeof MeldexRuntimeAdapter === 'undefined' || MeldexRuntimeAdapter.isBrowserDataMode?.() !== false
      || typeof GBPathUtils === 'undefined' || typeof GBPathUtils.resolveForClipboard !== 'function') return direct;
    const canonical = value => String(GBPathUtils.resolveForClipboard(value, typeof state !== 'undefined' ? state.vaultPath : '')).replace(/\\/g, '/').replace(/\/+$/, '');
    const current = canonical(path), mapped = _mapRenamedPath(current, canonical(oldPath), canonical(newPath));
    return mapped === current ? path : mapped;
  }
  onPathRename(oldPath, newPath, options) {
    if (!this.path || !this.store) return;
    (this._referenceRenames ||= []).push([oldPath, newPath]);
    let path = _mapRenamedPath(this.path, oldPath, newPath);
    if (path === this.path && typeof MeldexRuntimeAdapter !== 'undefined') {
      if (MeldexRuntimeAdapter.isBrowserDataMode?.() === false) path = this._mapReferenceRename(this.path, oldPath, newPath);
      else if (MeldexRuntimeAdapter.isBrowserDataMode?.() === true) {
        const mapped = this._mapReferenceRename(this.path, oldPath, newPath);
        if (mapped !== this.path) {
          // Keep the retained tab's alias, so a later caller notification does
          // not switch it to another spelling of the same Dropbox location.
          try {
            const provider = MeldexStorageAdapter.getProvider(), root = this.path.match(/^__dropbox_root__\/[^/]+/)?.[0] || '';
            const base = provider._dropboxLocation(root), next = provider._dropboxLocation(mapped);
            const normalized = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
            const prefix = normalized(base.path), value = normalized(next.path);
            if (base.namespaceKind === next.namespaceKind && (value.toLowerCase() === prefix.toLowerCase()
              || value.toLowerCase().startsWith(prefix === '/' ? '/' : prefix.toLowerCase() + '/')))
              path = [root, value.slice(prefix === '/' ? 1 : prefix.length).replace(/^\/+/, '')].filter(Boolean).join('/');
          } catch (_) { /* An unverified alias must not change a retained tab. */ }
        }
      }
    }
    if (path !== this.path) {
      // A move notification may use another alias for the retained tab.
      // Keep the existing component and its unsaved inputs on reactivation.
      const tab = this.paneId && typeof GBLayout !== 'undefined' ? this._tab() : null;
      if (tab?.path === this.path) {
        tab.path = path;
        tab.state = { ...tab.state, formPath: path };
      }
      const oldKey = this._draftKey(); this.path = path; this.state.formPath = path;
      this._scheduleResponseIntake();
      if (this.store.dirty) { this._changed(); try { localStorage.removeItem(oldKey); } catch (_) {} }
    }
    // A vault-relative rename can target a retained absolute form path.
    // Match only the document itself, never a renamed parent folder.
    const sameDocument = () => {
      if (this.path === newPath) return true;
      if (typeof MeldexRuntimeAdapter === 'undefined' || MeldexRuntimeAdapter.isBrowserDataMode?.() !== false
          || typeof GBPathUtils === 'undefined' || !GBPathUtils.resolveForClipboard) return false;
      const absolute = value => GBPathUtils.resolveForClipboard(value, typeof state !== 'undefined' ? state.vaultPath : '').replace(/\\/g, '/');
      return absolute(this.path) === absolute(newPath);
    };
    if (options?.label != null && sameDocument()) {
      this.state.label = options.label;
      const tab = this.paneId && typeof GBLayout !== 'undefined' ? this._tab() : null;
      if (tab?.path === this.path) tab.label = options.label;
      this.store.doc.title = options.label;
      if (this.store.doc.display_title != null || options.titleOnly) this.store.doc.display_title = options.label;
      if (options.etag && !this.store.pending) this.store.etag = options.etag;
      this._changed();
    }
    const source = this.store.doc.sheet.path;
    const movedSource = this._mapReferenceRename(source, oldPath, newPath);
    if (source && source !== movedSource) {
      // Relocation owns the persisted reference. Mirror it without creating a
      // user edit or racing that write with an automatic definition save.
      const doc = MeldexFormDocument.clone(this.store.doc);
      doc.sheet.path = movedSource;
      this.store.doc = doc;
      // Keep any typed values on screen, but never write them to the old path.
      if (this.ctx) this.ctx.writeBlocked = true;
      this._sourceMoved = true; this._changed();
    }
  }
  destroy(options = {}) {
    if (!options.skipFlush && (this.store?.dirty || this.store?.pending
      || this.el?.querySelector('[data-form-dirty="true"],[data-form-has-pending]'))) return false;
    if (this.path) {
      const hints = FormAppComponent._closedSheetHints ||= new Map();
      hints.delete(this.path);
      if (this.store?.doc.sheet.path && !this.store.dirty && !this.store.pending && !this._sourceMoved) {
        hints.set(this.path, MeldexFormDocument.clone(this.store.doc.sheet));
        while (hints.size > 32) hints.delete(hints.keys().next().value);
      }
    }
    clearTimeout(this._responseTimer);
    ++this._generation; clearTimeout(this._saveTimer);
    window.removeEventListener('beforeunload', this._beforeUnload);
    if (this.ctx) this.ctx.destroyed = true;
    super.destroy(); return true;
  }
}
registerToolComponent('form-app', { cls: FormAppComponent, icon: 'clipboardList', label: 'フォーム', multi: true, requiresViewLock: true });
if (typeof window !== 'undefined') for (const event of ['meldex:dropbox-auth-session-changed', 'meldex:mode-changed']) {
  window.addEventListener?.(event, () => {
    FormAppComponent._closedSheetHints?.clear();
    FormAppComponent._tabOpenRequests?.clear();
    for (const pending of FormAppComponent._pendingCopyCommits?.values() || []) pending.abandoned = true;
    FormAppComponent._pendingCopyCommits?.clear();
  });
}
if (typeof historyRegisterSnapshotProvider === 'function') historyRegisterSnapshotProvider('form-app:', {
  prepare: async scope => {
    const scopeFor = path => typeof _meldexFormAppTabHistoryScope === 'function'
      ? _meldexFormAppTabHistoryScope({ path }) : 'form-app:' + String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const pending = [...(FormAppComponent._pendingCopyCommits?.entries() || [])].find(([path]) => scopeFor(path) === scope)?.[1];
    if (!pending) return true;
    if ((await pending)?.error || pending.abandoned) return false;
    await pending.historyReady;
    return !pending.abandoned;
  },
});

async function openFormApp(path, label, options = {}) {
  const paneId = options.paneId || (typeof getScriptNoteTargetPaneId === 'function' ? getScriptNoteTargetPaneId() : GBLayout.activePane);
  const requests = FormAppComponent._tabOpenRequests ||= new Map(), request = {};
  requests.set(paneId, request);
  let tabId;
  if (options.formCopyOpen) (FormAppComponent._copyOpen ||= new Map()).set(path, options.formCopyOpen);
  try {
    const pane = GBLayout.findNode(GBLayout.root, paneId)?.node;
    const reusable = !options.forceNewTab && (options.preferTargetPane
      ? pane?.tabs?.some(tab => tab.type === 'form-app' && tab.path === path)
      : GBTabs.findPaneWithTab?.('form-app', path));
    if (path && pane && !options.formCopyOpen && !reusable
        && (!GBLayout.isPaneLocked?.(paneId) || GBLayout.findFirstUnlockedPane?.(paneId))) {
      const read = FormAppComponent.prepareOpenRead(path);
      if (read) {
        const activePane = GBLayout.activePane, activeTab = GBTabs.getActiveTab?.(paneId)?.id;
        // apiFetch は読込枠を非同期で確保する。通信を送り出してから画面を取り付ける。
        await new Promise(resolve => setTimeout(resolve, 0));
        if (requests.get(paneId) !== request || GBLayout.activePane !== activePane
            || GBLayout.findNode(GBLayout.root, paneId)?.node !== pane
            || GBTabs.getActiveTab?.(paneId)?.id !== activeTab) return false;
        options = { ...options, formOpenRead: read };
      }
    }
    tabId = GBTabs.addTab(paneId, label || 'フォーム', 'form-app', path, { formPath: path, label: label || 'フォーム' }, options);
  } finally {
    FormAppComponent._copyOpen?.delete(path);
    if (requests.get(paneId) === request) requests.delete(paneId);
  }
  if (!tabId) return false;
  if (typeof navPush === 'function' && !options.skipNavPush) navPush({ type: 'form-app', path, label: label || 'フォーム' }, paneId);
  if (!options.skipSaveLastView && typeof saveLastView === 'function') saveLastView({ type: 'form-app', path, label: label || 'フォーム' });
  const component = getComponentInstance(tabId);
  if (component?.ready) return component.ready;
  return true;
}
