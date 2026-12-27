/* gb-scriptnote-rowset.js: 台本エディタ v2 — 行セットタブ
   ScriptNoteEditor.prototype を拡張する
   行の組み合わせを指定回数分、台本に追加する機能 */

const SN2_ROWSET_PRESETS_STORAGE_KEY = 'sn2-rowset-presets';
const SN2_ROWSET_STORAGE_HISTORY_SCOPE = 'settings:scriptnote';

function _snRowsetIcon(name, size, fallback) {
  if (typeof lucide === 'function') return lucide(name, size || 14);
  return fallback || '';
}

function _snRowsetIsRenderedFocusTarget(target) {
  if (!target?.isConnected || target.hidden || typeof target.focus !== 'function') return false;
  let node = target;
  while (node && node !== document.body) {
    if (node.hidden) return false;
    const style = window.getComputedStyle ? getComputedStyle(node) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    node = node.parentElement;
  }
  const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
  return !rect || (rect.width > 0 && rect.height > 0);
}

function _snRowsetRestoreFocus(target) {
  if (!_snRowsetIsRenderedFocusTarget(target)) return;
  if (typeof focusMeldexDropdownTrigger === 'function') {
    focusMeldexDropdownTrigger(target);
    return;
  }
  try { target.focus({ preventScroll: true }); } catch { target.focus(); }
}

function _snRowsetConfirmDelete(message) {
  if (typeof cfConfirm === 'function') {
    return cfConfirm(message, { danger: true, okLabel: '削除' }).then(Boolean);
  }
  if (typeof showConfirmDialog === 'function') {
    return new Promise(resolve => showConfirmDialog(message, () => resolve(true), () => resolve(false)));
  }
  if (typeof confirm === 'function') return Promise.resolve(!!confirm(message));
  return Promise.resolve(false);
}

function _snRowsetCaptureStorageHistory(key) {
  if (typeof captureLocalStorageSettings !== 'function') return null;
  if (typeof isLocalStorageSettingsHistorySuppressed === 'function'
    && isLocalStorageSettingsHistorySuppressed()) return null;
  return captureLocalStorageSettings([key]);
}

function _snRowsetRefreshAfterHistory(key) {
  if (typeof forEachComponent !== 'function') return;
  forEachComponent(component => {
    if (component?._editor?._detailActiveTab !== 'rowset' || component._editor._rowsetStorageKey() !== key) return;
    if (typeof component._syncDetailPanel === 'function') component._syncDetailPanel();
  });
}

function _snRowsetPushStorageHistory(key, label, beforeSnapshot, detail) {
  if (!beforeSnapshot || typeof historyPush !== 'function'
    || typeof captureLocalStorageSettings !== 'function'
    || typeof restoreLocalStorageSettings !== 'function'
    || typeof _normalizeLocalStorageSettingsSnapshots !== 'function') return false;
  const afterSnapshot = captureLocalStorageSettings([key]);
  const snapshots = _normalizeLocalStorageSettingsSnapshots(beforeSnapshot, afterSnapshot);
  let beforeKey = '';
  let afterKey = '';
  try {
    beforeKey = JSON.stringify(snapshots.before);
    afterKey = JSON.stringify(snapshots.after);
  } catch {}
  if (beforeKey && beforeKey === afterKey) return false;
  historyPush(
    label || 'シナリオ: 行セットプリセット変更',
    () => restoreLocalStorageSettings(snapshots.before, () => _snRowsetRefreshAfterHistory(key)),
    () => restoreLocalStorageSettings(snapshots.after, () => _snRowsetRefreshAfterHistory(key)),
    SN2_ROWSET_STORAGE_HISTORY_SCOPE,
    detail || '行セットプリセット'
  );
  return true;
}

