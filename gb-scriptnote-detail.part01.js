/* gb-scriptnote-detail.js: 台本エディタ v2 — 詳細パネル（タイプ管理）
   ScriptNoteEditor.prototype を拡張する */

Object.assign(ScriptNoteEditor.prototype, {

  renderDetailPanel(container) {
    if (!container || !this.doc) return;
    const result = this._renderSeparatedRoleManagement(container);
    this._sn2EnsureStableControlIds?.(container, 'scriptnote-role-manage');
    try {
      this._lastRoleManagementRender = {
        container, doc: this.doc, editor: this.doc.editor,
        types: this.doc.scenarioTypes, characters: this.doc.characters,
        revision: this._detailDataRevision || 0, readOnly: !!this._readOnly,
        path: this._path || '', snapshot: JSON.stringify(this.doc),
        columnIndependentSnapshot: this._roleManagementColumnIndependentSnapshot(this.doc),
        roleRoot: container.querySelector('.sn2-role-management'),
      };
    } catch (_) {
      this._lastRoleManagementRender = null;
    }
    return result;
  },

  _roleManagementColumnIndependentSnapshot(doc) {
    const editor = { ...(doc.editor || {}) };
    delete editor.columnWidths; delete editor.columnOrder;
    const withoutIcon = value => { const copy = { ...value }; delete copy.icon; return copy; };
    if (editor.standardColumnSettings) {
      const settings = Object.fromEntries(Object.entries(editor.standardColumnSettings)
        .map(([id, value]) => [id, withoutIcon(value)]).filter(([, value]) => Object.keys(value).length));
      if (Object.keys(settings).length) editor.standardColumnSettings = settings;
      else delete editor.standardColumnSettings;
    }
    if (Array.isArray(editor.customColumns)) editor.customColumns = editor.customColumns.map(withoutIcon);
    const content = { ...doc, editor };
    const identity = { ...(doc.meldex || {}) }; delete identity.save_stamp;
    if (Object.keys(identity).length) content.meldex = identity;
    else delete content.meldex;
    return JSON.stringify(content);
  },

  _canReuseRoleManagementPanel(container, options = {}) {
    const rendered = this._lastRoleManagementRender;
    // 列幅は既存の監視が追随する。監視が使えない旧環境では従来の再描画へ戻す。
    if (typeof ResizeObserver !== 'function' || !container?.isConnected || !rendered || rendered.container !== container
      || rendered.doc !== this.doc || rendered.editor !== this.doc?.editor
      || rendered.types !== this.doc?.scenarioTypes || rendered.characters !== this.doc?.characters
      || (!options.columnLayoutOnly && rendered.revision !== (this._detailDataRevision || 0))
      || (options.columnLayoutOnly && rendered.roleRoot !== container.querySelector('.sn2-role-management'))
      || rendered.readOnly !== !!this._readOnly || rendered.path !== (this._path || '')
      || !container.querySelector('.sn2-role-management')) return false;
    try { return options.columnLayoutOnly
      ? rendered.columnIndependentSnapshot === this._roleManagementColumnIndependentSnapshot(this.doc)
      : rendered.snapshot === JSON.stringify(this.doc); }
    catch (_) { return false; }
  },

  _renderLegacyDetailPanel(container) {
    if (!container || !this.doc) return;
    this._ensureDefaultChara();
    this._detailSelection = this._detailSelection || new Set();
    container.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'sn2-detail';
    const e = MeldexEscape.html;

    const mkBtn = (label, title, onClick, e2eId = '') => {
      const b = document.createElement('button');
      b.className = 'sn2-detail-add-btn';
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      if (e2eId) b.dataset.e2eId = e2eId;
      b.addEventListener('click', onClick);
      return b;
    };

    // ツールバー（タイトルバーなし、適用・シート読込を右寄せ）
    const toolbar = document.createElement('div');
    toolbar.className = 'sn2-detail-toolbar';
    toolbar.appendChild(mkBtn('＋追加', '新規タイプ追加', () => {
      this._pushUndo('タイプ追加');
      const name = this._uniqueRoleName ? this._uniqueRoleName('新しいキャラ') : '新しいキャラ';
      const newChara = this._createCharaFromTypeDefault(name);
      // デフォルトタイプの直前に挿入（末尾固定の不変条件を維持）
      const defIdx = this.doc.characters.findIndex(c => c.isDefault);
      if (defIdx >= 0) this.doc.characters.splice(defIdx, 0, newChara);
      else this.doc.characters.push(newChara);
      this._detailSelection.clear();
      this._markDirty();
      this.renderDetailPanel(container);
    }, 'scriptnote-detail-add-type'));
    toolbar.appendChild(mkBtn('複製', '選択中を複製', () => {
      if (!this._detailSelection.size) return;
      // デフォルトタイプは複製対象外
      const sorted = Array.from(this._detailSelection)
        .filter(i => !this.doc.characters[i]?.isDefault)
        .sort((a, b) => a - b);
      if (!sorted.length) return;
      this._pushUndo('タイプ複製');
      let offset = 0;
      sorted.forEach(i => {
        const src = this.doc.characters[i + offset];
        if (src) {
          const dup = this._cloneChara(src);
          dup.name = this._uniqueRoleName ? this._uniqueRoleName((src.name || 'タイプ') + '（コピー）', src) : src.name + '（コピー）';
          this.doc.characters.splice(i + offset + 1, 0, dup);
          offset++;
        }
      });
      this._detailSelection.clear();
      this._markDirty();
      this.renderDetailPanel(container);
    }, 'scriptnote-detail-duplicate-selected'));
    toolbar.appendChild(mkBtn('削除', '選択中を削除', () => {
      if (!this._detailSelection.size) return;
      // デフォルトタイプは削除対象外
      const targetIdxs = Array.from(this._detailSelection).filter(i => !this.doc.characters[i]?.isDefault);
      if (!targetIdxs.length) return;
      const names = targetIdxs.map(i => this.doc.characters[i]?.name).filter(Boolean);
      showConfirmDialog(`${targetIdxs.length}件のタイプを削除しますか？\n${names.join(', ')}`, () => {
        this._pushUndo('タイプ削除');
        this._clearRolesInRows(names);
        targetIdxs.sort((a, b) => b - a).forEach(i => this.doc.characters.splice(i, 1));
        this._detailSelection.clear();
        this._calcCache = null;
        this._render();
        this._markDirty();
        this.renderDetailPanel(container);
      });
    }, 'scriptnote-detail-delete-selected'));
    // 全選択ボタン
    const selectAllBtn = mkBtn('全選択', 'すべてのタイプを選択', () => {
      // （なし）行（isDefault）は選択対象外
      this.doc.characters.forEach((c, i) => { if (!c?.isDefault) this._detailSelection.add(i); });
      container.querySelectorAll('.sn2-detail-item').forEach(el => {
        if (el.dataset.idx === 'type-default') return;
        if (el.dataset.kind === 'blank') return;
        el.classList.add('selected');
        const cb = el.querySelector('.sn2-detail-check');
        if (cb) cb.checked = true;
      });
      this._updateBulkBar(toolbar);
    }, 'scriptnote-detail-select-all');
    toolbar.appendChild(selectAllBtn);
    // 全解除ボタン
    const deselectBtn = mkBtn('全解除', '選択をすべて解除', () => {
      this._detailSelection.clear();
      this._detailLastClickIdx = -1;
      container.querySelectorAll('.sn2-detail-item').forEach(el => {
        el.classList.remove('selected');
        const cb = el.querySelector('.sn2-detail-check');
        if (cb) cb.checked = false;
      });
      this._updateBulkBar(toolbar);
    }, 'scriptnote-detail-deselect-all');
    deselectBtn.className += ' sn2-detail-bulk-btn';
    toolbar.appendChild(deselectBtn);
    // 一括操作（複数選択時のみ表示）— 背景色・文字色ボタン削除、一括設定のみ残す
    const bulkSep = document.createElement('span');
    bulkSep.className = 'sn2-detail-bulk-sep';
    bulkSep.textContent = '|';
    toolbar.appendChild(bulkSep);
    const bulkCount = document.createElement('span');
    bulkCount.className = 'sn2-detail-bulk-count';
    bulkCount.textContent = '';
    toolbar.appendChild(bulkCount);
    const bulkAllBtn = mkBtn('一括設定…', '全プロパティ一括変更', () => this._showBulkEditPopup(container), 'scriptnote-detail-bulk-settings');
    bulkAllBtn.className += ' sn2-detail-bulk-btn';
    toolbar.appendChild(bulkAllBtn);
    // 右寄せスペーサー + シート読込
    const spacer = document.createElement('span');
    spacer.className = 'sn2-detail-toolbar-spacer';
    toolbar.appendChild(spacer);
    toolbar.appendChild(mkBtn('シート読込', 'シートからキャラ読み込み', () => this._showDbImportModal(container), 'scriptnote-detail-import-db'));
    this._detailBulkBar = toolbar;

    // キャラクターリスト（列×タイプ表形式）
    const list = document.createElement('div');
    list.className = 'sn2-detail-list';
    this._detailLastClickIdx = -1;
    // 列定義（標準列 + カスタム列）
    const detailCols = [
      { id: '_role', label: 'タイプ' },
      { id: '_text', label: 'テキスト' },
    ];
    (this.doc.editor?.customColumns || []).forEach(col => {
      detailCols.push({ id: col.id, label: col.label || col.id });
    });
    // テーブル構築
    const table = document.createElement('table');
    table.className = 'sn2-detail-table';
    // colgroup で列幅を明示指定
    const colgroup = document.createElement('colgroup');
    const addCol = (w) => { const c = document.createElement('col'); c.style.width = w; colgroup.appendChild(c); };
    addCol('36px'); // チェック+ハンドル
    detailCols.forEach(col => {
      if (col.id === '_role') addCol('100px');
      else if (col.id === '_text') addCol('90px');
      else addCol('54px');
    });
    addCol('80px'); // オプション
    table.appendChild(colgroup);
    // ヘッダー行
    const thead = document.createElement('thead');
    const hRow = document.createElement('tr');
    const thCtrl = document.createElement('th');
    thCtrl.className = 'sn2-detail-th-ctrl';
    hRow.appendChild(thCtrl);
    detailCols.forEach(col => {
      const th = document.createElement('th');
      th.className = 'sn2-detail-th-col';
      th.textContent = col.label;
      th.title = `${col.label}列のスタイルを一括設定`;
      th.addEventListener('click', () => this._showColBulkPopup(th, col.id, container));
      hRow.appendChild(th);
    });
    const thInfo = document.createElement('th');
    thInfo.className = 'sn2-detail-th-info';
    thInfo.textContent = 'オプション';
    hRow.appendChild(thInfo);
    thead.appendChild(hRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    const typeDefault = this._ensureTypeDefaultChara();
    this.doc.characters.forEach((chara, i) => {
      if (chara?.isDefault && typeDefault) {
        tbody.appendChild(this._buildDetailItem(typeDefault, 'type-default', container, detailCols));
      }
      tbody.appendChild(this._buildDetailItem(chara, i, container, detailCols));
    });
    table.appendChild(tbody);
    list.appendChild(table);
    // ツールバー（＋追加等のボタンバー）をリスト内のテーブル直後に配置（スクロールに追従）
    list.appendChild(toolbar);
    wrap.appendChild(list);

    container.appendChild(wrap);
    this._setupDetailDragDrop(list, container);
    this._updateBulkBar(toolbar);
  },

  _buildDetailItem(chara, idx, panelContainer, detailCols) {
    const isDefaultRow = !!chara.isDefault;
    const isTypeDefaultRow = !!chara.isTypeDefault;
    const isMetaRow = isDefaultRow || isTypeDefaultRow;
    const item = document.createElement('tr');
    item.className = 'sn2-detail-item' + (this._detailSelection?.has(idx) ? ' selected' : '') + (isMetaRow ? ' sn2-detail-default' : '');
    item.dataset.idx = idx;
    item.dataset.kind = isTypeDefaultRow
      ? 'type-default'
      : isDefaultRow ? 'blank'
      : (chara.isSummary ? 'summary' : (chara.isBreak ? 'break' : (['dialogue', 'action', 'heading'].includes(chara.kind) ? chara.kind : 'dialogue')));
    item.draggable = !isMetaRow;

    // チェックボックス + ドラッグハンドル セル（横並び）— デフォルト行はチェックボックスのみ（ハンドルなし）
    const ctrlTd = document.createElement('td');
    ctrlTd.className = 'sn2-detail-td-ctrl';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'sn2-detail-check';
    check.dataset.e2eId = 'scriptnote-detail-row-check-' + idx;
    check.dataset.sn2DetailIndex = String(idx);
    // （デフォルト）行・（なし）行は選択対象外（複製・削除できない特殊行のため）
    check.disabled = isMetaRow;
    const checkLabel = isTypeDefaultRow
      ? '新規タイプの既定設定'
      : isDefaultRow ? 'タイプなし（選択対象外）'
      : '行を選択: ' + (chara.name || chara.label || chara.role || String(idx + 1));
    check.setAttribute('aria-label', checkLabel);
    check.title = checkLabel;
    check.checked = this._detailSelection?.has(idx) || false;
    check.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (isMetaRow) return;
      if (ev.shiftKey && this._detailLastClickIdx >= 0) {
        const from = Math.min(this._detailLastClickIdx, idx);
        const to = Math.max(this._detailLastClickIdx, idx);
        const adding = check.checked;
        for (let i = from; i <= to; i++) {
          if (adding) this._detailSelection.add(i); else this._detailSelection.delete(i);
        }
      } else {
        if (check.checked) this._detailSelection.add(idx); else this._detailSelection.delete(idx);
      }
      this._detailLastClickIdx = idx;
      item.closest('.sn2-detail-list')?.querySelectorAll('.sn2-detail-item').forEach(el => {
        const i = Number(el.dataset.idx);
        const sel = this._detailSelection.has(i);
        el.classList.toggle('selected', sel);
        const cb = el.querySelector('.sn2-detail-check');
        if (cb) cb.checked = sel;
      });
      if (this._detailBulkBar) this._updateBulkBar(this._detailBulkBar);
    });
    ctrlTd.appendChild(check);
    if (!isMetaRow) {
      const handle = document.createElement('span');
      handle.className = 'sn2-detail-handle-inline';
      handle.textContent = '⠿';
      ctrlTd.appendChild(handle);
    }
    item.appendChild(ctrlTd);

    // 各列のプレビューセル
    const previewCells = [];
    const CELL_LABELS = {
      _gutter: this._detailCellPreviewLabel('_gutter'),
      _gutter2: this._detailCellPreviewLabel('_gutter2'),
      _role: null,
      _text: this._detailCellPreviewLabel('_text'),
    };
    const _pageBg = 'var(--sn2-page-bg, var(--content-bg, var(--bg)))';
    // 動的スタイルを一括適用するヘルパー (背景・文字・太字・斜体・サイズ)
    const applyDynStyle = (el, props) => { Object.assign(el.style, props); };
    (detailCols || []).forEach(col => {
      const td = document.createElement('td');
      td.className = 'sn2-detail-td-cell';
      const ec = this._resolveCharaColors(chara, col.id);
      const cs = this._getColStyle(chara, col.id);
      const isText = col.id === '_text';
      // 色: 列別スタイル → 旧共通色 → ページ背景色
      const rawBg = cs.bgColor || ec.bgColor || '';
      const bgIsTransparent = !rawBg || rawBg === 'transparent' || rawBg === 'rgba(0,0,0,0)';
      const bgDisplay = bgIsTransparent ? _pageBg : rawBg;
      const fgDisplay = cs.textColor || ec.textColor || 'var(--fg)';
      // フォント: _text列は旧データ互換のcharaフォールバックを使う。_role列はタイプ列専用設定のみ使う。
      const isRole = col.id === '_role';
      const fwActive = (isText ? (cs.fontWeight || chara.fontWeight) : cs.fontWeight) === 'bold';
      const fstActive = (isText ? (cs.fontStyle || chara.fontStyle) : cs.fontStyle) === 'italic';
      const effFz = isText ? (cs.fontSize || chara.fontSize) : cs.fontSize;
      const effFont = isText ? (cs.fontFamily || chara.fontFamily) : cs.fontFamily;
      const effStrokeColor = isText ? (cs.textStrokeColor || chara.textStrokeColor) : cs.textStrokeColor;
      const effStrokeWidth = isText ? (cs.textStrokeWidth || chara.textStrokeWidth) : cs.textStrokeWidth;
      const effAccentColor = cs.accentColor || chara.accentColor || fgDisplay || 'var(--accent)';
      const dynStyle = {
        background: bgDisplay,
        color: fgDisplay,
        fontWeight: fwActive ? 'bold' : '',
        fontStyle: fstActive ? 'italic' : '',
        fontSize: effFz ? effFz + 'px' : '',
        fontFamily: effFont || '',
        webkitTextStrokeColor: effStrokeColor || '',
        webkitTextStrokeWidth: effStrokeWidth ? effStrokeWidth + 'px' : '',
        paintOrder: (effStrokeColor || effStrokeWidth) ? 'stroke fill' : '',
        boxShadow: cs.leftAccent ? `inset 3px 0 0 ${effAccentColor}` : '',
        textDecorationLine: cs.underline ? 'underline' : '',
        textDecorationColor: cs.underline ? effAccentColor : '',
      };

      if (col.id === '_role') {
        // タイプ列: インライン入力 + ホバー時「…」ボタン（デフォルト行は固定ラベル）
        if (isMetaRow) {
          const labelDiv = document.createElement('div');
          labelDiv.className = 'sn2-detail-cell-label';
          labelDiv.textContent = isTypeDefaultRow ? '（デフォルト）' : '（なし）';
          labelDiv.title = isTypeDefaultRow
            ? '新しく追加するタイプに適用される初期設定'
            : 'タイプが空欄の行に適用される設定';
          applyDynStyle(labelDiv, dynStyle);
          td.appendChild(labelDiv);
          const fmtBtn = document.createElement('button');
          fmtBtn.type = 'button'; fmtBtn.innerHTML = typeof lucide === 'function' ? lucide('palette', 12) : '書式'; fmtBtn.title = '書式設定'; fmtBtn.setAttribute('aria-label', '書式設定');
          fmtBtn.className = 'sn2-detail-cell-fmt-btn';
          fmtBtn.addEventListener('click', (e) => { e.stopPropagation(); this._showCellStylePopup(td, chara, col.id, panelContainer); });
          td.appendChild(fmtBtn);
          td.addEventListener('click', () => this._showCellStylePopup(td, chara, col.id, panelContainer));
          previewCells.push({ td, el: labelDiv, colId: col.id, isInput: false, isDefaultLabel: true });
        } else {
          const nameInput = document.createElement('input');
          nameInput.type = 'text';
          nameInput.value = chara.name || '';
          nameInput.placeholder = 'タイプ名';
          nameInput.className = 'sn2-detail-cell-input';
          nameInput.dataset.e2eId = 'scriptnote-detail-role-name-input-' + idx;
          nameInput.dataset.sn2DetailIndex = String(idx);
          applyDynStyle(nameInput, dynStyle);
          nameInput.addEventListener('change', () => {
            const oldName = chara.name;
            const newName = this._uniqueRoleName ? this._uniqueRoleName(nameInput.value, chara) : (nameInput.value.trim() || oldName || 'タイプ');
            nameInput.value = newName;
            if (newName === oldName) return;
            this._pushUndo('タイプ名変更');
            chara.name = newName;
            this._renameRoleInRows(oldName, chara.name);
            this._markDirty();
            const focusIdx = nameInput.dataset.sn2DetailIndex;
            this.renderDetailPanel(panelContainer);
            const restored = panelContainer.querySelector(`input[type="text"][data-sn2-detail-index="${focusIdx}"]`);
            if (restored) { restored.focus(); restored.setSelectionRange(restored.value.length, restored.value.length); }
          });
          nameInput.addEventListener('click', (e) => e.stopPropagation());
          nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const currentIdx = parseInt(nameInput.dataset.sn2DetailIndex, 10);
              const targetIdx = e.key === 'ArrowUp' ? currentIdx - 1 : currentIdx + 1;
              nameInput.dispatchEvent(new Event('change'));
              const target = panelContainer.querySelector(`input[type="text"][data-sn2-detail-index="${targetIdx}"]`);
              if (target) { target.focus(); target.select(); }
            }
          });
          td.appendChild(nameInput);
          // ホバー時に表示する「…」ボタン
          const fmtBtn = document.createElement('button');
          fmtBtn.type = 'button'; fmtBtn.innerHTML = typeof lucide === 'function' ? lucide('palette', 12) : '書式'; fmtBtn.title = '書式設定'; fmtBtn.setAttribute('aria-label', '書式設定');
          fmtBtn.className = 'sn2-detail-cell-fmt-btn';
          fmtBtn.addEventListener('click', (e) => { e.stopPropagation(); this._showCellStylePopup(td, chara, col.id, panelContainer); });
          td.appendChild(fmtBtn);
          previewCells.push({ td, el: nameInput, colId: col.id, isInput: true });
        }
      } else {
        const cellLabel = CELL_LABELS[col.id] !== undefined ? CELL_LABELS[col.id] : (col.label || col.id);
        const layout = typeof _scriptNoteColumnLayoutSettings === 'function'
          ? _scriptNoteColumnLayoutSettings(this.doc, col.id)
          : { align: 'left', valign: 'top', overflow: 'wrap' };
        const ta = layout.align;
        const va = layout.valign;
        const tb = isText ? (cs.textBefore ?? chara.textBefore ?? '') : '';
        const taf = isText ? (cs.textAfter ?? chara.textAfter ?? '') : '';
        const toVal = layout.overflow;
        const preview = document.createElement('div');
        preview.className = 'sn2-detail-cell-preview';
        const previewProps = { ...dynStyle };
        if (va) {
          previewProps.display = 'flex';
          previewProps.alignItems = va === 'top' ? 'flex-start' : va === 'bottom' ? 'flex-end' : 'center';
          previewProps.justifyContent = ta === 'left' ? 'flex-start' : ta === 'right' ? 'flex-end' : 'center';
        } else {
          previewProps.textAlign = ta;
          previewProps.lineHeight = '24px';
        }
        previewProps.whiteSpace = toVal === 'wrap' ? 'normal' : 'nowrap';
        applyDynStyle(preview, previewProps);
        preview.textContent = tb + (cellLabel || '') + taf;
        preview.title = `${chara.name || '見本'} - ${col.label}`;
        td.appendChild(preview);
        td.addEventListener('click', () => this._showCellStylePopup(td, chara, col.id, panelContainer));
        previewCells.push({ td, el: preview, colId: col.id, isInput: false });
      }
      item.appendChild(td);
    });

    // オプション設定セル —（なし）行にも表示（効果のない項目はポップアップ側で非表示）
    const infoTd = document.createElement('td');
    infoTd.className = 'sn2-detail-td-info';
    const optBtn = document.createElement('button');
    optBtn.className = 'gb-fmt-btn sn2-detail-opt-btn';
    optBtn.type = 'button';
    optBtn.textContent = 'オプション';
    optBtn.title = 'オプション設定';
    optBtn.dataset.e2eId = 'scriptnote-detail-role-options-' + idx;
    optBtn.dataset.sn2DetailIndex = String(idx);
    optBtn.addEventListener('click', () => this._showRoleOptionsPopup(optBtn, chara, panelContainer));
    const infoWrap = document.createElement('div');
    infoWrap.className = 'sn2-detail-opt-wrap';
    infoWrap.append(optBtn);
    infoTd.appendChild(infoWrap);
    item.appendChild(infoTd);

    // applyPreview参照を保持
    item._applyPreview = () => {
      previewCells.forEach(pc => {
        const ec = this._resolveCharaColors(chara, pc.colId);
        const cs = this._getColStyle(chara, pc.colId);
        const isText = pc.colId === '_text';
        const isRole = pc.colId === '_role';
        // 色: 列別 → resolveCharaColors → デフォルト
        const rawBg = cs.bgColor || ec.bgColor || '';
        const bgTrans = !rawBg || rawBg === 'transparent' || rawBg === 'rgba(0,0,0,0)';
        const bg = bgTrans ? _pageBg : rawBg;
        const fg = cs.textColor || ec.textColor || 'var(--fg)';
        // フォント: _text列は旧データ互換のcharaフォールバックを使う。_role列はタイプ列専用設定のみ使う。
        const fw = (isText ? (cs.fontWeight || chara.fontWeight) : cs.fontWeight) === 'bold' ? 'bold' : '';
        const fst = (isText ? (cs.fontStyle || chara.fontStyle) : cs.fontStyle) === 'italic' ? 'italic' : '';
        const fz = isText ? (cs.fontSize || chara.fontSize || '') : (cs.fontSize || '');
        const ff = isText ? (cs.fontFamily || chara.fontFamily || '') : (cs.fontFamily || '');
        const strokeColor = isText ? (cs.textStrokeColor || chara.textStrokeColor || '') : (cs.textStrokeColor || '');
        const strokeWidth = isText ? (cs.textStrokeWidth || chara.textStrokeWidth || '') : (cs.textStrokeWidth || '');
        const accentColor = cs.accentColor || chara.accentColor || fg || 'var(--accent)';
        const layout = typeof _scriptNoteColumnLayoutSettings === 'function'
          ? _scriptNoteColumnLayoutSettings(this.doc, pc.colId)
          : { align: 'left', valign: 'top', overflow: 'wrap' };
        const ta = layout.align;
        const va = layout.valign;
        const tb = isText ? (cs.textBefore ?? chara.textBefore ?? '') : '';
        const taf = isText ? (cs.textAfter ?? chara.textAfter ?? '') : '';
        const toVal = layout.overflow;
        const nextProps = {
          background: bg, backgroundSize: '', backgroundPosition: '',
          color: fg,
          fontWeight: fw, fontStyle: fst,
          fontSize: fz ? fz + 'px' : '',
          fontFamily: ff || '',
          webkitTextStrokeColor: strokeColor || '',
          webkitTextStrokeWidth: strokeWidth ? strokeWidth + 'px' : '',
          paintOrder: (strokeColor || strokeWidth) ? 'stroke fill' : '',
          boxShadow: cs.leftAccent ? `inset 3px 0 0 ${accentColor}` : '',
          textDecorationLine: cs.underline ? 'underline' : '',
          textDecorationColor: cs.underline ? accentColor : '',
        };
        // テキスト前後・配置の反映（input以外）
        if (!pc.isInput) {
          if (va) {
            nextProps.display = 'flex';
            nextProps.alignItems = va === 'top' ? 'flex-start' : va === 'bottom' ? 'flex-end' : 'center';
            nextProps.justifyContent = ta === 'left' ? 'flex-start' : ta === 'right' ? 'flex-end' : 'center';
            nextProps.textAlign = '';
            nextProps.lineHeight = '';
          } else {
            nextProps.display = '';
            nextProps.alignItems = '';
            nextProps.justifyContent = '';
            nextProps.textAlign = ta;
            nextProps.lineHeight = '24px';
          }
          nextProps.whiteSpace = toVal === 'wrap' ? 'normal' : 'nowrap';
          if (!pc.isDefaultLabel) {
            const label = this._detailCellPreviewLabel(pc.colId) ?? (CELL_LABELS[pc.colId] !== undefined ? CELL_LABELS[pc.colId] : '');
            pc.el.textContent = tb + (label || '') + taf;
          }
        }
        Object.assign(pc.el.style, nextProps);
      });
    };

    return item;
  },

  _updateBulkBar(toolbar) {
    if (!toolbar) return;
    const count = this._detailSelection?.size || 0;
    const countEl = toolbar.querySelector('.sn2-detail-bulk-count');
    if (countEl) countEl.textContent = count > 0 ? `${count}件` : '';
    const hidden = count <= 0;
    const sep = toolbar.querySelector('.sn2-detail-bulk-sep');
    if (sep) sep.hidden = hidden;
    // 一括処理ボタンは複数選択時のみ表示
    toolbar.querySelectorAll('.sn2-detail-bulk-btn').forEach(btn => {
      btn.hidden = hidden;
    });
  },

  _detailMultiSelectionPositionAnchor(anchorEl, panelContainer) {
    if (!this._detailSelection || this._detailSelection.size <= 1) return null;
    const root = panelContainer || anchorEl?.closest?.('.sn2-detail') || document;
    const selectedRows = [...this._detailSelection]
      .map(idx => root.querySelector?.(`.sn2-detail-item[data-idx="${idx}"]`))
      .filter(Boolean);
    const rows = selectedRows.length
      ? selectedRows
      : Array.from(root.querySelectorAll?.('.sn2-detail-item.selected') || []);
    let bottomRect = null;
    rows.forEach((row) => {
      const rect = row.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      if (!bottomRect || rect.bottom > bottomRect.bottom || (rect.bottom === bottomRect.bottom && rect.top > bottomRect.top)) {
        bottomRect = rect;
      }
    });
    if (!bottomRect) return null;
    const anchorRect = {
      left: bottomRect.left,
      right: bottomRect.right,
      top: bottomRect.bottom,
      bottom: bottomRect.bottom,
    };
    return { getBoundingClientRect: () => anchorRect };
  },

  _bulkColorChange(prop, panelContainer) {
    // 一括色変更のトリガー元ボタンを探す
    const toolbar = this._detailBulkBar;
    const anchor = toolbar?.querySelector(`.sn2-detail-bulk-btn`) || toolbar;
    if (typeof openColorPalette === 'function' && anchor) {
      openColorPalette(anchor, '#4a90d9', (color) => {
        this._pushUndo('一括色変更');
        this._detailSelection.forEach(idx => {
          const chara = this.doc.characters[idx];
          if (chara) {
            chara[prop] = color;
          }
        });
        this._refreshRowStyles();
        this._markDirty();
        this.renderDetailPanel(panelContainer);
      });
    } else {
      const input = document.createElement('input');
      input.type = 'color';
      input.value = '#4a90d9';
      input.className = 'sn2-hidden-color-input';
      document.body.appendChild(input);
      const cleanup = () => { if (input.parentNode) input.remove(); };
      input.addEventListener('input', () => {
        this._pushUndo('一括色変更');
        this._detailSelection.forEach(idx => {
          const chara = this.doc.characters[idx];
          if (chara) {
            chara[prop] = input.value;
          }
        });
        this._refreshRowStyles();
        this._markDirty();
      });
      input.addEventListener('change', () => { cleanup(); this.renderDetailPanel(panelContainer); });
      input.addEventListener('blur', () => setTimeout(cleanup, 100));
      input.click();
    }
  },

  _showBulkEditPopup(panelContainer) {
    if (this._readOnly || !this._detailSelection?.size) return;
    const ownerDocument = this.doc;
    const selected = [...this._detailSelection].map(index => [index,this.doc.characters[index]]);
    const toolbar = this._detailBulkBar;
    const anchor = toolbar?.querySelector('.sn2-detail-bulk-btn:last-child') || toolbar;
    if (!anchor) return;
    if (typeof closeAllFormatPopups === 'function') closeAllFormatPopups();
    const popup = document.createElement('div');
    popup.className = 'gb-fmt-popup gb-fmt-popup--bulk-edit';
    const e = MeldexEscape.html;
    popup.innerHTML = `
      <div class="sn2-bulk-title">一括設定（${this._detailSelection.size}件）</div>
      <div class="sn2-bulk-body">
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="bgColor"> 背景色</label>
          <button type="button" class="gb-fmt-swatch gb-fmt-swatch-bg" data-bulk-color="bgColor"></button>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="textColor"> 文字色</label>
          <button type="button" class="gb-fmt-swatch gb-fmt-swatch-fg" data-bulk-color="textColor" title="文字色"></button>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="fontWeight"> 太字</label>
          <select class="sn2-bulk-sel" data-bulk-val="fontWeight">
            <option value="">通常</option><option value="bold">太字</option>
          </select>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="fontStyle"> 斜体</label>
          <select class="sn2-bulk-sel" data-bulk-val="fontStyle">
            <option value="">通常</option><option value="italic">斜体</option>
          </select>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="fontSize"> サイズ</label>
          <input type="number" class="sn2-bulk-input-num" data-bulk-val="fontSize" value="" placeholder="14" min="8" max="48">
          <span class="sn2-role-opts-unit">px</span>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="kind"> 種別</label>
          <select class="sn2-bulk-sel" data-bulk-val="kind">
            <option value="dialogue">台詞</option><option value="action">ト書き</option><option value="heading">見出し</option><option value="break">区切り</option><option value="summary">プロット</option>
          </select>
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="textBefore"> テキスト前</label>
          <input type="text" class="sn2-bulk-input-text" data-bulk-val="textBefore" value="" placeholder="例: 「">
        </div>
        <div class="sn2-bulk-row">
          <label><input type="checkbox" data-bulk-check="textAfter"> テキスト後</label>
          <input type="text" class="sn2-bulk-input-text" data-bulk-val="textAfter" value="" placeholder="例: 」">
        </div>
        <div class="sn2-bulk-section-divider">
          <div class="sn2-bulk-section-title">テキスト列書式</div>
          <div class="sn2-bulk-row">
            <label><input type="checkbox" data-bulk-check="ts_bgColor"> 背景</label>
            <button type="button" class="gb-fmt-swatch gb-fmt-swatch-bg" data-bulk-color="ts_bgColor"></button>
            <label><input type="checkbox" data-bulk-check="ts_textColor"> 文字</label>
            <button type="button" class="gb-fmt-swatch gb-fmt-swatch-fg" data-bulk-color="ts_textColor" title="本文の文字色"></button>
            <label><input type="checkbox" data-bulk-check="ts_fontSize"> サイズ</label>
            <input type="number" class="sn2-bulk-input-num sn2-bulk-input-num--sm" data-bulk-val="ts_fontSize" value="" placeholder="14" min="8" max="48">
          </div>
        </div>
        <div class="sn2-bulk-apply-row">
          <button type="button" class="sn2-detail-add-btn" data-bulk-apply>適用</button>
        </div>
        </div>`;
    let closeHandler = null;
    let keyHandler = null;
    const closePopup = (restoreFocus = false) => {
      popup.remove();
      if (closeHandler) {
        document.removeEventListener('pointerdown', closeHandler, true);
        closeHandler = null;
      }
      if (keyHandler) {
        document.removeEventListener('keydown', keyHandler, true);
        keyHandler = null;
      }
      if (restoreFocus && typeof focusMeldexDropdownTrigger === 'function') focusMeldexDropdownTrigger(anchor);
    };
    const bulkValues = {};
    const isEmptyBulkValue = (value) => value === '' || value === null || value === undefined
      || (typeof value === 'number' && !Number.isFinite(value));
    const setBulkValue = (target, prop, value) => {
      if (!target) return;
      if (isEmptyBulkValue(value)) delete target[prop];
      else target[prop] = value;
    };
    const cleanupTextStyle = (chara) => {
      if (chara?.textStyle && !Object.keys(chara.textStyle).length) delete chara.textStyle;
    };
    const mirrorToTextStyle = new Set(['bgColor', 'textColor', 'fontWeight', 'fontStyle', 'fontSize', 'textBefore', 'textAfter']);
    // カラーピッカー（直接openColorPaletteを使用。適用前なので_refreshRowStylesは呼ばない）
    popup.querySelectorAll('[data-bulk-color]').forEach(btn => {
      btn.title = btn.dataset.bulkColor.endsWith('bgColor') ? '背景色' : '文字色';
      btn.setAttribute('aria-label',btn.title);
      btn.dataset.fmtColor = '';
      if (typeof setColorSwatchValue === 'function') setColorSwatchValue(btn,'');
      btn.addEventListener('click', () => {
        const prop = btn.dataset.bulkColor;
        const cb = popup.querySelector(`[data-bulk-check="${prop}"]`);
        if (cb) cb.checked = true;
        if (typeof openColorPalette === 'function') {
          openColorPalette(btn, bulkValues[prop] || '', (color) => {
            bulkValues[prop] = color;
            btn.dataset.fmtColor = color;
            if (typeof setColorSwatchValue === 'function') setColorSwatchValue(btn,color); else btn.style.background = color;
          });
        }
      });
    });
    // 適用ボタン
    popup.querySelector('[data-bulk-apply]')?.addEventListener('click', () => {
      if (this._readOnly || this.doc !== ownerDocument || selected.some(([index,chara]) => this.doc.characters[index] !== chara)
        || this._detailSelection.size !== selected.length || selected.some(([index]) => !this._detailSelection.has(index))) { closePopup(); return; }
      this._pushUndo('一括設定適用');
      popup.querySelectorAll('[data-bulk-check]').forEach(cb => {
        if (!cb.checked) return;
        const prop = cb.dataset.bulkCheck;
        const colorBtn = popup.querySelector(`[data-bulk-color="${prop}"]`);
        const valEl = popup.querySelector(`[data-bulk-val="${prop}"]`);
        let val;
        if (colorBtn) {
          val = bulkValues[prop] || '';
        } else if (valEl) {
          val = valEl.type === 'number' ? (valEl.value ? Number(valEl.value) : null) : valEl.value;
        }
        // ts_*プレフィックスのプロパティはtextStyleに書き込む
        const isTs = prop.startsWith('ts_');
        const realProp = isTs ? prop.slice(3) : prop;
        this._detailSelection.forEach(idx => {
          const chara = this.doc.characters[idx];
          if (!chara) return;
          // デフォルトタイプは kind 変更のみ対象外（常に 'none' 固定）
          if (chara.isDefault && realProp === 'kind') return;
          if (isTs) {
            if (!chara.textStyle && !isEmptyBulkValue(val)) chara.textStyle = {};
            if (chara.textStyle) {
              setBulkValue(chara.textStyle, realProp, val);
              cleanupTextStyle(chara);
            }
          } else if (realProp === 'kind') {
            chara.kind = val;
            chara.isBreak = val === 'break';
            chara.isSummary = val === 'summary';
            this._calcCache = null;
          } else {
            setBulkValue(chara, realProp, val);
            if (mirrorToTextStyle.has(realProp)) {
              if (!chara.textStyle && !isEmptyBulkValue(val)) chara.textStyle = {};
              if (chara.textStyle) {
                setBulkValue(chara.textStyle, realProp, val);
                cleanupTextStyle(chara);
              }
            }
          }
        });
      });
      this._refreshRowStyles();
      this._markDirty();
      this._render(); // kind変更等をDOMに反映
      this.renderDetailPanel(panelContainer);
      closePopup();
    });
    document.body.appendChild(popup);
    if (typeof attachMeldexDropdownCloseButton === 'function') {
      attachMeldexDropdownCloseButton(popup, {
        trigger: anchor,
        close: () => closePopup(true),
      });
    }
    if (window.gbFmt?.decoratePopup) {
      popup.querySelector('.sn2-bulk-title')?.remove();
      window.gbFmt.decoratePopup(popup,{title:`一括設定（${this._detailSelection.size}件）`,close:()=>closePopup(true)});
    }
    popup._gbFmtCleanup = () => closePopup();
    popup._gbFmtOwner = anchor;
    const positionAnchor = this._detailMultiSelectionPositionAnchor(anchor, panelContainer) || anchor;
    if (typeof positionPopup === 'function') positionPopup(popup, positionAnchor.getBoundingClientRect());
    else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);
    keyHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      closePopup(true);
    };
    document.addEventListener('keydown', keyHandler, true);
    setTimeout(() => {
      closeHandler = (ev) => {
        if (!popup.contains(ev.target) && !ev.target.closest?.('.gb-fmt-popup') && !ev.target.closest?.('.gb-palette-popup')) {
          closePopup();
        }
      };
      if (popup.isConnected) document.addEventListener('pointerdown', closeHandler, true);
    }, 0);
  },

  // シート読み込みモーダル
  // options.linkCharacterId を渡すと、キャラ表の1行の連携先として、シートのトピックを1件だけ選ぶ。
  async _showDbImportModal(panelContainer, options = {}) {
    const linkCharacterId = String(options?.linkCharacterId || '');
    const linkMode = !!linkCharacterId;
    const linkCharacter = linkMode
      ? this._roleManagementAdapter?.().characters.find(item => item.id === linkCharacterId) || null
      : null;
    if (linkMode && !linkCharacter) return;
    const existingLink = linkCharacter?.sheetLink?.path ? linkCharacter.sheetLink : null;
    if (!globalThis.GBUI?.createModal || typeof globalThis.MeldexProductionSheetEmbed?.create !== 'function') {
      if (typeof showStatus === 'function') showStatus('シート表示を初期化できませんでした', true);
      return;
    }
    const owner = document.activeElement;
    const body = document.createElement('div');
    body.className = 'sn2-db-import-content';
    body.innerHTML = `<div class="sn2-db-import-picker">読み込むシート</div>
      <div id="sn2-db-status" class="sn2-db-import-status" role="status" aria-live="polite"></div>
      <button type="button" class="gb-btn gb-btn-sm sn2-db-import-retry" data-sn2-db-retry hidden>再試行</button>
      <div class="sn2-db-import-browser">
        <div id="sn2-db-tree" class="gb-folder-picker-embed sn2-db-import-tree"></div>
        <div id="sn2-db-preview" class="sn2-db-import-sheet" tabindex="0">
          <div class="sn2-db-import-empty">シートを選択すると、ここに内容を表示します</div>
        </div>
      </div>
      <div id="sn2-db-selected" class="sn2-db-import-selected">読込対象: 0件</div>`;
    // フォルダツリーは共通のフォルダ選択部品を埋め込む（独自ツリーを作らない: UI共通ルール 4.1）
    const browser = typeof globalThis.GBFolderPicker?.createBrowser === 'function'
      ? globalThis.GBFolderPicker.createBrowser({
        selectFiles: true,
        selectFolders: false,
        fileFilter: item => isSheetItem(item),
        currentLabel: '選択中のシート:',
        emptyText: 'この階層にフォルダまたはシートはありません。',
        onSelect: (selection, info) => {
          if (info?.automatic || selection?.kind !== 'file' || !selection.path) return;
          showSheet(selection.path);
        },
      })
      : null;
    if (browser) {
      browser.tree.setAttribute('aria-label', '読み込むシートのフォルダツリー');
      body.querySelector('#sn2-db-tree').appendChild(browser.element);
    }
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button'; cancelButton.id = 'sn2-db-cancel'; cancelButton.className = 'gb-btn gb-btn-sm cancel-btn'; cancelButton.textContent = 'キャンセル';
    const importButton = document.createElement('button');
    importButton.type = 'button'; importButton.id = 'sn2-db-ok'; importButton.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn'; importButton.textContent = linkMode ? '連携' : '読み込み';
    importButton.dataset.e2eId = linkMode ? 'scriptnote-db-link-ok' : 'scriptnote-db-import-ok';
    const unlinkButton = linkMode && existingLink ? document.createElement('button') : null;
    if (unlinkButton) {
      unlinkButton.type = 'button'; unlinkButton.className = 'gb-btn gb-btn-sm sn2-db-link-clear'; unlinkButton.textContent = '連携を解除';
      unlinkButton.dataset.e2eId = 'scriptnote-db-link-clear';
    }
    let pickedName = linkMode ? String(existingLink?.name || '') : '';
    let pickedSheet = linkMode ? String(existingLink?.sheet || '') : '';
    let busy = false;
    let embed = null;
    let sheetObserver = null;
    let selectedSheetPath = '';
    let selectionUpdateQueued = false;
    let sheetLoadSeq = 0;
    let treeLoadSeq = 0;
    let retryAction = null;
    const resolveImportReturnFocus = () => {
      // あふれメニューから開くと、開いた時点のfocusはメニュー消滅で本文へ落ちている。
      if (owner?.isConnected && owner !== document.body) return owner;
      return panelContainer?.querySelector?.(
        '[data-e2e-id="scriptnote-character-import-db"], [data-e2e-id="scriptnote-detail-import-db"]',
      ) || null;
    };
    const modalApi = globalThis.GBUI.createModal({
      id: 'scriptnote-db-import', title: linkMode ? `シートのトピックと連携: ${linkCharacter.name || 'キャラ'}` : 'シートからキャラ読み込み',
      body, footer: unlinkButton ? [unlinkButton, cancelButton, importButton] : [cancelButton, importButton],
      variant: 'standard', geometryKey: 'scriptnote-db-import', minWidth: '0', initialFocus: '#sn2-db-tree .gb-folder-picker-search',
      returnFocus: resolveImportReturnFocus, closeLabel: linkMode ? 'シートのトピックと連携を閉じる' : 'シートからキャラ読み込みを閉じる', closeOnEsc: true, closeOnOverlay: true,
      onClose: () => {
        sheetLoadSeq += 1;
        treeLoadSeq += 1;
        sheetObserver?.disconnect();
        sheetObserver = null;
        embed?.destroy?.();
        embed = null;
      },
    });
    const overlay = modalApi.overlay;
    const dialog = modalApi.modal;
    overlay.dataset.sn2Dialog = linkMode ? 'db-link' : 'db-import';
    overlay.dataset.e2eId = 'scriptnote-db-import-overlay';
    dialog.dataset.e2eId = 'scriptnote-db-import-dialog';
    globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(dialog);
    dialog.classList.add('sn2-db-import-modal');
    modalApi.body.classList.add('sn2-db-import-body');
    const previewHost = dialog.querySelector('#sn2-db-preview');
    const status = dialog.querySelector('#sn2-db-status');
    const selectedLabel = dialog.querySelector('#sn2-db-selected');
    const retryButton = dialog.querySelector('[data-sn2-db-retry]');
    const visibleNames = () => {
      if (!embed?.ctx || !selectedSheetPath) return [];
      const source = Array.isArray(embed.ctx._lastEntityNames) ? embed.ctx._lastEntityNames : [];
      return [...new Set(source.map(name => String(name || '').trim()).filter(Boolean))];
    };
    const pickedValid = () => !!(pickedName && pickedSheet === selectedSheetPath && visibleNames().includes(pickedName));
    const markPickedRow = () => {
      previewHost.querySelectorAll('tbody tr[data-entity-name]').forEach(tr => {
        const on = pickedValid() && tr.dataset.entityName === pickedName;
        // 変更時だけ書き込む（MutationObserverの自己再帰を避ける）
        if (tr.classList.contains('sn2-db-import-link-picked') !== on) tr.classList.toggle('sn2-db-import-link-picked', on);
        if ((tr.getAttribute('aria-selected') === 'true') !== on) tr.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    };
    const setBusy = (next) => {
      busy = next;
      dialog.setAttribute('aria-busy', next ? 'true' : 'false');
      importButton.disabled = next || (linkMode ? !pickedValid() : visibleNames().length === 0);
      retryButton.disabled = next;
      if (unlinkButton) unlinkButton.disabled = next;
    };
    const updateSelection = () => {
      if (linkMode) {
        const valid = pickedValid();
        const text = valid ? `連携先: ${pickedName}` : '連携先: 未選択';
        if (selectedLabel.textContent !== text) selectedLabel.textContent = text;
        importButton.disabled = busy || !valid;
        markPickedRow();
        return;
      }
      const count = visibleNames().length;
      selectedLabel.textContent = selectedSheetPath ? `現在の表示から読み込む: ${count}件` : '読込対象: 0件';
      importButton.disabled = busy || count === 0;
    };
    if (linkMode) {
      // シートの行をクリックしてトピックを1件選ぶ。選択中はセル編集などシート側の操作を動かさない。
      const pickFromEvent = event => {
        const tr = event.target?.closest?.('tbody tr[data-entity-name]');
        if (!tr || !previewHost.contains(tr) || tr.classList.contains('new-entity-row')) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.type !== 'click') return;
        pickedName = String(tr.dataset.entityName || '').trim();
        pickedSheet = selectedSheetPath;
        updateSelection();
      };
      previewHost.addEventListener('click', pickFromEvent, true);
      previewHost.addEventListener('dblclick', pickFromEvent, true);
    }
    const queueSelectionUpdate = () => {
      if (selectionUpdateQueued) return;
      selectionUpdateQueued = true;
      // 描画フレームを待つと、ウィンドウが裏にある間は件数が更新されない。
      // 件数の数え直しは軽いので、同じ変更通知のまとまりの直後に1回だけ行う。
      Promise.resolve().then(() => {
        selectionUpdateQueued = false;
        if (dialog.isConnected) updateSelection();
      });
    };
    // 前回このダイアログで開いたシート。次に開いた時に同じシートを最初から表示する。
    const LAST_SHEET_KEY = 'meldex-scriptnote-sheet-link-last';
    const lastSheetPath = () => { try { return String(localStorage.getItem(LAST_SHEET_KEY) || ''); } catch (_) { return ''; } };
    const rememberSheet = path => { try { if (path) localStorage.setItem(LAST_SHEET_KEY, path); else localStorage.removeItem(LAST_SHEET_KEY); } catch (_) {} };
    const showSheet = async (path, showOptions = {}) => {
      const loadSeq = ++sheetLoadSeq;
      selectedSheetPath = String(path || '');
      retryAction = null;
      sheetObserver?.disconnect();
      sheetObserver = null;
      embed?.destroy?.();
      embed = null;
      previewHost.replaceChildren();
      if (!selectedSheetPath) {
        const empty = document.createElement('div');
        empty.className = 'sn2-db-import-empty';
        empty.textContent = 'シートを選択すると、ここに内容を表示します';
        previewHost.appendChild(empty);
        updateSelection();
        return;
      }
      setBusy(true);
      status.textContent = 'シートを読み込んでいます...';
      retryButton.hidden = true;
      let nextEmbed = null;
      try {
        nextEmbed = globalThis.MeldexProductionSheetEmbed.create({ idSuffix: `scriptnote-character-import-${Date.now()}-${loadSeq}` });
        embed = nextEmbed;
        if (!nextEmbed.mount(previewHost) || await nextEmbed.open(selectedSheetPath, { silent: true }) === false) {
          throw new Error('シートを表示できませんでした');
        }
        if (loadSeq !== sheetLoadSeq) {
          nextEmbed.destroy?.();
          return;
        }
        const switcher = nextEmbed.containerEl?.querySelector('.db-view-switcher');
        const viewSelect = switcher?.querySelector('.db-view-select');
        const viewTabs = switcher?.querySelector('.db-view-tabs');
        if (switcher) switcher.style.display = 'flex';
        if (viewTabs) viewTabs.style.display = 'none';
        if (viewSelect) {
          viewSelect.style.display = 'inline-block';
          viewSelect.setAttribute('aria-label', '読み込み対象を絞り込むビュー');
        }
        sheetObserver = new MutationObserver(queueSelectionUpdate);
        sheetObserver.observe(nextEmbed.containerEl, { childList: true, subtree: true, attributes: true });
        status.textContent = linkMode
          ? '連携するトピックの行をクリックしてください'
          : 'ビューや列ヘッダのフィルターで絞り込み、現在表示されているトピックを読み込みます。';
        rememberSheet(selectedSheetPath);
      } catch (error) {
        if (loadSeq !== sheetLoadSeq) return;
        nextEmbed?.destroy?.();
        if (embed === nextEmbed) embed = null;
        if (showOptions.remembered) {
          // 覚えていたシートがもう無い時は、エラーにせず未選択へ戻して覚えを消す。
          rememberSheet('');
          setBusy(false);
          await showSheet('');
          status.textContent = linkMode ? 'シートをフォルダツリーから選択してください' : '読み込むシートをフォルダツリーから選択してください';
          return;
        }
        console.error('シートからのキャラ読み込みに失敗しました:', error);
        status.textContent = `シートを読み込めませんでした。再試行できます。${error?.message ? ` ${error.message}` : ''}`;
        retryButton.hidden = false;
      } finally {
        if (loadSeq === sheetLoadSeq) {
          setBusy(false);
          updateSelection();
        }
      }
    };
    const itemType = item => String(item?.type || item?.kind || item?.file_type || '').trim().toLowerCase();
    const isSheetItem = item => {
      const type = itemType(item);
      const path = String(item?.path || item?.name || '').split(/[?#]/)[0].toLowerCase();
      return ['database', 'pivot', 'sheet', 'spreadsheet', 'db'].includes(type)
        || path.endsWith('.mel-sheet')
        || globalThis.MeldexDnD?.resolveOpenType?.(type, path.split('.').pop()) === 'pivot';
    };
    const loadTree = async () => {
      const loadSeq = ++treeLoadSeq;
      retryButton.hidden = true;
      retryAction = null;
      if (!browser) {
        status.textContent = 'フォルダツリーを表示できませんでした';
        return;
      }
      setBusy(true);
      status.textContent = 'シート一覧を読み込んでいます...';
      try {
        const roots = await (browser.state.roots ? browser.reload() : browser.start());
        if (loadSeq !== treeLoadSeq || !dialog.isConnected) return;
        if (!roots.length) throw new Error('フォルダツリーがありません');
        status.textContent = linkMode ? 'シートをフォルダツリーから選択してください' : '読み込むシートをフォルダツリーから選択してください';
      } catch (error) {
        if (loadSeq !== treeLoadSeq || !dialog.isConnected) return;
        console.error('シート一覧の読み込みに失敗しました:', error);
        status.textContent = `シート一覧を読み込めませんでした。再試行できます。${error?.message ? ` ${error.message}` : ''}`;
        retryAction = loadTree;
        retryButton.hidden = false;
      } finally {
        if (loadSeq === treeLoadSeq && dialog.isConnected) {
          globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(dialog);
          setBusy(false);
          updateSelection();
        }
      }
    };
    cancelButton.addEventListener('click', () => modalApi.close('cancel'));
    retryButton.addEventListener('click', () => {
      if (retryAction) retryAction();
      else if (selectedSheetPath) showSheet(selectedSheetPath);
      else loadTree();
    });
    const topicPathIn = (sheetPath, name, sourcePivot) => {
      try {
        if (typeof _entityPath === 'function') return String(_entityPath(sheetPath, name, sourcePivot) || '');
      } catch (_) {}
      const stored = sourcePivot?.entities?.[name]?._entry_path;
      return String(stored || (sheetPath ? `${sheetPath}/${name}.md` : ''));
    };
    unlinkButton?.addEventListener('click', () => {
      if (busy) return;
      this._setCharacterSheetLink?.(linkCharacterId, null, panelContainer);
      modalApi.close('submit');
    });
    importButton.addEventListener('click', () => {
      if (linkMode) {
        if (busy || !pickedValid()) return;
        const topicPath = topicPathIn(selectedSheetPath, pickedName, embed?.ctx?.pivotData || null);
        if (!topicPath) {
          status.textContent = 'トピックの場所を確認できませんでした。再試行できます。';
          return;
        }
        this._setCharacterSheetLink?.(linkCharacterId, { path: topicPath, name: pickedName, sheet: selectedSheetPath }, panelContainer);
        modalApi.close('submit');
        return;
      }
      const selectedNames = visibleNames();
      if (busy || selectedNames.length === 0) return;
      let beforeSnapshot = '';
      let beforeCharacters = null;
      let beforeDirty = this._dirty;
      let beforeLastPushedSnap = this._lastPushedSnap;
      let beforeDetailSelection = null;
      try {
        if (typeof this._syncAllFromDom === 'function') this._syncAllFromDom();
        beforeSnapshot = typeof this._takeSnapshot === 'function' ? this._takeSnapshot() : '';
        beforeCharacters = JSON.parse(JSON.stringify(this.doc.characters || []));
        beforeDirty = this._dirty;
        beforeLastPushedSnap = this._lastPushedSnap;
        beforeDetailSelection = this._detailCharacterSelection instanceof Set
          ? new Set(this._detailCharacterSelection)
          : null;
        const roleAdapter = this._roleManagementAdapter();
        // 読み込んだキャラへ元トピックへのリンクを記録する（キャラ表の「シート」列）。
        const sourcePivot = embed?.ctx?.pivotData || null;
        const topicPathFor = name => topicPathIn(selectedSheetPath, name, sourcePivot);
        selectedNames.forEach(name => {
          let character = roleAdapter.characters.find(item => item.name === name);
          if (!character) character = roleAdapter.addCharacter(name);
          const topicPath = topicPathFor(name);
          if (character && topicPath && !character.sheetLink?.path) {
            character.sheetLink = { path: topicPath, name, sheet: selectedSheetPath };
          }
        });
        this._detailCharacterSelection?.clear();
        roleAdapter.touch();
        this.renderDetailPanel(panelContainer);
        const afterSnapshot = typeof this._takeSnapshot === 'function' ? this._takeSnapshot() : '';
        if (beforeSnapshot && afterSnapshot !== beforeSnapshot && this._lastPushedSnap !== beforeSnapshot) {
          this._lastPushedSnap = beforeSnapshot;
          if (typeof historyPush === 'function') {
            const scope = typeof this._historyScope === 'function' ? this._historyScope() : '';
            historyPush('シートからキャラ読み込み', () => { this._applySnapshot(beforeSnapshot); }, null, scope);
          }
        }
        modalApi.close('submit');
      } catch (error) {
        if (beforeCharacters) this.doc.characters = beforeCharacters;
        this._dirty = beforeDirty;
        this._lastPushedSnap = beforeLastPushedSnap;
        if (beforeDetailSelection) this._detailCharacterSelection = beforeDetailSelection;
        this._calcCache = null;
        try {
          this._render();
          this.renderDetailPanel(panelContainer);
        } catch (renderError) {
          console.error('シートからのキャラ取り込み失敗後の表示復元に失敗しました:', renderError);
        }
        console.warn('シートからのキャラ取り込みに失敗しました:', error);
        status.textContent = `取り込めませんでした。表示中の絞り込み状態を保ったまま再試行できます。${error?.message ? ` ${error.message}` : ''}`;
      }
    });
    modalApi.open();
    updateSelection();
    await loadTree();
    // 連携済みなら、そのシートを開いて現在の連携先を選択状態で表示する。
    if (linkMode && existingLink?.sheet && dialog.isConnected && !selectedSheetPath) {
      await showSheet(String(existingLink.sheet));
    } else if (dialog.isConnected && !selectedSheetPath && lastSheetPath()) {
      // 連携先がまだ無い時は、前回このダイアログで開いたシートを最初から表示する。
      await showSheet(lastSheetPath(), { remembered: true });
    }
  },

  _showColorPicker(anchorEl, chara, prop, panelContainer) {
    const current = chara[prop] || '';
    // 透明背景のチェック柄
    const CHECKER = {
      backgroundImage: 'linear-gradient(45deg,#666 25%,transparent 25%,transparent 75%,#666 75%),linear-gradient(45deg,#666 25%,transparent 25%,transparent 75%,#666 75%)',
      backgroundSize: '6px 6px',
      backgroundPosition: '0 0,3px 3px',
    };
    if (typeof openColorPalette === 'function') {
      openColorPalette(anchorEl, current, (color) => {
        this._pushUndo('タイプ色変更');
        // 「透明」選択 = 色設定をクリア（他の設定にフォールバック）
        if (color === 'transparent') {
          delete chara[prop];
        } else {
          chara[prop] = color;
        }
        if (prop === 'bgColor') {
          if (chara[prop]) Object.assign(anchorEl.style, { background: chara[prop], backgroundSize: '', backgroundPosition: '' });
          else Object.assign(anchorEl.style, { background: '', ...CHECKER });
        }
        if (prop === 'textColor') {
          Object.assign(anchorEl.style, { color: chara[prop] || 'var(--fg)', textDecorationColor: chara[prop] || '' });
        }
        this._refreshRowStyles();
        this._markDirty();
        // 詳細パネルのプレビューも更新
        const item = anchorEl.closest('.sn2-detail-item');
        if (item?._applyPreview) item._applyPreview();
      });
    } else {
      // フォールバック: ネイティブカラーピッカー
      const input = document.createElement('input');
      input.type = 'color';
      input.value = current || '#4a90d9';
      input.className = 'sn2-hidden-color-input';
      document.body.appendChild(input);
      const cleanup = () => { if (input.parentNode) input.remove(); };
      input.addEventListener('input', () => {
        this._pushUndo('タイプ色変更');
        chara[prop] = input.value;
        if (prop === 'bgColor') Object.assign(anchorEl.style, { background: input.value });
        if (prop === 'textColor') Object.assign(anchorEl.style, { color: input.value });
        this._refreshRowStyles();
        this._markDirty();
      });
      input.addEventListener('change', cleanup);
      input.addEventListener('blur', () => setTimeout(cleanup, 100));
      input.click();
    }
  },

  // 列IDに対応するスタイルオブジェクトを取得/作成
  _getColStyle(chara, colId) {
    if (colId === '_text') { if (!chara.textStyle) chara.textStyle = {}; return chara.textStyle; }
    if (colId === '_gutter') { if (!chara.gutterStyle) chara.gutterStyle = {}; return chara.gutterStyle; }
    if (colId === '_gutter2') { if (!chara.gutter2Style) chara.gutter2Style = {}; return chara.gutter2Style; }
    if (colId === '_role') { if (!chara.roleStyle) chara.roleStyle = {}; return chara.roleStyle; }
    // カスタム列
    if (!chara.customStyles) chara.customStyles = {};
    if (!chara.customStyles[colId]) chara.customStyles[colId] = {};
    return chara.customStyles[colId];
  },

  _countConfigPrefixForColumn(colId) {
    if (colId === '_gutter') return 'primary';
    if (colId === '_gutter2') return 'secondary';
    return '';
  },

  _countConfigLabelForPrefix(prefix) {
    return prefix === 'primary' ? '大区切り' : '小区切り';
  },

  _countConfigDefaultLabel(prefix) {
    const def = this._getCountDef ? this._getCountDef() : {};
    return prefix === 'primary' ? (def.primaryLabel || 'p') : (def.secondaryLabel || 'コマ');
  },

  _countConfigFieldValues(prefix) {
    const cc = this.doc?.editor?.countConfig || {};
    const unit = cc[prefix + 'Label'] ?? this._countConfigDefaultLabel(prefix);
    const pad = Math.max(0, Math.min(5, Number(cc[prefix + 'Pad'] ?? cc.padDigits ?? 2) || 0));
    const pos = ['before', 'after', 'both'].includes(cc[prefix + 'Pos']) ? cc[prefix + 'Pos'] : (cc.labelPosition || 'before');
    const labelBeforeRaw = cc[prefix + 'LabelBefore'];
    const labelAfterRaw = cc[prefix + 'LabelAfter'];
    return {
      unit,
      pad,
      pos: ['before', 'after', 'both'].includes(pos) ? pos : 'before',
      labelBefore: labelBeforeRaw == null ? unit : labelBeforeRaw,
      labelAfter: labelAfterRaw == null ? unit : labelAfterRaw,
    };
  },

  _detailCellPreviewLabel(colId) {
    const prefix = this._countConfigPrefixForColumn(colId);
    if (prefix) {
      const values = this._countConfigFieldValues(prefix);
      return this._fmtCount(values.unit, 1, {
        pad: values.pad,
        pos: values.pos,
        labelBefore: values.labelBefore,
        labelAfter: values.labelAfter,
      });
    }
    if (colId === '_role') return null;
    if (colId === '_text') return 'テキスト列';
    return '';
  },

  _refreshDetailCountPreviews(panelContainer) {
    const root = panelContainer || document;
    root.querySelectorAll?.('.sn2-detail-item').forEach((item) => {
      if (item?._applyPreview) item._applyPreview();
    });
  },

  _applyCountConfigFormatSetting(key, value, panelContainer) {
    if (!key) return;
    if (!this.doc.editor) this.doc.editor = {};
    this._pushUndo('区切り表示設定変更');
    // undo 直列化は空の設定を整理する。反映可能か調べるまで現在値は変更しない。
    const cc = { ...(this.doc.editor.countConfig || {}) };
    if (key.endsWith('Pad')) {
      const parsed = Number(value);
      cc[key] = Math.max(0, Math.min(5, Number.isFinite(parsed) ? Math.round(parsed) : 0));
    } else if (key.endsWith('Pos')) {
      cc[key] = ['before', 'after', 'both'].includes(value) ? value : 'before';
      if (cc[key] === 'both') {
        const prefix = key.slice(0, -3);
        const unitVal = cc[prefix + 'Label'] ?? this._countConfigDefaultLabel(prefix);
        if (cc[prefix + 'LabelBefore'] == null) cc[prefix + 'LabelBefore'] = unitVal;
        if (cc[prefix + 'LabelAfter'] == null) cc[prefix + 'LabelAfter'] = unitVal;
      }
    } else {
      cc[key] = String(value == null ? '' : value).trim();
    }
    const next = { ...this.doc, editor: { ...this.doc.editor, countConfig: cc } };
    if (!this._restoreRoleStyleSnapshot?.(next)) {
      if (!this.doc.editor.countConfig) this.doc.editor.countConfig = {};
      Object.assign(this.doc.editor.countConfig, cc);
      this._calcCache = null;
      this._updateGuttersFrom(0);
      this._render();
    }
    this._markDirty();
    this._refreshDetailCountPreviews(panelContainer);
    this._refreshRoleManagementPreviews?.(panelContainer);
  },

  _buildCountConfigFormatControls(colId, panelContainer) {
    const prefix = this._countConfigPrefixForColumn(colId);
    if (!prefix || typeof gbFmt === 'undefined') return [];
    const label = this._countConfigLabelForPrefix(prefix);
    const values = this._countConfigFieldValues(prefix);
    const unitKey = prefix + 'Label';
    const padKey = prefix + 'Pad';
    const posKey = prefix + 'Pos';
    const beforeKey = prefix + 'LabelBefore';
    const afterKey = prefix + 'LabelAfter';
    const update = (key, value) => this._applyCountConfigFormatSetting(key, value, panelContainer);

    const unitInput = gbFmt.makeTextInput({
      value: values.unit,
      placeholder: this._countConfigDefaultLabel(prefix),
      title: label + 'の単位',
      width: 54,
      onChange: (v) => update(unitKey, v),
    });
    unitInput.dataset.e2eId = `scriptnote-format-${prefix}-label`;
    const padInput = gbFmt.makeNumInput({
      title: label + 'の桁',
      value: values.pad,
      min: 0,
      max: 5,
      width: 44,
      placeholder: '桁',
      allowEmpty: false,
      onChange: (v) => update(padKey, v),
    });
    padInput.dataset.e2eId = `scriptnote-format-${prefix}-pad`;
    const posSelect = gbFmt.makeSelect({
      value: values.pos,
      opts: [
        { v: 'before', l: '単位+数' },
        { v: 'after', l: '数+単位' },
        { v: 'both', l: '前+数+後' },
      ],
      onChange: (v) => {
        update(posKey, v);
        syncBothControls();
      },
    });
    posSelect.title = label + 'の表示位置';
    posSelect.dataset.e2eId = `scriptnote-format-${prefix}-position`;

    const beforeInput = gbFmt.makeTextInput({
      value: values.labelBefore,
      placeholder: '前',
      title: label + 'の前の単位',
      width: 36,
      onChange: (v) => update(beforeKey, v),
    });
    beforeInput.dataset.e2eId = `scriptnote-format-${prefix}-label-before`;
    const afterInput = gbFmt.makeTextInput({
      value: values.labelAfter,
      placeholder: '後',
      title: label + 'の後の単位',
      width: 36,
      onChange: (v) => update(afterKey, v),
    });
    afterInput.dataset.e2eId = `scriptnote-format-${prefix}-label-after`;
    const beforeGroup = gbFmt.makeGroup([gbFmt.makeLabel('前'), beforeInput]);
    const afterGroup = gbFmt.makeGroup([gbFmt.makeLabel('後'), afterInput]);
    const syncBothControls = () => {
      const hidden = posSelect.value !== 'both';
      beforeGroup.hidden = hidden;
      afterGroup.hidden = hidden;
      if (!hidden) {
        const latest = this._countConfigFieldValues(prefix);
        beforeInput.value = latest.labelBefore;
        afterInput.value = latest.labelAfter;
      }
    };
    syncBothControls();

    return [
      gbFmt.makeGroup([gbFmt.makeLabel(label, 'gb-fmt-label--group')]),
      gbFmt.makeGroup([gbFmt.makeLabel('単位'), unitInput]),
      gbFmt.makeGroup([gbFmt.makeLabel('桁'), padInput]),
      gbFmt.makeGroup([gbFmt.makeLabel('位置'), posSelect]),
      beforeGroup,
      afterGroup,
    ];
  },

  // セルスタイルポップアップ（列別スタイル編集）— openFormatPopup 経由
  _showCellStylePopup(anchorEl, chara, colId, panelContainer, options = {}) {
    if (typeof openFormatPopup !== 'function') return;
    // 開いただけで未設定の列を文書に追加しない。
    let style = this._getColStyle({ ...chara, customStyles: { ...chara.customStyles } }, colId);
    const isTextCol = colId === '_text';
    const isRoleCol = colId === '_role';
    const isTypeOverride = options.typeOverride === true;
    const inheritedStyle = options.inheritedStyle && typeof options.inheritedStyle === 'object'
      ? options.inheritedStyle
      : {};
    const scopedValue = (key, fallback = '') => {
      if (!isTypeOverride) return fallback;
      return Object.prototype.hasOwnProperty.call(style, key) ? style[key] : (inheritedStyle[key] ?? fallback);
    };
    const needsLegacySync = isTextCol;
    const fields = [
      'textColor', 'fontSize', 'fontFamily',
      'bold', 'italic', 'textStrokeColor', 'textStrokeWidth',
      'bgColor', 'leftAccent', 'underline', 'accentColor',
      ...(!isTypeOverride && isTextCol ? ['textBefore', 'textAfter'] : []),
    ];
    const refreshItem = () => { const item = anchorEl.closest('.sn2-detail-item'); if (item?._applyPreview) item._applyPreview(); };
    const ec = colId === '_character' ? {} : this._resolveCharaColors(chara, colId) || {};
    const pick = (primary, fallback) => (primary != null && primary !== '' ? primary : fallback);
    const values = {
      // bgColor: 背景色は計画書 §2-2「未設定時はチェック柄表示」方針に従い fallback なし
      bgColor: isTypeOverride ? scopedValue('bgColor') : (style.bgColor || ''),
      // textColor: T アイコンの色はタイプ色（ec）で表示するため fallback あり
      textColor: isTypeOverride ? scopedValue('textColor') : (style.textColor || ec.textColor || ''),
      fontWeight: isTypeOverride ? scopedValue('fontWeight') : (needsLegacySync ? pick(style.fontWeight, chara.fontWeight || '') : (style.fontWeight || '')),
      fontStyle: isTypeOverride ? scopedValue('fontStyle') : (needsLegacySync ? pick(style.fontStyle, chara.fontStyle || '') : (style.fontStyle || '')),
      fontSize: isTypeOverride ? scopedValue('fontSize') : (needsLegacySync ? pick(style.fontSize, chara.fontSize || '') : (style.fontSize || '')),
      fontFamily: isTypeOverride ? scopedValue('fontFamily') : (needsLegacySync ? pick(style.fontFamily, chara.fontFamily || '') : (style.fontFamily || '')),
      textStrokeColor: isTypeOverride ? scopedValue('textStrokeColor') : (needsLegacySync ? pick(style.textStrokeColor, chara.textStrokeColor || '') : (style.textStrokeColor || '')),
      textStrokeWidth: isTypeOverride ? scopedValue('textStrokeWidth') : (needsLegacySync ? pick(style.textStrokeWidth, chara.textStrokeWidth || '') : (style.textStrokeWidth || '')),
      leftAccent: isTypeOverride ? !!scopedValue('leftAccent', false) : !!style.leftAccent,
      underline: isTypeOverride ? !!scopedValue('underline', false) : !!style.underline,
      accentColor: isTypeOverride ? scopedValue('accentColor') : (style.accentColor || chara.accentColor || ''),
      textBefore: isTextCol ? (style.textBefore ?? chara.textBefore ?? '') : (style.textBefore ?? ''),
      textAfter: isTextCol ? (style.textAfter ?? chara.textAfter ?? '') : (style.textAfter ?? ''),
    };
    const UNDO_LABELS = {
      bgColor: 'タイプ色変更', textColor: 'タイプ色変更',
      fontWeight: 'タイプ書式変更', fontStyle: 'タイプ書式変更',
      fontSize: 'タイプサイズ変更', fontFamily: 'タイプフォント変更',
      textStrokeColor: 'タイプ装飾変更', textStrokeWidth: 'タイプ装飾変更',
      leftAccent: 'タイプ装飾変更', underline: 'タイプ装飾変更', accentColor: 'タイプ装飾変更',
      textBefore: 'タイプ設定変更', textAfter: 'タイプ設定変更',
    };
    const liveValues = { ...values };
    const STYLE_COPY_PROPS = [
      'bgColor', 'textColor', 'fontWeight', 'fontStyle', 'fontSize', 'fontFamily',
      'textStrokeColor', 'textStrokeWidth', 'leftAccent', 'underline', 'accentColor',
      ...(!isTypeOverride && isTextCol ? ['textBefore', 'textAfter'] : []),
    ];
    const handleChange = (prop, value) => {
        liveValues[prop] = value;
        this._pushUndo(prop === 'aiRuby' ? 'AIルビ切替' : UNDO_LABELS[prop] || 'タイプ書式変更');
        style = this._getColStyle(chara, colId);
        if (isTypeOverride) {
          if (prop === 'leftAccent' || prop === 'underline') style[prop] = !!value;
          else if (value === '' || value === null || value === undefined) style[prop] = null;
          else style[prop] = value;
          this._render();
          this._markDirty();
          this._refreshRoleManagementPreviews?.(panelContainer);
          return;
        }
        if (prop === 'bgColor' || prop === 'textColor') {
          if (value === '' || value == null) delete style[prop];
          else style[prop] = value;
        } else if (prop === 'fontWeight' || prop === 'fontStyle') {
          if (!value) {
            delete style[prop];
            if (needsLegacySync) delete chara[prop];
          } else {
            style[prop] = value;
          }
        } else if (prop === 'fontSize') {
          if (value == null) {
            style.fontSize = null;
            if (needsLegacySync) chara.fontSize = null;
          } else {
            style.fontSize = value;
          }
        } else if (prop === 'fontFamily') {
          if (!value) {
            delete style.fontFamily;
            if (needsLegacySync) delete chara.fontFamily;
          } else {
            style.fontFamily = value;
          }
        } else if (prop === 'textStrokeWidth') {
          if (value == null) {
            delete style.textStrokeWidth;
            if (needsLegacySync) delete chara.textStrokeWidth;
          } else {
            style.textStrokeWidth = value;
          }
        } else if (prop === 'textStrokeColor' || prop === 'accentColor') {
          if (value === '' || value == null) delete style[prop];
          else style[prop] = value;
        } else if (prop === 'leftAccent' || prop === 'underline') {
          if (value) style[prop] = true;
          else delete style[prop];
        } else {
          style[prop] = value;
        }
        if (chara?.typeId && Array.isArray(this.doc?.scenarioTypes)) {
          const linkedType = this.doc.scenarioTypes.find(t => t.id === chara.typeId);
          if (linkedType) {
            const typeStyle = this._getColStyle(linkedType, colId);
            if (value === '' || value == null) delete typeStyle[prop];
            else typeStyle[prop] = value;
          }
        }
        this._refreshRowStyles();
        this._markDirty();
        refreshItem();
        this._refreshRoleManagementPreviews?.(panelContainer);
    };
    // 書式貼り付け: コピーした書式を1回のUndo単位でまとめて適用し、表示更新のため開き直す
    const applyCopiedStyle = (clip, props) => {
      const entries = (props || []).filter((p) => Object.prototype.hasOwnProperty.call(clip, p));
      if (!entries.length) return;
      this._pushUndo('書式貼り付け');
      const prevSuppressed = this._pushUndoSuppressed;
      this._pushUndoSuppressed = true;
      try {
        entries.forEach((p) => {
          let v = clip[p];
          if (v === '' && (p === 'fontSize' || p === 'textStrokeWidth')) v = null;
          handleChange(p, v);
        });
      } finally {
        this._pushUndoSuppressed = prevSuppressed;
      }
      this._showCellStylePopup(anchorEl, chara, colId, panelContainer, options);
    };
    let aiRubyControl = null, aiRubyProvider = null;
    if (isTextCol && !isTypeOverride && this._canUseLocalAiRuby?.()) {
      aiRubyControl = document.createElement('label');
      aiRubyControl.className = 'gb-fmt-popup-group';
      aiRubyControl.title = '手入力・シートのルビを優先します。Codex CLIは送信前に確認します';
      aiRubyProvider = document.createElement('select');
      aiRubyProvider.className = 'gb-select gb-select-sm';
      aiRubyProvider.setAttribute('aria-label', 'AIルビの実行先');
      aiRubyProvider.title = 'このシナリオの全タイプに適用し、次に開くシナリオの初期値にします';
      aiRubyProvider.add(new Option('Codex CLI', 'codex'));
      aiRubyProvider.add(new Option('ローカルLLM', 'local_llm'));
      aiRubyProvider.value = this._aiRubyProvider();
      aiRubyProvider.addEventListener('change', () => this._changeAiRubyProvider(aiRubyProvider.value));
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.e2eId = 'scriptnote-type-text-ai-ruby';
      input.checked = style.aiRuby === true;
      input.addEventListener('change', () => {
        handleChange('aiRuby', input.checked);
        if (input.checked) this._queueAiRuby();
        else if (!this.doc.scenarioTypes.some(type => type.textStyle?.aiRuby)) this._stopAiRuby(true);
      });
      aiRubyControl.append(input, 'AIルビ');
    }
    const cellStylePopup = openFormatPopup(anchorEl, {
      deferFontCatalog: true,
      values,
      fields,
      verticalWriting: this.doc.editor?.viewMode === 'vertical',
      className: 'gb-fmt-popup--cell-style' + (isTypeOverride ? ' gb-fmt-popup--type-gutter-style' : ''),
      positionAnchor: this._detailMultiSelectionPositionAnchor(anchorEl, panelContainer),
      extraRow2: options.includeCountConfig === false ? [] : this._buildCountConfigFormatControls(colId, panelContainer),
      extraRow4: [
        aiRubyControl, aiRubyProvider,
        ...this._buildStyleCopyPasteControls(() => liveValues, applyCopiedStyle, STYLE_COPY_PROPS),
        this._styleDefaultButton('type', colId, () => Object.fromEntries(
          STYLE_COPY_PROPS.map(key => [key, liveValues[key]]))),
      ],
      onChange: handleChange,
      onReset: () => {
        this._pushUndo('書式リセット');
        ['bgColor','textColor','fontWeight','fontStyle','fontSize','fontFamily','textStrokeColor','textStrokeWidth','leftAccent','underline','accentColor','textBefore','textAfter','textAlign','textValign','textOverflow','aiRuby'].forEach((p) => delete style[p]);
        if (chara?.typeId && Array.isArray(this.doc?.scenarioTypes)) {
          const linkedType = this.doc.scenarioTypes.find(t => t.id === chara.typeId);
          if (linkedType) {
            const typeStyle = this._getColStyle(linkedType, colId);
            ['bgColor','textColor','fontWeight','fontStyle','fontSize','fontFamily','textStrokeColor','textStrokeWidth','leftAccent','underline','accentColor','textBefore','textAfter','textAlign','textValign','textOverflow','aiRuby'].forEach((p) => delete typeStyle[p]);
          }
        }
        if (needsLegacySync) {
          ['fontWeight', 'fontStyle', 'fontSize', 'fontFamily', 'textStrokeColor', 'textStrokeWidth'].forEach((p) => { delete chara[p]; });
        }
        this._refreshRowStyles();
        this._render();
        this._markDirty();
        refreshItem();
        this._refreshRoleManagementPreviews?.(panelContainer);
      },
    });
    this._sn2EnsureStableControlIds?.(cellStylePopup, `scriptnote-cell-style-${colId}`);
  },
