  // 書式コピー/貼り付けボタン（セル書式・列一括ポップアップ共通）
  // getValues(): 現在表示中の書式値を返す / applyValues(clip, props): コピー値を適用する
  _buildStyleCopyPasteControls(getValues, applyValues, props) {
    const mk = (label, title, e2eId) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gb-fmt-style-copy';
      b.textContent = label;
      b.title = title;
      b.dataset.e2eId = e2eId;
      return b;
    };
    const copyBtn = mk('コピー', '表示中の書式をコピー', 'scriptnote-style-copy');
    const pasteBtn = mk('貼り付け', 'コピーした書式を貼り付け', 'scriptnote-style-paste');
    const getClipboard = () => (typeof ScriptNoteEditor !== 'undefined' && ScriptNoteEditor._copiedCellStyle) || null;
    pasteBtn.disabled = !getClipboard();
    copyBtn.addEventListener('click', () => {
      const values = getValues() || {};
      const copied = {};
      (props || []).forEach((p) => { copied[p] = values[p] ?? ''; });
      ScriptNoteEditor._copiedCellStyle = copied;
      pasteBtn.disabled = false;
      if (typeof showStatus === 'function') showStatus('書式をコピーしました');
    });
    pasteBtn.addEventListener('click', () => {
      const clip = getClipboard();
      if (!clip) return;
      applyValues(clip, props || []);
    });
    return [copyBtn, pasteBtn];
  },

  // 列ヘッダー一括設定ポップアップ — openFormatPopup 経由
  _showColBulkPopup(anchorEl, colId, panelContainer) {
    if (typeof openFormatPopup !== 'function') return;
    if (!this.doc.editor) this.doc.editor = {};
    let applyAll = !!this.doc.editor.columnAllRules?.[colId];
    const rule0 = this.doc.editor.columnAllRules?.[colId] || {};
    const getTargets = () => {
      const types = Array.isArray(this.doc.scenarioTypes) ? this.doc.scenarioTypes : [];
      const selectedIds = this._detailTypeSelection || new Set();
      const selected = types.filter(type => selectedIds.has(type.id));
      // 未選択時も写しを返す。呼出し側が既定タイプを push するため、doc.scenarioTypes そのものを
      // 返すと名前の無い既定タイプがタイプ一覧へ紛れ込み、以後の保存が保存前検査で拒否される（S1）
      return selected.length ? selected : types.slice();
    };
    const applyChanges = (changes, opts = {}) => {
      this._pushUndo('タイプ一括変更');
      const targets = getTargets();
      if (applyAll && this.doc.editor?.defaultType) targets.push(this.doc.editor.defaultType);
      targets.forEach((type) => {
        if (!type) return;
        const s = this._getColStyle(type, colId);
        Object.entries(changes).forEach(([prop, val]) => {
          if (val === '' || val === null || val === undefined) delete s[prop];
          else s[prop] = val;
        });
      });
      if (applyAll) {
        // undo スナップショット直列化では空の columnAllRules が整理されるため、取得直前に作り直す
        if (!this.doc.editor.columnAllRules) this.doc.editor.columnAllRules = {};
        const rule = this.doc.editor.columnAllRules[colId] = this.doc.editor.columnAllRules[colId] || {};
        Object.entries(changes).forEach(([prop, val]) => {
          if (val === '' || val === null || val === undefined) delete rule[prop];
          else rule[prop] = val;
        });
      }
      if (opts.fullRender) this._render();
      else this._refreshRowStyles();
      this._markDirty();
      if (typeof this._renderLegacyDetailPanel === 'function' && panelContainer?.querySelector('.sn2-detail-table')) {
        this._renderLegacyDetailPanel(panelContainer);
      } else {
        this.renderDetailPanel(panelContainer);
      }
    };
    const FULL_RENDER_PROPS = new Set(['textBefore', 'textAfter']);
    const popupValues = {
      bgColor: rule0.bgColor || '',
      textColor: rule0.textColor || '',
      fontWeight: rule0.fontWeight || '',
      fontStyle: rule0.fontStyle || '',
      fontSize: rule0.fontSize || '',
      fontFamily: rule0.fontFamily || '',
      textStrokeColor: rule0.textStrokeColor || '',
      textStrokeWidth: rule0.textStrokeWidth || '',
      leftAccent: !!rule0.leftAccent,
      underline: !!rule0.underline,
      accentColor: rule0.accentColor || '',
      textBefore: rule0.textBefore || '',
      textAfter: rule0.textAfter || '',
    };
    const STYLE_COPY_PROPS = Object.keys(popupValues);
    const popupFields = [
      'textColor', 'fontSize', 'fontFamily', 'bold', 'italic',
      'textStrokeColor', 'textStrokeWidth', 'bgColor', 'leftAccent', 'underline', 'accentColor',
      ...(colId === '_text' ? ['textBefore', 'textAfter'] : []),
    ];
    // 貼り付けで applyChanges → renderDetailPanel が走るとヘッダー要素が作り直されるため、
    // 開き直し用に現在のヘッダーセルを取り直す
    const freshHeaderAnchor = () => {
      const managedHeader = panelContainer?.querySelector?.(
        `.sn2-role-manage-format-header[data-column-id="${MeldexEscape.cssIdent(colId)}"]`,
      );
      if (managedHeader) return managedHeader;
      const ids = ['_role', '_text', ...((this.doc.editor?.customColumns || []).map(c => c.id))];
      const i = ids.indexOf(colId);
      const ths = panelContainer?.querySelectorAll?.('.sn2-detail-th-col') || [];
      return (i >= 0 && ths[i]) ? ths[i] : anchorEl;
    };
    const bulkPopup = openFormatPopup(anchorEl, {
      deferFontCatalog: true,
      values: popupValues,
      fields: popupFields,
      verticalWriting: this.doc.editor?.viewMode === 'vertical',
      className: 'gb-fmt-popup--colbulk',
      positionAnchor: this._detailMultiSelectionPositionAnchor?.(anchorEl, panelContainer),
      extraRow2: this._buildCountConfigFormatControls(colId, panelContainer),
      // 「初期設定に登録」は上段ではなく、フッターのリセットの左へ置く（2026-12-18 利用者指示）。
      extraRow4: [...this._buildStyleCopyPasteControls(
        () => popupValues,
        (clip, props) => {
          const changes = {};
          props.forEach((p) => {
            if (!Object.prototype.hasOwnProperty.call(clip, p)) return;
            const v = clip[p];
            changes[p] = (v === false || v === null || v === undefined) ? '' : v;
          });
          if (!Object.keys(changes).length) return;
          applyChanges(changes, { fullRender: true });
          Object.assign(popupValues, changes);
          this._showColBulkPopup(freshHeaderAnchor(), colId, panelContainer);
        },
        STYLE_COPY_PROPS,
      ), this._styleDefaultButton('type', colId, () => popupValues)],
      bulk: {
        enabled: applyAll,
        label: '全行に適用（新規行にも反映）',
        onToggle: (v) => {
          this._pushUndo(v ? '全行適用ON' : '全行適用OFF');
          applyAll = v;
          // undo スナップショット直列化では空の columnAllRules が整理されるため、取得直前に作り直す
          if (!this.doc.editor.columnAllRules) this.doc.editor.columnAllRules = {};
          if (applyAll) {
            if (!this.doc.editor.columnAllRules[colId]) this.doc.editor.columnAllRules[colId] = {};
          } else {
            delete this.doc.editor.columnAllRules[colId];
          }
          this._markDirty();
        },
      },
      onChange: (prop, value) => {
        const change = {};
        change[prop] = value === null || value === undefined ? '' : value;
        popupValues[prop] = change[prop];
        applyChanges(change, FULL_RENDER_PROPS.has(prop) ? { fullRender: true } : {});
      },
      onReset: () => {
        this._pushUndo('一括書式リセット');
        const targets = getTargets();
        if (applyAll && this.doc.editor?.defaultType) targets.push(this.doc.editor.defaultType);
        targets.forEach((type) => {
          if (!type) return;
          const s = this._getColStyle(type, colId);
          ['bgColor','textColor','fontWeight','fontStyle','fontSize','fontFamily','textStrokeColor','textStrokeWidth','leftAccent','underline','accentColor','textBefore','textAfter','textAlign','textValign','textOverflow'].forEach((p) => delete s[p]);
        });
        if (applyAll && this.doc.editor.columnAllRules?.[colId]) {
          delete this.doc.editor.columnAllRules[colId];
        }
        this._refreshRowStyles();
        this._render();
        this._markDirty();
        this.renderDetailPanel(panelContainer);
      },
    });
    // 「全行に適用」の選択欄に安定IDを付ける（共通の書式ポップアップが付けていない場合だけ。S31）
    const bulkToggle = bulkPopup?.querySelector?.('.gb-fmt-popup-row--bordered > label.gb-fmt-popup-group > input[type="checkbox"]');
    if (bulkToggle && !bulkToggle.dataset.e2eId) {
      bulkToggle.dataset.e2eId = `scriptnote-colbulk-apply-all-${colId}`;
      if (!bulkToggle.getAttribute('aria-label')) bulkToggle.setAttribute('aria-label', '全行に適用（新規行にも反映）');
    }
    this._sn2EnsureStableControlIds(bulkPopup, `scriptnote-colbulk-${colId}`);
  },

  // オプションパネル・その中から開く設定や書式のポップアップ・ダイアログの操作部品に、安定ID
  // （data-e2e-id）と名前を付ける（S31）。既に id / data-e2e-id を持つ部品はそのまま。IDは部品の
  // data-* 属性（data-opt-check="isBreak" 等）から作るので、描き直しても同じ値になる。data-* の無い
  // 部品は、根の中で同じ種類の何番目かで作る。名前の無い入力欄は、直前の項目名か入力例を名前にする。
  _sn2EnsureStableControlIds(root, prefix) {
    if (!root?.querySelectorAll || !prefix) return;
    const SKIP_DATA = new Set(['e2eId', 'testid', 'e2eLabel', 'gbTooltip', 'scriptnoteBound', 'shortcutTabBound']);
    const slug = value => String(value ?? '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    const used = new Set([...root.querySelectorAll('[data-e2e-id]')].map(el => el.dataset.e2eId));
    const counters = new Map();
    const unique = (base) => {
      let id = base;
      let n = 2;
      while (used.has(id)) id = `${base}-${n++}`;
      used.add(id);
      return id;
    };
    const controls = root.querySelectorAll('button, input, select, textarea, a[href], [role="button"], [role="checkbox"], [role="switch"], .gb-field-help');
    controls.forEach((el) => {
      if (!el.id && !el.dataset.e2eId && !el.dataset.testid) {
        const dataKey = Object.keys(el.dataset || {}).find(key => !SKIP_DATA.has(key));
        let base = '';
        if (dataKey) {
          const kebab = dataKey.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          const value = slug(el.dataset[dataKey]);
          base = `${prefix}-${kebab}${value ? '-' + value : ''}`;
        } else {
          const kind = el.classList.contains('gb-field-help') ? 'help'
            : (el.tagName.toLowerCase() === 'input' ? `input-${String(el.type || 'text').toLowerCase()}` : el.tagName.toLowerCase());
          const n = (counters.get(kind) || 0) + 1;
          counters.set(kind, n);
          base = `${prefix}-${kind}-${n}`;
        }
        el.dataset.e2eId = unique(base);
      }
      const tag = el.tagName.toLowerCase();
      if ((tag === 'input' || tag === 'select' || tag === 'textarea') && !el.getAttribute('aria-label')
        && !el.getAttribute('title') && !el.getAttribute('placeholder') && !el.closest('label')
        && !(el.id && root.querySelector(`label[for="${MeldexEscape.cssIdent(el.id)}"]`))) {
        let prev = el.previousElementSibling;
        while (prev && !String(prev.textContent || '').trim()) prev = prev.previousElementSibling;
        const name = String(prev?.textContent || '').trim();
        if (name) el.setAttribute('aria-label', name.slice(0, 60));
      }
    });
  },

  _showRoleOptionsPopup(anchorEl, chara, panelContainer) {
    if (typeof closeAllFormatPopups === 'function') closeAllFormatPopups();
    const popup = document.createElement('div');
    popup.className = 'gb-fmt-popup gb-fmt-popup--role-opts';
    let closeHandler = null;
    let keyHandler = null;
    const closePopup = (restoreFocus = false) => {
      // Escapeでも、まだフォーカス中の値を既存の保存ハンドラーへ確定する。
      popup.querySelectorAll('input').forEach(input => input._gbFmtCommit?.());
      popup.remove();
      if (closeHandler) {
        document.removeEventListener('pointerdown', closeHandler, true);
        closeHandler = null;
      }
      if (keyHandler) {
        document.removeEventListener('keydown', keyHandler, true);
        keyHandler = null;
      }
      if (restoreFocus && typeof focusMeldexDropdownTrigger === 'function') focusMeldexDropdownTrigger(anchorEl);
    };
    const e = MeldexEscape.html;
    const roleAdapter = this._roleManagementAdapter?.();
    const isScenarioType = !!roleAdapter?.types?.includes(chara);
    const ts = chara.textStyle || {};
    const indentNum = parseFloat(chara.indent) || '';
    const textShiftColsValue = Number.isFinite(Number(chara.textShiftCols)) ? Math.max(1, Math.min(10, Number(chara.textShiftCols))) : '';
    const outlineWidthValue = Number.isFinite(Number(chara.outlineWidth)) ? Math.max(0.5, Math.min(10, Number(chara.outlineWidth))) : 1;
    // （なし）行: タイプ空欄行はページ採番の対象外のため、区切り/見開き/プロットは表示しない
    const isNoneType = !!chara.isDefault || !!chara.isRoleNone || chara.id === 'none';
    const breakOptsHtml = isNoneType ? '' : `
        <div class="sn2-role-opts-row sn2-role-opts-row--top">
          <label class="sn2-role-opts-check-lbl">
            <input type="checkbox" data-opt-check="isBreak"${chara.isBreak ? ' checked' : ''}> 区切り
          </label>
          <span class="sn2-role-opts-hint">ページを切り替える</span>
        </div>
        <div class="sn2-role-opts-row">
          <label class="sn2-role-opts-check-lbl">
            <input type="checkbox" data-opt-check="isSpread"${chara.isSpread ? ' checked' : ''}> 見開き
          </label>
          ${fieldHelp('「区切り」ON時のみ有効。連続時の偶数回目はページ送りせずコマ送り扱いになります')}
        </div>
        <div class="sn2-role-opts-row">
          <span class="sn2-role-opts-field-label">交互に使う区切り</span>
          <select class="sn2-role-opts-sel" data-opt-alternate-break data-e2e-id="scriptnote-type-alternate-break"${chara.isBreak && isScenarioType ? '' : ' disabled'}>
            <option value="">なし</option>
            ${(roleAdapter?.types || []).filter(type => type && type !== chara && type.isBreak).map(type => `<option value="${e(type.id)}"${chara.alternateBreakTypeId === type.id ? ' selected' : ''}>${e(type.name || '名称未設定')}</option>`).join('')}
          </select>
          ${fieldHelp('右改頁と左改頁のように交互に並べる区切りの相手。ページを追加・削除・移動すると、以降の区切りの左右を自動で振り直します')}
        </div>
        <div class="sn2-role-opts-row">
          <label class="sn2-role-opts-check-lbl">
            <input type="checkbox" data-opt-check="isSummary"${chara.isSummary ? ' checked' : ''}> プロット
          </label>
          ${fieldHelp('コマ番号を非表示にしリセット')}
        </div>`;
    popup.innerHTML = `
      <div class="sn2-role-opts-title">オプション設定</div>
      <div class="sn2-role-opts-body">${breakOptsHtml}
        <div class="sn2-role-opts-row${isNoneType ? ' sn2-role-opts-row--top' : ''}">
          <span class="sn2-role-opts-field-label">インデント</span>
          <input type="number" class="sn2-role-opts-input-num" data-opt="indent" value="${indentNum}" placeholder="0" min="0" max="20" step="0.5">
          <span class="sn2-role-opts-unit">em</span>
        </div>
        <div class="sn2-role-opts-row">
          <span class="sn2-role-opts-field-label">テキスト表示位置</span>
          <select class="sn2-role-opts-sel" data-opt-sel="textShiftDir">
            <option value=""${!chara.textShiftDir ? ' selected' : ''}>なし</option>
            <option value="before"${chara.textShiftDir === 'before' ? ' selected' : ''}>前にズラす</option>
            <option value="after"${chara.textShiftDir === 'after' ? ' selected' : ''}>後にズラす</option>
          </select>
          <input type="number" class="sn2-role-opts-input-num sn2-role-opts-input-num--sm" data-opt="textShiftCols" value="${e(textShiftColsValue)}" placeholder="1" min="1" max="10">
          <span class="sn2-role-opts-unit">列</span>
        </div>
        <div class="sn2-role-opts-divider sn2-role-opts-gutter-settings">
          <div class="sn2-role-opts-row">
            <span class="sn2-role-opts-field-label">大区切り</span>
            <button type="button" class="sn2-detail-add-btn" data-role-gutter-style="_gutter" data-e2e-id="scriptnote-role-option-gutter-style">個別設定…</button>
            <span class="sn2-role-opts-hint">${Object.keys(chara.gutterStyle || {}).length ? '個別設定あり' : '表示タブの設定を使用'}</span>
          </div>
          <div class="sn2-role-opts-row">
            <span class="sn2-role-opts-field-label">小区切り</span>
            <button type="button" class="sn2-detail-add-btn" data-role-gutter-style="_gutter2" data-e2e-id="scriptnote-role-option-gutter2-style">個別設定…</button>
            <span class="sn2-role-opts-hint">${Object.keys(chara.gutter2Style || {}).length ? '個別設定あり' : '表示タブの設定を使用'}</span>
          </div>
        </div>
        <div class="sn2-role-opts-divider">
          <div class="sn2-role-opts-row sn2-role-opts-row--wrap">
            <label class="sn2-role-opts-check-lbl">
              <input type="checkbox" data-opt-check="outline"${chara.outline ? ' checked' : ''}> 見出し枠線
            </label>
            <span class="sn2-role-opts-sep">色</span>
            <button type="button" class="gb-fmt-swatch gb-fmt-swatch-bg gb-fmt-swatch--sm" data-outline-color="outlineColor"></button>
            <span class="sn2-role-opts-unit">太さ</span>
            <input type="number" class="sn2-role-opts-input-num sn2-role-opts-input-num--sm" data-opt="outlineWidth" value="${e(outlineWidthValue)}" placeholder="1" min="0.5" max="10" step="0.5">
            <span class="sn2-role-opts-unit">px</span>
          </div>
        </div>
        <div class="sn2-role-opts-divider-flex">
          <button type="button" class="sn2-detail-add-btn sn2-role-opts-flex1" data-role-duplicate>複製</button>
          <button type="button" class="sn2-detail-add-btn sn2-role-opts-flex1 sn2-role-opts-del" data-role-delete>削除</button>
        </div>
      </div>`;
    this._sn2EnsureStableControlIds(popup, 'scriptnote-type-option');
    // outlineColor swatch 初期背景 (インライン指定)
    const outlineBtn = popup.querySelector('[data-outline-color]');
    if (outlineBtn) Object.assign(outlineBtn.style, { background: chara.outlineColor || 'var(--border)' });
    if (chara.isTypeDefault || chara.isDefault || chara.isRoleNone || chara.id === 'none') {
      popup.querySelector('[data-role-duplicate]')?.setAttribute('disabled', '');
      popup.querySelector('[data-role-delete]')?.setAttribute('disabled', '');
    }
    popup.querySelectorAll('[data-role-gutter-style]').forEach(btn => {
      btn.addEventListener('click', () => {
        const colId = btn.dataset.roleGutterStyle;
        const inheritedStyle = this.doc.editor?.columnStyles?.[colId] || {};
        closePopup();
        this._showCellStylePopup(anchorEl, chara, colId, panelContainer, {
          includeCountConfig: false,
          inheritedStyle,
          typeOverride: true,
        });
      });
    });
    // 複製ボタン
    popup.querySelector('[data-role-duplicate]')?.addEventListener('click', () => {
      if (chara.isDefault || chara.isTypeDefault || chara.isRoleNone || chara.id === 'none') {
        if (typeof showStatus === 'function') showStatus('この初期設定は複製できません', true);
        return;
      }
      this._pushUndo('タイプ複製');
      if (isScenarioType) {
        const duplicate = roleAdapter.clone('type', chara);
        this._detailTypeSelection?.clear();
        this._detailTypeSelection?.add(duplicate.id);
        roleAdapter.touch();
        closePopup();
        this.renderDetailPanel(panelContainer);
        return;
      }
      const dup = this._cloneChara(chara);
      dup.name = this._uniqueRoleName((chara.name || 'タイプ') + '（コピー）', chara);
      const idx = this.doc.characters.indexOf(chara);
      if (idx >= 0) this.doc.characters.splice(idx + 1, 0, dup);
      else this.doc.characters.push(dup);
      this._markDirty();
      closePopup();
      this.renderDetailPanel(panelContainer);
    });
    // 削除ボタン
    popup.querySelector('[data-role-delete]')?.addEventListener('click', () => {
      if (chara.isDefault || chara.isTypeDefault || chara.isRoleNone || chara.id === 'none') {
        if (typeof showStatus === 'function') showStatus('この初期設定は削除できません', true);
        return;
      }
      const name = chara.name || '（名称未設定）';
      if (isScenarioType) {
        this._deleteManagedRoles('type', [chara], roleAdapter, panelContainer, closePopup);
        return;
      }
      showConfirmDialog(`タイプ「${name}」を削除しますか？`, () => {
        this._pushUndo('タイプ削除');
        this._clearRolesInRows([name]);
        const idx = this.doc.characters.indexOf(chara);
        if (idx >= 0) this.doc.characters.splice(idx, 1);
        this._detailSelection?.clear();
        this._calcCache = null;
        this._render();
        this._markDirty();
        closePopup();
        this.renderDetailPanel(panelContainer);
      });
    });
    popup.querySelectorAll('[data-opt]').forEach(inp => {
      inp.addEventListener('change', () => {
        this._pushUndo('オプション設定変更');
        const key = inp.dataset.opt;
        const val = inp.type === 'number' ? (inp.value ? Number(inp.value) : null) : inp.value;
        if (key === 'indent') {
          // インデントは em 単位の文字列で保存（空ならクリア）
          if (val) chara.indent = String(val) + 'em';
          else delete chara.indent;
          this._calcCache = null;
          if (!this._refreshRoleIndentLayout?.()) this._render();
          this._markDirty();
          this._refreshRoleManagementPreviews?.(panelContainer);
          return;
        }
        chara[key] = val;
        // 枠線関連プロパティはDOM再構築が必要
        if (key === 'outlineWidth') {
          this._render(); this._markDirty();
          this._refreshRoleManagementPreviews?.(panelContainer);
          return;
        }
        this._refreshRowStyles(); this._markDirty();
        this._refreshRoleManagementPreviews?.(panelContainer);
        const item = anchorEl.closest('.sn2-detail-item');
        if (item?._applyPreview) item._applyPreview();
      });
    });
    // セレクト(配置・折り返し・位置ズラし方向)
    popup.querySelectorAll('[data-opt-sel]').forEach(sel => {
      sel.addEventListener('change', () => {
        this._pushUndo('オプション設定変更');
        chara[sel.dataset.optSel] = sel.value;
        this._render(); this._markDirty();
        this._refreshRoleManagementPreviews?.(panelContainer);
      });
    });
    // 交互に使う区切り: 相手のタイプにも同じ組を設定し、以前の相手との組は外す。
    popup.querySelector('[data-opt-alternate-break]')?.addEventListener('change', event => {
      const types = roleAdapter?.types || [];
      const nextId = event.target.value || '';
      this._pushUndo('交互に使う区切りの変更');
      types.forEach(type => {
        if (type === chara) return;
        if (type.alternateBreakTypeId === chara.id || (nextId && type.id !== nextId && type.alternateBreakTypeId === nextId)) delete type.alternateBreakTypeId;
      });
      const previousPartner = types.find(type => type.id === chara.alternateBreakTypeId);
      if (previousPartner && previousPartner.alternateBreakTypeId === chara.id) delete previousPartner.alternateBreakTypeId;
      if (nextId) {
        chara.alternateBreakTypeId = nextId;
        const partner = types.find(type => type.id === nextId);
        if (partner) partner.alternateBreakTypeId = chara.id;
      } else {
        delete chara.alternateBreakTypeId;
      }
      this._markDirty({ skipUndo: true });
    });
    // チェックボックス（区切り、プロット、枠線表示）
    popup.querySelectorAll('[data-opt-check]').forEach(cb => {
      cb.addEventListener('change', () => {
        this._pushUndo('オプション設定変更');
        const key = cb.dataset.optCheck;
        chara[key] = cb.checked;
        if (key === 'isBreak' && cb.checked) {
          chara.isSummary = false;
          const summaryCb = popup.querySelector('[data-opt-check="isSummary"]');
          if (summaryCb) summaryCb.checked = false;
        } else if (key === 'isBreak' && !cb.checked) {
          chara.isSpread = false;
          const spreadCb = popup.querySelector('[data-opt-check="isSpread"]');
          if (spreadCb) spreadCb.checked = false;
        } else if (key === 'isSummary' && cb.checked) {
          chara.isBreak = false;
          chara.isSpread = false;
          const breakCb = popup.querySelector('[data-opt-check="isBreak"]');
          const spreadCb = popup.querySelector('[data-opt-check="isSpread"]');
          if (breakCb) breakCb.checked = false;
          if (spreadCb) spreadCb.checked = false;
        } else if (key === 'isSpread' && cb.checked && !chara.isBreak) {
          chara.isSpread = false;
          cb.checked = false;
          if (typeof showStatus === 'function') showStatus('見開きは区切りタイプでのみ使えます', true);
        }
        // 区切り/プロットはページ採番に影響するのでキャッシュクリア
        if (key === 'isBreak' || key === 'isSummary') this._calcCache = null;
        this._render(); this._markDirty();
        this._refreshRoleManagementPreviews?.(panelContainer);
      });
    });
    // 枠線カラーピッカー
    popup.querySelectorAll('[data-outline-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (typeof openColorPalette === 'function') {
          openColorPalette(btn, chara.outlineColor || '#888', (color) => {
            this._pushUndo('枠線色変更');
            if (color === 'transparent') { delete chara.outlineColor; } else { chara.outlineColor = color; }
            Object.assign(btn.style, { background: chara.outlineColor || 'var(--border)' });
            this._render(); this._markDirty();
            this._refreshRoleManagementPreviews?.(panelContainer);
          });
        }
      });
    });
    popup.querySelectorAll('input:not([type="checkbox"])').forEach(input => {
      input._gbFmtCommittedValue = input.value;
      input.addEventListener('change', () => { input._gbFmtCommittedValue = input.value; }, true);
      input._gbFmtCommit = () => {
        if (input.value === input._gbFmtCommittedValue) return;
        input._gbFmtCommittedValue = input.value;
        input.dispatchEvent(new Event('change', { bubbles:true }));
      };
    });
    document.body.appendChild(popup);
    if (typeof attachMeldexDropdownCloseButton === 'function') {
      attachMeldexDropdownCloseButton(popup, {
        trigger: anchorEl,
        close: () => closePopup(true),
      });
    }
    if (window.gbFmt?.decoratePopup) {
      popup.querySelector('.sn2-role-opts-title')?.remove();
      window.gbFmt.decoratePopup(popup, { title:'タイプの設定', close:() => closePopup(true) });
    }
    popup._gbFmtCleanup = () => closePopup();
    if (typeof positionPopup === 'function') positionPopup(popup, anchorEl.getBoundingClientRect());
    else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);
    keyHandler = (ev) => {
      if (ev.key !== 'Escape') return;
      if (document.querySelector('.gb-palette-popup,.gb-palette')) return;
      ev.preventDefault();
      ev.stopPropagation();
      closePopup(true);
    };
    document.addEventListener('keydown', keyHandler, true);
    setTimeout(() => {
      closeHandler = (ev) => {
        if (!popup.contains(ev.target) && ev.target !== anchorEl && !ev.target.closest?.('.gb-fmt-popup') && !ev.target.closest?.('.gb-palette-popup')) {
          closePopup();
        }
      };
      if (popup.isConnected) document.addEventListener('pointerdown', closeHandler, true);
    }, 0);
  },

  // チャラのディープコピー（候補値共有を防ぐ）
  _cloneChara(src) {
    if (!src) return {};
    const out = { ...src };
    if (src.textStyle) out.textStyle = { ...src.textStyle };
    if (src.gutterStyle) out.gutterStyle = { ...src.gutterStyle };
    if (src.gutter2Style) out.gutter2Style = { ...src.gutter2Style };
    if (src.roleStyle) out.roleStyle = { ...src.roleStyle };
    if (src.customStyles) {
      out.customStyles = {};
      Object.entries(src.customStyles).forEach(([k, v]) => { out.customStyles[k] = { ...(v || {}) }; });
    }
    return out;
  },

  _uniqueRoleName(baseName, excludeChara = null) {
    const base = String(baseName || '').trim() || '新しいタイプ';
    const used = new Set((this.doc?.characters || [])
      .filter(c => c && c !== excludeChara && !c.isDefault)
      .map(c => String(c.name || '').trim())
      .filter(Boolean));
    if (!used.has(base)) return base;
    let index = 2;
    let candidate = `${base}（${index}）`;
    while (used.has(candidate)) {
      index++;
      candidate = `${base}（${index}）`;
    }
    return candidate;
  },

  // 列の「全行に適用」ルール (doc.editor.columnAllRules) をchara に適用する
  _applyColumnAllRules(chara) {
    if (!chara) return;
    const rules = this.doc.editor?.columnAllRules || {};
    Object.entries(rules).forEach(([colId, rule]) => {
      if (!rule || typeof rule !== 'object') return;
      const style = this._getColStyle(chara, colId);
      Object.entries(rule).forEach(([prop, val]) => {
        if (val === '' || val === null || val === undefined) delete style[prop];
        else style[prop] = val;
      });
    });
  },

  _refreshRowStyles() {
    if (!this.host) return;
    this._roleStylePaintRevision = (this._roleStylePaintRevision || 0) + 1;
    this.host.querySelectorAll('.sn2-row').forEach(rowEl => {
      const rowId = rowEl.dataset.rowId;
      const row = this.doc.rows.find(r => r.id === rowId);
      if (row) this._applyRowStyle(rowEl, row.role);
    });
  },

  _renameRoleInRows(oldName, newName) {
    if (!oldName || oldName === newName) return;
    this.doc.rows.forEach(r => {
      if (r.type === oldName || r.role === oldName) {
        r.type = newName;
        r.role = newName;
      }
    });
    this.host?.querySelectorAll('.sn2-row').forEach(rowEl => {
      const rowId = rowEl.dataset.rowId;
      const row = this.doc.rows.find(r => r.id === rowId);
      if (row) {
        const btn = rowEl.querySelector('.sn2-role-btn');
        if (btn) btn.textContent = row.role || '';
        this._applyRowStyle(rowEl, row.role);
      }
    });
  },

  _clearRolesInRows(roleNames) {
    const targets = new Set((Array.isArray(roleNames) ? roleNames : [roleNames]).filter(Boolean));
    if (!targets.size) return;
    this.doc.rows.forEach(row => {
      if (!targets.has(row.type || row.role)) return;
      if (globalThis.GBScriptNoteRoleModel?.assignRowType) {
        globalThis.GBScriptNoteRoleModel.assignRowType(this.doc, row, '');
      } else {
        row.type = '';
        row.role = '';
      }
    });
    this._calcCache = null;
    this.host?.querySelectorAll('.sn2-row').forEach(rowEl => {
      const rowId = rowEl.dataset.rowId;
      const row = this.doc.rows.find(r => r.id === rowId);
      if (!row) return;
      const btn = rowEl.querySelector('.sn2-role-btn');
      if (btn) btn.textContent = row.role || '';
      this._applyRowStyle(rowEl, row.role);
    });
  },

  _setupDetailDragDrop(listEl, panelContainer) {
    let dragIdx = -1;
    const clearDragState = () => {
      dragIdx = -1;
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => {
        el.classList.remove('sn2-dragging', 'sn2-drop-above', 'sn2-drop-below');
      });
    };
    listEl.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.sn2-detail-item');
      if (!item) return;
      // デフォルト行はドラッグ不可
      if (item.classList.contains('sn2-detail-default')) { e.preventDefault(); return; }
      dragIdx = Number(item.dataset.idx);
      item.classList.add('sn2-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    listEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // 全アイテムのハイライトをクリアしてから、現在のアイテムだけハイライト
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => {
        el.classList.remove('sn2-drop-above', 'sn2-drop-below');
      });
      const item = e.target.closest('.sn2-detail-item');
      if (item) {
        const rect = item.getBoundingClientRect();
        const isTop = e.clientY < rect.top + rect.height / 2;
        item.classList.toggle('sn2-drop-above', isTop);
        item.classList.toggle('sn2-drop-below', !isTop);
      }
    });
    listEl.addEventListener('dragend', () => {
      clearDragState();
    });
    listEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const item = e.target.closest('.sn2-detail-item');
      if (!item || dragIdx < 0) { clearDragState(); return; }
      // デフォルト行はドラッグ元・ドロップ先のいずれでも対象外（末尾固定）
      if (this.doc.characters[dragIdx]?.isDefault) { clearDragState(); return; }
      let dropIdx = Number(item.dataset.idx);
      const rect = item.getBoundingClientRect();
      if (e.clientY >= rect.top + rect.height / 2) dropIdx++;
      if (dropIdx === dragIdx || dropIdx === dragIdx + 1) { clearDragState(); return; }
      // デフォルト行の位置 (= 末尾) より後ろには挿入させない
      const defIdx = this.doc.characters.findIndex(c => c.isDefault);
      if (defIdx >= 0 && dropIdx > defIdx) dropIdx = defIdx;
      this._pushUndo('タイプ並び替え');
      const [moved] = this.doc.characters.splice(dragIdx, 1);
      const insertAt = dropIdx > dragIdx ? dropIdx - 1 : dropIdx;
      this.doc.characters.splice(insertAt, 0, moved);
      this._ensureDefaultChara();
      this._detailSelection.clear();
      this._markDirty();
      dragIdx = -1;
      this.renderDetailPanel(panelContainer);
    });
  },

  _showUnifiedGutterStylePopup(anchorEl, colId, panelContainer) {
    if (typeof openFormatPopup !== 'function') return;
    if (!this.doc.editor) this.doc.editor = {};
    if (!this.doc.editor.columnStyles) this.doc.editor.columnStyles = {};
    const style = this.doc.editor.columnStyles[colId] = { ...(this.doc.editor.columnStyles[colId] || {}) };
    const resetStyle = colId === '_gutter2' ? { bgColor: SCRIPTNOTE_DEFAULT_TYPE_BG } : {};
    const fields = [
      'textColor', 'fontSize', 'fontFamily', 'bold', 'italic',
      'textStrokeColor', 'textStrokeWidth', 'bgColor', 'leftAccent', 'underline', 'accentColor',
    ];
    const values = {
      bgColor: style.bgColor || '', textColor: style.textColor || '',
      fontWeight: style.fontWeight || '', fontStyle: style.fontStyle || '',
      fontSize: style.fontSize || '', fontFamily: style.fontFamily || '',
      textStrokeColor: style.textStrokeColor || '', textStrokeWidth: style.textStrokeWidth || '',
      leftAccent: !!style.leftAccent, underline: !!style.underline, accentColor: style.accentColor || '',
    };
    const refresh = () => {
      anchorEl.style.background = style.bgColor || 'var(--bg3)';
      this._render();
      this._markDirty();
    };
    openFormatPopup(anchorEl, {
      values,
      fields,
      className: 'gb-fmt-popup--unified-gutter',
      extraRow2: this._buildCountConfigFormatControls(colId, panelContainer),
      onChange: (prop, value) => {
        this._pushUndo('区切り一元設定変更');
        if (value === '' || value === null || value === undefined || value === false) delete style[prop];
        else style[prop] = value;
        refresh();
      },
      onReset: () => {
        this._pushUndo('区切り一元設定リセット');
        Object.keys(style).forEach(key => delete style[key]);
        Object.assign(style, resetStyle);
        refresh();
      },
    });
  },

  renderThemePanel(container) {
    if (!container || !this.doc) return;
    container.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'sn2-detail';
    const e = MeldexEscape.html;

    // scroll 要素への setProperty ヘルパー（margin 用）
    const setScrollVar = (name, val) => {
      const scrollEl = this.host?.querySelector('.sn2-scroll');
      if (!scrollEl) return;
      if (val) scrollEl.style.setProperty(name, val);
      else scrollEl.style.removeProperty(name);
    };

    // ヘッダー。長い移行説明は共通ルールに従い常設せず、各項目のtitleへ集約する。
    const header = document.createElement('div');
    header.className = 'sn2-detail-header';
    header.innerHTML = '<span class="sn2-detail-theme-header-strong">表示設定</span>';
    header.title = '枠線、余白、見開き区切り、区切り列など、シナリオ表示の挙動を設定します';
    wrap.appendChild(header);

    // 設定セクション
    const borderMode = this.doc.editor?.borderMode || 'all';
    const borderColor = this.doc.editor?.borderColor || '';
    const borderWidth = this.doc.editor?.borderWidth || '';
    const parsedBorderWidth = parseFloat(borderWidth);
    const borderWidthValue = Number.isFinite(parsedBorderWidth) ? String(parsedBorderWidth) : '';
    const editorMargin = this.doc.editor?.margin || '';
    const editorWrapGap = String(this.doc.editor?.wrapGap ?? '');
    const mergeDisp = !!this.doc.editor?.mergeDisplay;
    const pageBreakSpacing = this.doc.editor?.pageBreakSpacing !== false;
    const rawWheelSpeed = parseFloat(localStorage.getItem('meldex-wheel-speed'));
    const wheelSpeed = Number.isFinite(rawWheelSpeed) && rawWheelSpeed > 0
      ? Math.max(0.5, Math.min(5, rawWheelSpeed))
      : 2.5;
    const selOpt = (val, cur) => val === cur ? ' selected' : '';
    const clampNumberText = (value, fallback, min, max) => {
      const num = Number(value);
      const next = Number.isFinite(num) ? num : fallback;
      return String(Math.max(min, Math.min(max, next)));
    };
    const settings = document.createElement('div');
    settings.className = 'sn2-detail-settings';
    const spreadBorderStartValue = clampNumberText(this.doc.editor?.spreadBorder?.start, 1, 1, 999);
    const spreadBorderEveryValue = clampNumberText(this.doc.editor?.spreadBorder?.every, 2, 1, 99);
    const pageBreakGapValue = clampNumberText(this.doc.editor?.pageBreakGap, 24, 0, 200);
    const spreadBorderGapValue = clampNumberText(this.doc.editor?.spreadBorder?.gap, 0, 0, 200);
    const countDef = this._getCountDef?.() || { primaryLabel: 'p', secondaryLabel: 'コマ' };
    const primaryColumnLabel = `ページ列（${String(countDef.primaryLabel || 'p')}）`;
    const secondaryColumnLabel = `コマ列（${String(countDef.secondaryLabel || 'コマ')}）`;
    settings.innerHTML = `
      <div class="sn2-detail-settings-row">
        <label class="sn2-detail-settings-label">枠線</label>
        <select class="sn2-detail-settings-select" data-setting="borderMode" data-e2e-id="scriptnote-theme-border-mode">
          <option value="all"${selOpt('all', borderMode)}>すべて</option>
          <option value="horizontal"${selOpt('horizontal', borderMode)}>横線のみ</option>
          <option value="vertical"${selOpt('vertical', borderMode)}>縦線のみ</option>
          <option value="none"${selOpt('none', borderMode)}>非表示</option>
        </select>
        <label class="sn2-detail-settings-label">色</label>
        <button type="button" class="gb-fmt-swatch gb-fmt-swatch-bg gb-fmt-swatch--xs" data-setting-color="borderColor" data-e2e-id="scriptnote-theme-border-color" title="枠線の色" aria-label="枠線の色"></button>
        <label class="sn2-detail-settings-label">太さ</label>
        <input type="number" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="borderWidth" data-e2e-id="scriptnote-theme-border-width" value="${e(borderWidthValue)}" placeholder="1" min="0" max="10" step="0.5">
        <span class="sn2-detail-settings-label sn2-detail-settings-label--ml0">px</span>
        <label class="sn2-detail-settings-label">余白</label>
        <input type="text" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="margin" data-e2e-id="scriptnote-theme-margin" value="${e(editorMargin)}" placeholder="16px" title="余白（段間隔が未指定の時は折り返しの段間隔にもなる）">
        <label class="sn2-detail-settings-label">段間隔</label>
        <input type="text" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="wrapGap" data-e2e-id="scriptnote-theme-wrap-gap" value="${e(editorWrapGap)}" placeholder="余白と同じ" title="折り返しで生じる段と段の間隔（未指定なら余白と同じ）">
      </div>
      <div class="sn2-detail-settings-row">
        <label class="sn2-detail-settings-label sn2-detail-settings-label--mr2">
          <input type="checkbox" data-setting="mergeDisplay" data-e2e-id="scriptnote-theme-merge-display"${mergeDisp ? ' checked' : ''}> まとめ表示
        </label>
        <label class="sn2-detail-settings-label sn2-detail-settings-label--mr2">
          <input type="checkbox" data-setting="pageBreakSpacing" data-e2e-id="scriptnote-theme-page-break-spacing" title="区切り行の前に1行分の余白を表示" aria-label="ページ間を空ける" ${pageBreakSpacing ? ' checked' : ''}> ページ間を空ける
        </label>
        <label class="sn2-detail-settings-label">間隔</label>
        <input type="number" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="pageBreakGap" data-e2e-id="scriptnote-theme-page-break-gap" value="${e(pageBreakGapValue)}" min="0" max="200" step="1"${pageBreakSpacing ? '' : ' disabled'} title="ページ区切りの直前に空ける幅">
        <span class="sn2-detail-settings-label sn2-detail-settings-label--ml0">px</span>
      </div>
      <div class="sn2-detail-settings-row sn2-detail-settings-row--nowrap">
        <label class="sn2-detail-settings-label">ホイール速度</label>
        <input type="range" class="gb-range sn2-detail-theme-range" min="0.5" max="5" step="0.1" value="${e(wheelSpeed.toFixed(1))}" data-sn2-wheel-speed data-e2e-id="scriptnote-theme-wheel-speed" title="ホイール速度" aria-label="ホイール速度">
        <span class="sn2-detail-settings-label sn2-detail-settings-label--ml0 sn2-detail-theme-range-value" data-sn2-wheel-speed-value>${e(wheelSpeed.toFixed(1))}倍</span>
      </div>
      <div class="sn2-detail-settings-row">
        <label class="sn2-detail-settings-label sn2-detail-settings-label--mr2">
          <input type="checkbox" data-setting="spreadBorderEnabled" data-e2e-id="scriptnote-theme-spread-border-enabled"${this.doc.editor?.spreadBorder?.enabled ? ' checked' : ''}> 見開き区切り
        </label>
        <label class="sn2-detail-settings-label">開始</label>
        <input type="number" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="spreadBorderStart" data-e2e-id="scriptnote-theme-spread-border-start" value="${e(spreadBorderStartValue)}" min="1" max="999" title="区切り線を引く最初のページ番号">
        <label class="sn2-detail-settings-label">間隔</label>
        <input type="number" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="spreadBorderEvery" data-e2e-id="scriptnote-theme-spread-border-every" value="${e(spreadBorderEveryValue)}" min="1" max="99" title="何ページごとに区切り線を引くか">
        <span class="sn2-detail-settings-label">p</span>
        <label class="sn2-detail-settings-label">前余白</label>
        <input type="number" class="sn2-detail-settings-input sn2-detail-settings-input--w64" data-setting="spreadBorderGap" data-e2e-id="scriptnote-theme-spread-border-gap" value="${e(spreadBorderGapValue)}" min="0" max="200" step="1"${this.doc.editor?.spreadBorder?.enabled ? '' : ' disabled'} title="見開き区切り線の直前に空ける幅">
        <span class="sn2-detail-settings-label sn2-detail-settings-label--ml0">px</span>
      </div>
      <div class="sn2-detail-settings-row">
        <label class="sn2-detail-settings-label">列間枠線</label>
        <div id="sn2-col-border-ui" class="sn2-detail-colborder-ui"></div>
      </div>
      <div class="sn2-detail-settings-row">
        <label class="sn2-detail-settings-label">${e(primaryColumnLabel)}</label>
        <button type="button" class="sn2-detail-add-btn" data-gutter-style="_gutter" data-e2e-id="scriptnote-theme-primary-style" title="ページ列のフォント、文字色、背景色、装飾を設定">書式設定…</button>
        <label class="sn2-detail-settings-label">${e(secondaryColumnLabel)}</label>
        <button type="button" class="sn2-detail-add-btn" data-gutter-style="_gutter2" data-e2e-id="scriptnote-theme-secondary-style" title="コマ列のフォント、文字色、背景色、装飾を設定">書式設定…</button>
      </div>`;
    // 行全体をスクロールさせず、ラベルと操作部を一つの組として折り返す。
    settings.querySelectorAll('.sn2-detail-settings-row:not(.sn2-detail-settings-row--nowrap)').forEach(row => {
      let pair = null;
      for (const child of Array.from(row.children)) {
        if (child.matches('label:not(.sn2-detail-settings-label--ml0)')) {
          pair = document.createElement('span');
          pair.className = 'sn2-detail-settings-pair';
          row.insertBefore(pair, child);
        }
        if (pair) pair.appendChild(child);
      }
      row.classList.add('sn2-detail-settings-row--pairs');
    });
    settings.querySelectorAll('[data-gutter-style]').forEach(button => {
      const colId = button.dataset.gutterStyle;
      const style = this.doc.editor?.columnStyles?.[colId] || {};
      button.style.background = style.bgColor || 'var(--bg3)';
      button.addEventListener('click', () => this._showUnifiedGutterStylePopup(button, colId, container));
    });
    // 枠線色スウォッチの初期背景色
    const borderSwBtn = settings.querySelector('[data-setting-color="borderColor"]');
    if (borderSwBtn) borderSwBtn.style.background = borderColor || 'var(--border)';
    const wheelSpeedInput = settings.querySelector('[data-sn2-wheel-speed]');
    const wheelSpeedValue = settings.querySelector('[data-sn2-wheel-speed-value]');
    if (wheelSpeedInput && wheelSpeedValue) {
      const updateWheelSpeed = (save) => {
        const raw = parseFloat(wheelSpeedInput.value);
        const next = Number.isFinite(raw) ? Math.max(0.5, Math.min(5, raw)) : 2.5;
        wheelSpeedInput.value = next.toFixed(1);
        wheelSpeedValue.textContent = next.toFixed(1) + '倍';
        if (save) localStorage.setItem('meldex-wheel-speed', String(next));
        globalThis.GBUI?.refreshRangeFill?.(wheelSpeedInput);
      };
      wheelSpeedInput.addEventListener('input', () => updateWheelSpeed(true));
      updateWheelSpeed(false);
    }
    // editor 要素への setProperty 用ヘルパー (settings セクション内で使用)
    const setEditorVar = (name, val) => {
      const editorEl = this.host?.querySelector('.sn2-editor');
      if (!editorEl) return;
      if (val) editorEl.style.setProperty(name, val);
      else editorEl.style.removeProperty(name);
    };

    // カラースウォッチのクリックハンドラ (borderColor のみ)
    settings.querySelectorAll('[data-setting-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        const prop = btn.dataset.settingColor;
        const current = this.doc.editor?.[prop] || '';
        const applySetting = (color) => {
          this._pushUndo('枠線色変更');
          const isNone = color === 'transparent';
          if (isNone) { delete this.doc.editor[prop]; } else { this.doc.editor[prop] = color; }
          Object.assign(btn.style, { background: isNone ? 'var(--bg3)' : color });
          if (prop === 'borderColor') {
            setEditorVar('--sn2-border-color', isNone ? 'var(--border)' : color);
          }
          this._markDirty();
        };
        if (typeof openColorPalette === 'function') {
          openColorPalette(btn, current || '#888', applySetting);
        }
      });
    });
    settings.addEventListener('change', (ev) => {
      const el = ev.target;
      const key = el.dataset.setting;
      if (!key) return;
      this._pushUndo('テーマ設定変更');
      const editorEl = this.host?.querySelector('.sn2-editor');
      if (key === 'borderMode') {
        this.doc.editor.borderMode = el.value;
        if (editorEl) editorEl.dataset.border = el.value;
      } else if (key === 'borderWidth') {
        const bw = el.value.trim();
        this.doc.editor.borderWidth = bw ? bw + 'px' : '';
        setEditorVar('--sn2-border-width', bw ? bw + 'px' : '1px');
      } else if (key === 'margin') {
        const mv = el.value.trim();
        this.doc.editor.margin = mv;
        const mvCss = mv ? (/^\d+$/.test(mv) ? mv + 'px' : mv) : '';
        setScrollVar('--sn2-margin', mvCss);
        this._render();
      } else if (key === 'wrapGap') {
        const wv = el.value.trim();
        if (wv) this.doc.editor.wrapGap = wv;
        else delete this.doc.editor.wrapGap;
        const wvCss = wv ? (/^\d+$/.test(wv) ? wv + 'px' : wv) : '';
        setScrollVar('--sn2-wrap-gap', wvCss);
        this._render();
      } else if (key === 'mergeDisplay') {
        this.doc.editor.mergeDisplay = el.checked;
        this._render();
        // ツールバーのボタン状態も同期
        document.querySelectorAll('#btn-merge-display').forEach(btn => btn.classList.toggle('active', el.checked));
      } else if (key === 'pageBreakSpacing') {
        this.doc.editor.pageBreakSpacing = el.checked;
        const gapInput = settings.querySelector('[data-setting="pageBreakGap"]');
        if (gapInput) gapInput.disabled = !el.checked;
        this._render();
      } else if (key === 'pageBreakGap') {
        this.doc.editor.pageBreakGap = Math.max(0, Math.min(200, Number(el.value) || 0));
        this._render();
      } else if (key === 'spreadBorderEnabled') {
        if (!this.doc.editor.spreadBorder) this.doc.editor.spreadBorder = {};
        this.doc.editor.spreadBorder.enabled = el.checked;
        const gapInput = settings.querySelector('[data-setting="spreadBorderGap"]');
        if (gapInput) gapInput.disabled = !el.checked;
        this._render();
      } else if (key === 'spreadBorderStart') {
        if (!this.doc.editor.spreadBorder) this.doc.editor.spreadBorder = {};
        this.doc.editor.spreadBorder.start = Math.max(1, parseInt(el.value) || 1);
        this._render();
      } else if (key === 'spreadBorderEvery') {
        if (!this.doc.editor.spreadBorder) this.doc.editor.spreadBorder = {};
        this.doc.editor.spreadBorder.every = Math.max(1, parseInt(el.value) || 2);
        this._render();
      } else if (key === 'spreadBorderGap') {
        if (!this.doc.editor.spreadBorder) this.doc.editor.spreadBorder = {};
        this.doc.editor.spreadBorder.gap = Math.max(0, Math.min(200, Number(el.value) || 0));
        this._render();
      } else {
        return;