Object.assign(ScriptNoteEditor.prototype, {

  // 名前を再利用しても、削除前のテンプレートの保存先と混ざらないよう作成日時で区別する。
  _rowsetStorageKey() {
    const ref = this.doc?.editor?.rowsetTemplate;
    const id = ref?.id || this.doc?.layoutMode || 'manga';
    return SN2_ROWSET_PRESETS_STORAGE_KEY + ':' + JSON.stringify([id, ref?.createdAt || '']);
  },

  // プリセット一覧や選択名はテンプレートへ持ち出さない。
  _captureTemplateRowset() {
    return {
      rows: (this._rowsetRows || []).map(entry => ({ role: String(entry.role || '') })),
      repeat: Math.max(1, Math.min(100, parseInt(this._rowsetRepeat, 10) || 1)),
    };
  },

  _restoreTemplateRowset(value, selectedPreset = '') {
    this._rowsetRows = Array.isArray(value?.rows)
      ? value.rows.map(entry => ({ role: typeof entry?.role === 'string' ? entry.role : '' })) : [];
    this._rowsetRepeat = Math.max(1, Math.min(100, parseInt(value?.repeat, 10) || 1));
    this._rowsetSelectedPreset = selectedPreset;
  },

  _readRowsetPresets(key = this._rowsetStorageKey()) {
    let raw = null;
    try {
      raw = localStorage.getItem(key);
      const parsed = JSON.parse(raw || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
    // 読めない内容を空として扱うと、次の保存で全プリセットが上書きされて消える。
    // 上書きの前に元の内容を退避しておく（既に退避済みなら上書きしない）。
    if (typeof _snPreserveUnreadableStorage === 'function') _snPreserveUnreadableStorage(key, raw);
    return {};
  },

  _writeRowsetPresets(presets, options = {}) {
    const key = this._rowsetStorageKey();
    const beforeStorage = options.skipHistory ? null : _snRowsetCaptureStorageHistory(key);
    const previousValue = localStorage.getItem(key);
    try {
      localStorage.setItem(key, JSON.stringify(presets && typeof presets === 'object' ? presets : {}));
      if (!options.skipHistory) {
        _snRowsetPushStorageHistory(key,
          options.label || 'シナリオ: 行セットプリセット変更',
          beforeStorage,
          options.detail || ''
        );
      }
    } catch (error) {
      try {
        if (previousValue === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previousValue);
      } catch {}
      throw error;
    }
  },

  renderRowsetPanel(container) {
    if (!container || !this.doc) return;
    container.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'sn2-rowset-panel';

    const storageKey = this._rowsetStorageKey();
    // 現在の行セット状態（セッション中保持）
    if (!this._rowsetRows) this._rowsetRows = [];

    const typeChoices = globalThis.GBScriptNoteRoleModel?.buildTypeChoices?.(this.doc) || [];
    const typeNames = typeChoices
      .filter((choice) => choice.kind === 'type')
      .map((choice) => String(choice.name || choice.label || ''))
      .filter(Boolean);

    // ── ヘッダー ──
    const header = document.createElement('div');
    header.className = 'sn2-detail-header';
    const title = document.createElement('span');
    title.className = 'sn2-rowset-title';
    title.textContent = '行セット';
    header.appendChild(title);
    wrap.appendChild(header);

    // ── プリセット ──
    const presetRow = document.createElement('div');
    presetRow.className = 'sn2-rowset-preset-row';
    const presetSel = document.createElement('select');
    presetSel.className = 'gb-select gb-select-sm sn2-rowset-preset-select';
    presetSel.dataset.e2eId = 'scriptnote-rowset-preset-select';
    presetSel.title = '行セットプリセットを選択';
    presetSel.setAttribute('aria-label', '行セットプリセットを選択');
    this._refreshRowsetPresetOptions(presetSel);
    // 選んだプリセットはパネルを作り直しても選択欄に残す。作り直しで「（プリセット選択）」へ
    // 戻ると、続けて押した「削除」が対象なしで何もしなかった（M-014 S16）。
    if (this._rowsetSelectedPreset && [...presetSel.options].some(o => o.value === this._rowsetSelectedPreset)) {
      presetSel.value = this._rowsetSelectedPreset;
    }
    presetSel.addEventListener('change', () => {
      const val = presetSel.value;
      const option = presetSel.selectedOptions?.[0];
      if (option?.dataset.legacyPicker) {
        this._refreshRowsetPresetOptions(presetSel, true);
        presetSel.value = '';
        return;
      }
      if (option?.dataset.legacyName) {
        const rows = this._readRowsetPresets(SN2_ROWSET_PRESETS_STORAGE_KEY)[option.dataset.legacyName];
        if (Array.isArray(rows)) {
          this._restoreTemplateRowset({ rows, repeat: this._rowsetRepeat });
          this.renderRowsetPanel(container);
          if (typeof showStatus === 'function') showStatus('旧版の行セットを読み込みました。「保存」でこのテンプレートに登録できます');
        }
        return;
      }
      this._rowsetSelectedPreset = val || '';
      if (!val) return;
      const presets = this._readRowsetPresets();
      const preset = presets[val];
      if (Array.isArray(preset)) {
        const hadFocus = document.activeElement === presetSel;
        this._rowsetRows = JSON.parse(JSON.stringify(preset));
        this.renderRowsetPanel(container);
        if (hadFocus) container.querySelector('.sn2-rowset-preset-select')?.focus();
      }
    });
    presetRow.appendChild(presetSel);
    // 保存ボタン
    const saveBtn = document.createElement('button');
    saveBtn.className = 'sn2-detail-add-btn gb-btn gb-btn-sm gb-btn-quiet sn2-rowset-save-preset';
    saveBtn.type = 'button';
    saveBtn.textContent = '保存';
    saveBtn.title = '現在の行セットをプリセットとして保存';
    saveBtn.dataset.e2eId = 'scriptnote-rowset-save-preset';
    saveBtn.setAttribute('aria-label', '現在の行セットをプリセットとして保存');
    saveBtn.addEventListener('click', () => {
      if (!this._rowsetRows.length) return;
      const dialogId = `sn2-rsp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const inputId = dialogId + '-name';
      const body = document.createElement('div');
      body.className = 'sn2-rowset-save-content';
      const field = document.createElement('label');
      field.className = 'sn2-rowset-save-field';
      field.setAttribute('for', inputId);
      const labelText = document.createElement('span');
      labelText.className = 'gb-label';
      labelText.textContent = 'プリセット名';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = inputId;
      input.className = 'gb-input sn2-rowset-save-input';
      input.placeholder = '台詞＋ト書き';
      input.dataset.e2eId = 'scriptnote-rowset-save-preset-name';
      input.setAttribute('aria-label', '行セットプリセット名');
      field.append(labelText, input);
      const status = document.createElement('div');
      status.className = 'sn2-rowset-save-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      body.append(field, status);
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'gb-btn gb-btn-sm cancel-btn';
      cancelBtn.textContent = 'キャンセル';
      cancelBtn.dataset.e2eId = 'scriptnote-rowset-save-cancel';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'gb-btn gb-btn-sm gb-btn-primary primary ok-btn';
      okBtn.textContent = '保存';
      okBtn.dataset.e2eId = 'scriptnote-rowset-save-confirm';
      let busy = false;
      const modalApi = window.GBUI.createModal({
        id: 'scriptnote-rowset-save', title: '行セットプリセット保存', body, footer: [cancelBtn, okBtn],
        variant: 'standard', geometryKey: 'scriptnote-rowset-save', minWidth: '0', initialFocus: `#${inputId}`,
        returnFocus: saveBtn, closeLabel: '行セットプリセット保存を閉じる', closeOnEsc: true, closeOnOverlay: true,
        onBeforeClose: (reason) => reason === 'submit' || !busy,
      });
      modalApi.overlay.dataset.sn2Dialog = 'rowset-preset-save';
      modalApi.overlay.dataset.e2eId = 'scriptnote-rowset-save-overlay';
      modalApi.modal.dataset.e2eId = 'scriptnote-rowset-save-dialog';
      modalApi.modal.classList.add('sn2-rowset-save-modal');
      modalApi.body.classList.add('sn2-rowset-save-body');
      modalApi.footer.classList.add('sn2-rowset-save-actions');
      globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(modalApi.modal);
      const doSave = () => {
        if (busy) return;
        const name = input.value.trim();
        if (!name) return;
        busy = true;
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        modalApi.modal.setAttribute('aria-busy', 'true');
        status.textContent = '';
        try {
          if (storageKey !== this._rowsetStorageKey()) throw new Error('テンプレートが変更されました');
          const presets = { ...this._readRowsetPresets(), [name]: this._captureTemplateRowset().rows };
          this._writeRowsetPresets(presets, {
            label: 'シナリオ: 行セットプリセット保存',
            detail: name,
          });
          let refreshWarning = false;
          try {
            this._rowsetSelectedPreset = name;
            this._refreshRowsetPresetOptions(presetSel);
            presetSel.value = name;
          } catch (error) {
            console.warn('行セットプリセット保存後の一覧更新に失敗しました:', error);
            refreshWarning = true;
          }
          modalApi.close('submit');
          if (typeof showStatus === 'function') {
            if (refreshWarning) showStatus(`行セットプリセット「${name}」は保存しましたが、一覧を更新できませんでした`, true);
            else showStatus(`行セットプリセット「${name}」を保存しました`);
          }
        } catch (error) {
          status.textContent = '保存できませんでした。入力内容を保ったまま再試行できます。';
          if (typeof showStatus === 'function') showStatus('行セットプリセットを保存できませんでした', true);
        } finally {
          busy = false;
          modalApi.modal.setAttribute('aria-busy', 'false');
          if (modalApi.isOpen()) {
            okBtn.disabled = false;
            cancelBtn.disabled = false;
          }
        }
      };
      okBtn.addEventListener('click', doSave);
      cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
      input.addEventListener('keydown', ev => { if (ev.key === 'Enter') doSave(); });
      modalApi.open();
      input.select();
    });
    presetRow.appendChild(saveBtn);
    // 削除ボタン
    const delPresetBtn = document.createElement('button');
    delPresetBtn.className = 'sn2-detail-add-btn gb-btn gb-btn-sm gb-btn-danger sn2-rowset-delete-preset';
    delPresetBtn.type = 'button';
    delPresetBtn.textContent = '削除';
    delPresetBtn.title = '選択中のプリセットを削除';
    delPresetBtn.dataset.e2eId = 'scriptnote-rowset-delete-preset';
    delPresetBtn.setAttribute('aria-label', '選択中のプリセットを削除');
    delPresetBtn.addEventListener('click', async () => {
      const val = presetSel.value;
      if (!val || storageKey !== this._rowsetStorageKey()) return;
      try {
        const presets = this._readRowsetPresets();
        if (!presets[val]) return;
        if (!await _snRowsetConfirmDelete(`プリセット「${val}」を削除しますか？`)) return;
        if (storageKey !== this._rowsetStorageKey()) throw new Error('テンプレートが変更されました');
        const current = this._readRowsetPresets();
        if (JSON.stringify(current[val]) !== JSON.stringify(presets[val])) throw new Error('行セットが変更されました');
        delete current[val];
        this._writeRowsetPresets(current, {
          label: 'シナリオ: 行セットプリセット削除',
          detail: val,
        });
        if (this._rowsetSelectedPreset === val) this._rowsetSelectedPreset = '';
        this._refreshRowsetPresetOptions(presetSel);
        if (typeof showStatus === 'function') showStatus(`プリセット「${val}」を削除しました`);
      } catch (error) {
        console.warn('行セットプリセットの削除に失敗しました:', error);
        if (typeof showStatus === 'function') {
          showStatus(`プリセット「${val}」を削除できませんでした: ${error?.message || error}`, true);
        }
      }
    });
    presetRow.appendChild(delPresetBtn);
    wrap.appendChild(presetRow);

    // ── 行リスト ──
    const listLabel = document.createElement('div');
    listLabel.className = 'sn2-rowset-list-label gb-section-desc';
    listLabel.textContent = '行の組み合わせ';
    wrap.appendChild(listLabel);

    const listWrap = document.createElement('div');
    listWrap.className = 'sn2-rowset-list-wrap';
    const list = document.createElement('div');
    list.className = 'sn2-rowset-list';

    this._rowsetRows.forEach((entry, i) => {
      const item = document.createElement('div');
      item.className = 'sn2-detail-item sn2-rowset-item';
      item.draggable = true;
      item.dataset.idx = i;

      // ドラッグハンドル
      const handle = document.createElement('span');
      handle.className = 'sn2-detail-handle sn2-rowset-handle';
      handle.innerHTML = _snRowsetIcon('gripVertical', 14, '↕');
      handle.tabIndex = 0;
      handle.setAttribute('role', 'button');
      handle.dataset.e2eId = 'scriptnote-rowset-drag-' + i;
      handle.title = '行セット ' + (i + 1) + ' 行目を並べ替え（ドラッグまたは Alt+↑/↓）';
      handle.setAttribute('aria-label', handle.title);
      handle.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
      handle.addEventListener('keydown', (event) => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        event.preventDefault();
        event.stopPropagation();
        const targetIdx = i + (event.key === 'ArrowUp' ? -1 : 1);
        this._moveRowsetEntry(i, targetIdx, container, true);
      });
      item.appendChild(handle);

      // タイプ選択
      const sel = document.createElement('select');
      sel.className = 'gb-select gb-select-sm sn2-rowset-role-select';
      sel.dataset.e2eId = 'scriptnote-rowset-role-' + i;
      sel.title = '行セット ' + (i + 1) + ' 行目のタイプ';
      sel.setAttribute('aria-label', sel.title);
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '（なし）';
      sel.appendChild(emptyOpt);
      if (entry.role && !typeNames.includes(entry.role)) {
        const retainedOpt = document.createElement('option');
        retainedOpt.value = entry.role;
        retainedOpt.textContent = entry.role + '（未登録）';
        retainedOpt.disabled = true;
        retainedOpt.selected = true;
        sel.appendChild(retainedOpt);
      }
      typeNames.forEach(name => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        if (name === entry.role) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', () => { entry.role = sel.value; });
      item.appendChild(sel);

      // 削除ボタン
      const delBtn = document.createElement('button');
      delBtn.className = 'gb-btn gb-btn-xs gb-btn-icon gb-btn-quiet sn2-rowset-delete-row';
      delBtn.type = 'button';
      delBtn.innerHTML = _snRowsetIcon('x', 12, '×');
      delBtn.title = '行セット ' + (i + 1) + ' 行目を削除';
      delBtn.dataset.e2eId = 'scriptnote-rowset-delete-row-' + i;
      delBtn.setAttribute('aria-label', delBtn.title);
      delBtn.addEventListener('click', () => {
        this._rowsetRows.splice(i, 1);
        this.renderRowsetPanel(container);
      });
      item.appendChild(delBtn);

      list.appendChild(item);
    });

    // D&D
    this._setupRowsetDragDrop(list, container);

    listWrap.appendChild(list);
    wrap.appendChild(listWrap);

    // ── 追加ボタン ──
    const addBtn = document.createElement('button');
    addBtn.className = 'sn2-detail-add-btn gb-btn gb-btn-sm gb-btn-quiet sn2-rowset-add-row';
    addBtn.type = 'button';
    addBtn.innerHTML = _snRowsetIcon('plus', 14, '+') + ' 行を追加';
    addBtn.dataset.e2eId = 'scriptnote-rowset-add-row';
    addBtn.title = '行セットに行を追加';
    addBtn.setAttribute('aria-label', '行セットに行を追加');
    addBtn.addEventListener('click', () => {
      this._rowsetRows.push({ role: '' });
      this.renderRowsetPanel(container);
    });
    wrap.appendChild(addBtn);

    // ── 実行セクション ──
    const execRow = document.createElement('div');
    execRow.className = 'sn2-rowset-exec-row';
    const repeatLabel = document.createElement('span');
    repeatLabel.className = 'gb-section-desc sn2-rowset-repeat-label';
    repeatLabel.textContent = '回数';
    execRow.appendChild(repeatLabel);
    const repeatInput = document.createElement('input');
    repeatInput.type = 'number';
    repeatInput.min = '1';
    repeatInput.max = '100';
    repeatInput.value = this._rowsetRepeat || '1';
    repeatInput.dataset.e2eId = 'scriptnote-rowset-repeat';
    repeatInput.title = '行セットの追加回数';
    repeatInput.setAttribute('aria-label', '行セットの追加回数');
    repeatInput.className = 'gb-input-sm sn2-rowset-repeat-input';
    repeatInput.addEventListener('change', () => { this._rowsetRepeat = parseInt(repeatInput.value) || 1; });
    execRow.appendChild(repeatInput);
    const execBtn = document.createElement('button');
    execBtn.className = 'sn2-detail-add-btn gb-btn gb-btn-sm gb-btn-primary sn2-rowset-insert';
    execBtn.type = 'button';
    execBtn.textContent = 'シナリオに追加';
    execBtn.dataset.e2eId = 'scriptnote-rowset-insert';
    execBtn.title = '行セットをシナリオに追加';
    execBtn.setAttribute('aria-label', '行セットをシナリオに追加');
    execBtn.addEventListener('click', () => this._execRowsetInsert(container));
    execRow.appendChild(execBtn);
    wrap.appendChild(execRow);

    container.appendChild(wrap);
    globalThis.GBScriptNoteDialogUI?.applyCompactTargets?.(wrap);
    if (window.innerWidth <= 1024) wrap.querySelectorAll('.sn2-rowset-handle').forEach(handle => {
      handle.style.minWidth = '44px';
      handle.style.minHeight = '44px';
    });
  },

  _execRowsetInsert(panelContainer) {
    if (!this._rowsetRows.length || !this.doc) return;
    const repeat = Math.max(1, Math.min(100, this._rowsetRepeat || 1));

    // カーソル位置を特定
    let insertIdx = this.doc.rows.length - 1;
    const sel = window.getSelection();
    if (sel?.rangeCount) {
      const textEl = sel.focusNode?.nodeType === 1
        ? sel.focusNode.closest?.('.sn2-text')
        : sel.focusNode?.parentElement?.closest?.('.sn2-text');
      if (textEl) {
        const rowEl = textEl.closest('.sn2-row');
        if (rowEl) {
          const rowId = rowEl.dataset.rowId;
          const idx = this.doc.rows.findIndex(r => r.id === rowId);
          if (idx >= 0) insertIdx = idx;
        }
      }
    }

    const newRows = [];
    let newStatus = '';
    if (this._filterStatuses && this._filterStatuses.size === 1) {
      newStatus = [...this._filterStatuses][0];
    }
    for (let r = 0; r < repeat; r++) {
      this._rowsetRows.forEach(entry => {
        newRows.push({
          id: `sn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          character: '',
          characterRef: { kind: 'none', id: '__none__' },
          type: entry.role || '',
          role: entry.role || '',
          status: newStatus,
          text: '',
          columns: {},
        });
      });
    }
    try {
      if (globalThis.GBScriptNoteRoleModel?.assignRowType) {
        newRows.forEach((row) => {
          globalThis.GBScriptNoteRoleModel.assignRowType(this.doc, row, row.type);
          globalThis.GBScriptNoteRoleModel.assignRowCharacter?.(this.doc, row, '');
        });
      } else if (globalThis.GBScriptNoteRoleModel?.assignRowRole) {
        newRows.forEach((row) => globalThis.GBScriptNoteRoleModel.assignRowRole(this.doc, row, row.role));
      }
    } catch (error) {
      showStatus(error.message + '。行セットのタイプを選び直してください', true);
      return;
    }
    this._pushUndo('行セット追加');
    this.doc.rows.splice(insertIdx + 1, 0, ...newRows);
    this._calcCache = null;
    this._render();
    this._markDirty({ skipUndo: true });

    // 最初の追加行にフォーカス
    if (newRows.length) {
      requestAnimationFrame(() => {
        const rowEl = this.host?.querySelector(`.sn2-row[data-row-id="${newRows[0].id}"]`);
        const textEl = rowEl?.querySelector('.sn2-text');
        if (textEl) this._focusText(textEl, 'start');
      });
    }
    if (typeof showStatus === 'function') showStatus(`${newRows.length}行を追加しました`);
  },

  _refreshRowsetPresetOptions(sel, showLegacy = false) {
    const presets = this._readRowsetPresets();
    const prevVal = sel.value;
    while (sel.options.length) sel.remove(0);
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '（プリセット選択）';
    sel.appendChild(emptyOpt);
    Object.keys(presets).forEach(name => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    // 以前の共通一覧は明示的に選んだ1件だけ読み込み、元データは変更しない。
    const legacy = this._readRowsetPresets(SN2_ROWSET_PRESETS_STORAGE_KEY);
    const names = Object.keys(legacy).filter(name => Array.isArray(legacy[name]));
    if (names.length) {
      for (const name of (showLegacy ? names : [''])) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = showLegacy ? '旧版から読み込み：' + name : '旧版の行セットを表示…';
        if (showLegacy) opt.dataset.legacyName = name;
        else opt.dataset.legacyPicker = '1';
        sel.appendChild(opt);
      }
    }
    if (prevVal && [...sel.options].some(o => o.value === prevVal)) sel.value = prevVal;
  },

  _moveRowsetEntry(fromIdx, toIdx, panelContainer, restoreFocus = false) {
    if (!Number.isInteger(fromIdx) || !Number.isInteger(toIdx)
      || fromIdx < 0 || fromIdx >= this._rowsetRows.length
      || toIdx < 0 || toIdx >= this._rowsetRows.length || fromIdx === toIdx) return false;
    const [moved] = this._rowsetRows.splice(fromIdx, 1);
    this._rowsetRows.splice(toIdx, 0, moved);
    this.renderRowsetPanel(panelContainer);
    if (restoreFocus) requestAnimationFrame(() => {
      panelContainer.querySelector(`[data-e2e-id="scriptnote-rowset-drag-${toIdx}"]`)?.focus();
    });
    return true;
  },

  _setupRowsetDragDrop(listEl, panelContainer) {
    let dragIdx = -1;
    const clearDragState = () => {
      dragIdx = -1;
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => el.classList.remove('sn2-dragging', 'sn2-drop-above', 'sn2-drop-below'));
    };
    listEl.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.sn2-detail-item');
      if (!item) return;
      dragIdx = Number(item.dataset.idx);
      item.classList.add('sn2-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    listEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      listEl.querySelectorAll('.sn2-detail-item').forEach(el => el.classList.remove('sn2-drop-above', 'sn2-drop-below'));
      const item = e.target.closest('.sn2-detail-item');
      if (item) {
        const rect = item.getBoundingClientRect();
        item.classList.toggle('sn2-drop-above', e.clientY < rect.top + rect.height / 2);
        item.classList.toggle('sn2-drop-below', e.clientY >= rect.top + rect.height / 2);
      }
    });
    listEl.addEventListener('dragend', () => {
      clearDragState();
    });
    listEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const item = e.target.closest('.sn2-detail-item');
      if (!item || dragIdx < 0) { clearDragState(); return; }
      let dropIdx = Number(item.dataset.idx);
      const rect = item.getBoundingClientRect();
      if (e.clientY >= rect.top + rect.height / 2) dropIdx++;
      if (dropIdx === dragIdx || dropIdx === dragIdx + 1) { clearDragState(); return; }
      const fromIdx = dragIdx;
      const toIdx = dropIdx > dragIdx ? dropIdx - 1 : dropIdx;
      clearDragState();
      this._moveRowsetEntry(fromIdx, toIdx, panelContainer);
    });
  },

});
