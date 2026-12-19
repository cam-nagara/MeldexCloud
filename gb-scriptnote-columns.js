/* gb-scriptnote-columns.js: 台本エディタ v2 — 列管理（リサイズ、カスタム列追加/編集/削除、ヘッダーメニュー）
   ScriptNoteEditor.prototype を拡張する */

Object.assign(ScriptNoteEditor.prototype, {

  _startColResize(e, colId, resizerEl) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    e.preventDefault();
    this._pushUndo('列幅変更');
    const isVertical = this.doc.editor?.viewMode === 'vertical';
    const startPos = isVertical ? e.clientY : e.clientX;
    const editor = this.host?.querySelector('.sn2-editor');
    if (!editor) return;
    if (!this.doc.editor.columnWidths) this.doc.editor.columnWidths = {};
    // 折り返し時は段ごとに見出しがあるため、つかんだ段の見出しを基準にし、全段の見出しへ反映する。
    const cellSelector = `.sn2-header-cell[data-col-id="${colId}"]`;
    const headerCell = resizerEl?.closest?.('.sn2-header')?.querySelector(cellSelector)
      || this.host?.querySelector(cellSelector);
    const headerCells = [...(this.host?.querySelectorAll(cellSelector) || [])];
    const wrapMode = !!this.doc.editor?.wrapMode;
    let resized = false;
    let currentSize = this.doc.editor.columnWidths[colId];
    if (!currentSize) {
      currentSize = headerCell
        ? (isVertical ? headerCell.getBoundingClientRect().height : headerCell.getBoundingClientRect().width)
        : 80;
    }
    currentSize = Math.round(currentSize);
    const scrollEl = this.host?.querySelector('.sn2-scroll');
    const vcolVar = `--sn2-vcol-${colId}`;
    const colVar = `--sn2-col-${colId}`;
    const onMove = (ev) => {
      if (this.doc !== ownerDocument || this._readOnly) { onUp(); return; }
      const delta = (isVertical ? ev.clientY : ev.clientX) - startPos;
      const newSize = Math.max(30, currentSize + delta);
      if (newSize !== currentSize) resized = true;
      this.doc.editor.columnWidths[colId] = newSize;
      if (isVertical) {
        editor.style.setProperty(vcolVar, newSize + 'px');
        if (scrollEl) scrollEl.style.setProperty(vcolVar, newSize + 'px');
        headerCells.forEach(cell => { cell.style.height = newSize + 'px'; });
      } else {
        editor.style.setProperty(colVar, newSize + 'px');
        if (scrollEl) scrollEl.style.setProperty(colVar, newSize + 'px');
        if (colId === '_text') {
          editor.style.setProperty('--sn2-text-flex', '0 0 auto');
          if (scrollEl) scrollEl.style.setProperty('--sn2-text-flex', '0 0 auto');
        }
        headerCells.forEach(cell => { cell.style.width = newSize + 'px'; cell.classList.remove('sn2-header-flex'); });
      }
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      if (this.doc !== ownerDocument || this._readOnly) return;
      // 折り返し時は列幅で各行の大きさが変わるため、段の割り付けをやり直す。
      if (wrapMode && resized) {
        if (!this._refreshScriptNoteColumnLayout?.()) this._render();
        this._markDirty();
        return;
      }
      // 縦書き: ヘッダーの高さ変更に合わせて全行の高さを再同期
      if (isVertical) {
        const header = scrollEl?.querySelector('.sn2-header');
        if (header) {
          const hH = header.offsetHeight;
          scrollEl.querySelectorAll('.sn2-row').forEach(r => { r.style.height = hH + 'px'; });
        }
      }
      this._markDirty();
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  },

  _currentColSize(colId) {
    const isVertical = this.doc.editor?.viewMode === 'vertical';
    const headerCell = this.host?.querySelector(`.sn2-header-cell[data-col-id="${colId}"]`);
    const stored = Number(this.doc.editor?.columnWidths?.[colId]);
    if (Number.isFinite(stored) && stored > 0) return Math.round(stored);
    if (headerCell) {
      const rect = headerCell.getBoundingClientRect();
      return Math.round(isVertical ? rect.height : rect.width);
    }
    return 80;
  },

  _applyColSize(colId, size) {
    if (!this.doc.editor.columnWidths) this.doc.editor.columnWidths = {};
    const newSize = Math.max(30, Math.round(Number(size) || 30));
    const isVertical = this.doc.editor?.viewMode === 'vertical';
    const editor = this.host?.querySelector('.sn2-editor');
    const scrollEl = this.host?.querySelector('.sn2-scroll');
    const headerCells = [...(this.host?.querySelectorAll(`.sn2-header-cell[data-col-id="${colId}"]`) || [])];
    this.doc.editor.columnWidths[colId] = newSize;
    if (isVertical) {
      const vcolVar = `--sn2-vcol-${colId}`;
      editor?.style.setProperty(vcolVar, newSize + 'px');
      scrollEl?.style.setProperty(vcolVar, newSize + 'px');
      headerCells.forEach(cell => { cell.style.height = newSize + 'px'; });
      // 折り返し時は段ごとに測り直す（呼び出し側の再配置）。ここで先頭の段の高さを全行へ書かない。
      const header = this.doc.editor?.wrapMode ? null : scrollEl?.querySelector('.sn2-header');
      if (header) {
        const headerHeight = header.offsetHeight;
        scrollEl.querySelectorAll('.sn2-row').forEach(rowEl => { rowEl.style.height = headerHeight + 'px'; });
      }
      return;
    }
    const colVar = `--sn2-col-${colId}`;
    editor?.style.setProperty(colVar, newSize + 'px');
    scrollEl?.style.setProperty(colVar, newSize + 'px');
    if (colId === '_text') {
      editor?.style.setProperty('--sn2-text-flex', '0 0 auto');
      scrollEl?.style.setProperty('--sn2-text-flex', '0 0 auto');
    }
    headerCells.forEach(cell => {
      cell.style.width = newSize + 'px';
      cell.classList.remove('sn2-header-flex');
    });
  },

  _handleColResizerKeydown(e, colId) {
    const isVertical = this.doc.editor?.viewMode === 'vertical';
    const positiveKey = isVertical ? 'ArrowDown' : 'ArrowRight';
    const negativeKey = isVertical ? 'ArrowUp' : 'ArrowLeft';
    if (e.key !== positiveKey && e.key !== negativeKey) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.shiftKey ? 1 : 10;
    const delta = e.key === positiveKey ? step : -step;
    this._pushUndo('列幅変更');
    this._applyColSize(colId, this._currentColSize(colId) + delta);
    if (this.doc.editor?.wrapMode) {
      // 折り返し時は段を割り付け直し、同じ境界へフォーカスを戻して続けて調整できるようにする。
      const resizerId = e.currentTarget?.dataset?.e2eId || '';
      if (!this._refreshScriptNoteColumnLayout?.()) this._render();
      if (resizerId) this.host?.querySelector(`[data-e2e-id="${resizerId}"]`)?.focus();
    }
    this._markDirty();
  },

  // === 列幅の数値指定（シートの「列幅を数値指定...」と同じダイアログ構成） ===

  // シナリオの各表で共用する。onApply(width) が false を返した時は閉じずに残す。
  _showScriptNoteColumnWidthModal({ targetLabel = '', current = 0, min = 30, max = Infinity, onApply, returnFocus } = {}) {
    if (!globalThis.GBUI?.createModal) throw new Error('列幅指定を初期化できませんでした');
    const existing = document.querySelector('[data-e2e-id="scriptnote-column-width-dialog"]');
    if (existing) { existing.focus(); return existing.closest('.gb-modal-overlay')?._scriptNoteColumnWidthApi || null; }
    const esc = value => MeldexEscape.html(String(value ?? ''));
    const initial = Number.isFinite(Number(current)) && Number(current) > 0 ? Math.round(Number(current)) : '';
    const content = document.createElement('div');
    content.innerHTML = `
    ${targetLabel ? `<div style="margin:8px 0;color:var(--fg2);font-size:12px;line-height:1.6;">対象: ${esc(targetLabel)}</div>` : ''}
    <div class="field">
      <label for="scriptnote-col-width-input">幅 (px)</label>
      <input id="scriptnote-col-width-input" class="gb-input" type="number" min="${esc(min)}"${Number.isFinite(max) ? ` max="${esc(max)}"` : ''} step="1" value="${esc(initial)}" data-e2e-id="scriptnote-column-width-input" style="flex:1 1 0%;width:100%;min-width:0;box-sizing:border-box;">
    </div>`;
    const input = content.querySelector('#scriptnote-col-width-input');
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button'; cancelButton.className = 'gb-btn gb-btn-sm'; cancelButton.textContent = 'キャンセル';
    cancelButton.dataset.e2eId = 'scriptnote-column-width-cancel';
    const applyButton = document.createElement('button');
    applyButton.type = 'button'; applyButton.className = 'gb-btn gb-btn-sm gb-btn-primary primary'; applyButton.textContent = '適用';
    applyButton.dataset.e2eId = 'scriptnote-column-width-apply';
    const modalApi = globalThis.GBUI.createModal({
      id: 'scriptnote-column-width', title: '列幅を指定', body: content, footer: [cancelButton, applyButton],
      variant: 'standard', geometryKey: 'scriptnote-column-width', minWidth: '0', initialFocus: '#scriptnote-col-width-input',
      returnFocus: returnFocus instanceof HTMLElement ? returnFocus
        : (document.activeElement instanceof HTMLElement ? document.activeElement : undefined),
      closeLabel: '列幅指定を閉じる', closeOnEsc: true, closeOnOverlay: true,
    });
    modalApi.overlay._scriptNoteColumnWidthApi = modalApi;
    modalApi.overlay.dataset.e2eId = 'scriptnote-column-width-overlay';
    modalApi.modal.dataset.e2eId = 'scriptnote-column-width-dialog';
    modalApi.modal.style.width = 'min(420px, calc(100vw - 24px))';
    modalApi.body.style.setProperty('overflow-x', 'hidden', 'important');
    cancelButton.addEventListener('click', () => modalApi.close('cancel'));
    const apply = () => {
      const raw = String(input?.value || '').trim();
      const parsed = parseInt(raw, 10);
      if (!raw || Number.isNaN(parsed)) {
        if (typeof showStatus === 'function') showStatus('幅を入力してください', true);
        input?.focus();
        return;
      }
      const width = Math.min(max, Math.max(min, parsed));
      if (typeof onApply === 'function' && onApply(width) === false) return;
      modalApi.close('applied');
    };
    applyButton.addEventListener('click', apply);
    input?.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      apply();
    });
    modalApi.open();
    return modalApi;
  },

  // 本文の表: ドラッグ・キー操作と同じ手順で反映する（縦書きは _applyColSize が高さ側へ振り分ける）。
  _showColumnWidthNumberDialog(colId, columnLabel = '', returnFocus = null) {
    if (this._readOnly) return null;
    const ownerDocument = this.doc;
    return this._showScriptNoteColumnWidthModal({
      targetLabel: columnLabel,
      current: this._currentColSize(colId),
      min: 30,
      returnFocus,
      onApply: (width) => {
        if (this.doc !== ownerDocument || this._readOnly) return true;
        this._pushUndo('列幅変更');
        this._applyColSize(colId, width);
        if (this.doc.editor?.wrapMode) this._render();
        this._markDirty();
        return true;
      },
    });
  },

  // === 列のアイコン ===
  // 固定列（ページ・キャラ・テキスト等）は doc.editor.standardColumnSettings[列ID].icon、
  // 追加した列は列定義の icon に保存する（追加フィールド。旧版は読み飛ばす）。

  _getScriptNoteColumnIcon(colId) {
    const id = String(colId || '');
    const source = id.startsWith('_')
      ? this.doc?.editor?.standardColumnSettings?.[id]
      : this._getCustomColumns().find(column => column.id === id);
    return typeof source?.icon === 'string' ? source.icon.trim() : '';
  },

  // spec='' で「アイコンなし」（既定）へ戻す。文書の取り消し履歴と保存に載せる。
  _setScriptNoteColumnIcon(colId, spec) {
    if (this._readOnly || !this.doc) return false;
    const id = String(colId || '');
    if (!id || id === '_handle') return false;
    const raw = typeof MeldexViewTabs !== 'undefined' && MeldexViewTabs.normalizeIconSpec
      ? MeldexViewTabs.normalizeIconSpec(spec)
      : (typeof spec === 'string' ? spec.trim() : '');
    const next = raw && raw.length <= 1024 ? raw : '';
    const isStandard = id.startsWith('_');
    const column = isStandard ? null : this._getCustomColumns().find(item => item.id === id);
    if (!isStandard && !column) return false;
    if (this._getScriptNoteColumnIcon(id) === next) return false;
    this._pushUndo('列のアイコン変更');
    if (!this.doc.editor) this.doc.editor = {};
    let target = column;
    if (isStandard) {
      this.doc.editor.standardColumnSettings ||= {};
      this.doc.editor.standardColumnSettings[id] ||= {};
      target = this.doc.editor.standardColumnSettings[id];
    }
    if (next) target.icon = next;
    else delete target.icon;
    this._markDirty();
    if (!this._refreshScriptNoteHeaderIcons?.(id)) this._render();
    return true;
  },

  _refreshScriptNoteHeaderIcons(colId = null) {
    const cells = [...(this.host?.querySelectorAll?.('.sn2-header-cell[data-col-id]') || [])]
      .filter(cell => cell.dataset.colId !== '_handle' && (colId == null || cell.dataset.colId === colId));
    if (!cells.length) return false;
    let changed = false;
    cells.forEach(cell => {
      const spec = this._getScriptNoteColumnIcon(cell.dataset.colId);
      const old = cell.querySelector(':scope > .sn2-header-icon');
      if ((!old && !spec) || (old && old._sn2IconSpec === spec)) return;
      old?.remove();
      this._prependScriptNoteHeaderIcon(cell, spec);
      changed = true;
    });
    if (!changed) return true;
    // 行と入力欄は保持し、見出しによって変わる寸法だけ従来の段組みへ反映する。
    if (this._repackWrapForResize) this._repackWrapForResize();
    else if (this.doc.editor?.viewMode === 'vertical') {
      const header = this.host.querySelector('.sn2-header');
      const z = typeof _getZoom === 'function' ? _getZoom() : 1;
      const height = header ? header.getBoundingClientRect().height / z : 0;
      if (height > 0) this.host.querySelectorAll('.sn2-row').forEach(row => { row.style.height = height + 'px'; });
    }
    this._adjustRubySpacing?.();
    const doc = this.doc, host = this.host;
    const revision = this._headerIconRefreshRevision = (this._headerIconRefreshRevision || 0) + 1;
    requestAnimationFrame(() => {
      if (this.doc === doc && this.host === host && host?.isConnected
        && this._headerIconRefreshRevision === revision) this._repackWrapForResize?.();
    });
    return true;
  },

  _restoreColumnLayoutSnapshot(data) {
    if (typeof this._refreshScriptNoteColumnLayout !== 'function') return false;
    const keys = ['columnWidths', 'columnOrder'];
    const previous = keys.map(key => [key, Object.prototype.hasOwnProperty.call(this.doc.editor, key), this.doc.editor[key]]);
    keys.forEach(key => {
      if (Object.prototype.hasOwnProperty.call(data.editor, key)) this.doc.editor[key] = data.editor[key];
      else delete this.doc.editor[key];
    });
    if (this._refreshScriptNoteColumnLayout()) return true;
    previous.forEach(([key, present, value]) => { if (present) this.doc.editor[key] = value; else delete this.doc.editor[key]; });
    return false;
  },

  _restoreColumnHeaderIconSnapshot(data) {
    if (!this.host?.querySelectorAll?.('.sn2-header-cell[data-col-id]').length) return false;
    const assignIcon = (target, source) => {
      if (Object.prototype.hasOwnProperty.call(source, 'icon')) target.icon = source.icon;
      else delete target.icon;
    };
    const incoming = data.editor.standardColumnSettings;
    if (incoming) {
      const current = this.doc.editor.standardColumnSettings ||= {};
      Object.keys(current).forEach(key => { if (!Object.prototype.hasOwnProperty.call(incoming, key)) delete current[key]; });
      Object.entries(incoming).forEach(([key, source]) => {
        current[key] ||= {};
        assignIcon(current[key], source);
      });
    } else delete this.doc.editor.standardColumnSettings;
    (this.doc.editor.customColumns || []).forEach((column, index) => assignIcon(column, data.editor.customColumns[index]));
    return this._refreshScriptNoteHeaderIcons();
  },

  // 列ヘッダーの見出しの前にアイコンを置く（読み上げは列名だけにする）。
  _prependScriptNoteHeaderIcon(cell, spec) {
    const value = typeof spec === 'string' ? spec.trim() : '';
    if (!cell || !value || typeof GBIconAssets === 'undefined' || typeof GBIconAssets.render !== 'function') return null;
    const icon = document.createElement('span');
    icon._sn2IconSpec = value;
    icon.className = 'sn2-header-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.dataset.e2eId = `sn2-header-icon-${String(cell.dataset.colId || 'col').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    icon.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;margin-inline-end:4px;line-height:0;--gb-icon-size:12px;';
    icon.innerHTML = GBIconAssets.render(value, 12);
    cell.insertBefore(icon, cell.firstChild);
    return icon;
  },

  // 列ヘッダーの列名（アイコンの絵文字を含めない）。
  _scriptNoteHeaderCellLabel(cell) {
    if (!cell) return '';
    if (cell.dataset?.colLabel != null) return String(cell.dataset.colLabel).trim();
    const clone = cell.cloneNode(true);
    clone.querySelectorAll?.('.sn2-header-icon').forEach(el => el.remove());
    return (clone.textContent || '').replace('…', '').trim();
  },

  // === ヘッダーダブルクリックで列名編集 ===

  _startHeaderLabelEdit(cell, colId) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    const isStandard = colId.startsWith('_');
    const customCols = this._getCustomColumns();
    const colDef = isStandard ? null : customCols.find(c => c.id === colId);
    const currentLabel = this._scriptNoteHeaderCellLabel(cell);
    const input = document.createElement('input');
    input.type = 'text';
    input.value = currentLabel;
    input.setAttribute('aria-label', `${currentLabel || '列'}列名`);
    input.title = `${currentLabel || '列'}列名`;
    input.style.cssText = 'width:100%;padding:2px 4px;border:1px solid var(--blue,#4a90d9);border-radius:2px;background:var(--bg);color:var(--fg);font-size:11px;font-weight:600;outline:none;box-sizing:border-box;';
    cell.textContent = '';
    cell.appendChild(input);
    input.focus();
    input.select();
    let finished = false;
    const commit = () => {
      if (finished) return;
      finished = true;
      if (this._readOnly || this.doc !== ownerDocument || (!isStandard && this._getCustomColumns().find(c => c.id === colId) !== colDef)) return;
      const newLabel = input.value.trim() || currentLabel;
      if (newLabel === currentLabel) {
        this._render();
        return;
      }
      this._pushUndo('列名変更');
      if (isStandard) {
        if (!this.doc.editor.columnLabels) this.doc.editor.columnLabels = {};
        this.doc.editor.columnLabels[colId] = newLabel;
      } else if (colDef) {
        colDef.label = newLabel;
      }
      this._markDirty();
      this._render();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (finished) return;
        finished = true;
        input.value = currentLabel;
        this._render();
      }
    });
  },

  // === ヘッダーメニュー（セルクリックで表示） ===

  _getScriptNoteVisibleContentColumnIds() {
    return (typeof this._getVisibleColumnIds === 'function'
      ? this._getVisibleColumnIds({ includeHandle: false })
      : []).filter(columnId => columnId !== '_status');
  },

  _setScriptNoteColumnVisible(colId, visible) {
    const current = this._getScriptNoteVisibleContentColumnIds();
    if (!visible && current.includes(colId) && current.length <= 1) {
      if (typeof showStatus === 'function') showStatus('最後の内容列は非表示にできません', true);
      return false;
    }
    this._pushUndo('列表示変更');
    if (colId.startsWith('_')) {
      this.doc.editor.visibleStandardColumns ||= {};
      this.doc.editor.visibleStandardColumns[colId] = !!visible;
    } else {
      const column = this._getCustomColumns().find(item => item.id === colId);
      if (!column) return false;
      column.visible = !!visible;
    }
    const focusWasHidden = !visible && this._activeCellColId === colId;
    const oldIndex = current.indexOf(colId);
    this._markDirty();
    this._render();
    if (focusWasHidden) {
      const next = this._getScriptNoteVisibleContentColumnIds();
      const focusId = next[Math.min(Math.max(0, oldIndex), next.length - 1)];
      this._activeCellColId = focusId || null;
      requestAnimationFrame(() => this.host?.querySelector(`.sn2-header-cell[data-col-id="${MeldexEscape.cssIdent(focusId || '')}"]`)?.focus());
    }
    return true;
  },

  _showHeaderMenu(cell, colId) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    // 既存メニュー・サブメニューを閉じる
    document.querySelectorAll('.sn2-header-popup, .sn2-header-sub-popup').forEach(el => el.remove());
    document.querySelectorAll('.sn2-header-cell[aria-expanded="true"]').forEach(el => {
      el.setAttribute('aria-expanded', 'false');
    });
    const isStandard = colId.startsWith('_');
    const customCols = this._getCustomColumns();
    const colDef = isStandard ? null : customCols.find(c => c.id === colId);

    // 現在の設定を取得
    const getSettings = () => {
      if (isStandard) {
        if (!this.doc.editor.standardColumnSettings) this.doc.editor.standardColumnSettings = {};
        if (!this.doc.editor.standardColumnSettings[colId]) this.doc.editor.standardColumnSettings[colId] = {};
        return this.doc.editor.standardColumnSettings[colId];
      }
      return colDef || {};
    };
    const settings = getSettings();
    const effectiveSettings = typeof _scriptNoteColumnLayoutSettings === 'function'
      ? _scriptNoteColumnLayoutSettings(this.doc, colId)
      : { align: settings.align || 'left', valign: settings.valign || 'top', overflow: settings.overflow || 'wrap' };

    const popup = document.createElement('div');
    popup.className = 'sn2-header-popup';
    popup.id = `sn2-header-popup-${String(colId || 'col').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    popup.setAttribute('role', 'menu');
    popup.setAttribute('aria-label', `${this._scriptNoteHeaderCellLabel(cell) || '列'}列メニュー`);

    const mkSep = () => { const el = document.createElement('div'); el.className = 'sn2-header-popup-sep'; return el; };
    // 安定ID（M-014 S31）: 列見出しのメニューの項目は「sn2-header-menu-<鍵>」。鍵は項目の役割
    // （子メニューは値）から決め、同じメニュー内で項目ごとに別の値にする。
    const idKey = value => String(value || '').replace(/[^a-zA-Z0-9_-]/g, '-');
    const mkItem = (text, active, onClick, key = '') => {
      const btn = document.createElement('button');
      btn.className = 'sn2-header-popup-item' + (active ? ' active' : '');
      btn.type = 'button';
      if (key) btn.dataset.e2eId = `sn2-header-menu-${idKey(key)}`;
      btn.textContent = text;
      btn.setAttribute('role', 'menuitem');
      btn.addEventListener('click', () => {
        if (this.doc !== ownerDocument || this._readOnly) { closePopup(); return; }
        onClick();
      });
      return btn;
    };
    // サブメニュー付きアイテム
    let openSub = null;
    const closeSub = () => {
      if (openSub) {
        openSub._triggerBtn?.setAttribute('aria-expanded', 'false');
        openSub.remove();
        openSub = null;
      }
    };
    const mkSubItem = (text, currentLabel, buildSub, key = '') => {
      const btn = document.createElement('button');
      btn.className = 'sn2-header-popup-item sn2-header-popup-sub-trigger';
      btn.type = 'button';
      if (key) btn.dataset.e2eId = `sn2-header-menu-${idKey(key)}`;
      btn.setAttribute('aria-label', `${text}: ${currentLabel}`);
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML = `<span>${MeldexEscape.html(text)}: <b>${MeldexEscape.html(currentLabel)}</b></span><span class="sn2-header-popup-arrow">${lucide('chevronRight', 10)}</span>`;
      btn.addEventListener('click', () => {
        if (openSub?._triggerBtn === btn) { closeSub(); return; }
        closeSub();
        const sub = document.createElement('div');
        sub.className = 'sn2-header-sub-popup sn2-header-popup';
        sub._triggerBtn = btn;
        sub.setAttribute('role', 'menu');
        sub.setAttribute('aria-label', `${text}メニュー`);
        buildSub(sub);
        const bRect = btn.getBoundingClientRect();
        sub.style.cssText = 'position:fixed;z-index:10001;';
        document.body.appendChild(sub);
        btn.setAttribute('aria-expanded', 'true');
        positionPopup(sub, bRect, { prefer: 'right' });
        openSub = sub;
      });
      return btn;
    };

    // 配置（現在値+サブメニュー）
    // 縦書き（vertical-rl）では align は上下方向（left=上）、valign は左右方向（top=右）に
    // 対応するため、保存値はそのままにラベルだけを縦書き向けへ切り替える
    const isVerticalWriting = this.doc.editor?.viewMode === 'vertical';
    const alignLabels = isVerticalWriting
      ? { left: '上寄せ', center: '中央', right: '下寄せ' }
      : { left: '左寄せ', center: '中央', right: '右寄せ' };
    popup.appendChild(mkSubItem(isVerticalWriting ? '垂直' : '水平', alignLabels[effectiveSettings.align], (sub) => {
      ['left', 'center', 'right'].forEach((val) => {
        sub.appendChild(mkItem(alignLabels[val], effectiveSettings.align === val, () => {
          this._pushUndo('列配置変更'); settings.align = val; this._markDirty(); this._render(); closePopup();
        }, `align-${val}`));
      });
    }, 'align'));

    const valignLabels = isVerticalWriting
      ? { top: '右寄せ', middle: '中央', bottom: '左寄せ' }
      : { top: '上寄せ', middle: '中央', bottom: '下寄せ' };
    popup.appendChild(mkSubItem(isVerticalWriting ? '水平' : '垂直', valignLabels[effectiveSettings.valign], (sub) => {
      ['top', 'middle', 'bottom'].forEach((val) => {
        sub.appendChild(mkItem(valignLabels[val], effectiveSettings.valign === val, () => {
          this._pushUndo('列配置変更'); settings.valign = val; this._markDirty(); this._render(); closePopup();
        }, `valign-${val}`));
      });
    }, 'valign'));

    // テキスト折り返し（現在値+サブメニュー）
    const overflowLabels = { wrap: '折り返し', overflow: 'はみ出し', clip: '切り詰め' };
    if (colId !== '_gutter' && colId !== '_gutter2') {
      popup.appendChild(mkSubItem('テキスト', overflowLabels[effectiveSettings.overflow], (sub) => {
        [['折り返し', 'wrap'], ['はみ出し', 'overflow'], ['切り詰め', 'clip']].forEach(([label, val]) => {
          sub.appendChild(mkItem(label, effectiveSettings.overflow === val, () => {
            this._pushUndo('列配置変更'); settings.overflow = val; this._markDirty(); this._render(); closePopup();
          }, `overflow-${val}`));
        });
      }, 'overflow'));
    }

    popup.appendChild(mkSep());

    const countDef = this._getCountDef?.() || { primaryLabel: 'ページ', secondaryLabel: 'コマ' };
    const standardLabels = {
      _gutter: countDef.primaryLabel || 'ページ', _gutter2: countDef.secondaryLabel || 'コマ', _character: 'キャラ', _role: 'タイプ', _text: 'テキスト',
    };
    const visibilityItems = [
      ...Object.entries(standardLabels).map(([id, label]) => ({ id, label })),
      ...customCols.map(column => ({ id: column.id, label: column.label || column.id })),
    ];
    popup.appendChild(mkSubItem('列の表示', `${this._getScriptNoteVisibleContentColumnIds().length}列`, sub => {
      visibilityItems.forEach(item => {
        const isVisible = item.id.startsWith('_')
          ? this.doc.editor?.visibleStandardColumns?.[item.id] !== false
          : customCols.find(column => column.id === item.id)?.visible !== false;
        const button = mkItem(`${isVisible ? '✓ ' : ''}${item.label}`, isVisible, () => {
          if (this._setScriptNoteColumnVisible(item.id, !isVisible)) closePopup();
        }, `visible-${item.id}`);
        if (isVisible && this._getScriptNoteVisibleContentColumnIds().length <= 1) button.disabled = true;
        sub.appendChild(button);
      });
    }, 'visibility'));
    const hiddenItems = visibilityItems.filter(item => item.id.startsWith('_')
      ? this.doc.editor?.visibleStandardColumns?.[item.id] === false
      : customCols.find(column => column.id === item.id)?.visible === false);
    hiddenItems.forEach(item => {
      popup.appendChild(mkItem(`${item.label}列を表示`, false, () => {
        if (this._setScriptNoteColumnVisible(item.id, true)) closePopup();
      }, `show-${item.id}`));
    });

    popup.appendChild(mkSep());

    // 列スタイル（背景色・テキスト色・書式・フォントサイズ）
    popup.appendChild(mkItem('列スタイル設定…', false, () => {
      closePopup();
      this._showColumnStylePopup(cell, colId);
    }, 'column-style'));
    const widthItem = mkItem('列幅を数値指定...', false, () => {
      const columnLabel = this._scriptNoteHeaderCellLabel(cell);
      closePopup();
      this._showColumnWidthNumberDialog(colId, columnLabel, cell);
    });
    widthItem.dataset.e2eId = 'sn2-header-menu-column-width';
    popup.appendChild(widthItem);
    if (colId !== '_handle') {
      const iconItem = mkItem('アイコンを変更…', false, () => {
        closePopup();
        if (typeof GBIconAssets === 'undefined' || typeof GBIconAssets.openPicker !== 'function') return;
        // メニューのクリックが選択画面の「外側クリックで閉じる」へ届かないよう、処理後に開く。
        setTimeout(() => GBIconAssets.openPicker({
          anchorEl: cell.isConnected ? cell : null,
          title: '列のアイコン',
          current: this._getScriptNoteColumnIcon(colId),
          allowReset: true,
          resetLabel: '既定に戻す',
          onSelect: spec => {
            if (this.doc === ownerDocument) this._setScriptNoteColumnIcon(colId, spec || '');
          },
          onReset: () => {
            if (this.doc === ownerDocument) this._setScriptNoteColumnIcon(colId, '');
          },
        }), 0);
      });
      iconItem.dataset.e2eId = 'sn2-header-menu-column-icon';
      popup.appendChild(iconItem);
    }

    popup.appendChild(mkSep());

    // 列操作
    popup.appendChild(mkItem('列を追加（右に）', false, () => { closePopup(); this._addColumnAt(colId); }, 'add-column'));
    if (!isStandard) {
      popup.appendChild(mkItem('列を複製', false, () => { closePopup(); this._duplicateColumn(colId); }, 'duplicate-column'));
    }
    // 採用状況列は採用状況機能のオン／オフだけで制御し、列表示メニューと競合させない。
    if (colId !== '_handle' && colId !== '_status') {
      popup.appendChild(mkItem('列を非表示', false, () => { closePopup(); this._setScriptNoteColumnVisible(colId, false); }, 'hide-column'));
    }
    if (!isStandard) {
      popup.appendChild(mkItem('列を削除', false, () => { closePopup(); this._deleteColumn(colId); }, 'delete-column'));
    }

    // 列固有メニュー
    if (colDef?.type === 'select') {
      popup.appendChild(mkSep());
      popup.appendChild(mkItem('選択肢を編集…', false, () => { closePopup(); this._editDropdownOptions(colId); }, 'edit-options'));
    }
    if (colDef?.type === 'number') {
      popup.appendChild(mkSep());
      popup.appendChild(mkItem('単位を設定…', false, () => { closePopup(); this._showUnitPopup(cell, colId); }, 'unit'));
    }

    let closeHandler = null;
    let escapeHandler = null;
    const closePopup = (options = {}) => {
      closeSub();
      popup.remove();
      cell.setAttribute('aria-expanded', 'false');
      if (closeHandler) {
        document.removeEventListener('pointerdown', closeHandler, true);
        closeHandler = null;
      }
      if (escapeHandler) {
        document.removeEventListener('keydown', escapeHandler, true);
        escapeHandler = null;
      }
      if (options.restoreFocus) cell.focus();
    };

    // 位置決め
    document.body.appendChild(popup);
    cell.setAttribute('aria-expanded', 'true');
    cell.setAttribute('aria-controls', popup.id);
    if (typeof attachMeldexDropdownCloseButton === 'function') {
      attachMeldexDropdownCloseButton(popup, {
        trigger: cell,
        close: closePopup,
      });
    }
    popup.style.cssText = 'position:fixed;z-index:10000;';
    positionPopup(popup, cell.getBoundingClientRect());
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);

    closeHandler = (ev) => {
      if (!popup.contains(ev.target) && !openSub?.contains(ev.target) && !ev.target.closest?.('.gb-fmt-popup') && !ev.target.closest?.('.gb-palette-popup')) closePopup();
    };
    escapeHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      // ポップアップが閉じる処理を通らずに外された時は、残った Escape 処理が次の Escape を横取りしないよう後始末だけする（M-014 S20/S21）。
      if (!popup.isConnected) { closePopup(); return; }
      ev.preventDefault();
      ev.stopPropagation();
      closePopup({ restoreFocus: true });
    };
    document.addEventListener('keydown', escapeHandler, true);
    requestAnimationFrame(() => popup.querySelector('.sn2-header-popup-item')?.focus());
    setTimeout(() => {
      if (popup.isConnected) document.addEventListener('pointerdown', closeHandler, true);
    }, 0);
  },

  // === 列スタイル設定ポップアップ ===

  _showColumnStylePopup(anchorEl, colId) {
    if (this._readOnly || typeof openFormatPopup !== 'function') return;
    const ownerDocument = this.doc;
    const style = () => this.doc.editor?.columnStyles?.[colId] || {};
    const safeColor = value => {
      const raw = String(value || '').trim();
      return raw === 'transparent' || /^#[0-9a-f]{3,8}$/i.test(raw)
        || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(raw)
        || /^var\(--[-_a-zA-Z0-9]+\)$/.test(raw) ? raw : '';
    };
    const initial = style();
    const mutate = change => {
      if (this.doc !== ownerDocument || this._readOnly) { closeAllFormatPopups(); return; }
      this._pushUndo('列スタイル変更');
      this.doc.editor.columnStyles ||= {};
      const cs = this.doc.editor.columnStyles[colId] ||= {};
      change(cs);
      this._refreshRowStyles(); this._markDirty();
    };
    const popup = openFormatPopup(anchorEl, {
      title:'列スタイル', className:'gb-fmt-popup--col-style', fields:['bgColor','textColor','bold','italic','fontSize'],
      values:{ ...initial, bgColor:safeColor(initial.bgColor), textColor:safeColor(initial.textColor),
        fontSize:Number.isFinite(Number(initial.fontSize)) ? Math.max(8,Math.min(48,Number(initial.fontSize))) : '' },
      onChange:(prop,value) => mutate(cs => {
        const key = prop === 'bold' ? 'fontWeight' : prop === 'italic' ? 'fontStyle' : prop;
        if (value == null || value === '' || value === 'transparent') delete cs[key];
        else cs[key] = value;
      }),
      onReset:() => mutate(cs => Object.keys(cs).forEach(key => delete cs[key])),
    });
    popup.querySelector('.gb-fmt-swatch-bg').dataset.csp = 'bgColor';
    popup.querySelector('.gb-fmt-swatch-fg').dataset.csp = 'textColor';
    popup.querySelector('.gb-fmt-popup-title').title = 'タイプ管理の設定が優先されます';
    return popup;
  },

  // === 列追加（指定列の右に） ===

  _addColumnAt(afterColId) {
    this._showAddScriptNoteColumnModal(afterColId);
  },

  _showAddScriptNoteColumnModal(afterColId = null) {
    if (!this.doc || this._readOnly || !globalThis.GBUI?.createModal) return;
    const ownerDocument = this.doc;
    const owner = document.activeElement;
    this.doc.editor.customColumns ||= [];
    const body = document.createElement('div');
    body.className = 'sn2-column-modal-fields';
    body.innerHTML = `
      <label class="field"><span>列名</span><input class="gb-input" data-column-name value="新しい列"></label>
      <label class="field"><span>種類</span><select class="gb-select" data-column-type><option value="text">テキスト</option><option value="number">数値</option><option value="select">ドロップダウン</option></select></label>
      <label class="field"><span>幅(px)</span><input class="gb-input" data-column-width type="number" value="80" min="20" max="400"></label>
      <label class="field" data-column-options-wrap hidden><span>選択肢（改行区切り）</span><textarea class="gb-input" data-column-options rows="6"></textarea></label>`;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'gb-btn gb-btn-secondary';
    cancel.textContent = 'キャンセル';
    cancel.dataset.e2eId = 'scriptnote-add-column-cancel';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'gb-btn gb-btn-primary';
    add.textContent = '追加';
    add.dataset.e2eId = 'scriptnote-add-column-confirm';
    const name = body.querySelector('[data-column-name]');
    const type = body.querySelector('[data-column-type]');
    const width = body.querySelector('[data-column-width]');
    const optionsWrap = body.querySelector('[data-column-options-wrap]');
    const options = body.querySelector('[data-column-options]');
    // 安定ID と名前（M-014 S31）。
    [[name, 'scriptnote-add-column-name', '列名'], [type, 'scriptnote-add-column-type', '種類'],
      [width, 'scriptnote-add-column-width', '幅(px)'], [options, 'scriptnote-add-column-options', '選択肢（改行区切り）']].forEach(([el, id, label]) => {
      if (!el) return;
      el.dataset.e2eId = id;
      el.setAttribute('aria-label', label);
    });
    let busy = false;
    const parentHeader = () => {
      const columnId = afterColId || '_text';
      return this.host?.querySelector(`.sn2-header-cell[data-col-id="${MeldexEscape.cssIdent(columnId)}"]`) || null;
    };
    const returnFocus = () => {
      return parentHeader() || (owner?.isConnected && owner !== document.body ? owner : this.host);
    };
    const restoreParentFocusIfUnclaimed = () => {
      let interactionClaimed = false;
      let trackingInteraction = false;
      let finished = false;
      let restoreAttempts = 0;
      const stop = () => {
        finished = true;
        if (!trackingInteraction) return;
        trackingInteraction = false;
        document.removeEventListener('pointerdown', claimInteraction, true);
        document.removeEventListener('keydown', claimInteraction, true);
      };
      const claimInteraction = () => {
        interactionClaimed = true;
        stop();
      };
      // 閉じる操作自身は数えず、閉鎖後に利用者が始めた操作だけをfocus復帰の
      // 打切り条件にする。ブラウザ既定のfocus移動や再描画は利用者操作ではない。
      setTimeout(() => {
        if (finished || interactionClaimed || trackingInteraction) return;
        trackingInteraction = true;
        document.addEventListener('pointerdown', claimInteraction, true);
        document.addEventListener('keydown', claimInteraction, true);
      }, 0);
      const restore = () => {
        if (interactionClaimed) {
          stop();
          return;
        }
        const target = parentHeader();
        if (!target?.isConnected) {
          stop();
          return;
        }
        const activeDialog = document.activeElement?.closest?.(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'
        );
        if (activeDialog) {
          stop();
          return;
        }
        try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
        restoreAttempts += 1;
        if (restoreAttempts < 100) setTimeout(restore, 50);
        else stop();
      };
      restore();
    };
    const modal = globalThis.GBUI.createModal({
      id: 'scriptnote-add-column', title: '列を追加', body, footer: [cancel, add],
      variant: 'standard', geometryKey: 'scriptnote-add-column', minWidth: '0',
      extraClass: 'sn2-column-modal', initialFocus: name, returnFocus,
      closeLabel: '列の追加を閉じる', closeOnEsc: true, closeOnOverlay: true,
      onBeforeClose: reason => !busy || reason === 'submitted',
      // 閉じるボタン自身が除去されるclick経路では、ブラウザ既定のfocus移動や
      // ヘッダー再描画が同期復帰を上書きすることがあるため、短い監視期間だけ
      // 親ヘッダーを再確認する。利用者の次操作や別ダイアログは上書きしない。
      onClose: reason => {
        if (reason === 'submitted') return;
        restoreParentFocusIfUnclaimed();
      },
    });
    modal.overlay.dataset.e2eId = 'scriptnote-add-column-overlay';
    modal.modal.dataset.e2eId = 'scriptnote-add-column-dialog';
    globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(modal.modal);
    const setBusy = next => {
      busy = next;
      modal.modal.setAttribute('aria-busy', next ? 'true' : 'false');
      add.disabled = next;
      cancel.disabled = next;
    };
    type.addEventListener('change', () => { optionsWrap.hidden = type.value !== 'select'; });
    cancel.addEventListener('click', () => modal.close('cancel'));
    add.addEventListener('click', async () => {
      if (busy || this._readOnly || this.doc !== ownerDocument) return;
      const label = name.value.trim();
      if (!label) {
        name.setCustomValidity('列名を入力してください');
        name.reportValidity();
        name.focus();
        return;
      }
      name.setCustomValidity('');
      const id = 'col-' + (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)));
      const rawWidth = Number(width.value);
      const column = {
        id, label, type: type.value,
        width: Math.max(20, Math.min(400, Number.isFinite(rawWidth) ? rawWidth : 80)),
        visible: true,
        ...(type.value === 'select'
          ? { options: options.value.split('\n').map(value => value.trim()).filter(Boolean) }
          : {}),
      };
      setBusy(true);
      try {
        await Promise.resolve();
        if (this._readOnly || this.doc !== ownerDocument) { modal.close('superseded'); return; }
        this._pushUndo('列追加');
        this.doc.editor.customColumns.push(column);
        const order = this._getVisibleColumnIds({ includeHandle: false }).filter(columnId => columnId !== id);
        const insertAt = order.indexOf(afterColId);
        order.splice(insertAt >= 0 ? insertAt + 1 : order.length, 0, id);
        this.doc.editor.columnOrder = order;
        this._markDirty();
        this._render();
        setBusy(false);
        modal.close('submitted');
        requestAnimationFrame(() => this.host?.querySelector(`.sn2-header-cell[data-col-id="${MeldexEscape.cssIdent(id)}"]`)?.focus());
      } catch (error) {
        if (typeof showStatus === 'function') showStatus(error?.message || String(error), true);
      } finally {
        if (modal.isOpen()) setBusy(false);
      }
    });
    modal.open();
    name.select();
  },

  // === 列を複製 ===

  _duplicateColumn(colId) {
    if (this._readOnly) return;
    const customCols = this._getCustomColumns();
    const idx = customCols.findIndex(c => c.id === colId);
    if (idx < 0) return;
    const src = customCols[idx];
    const newId = 'col-' + (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)));
    this._pushUndo('列複製');
    const dup = { ...JSON.parse(JSON.stringify(src)), id: newId, label: src.label + '（コピー）' };
    customCols.splice(idx + 1, 0, dup);
    if (Array.isArray(this.doc.editor?.columnOrder)) {
      const order = this.doc.editor.columnOrder.filter(id => id !== newId && id !== '_handle');
      const orderIdx = order.indexOf(colId);
      order.splice(orderIdx >= 0 ? orderIdx + 1 : order.length, 0, newId);
      this.doc.editor.columnOrder = order;
    }
    // データも複製
    this.doc.rows.forEach(r => {
      if (r.columns && r.columns[colId] !== undefined) {
        r.columns[newId] = JSON.parse(JSON.stringify(r.columns[colId]));
      }
    });
    this._render();
    this._markDirty();
  },

  // === 列を削除 ===

  _deleteColumn(colId) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    if (colId.startsWith('_')) {
      this._setScriptNoteColumnVisible(colId, false);
      return;
    }
    const ownerColumn = this._getCustomColumns().find(column => column.id === colId);
    if (!ownerColumn) return;
    const colLabel = colId === '_gutter' ? '大区切り' : colId === '_gutter2' ? '小区切り' : colId === '_character' ? 'キャラ' : colId === '_role' ? 'タイプ' : colId === '_status' ? '採用状況' : colId === '_text' ? 'テキスト'
      : (this._getCustomColumns().find(c => c.id === colId)?.label || colId);
    showConfirmDialog(`「${colLabel}」列を削除しますか？`, () => {
    if (this._readOnly || this.doc !== ownerDocument || this._getCustomColumns().find(column => column.id === colId) !== ownerColumn) return;
    this._pushUndo('列削除');
    const customCols = this._getCustomColumns();
    const idx = customCols.findIndex(c => c.id === colId);
    if (idx >= 0) customCols.splice(idx, 1);
    this.doc.rows.forEach(r => { if (r.columns) delete r.columns[colId]; });
    this._render();
    this._markDirty();
    }); // showConfirmDialog
  },

  // === ドロップダウン列の選択肢編集 ===

  _editDropdownOptions(colId) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    const customCols = this._getCustomColumns();
    const colDef = customCols.find(c => c.id === colId);
    if (!colDef || colDef.type !== 'select') return;
    if (!globalThis.GBUI?.createModal) return;
    const owner = document.activeElement;
    const body = document.createElement('div');
    body.className = 'sn2-column-options-body';
    const field = document.createElement('label');
    field.className = 'field gb-field sn2-column-options-field';
    const label = document.createElement('span');
    label.className = 'gb-label';
    label.textContent = '選択肢（改行区切り）';
    const textarea = document.createElement('textarea');
    textarea.id = 'sn2-opt-edit';
    textarea.className = 'gb-textarea sn2-column-options-input';
    textarea.wrap = 'soft';
    textarea.style.setProperty('overflow-x', 'hidden', 'important');
    textarea.rows = 10;
    textarea.dataset.e2eId = 'scriptnote-column-options-input';
    field.append(label, textarea);
    body.appendChild(field);
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.id = 'sn2-opt-cancel'; cancel.className = 'gb-btn gb-btn-sm cancel-btn'; cancel.textContent = 'キャンセル';
    const save = document.createElement('button');
    save.type = 'button'; save.id = 'sn2-opt-ok'; save.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn'; save.textContent = '保存';
    const modalApi = globalThis.GBUI.createModal({
      id: 'scriptnote-column-options', title: `${colDef.label} — 選択肢を編集`, body, footer: [cancel, save],
      variant: 'standard', geometryKey: 'scriptnote-column-options', minWidth: '0',
      initialFocus: '#sn2-opt-edit', returnFocus: owner, closeLabel: '選択肢の編集を閉じる',
      closeOnEsc: true, closeOnOverlay: true,
    });
    modalApi.overlay.dataset.sn2Dialog = 'column-options';
    modalApi.overlay.dataset.e2eId = 'scriptnote-column-options-overlay';
    modalApi.modal.dataset.e2eId = 'scriptnote-column-options-dialog';
    modalApi.modal.classList.add('sn2-column-modal', 'sn2-column-options-modal');
    modalApi.body.classList.add('sn2-column-options-modal-body');
    modalApi.body.style.setProperty('overflow-x', 'hidden', 'important');
    globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(modalApi.modal);
    textarea.value = (colDef.options || []).join('\n');
    cancel.addEventListener('click', () => modalApi.close('cancel'));
    save.addEventListener('click', () => {
      if (this._readOnly || this.doc !== ownerDocument || this._getCustomColumns().find(c => c.id === colId) !== colDef) {
        modalApi.close('superseded'); return;
      }
      this._pushUndo('選択肢編集');
      const nextOptions = textarea.value.split('\n').map(s => s.trim()).filter(Boolean);
      const allowed = new Set(nextOptions);
      let cleared = 0;
      (this.doc.rows || []).forEach(row => {
        const val = row.columns?.[colId];
        if (val !== undefined && val !== '' && !allowed.has(String(val))) {
          row.columns[colId] = '';
          cleared++;
        }
      });
      colDef.options = nextOptions;
      this._render();
      this._markDirty();
      if (cleared && typeof showStatus === 'function') showStatus(`削除された選択肢を使っていた${cleared}件の値を空にしました`);
      modalApi.close('submit');
    });
    modalApi.open();
    textarea.select();
  },

  // === 数値列の単位設定 ===

  _showUnitPopup(anchorEl, colId) {
    if (this._readOnly) return;
    const ownerDocument = this.doc;
    const customCols = this._getCustomColumns();
    const colDef = customCols.find(c => c.id === colId);
    if (!colDef || colDef.type !== 'number') return;
    document.querySelectorAll('.sn2-header-popup').forEach(el => el.remove());
    const popup = document.createElement('div');
    popup.className = 'sn2-header-popup';
    popup.style.padding = '8px 12px';
    popup.innerHTML = `
      <div style="font-size:12px;font-weight:600;margin-bottom:6px;">単位を設定</div>
      <div style="display:flex;align-items:center;gap:6px;">
        <input type="text" id="sn2-unit-input" value="${esc(colDef.unit || '')}" placeholder="例: px, 円, kg"
          style="flex:1;padding:4px 6px;border:1px solid var(--border);border-radius:3px;background:var(--bg);color:var(--fg);font-size:12px;outline:none;">
        <button type="button" class="primary" id="sn2-unit-ok" style="padding:4px 12px;font-size:12px;">OK</button>
      </div>`;
    popup.style.cssText += 'position:fixed;z-index:10000;min-width:200px;';
    document.body.appendChild(popup);
    let closeHandler = null;
    let escapeHandler = null;
    const close = () => {
      popup.remove();
      if (closeHandler) {
        document.removeEventListener('pointerdown', closeHandler, true);
        closeHandler = null;
      }
      if (escapeHandler) {
        document.removeEventListener('keydown', escapeHandler, true);
        escapeHandler = null;
      }
    };
    if (typeof attachMeldexDropdownCloseButton === 'function') {
      attachMeldexDropdownCloseButton(popup, {
        trigger: anchorEl,
        close,
      });
    }
    positionPopup(popup, anchorEl.getBoundingClientRect());
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);
    const input = popup.querySelector('#sn2-unit-input');
    input.focus();
    input.select();
    const save = () => {
      if (this._readOnly || this.doc !== ownerDocument || this._getCustomColumns().find(c => c.id === colId) !== colDef) { close(); return; }
      this._pushUndo('単位設定');
      colDef.unit = input.value.trim();
      this._render();
      this._markDirty();
      close();
    };
    popup.querySelector('#sn2-unit-ok').addEventListener('click', save);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') close();
    });
    escapeHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      if (!popup.isConnected) { close(); return; }
      ev.preventDefault();
      ev.stopPropagation();
      close();
    };
    document.addEventListener('keydown', escapeHandler, true);
    closeHandler = (ev) => { if (!popup.contains(ev.target)) close(); };
    setTimeout(() => {
      if (popup.isConnected) document.addEventListener('pointerdown', closeHandler, true);
    }, 0);
  },

  // === カスタム列追加（末尾に追加、既存メソッド） ===

  _addCustomColumn() {
    this._showAddScriptNoteColumnModal(null);
  },

});
