/* gb-scriptnote-history.js: シナリオの Undo/Redo とスナップショット復元 */

function _sn2FindRowFromNode(node) {
  if (!node) return null;
  const el = node.nodeType === 3 ? node.parentElement : node;
  return el?.closest?.('.sn2-row') || null;
}

function _sn2HistoryValueKey(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function _sn2HistoryLayoutKey(doc) {
  // 保存時の印や文書IDは履歴から戻さない。実際に復元する表示・書式だけを比較する。
  const keys = ['fileType', 'version', 'title', 'layoutMode', 'templateId', 'templateVersion',
    'templatePurpose', 'templateSourceRefs', 'pageSettings', 'editor', 'scenarioTypes', 'characters',
    'characterDb', 'notes', 'rubyRules', 'rubyPresentation', 'source', 'views'];
  const content = Object.fromEntries(keys.map(key => [key, doc[key]]));
  // 管理表が「なし」の見本へ付ける固定IDは、本文の書式や構成を変えない。
  if (content.editor?.noneType?.id === 'none') {
    content.editor = { ...content.editor, noneType: { ...content.editor.noneType } };
    delete content.editor.noneType.id;
  }
  return _sn2HistoryValueKey(content);
}

function _sn2HistoryWithoutColumnIconsKey(doc) {
  const editor = { ...(doc.editor || {}) };
  const withoutIcon = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = { ...value }; delete result.icon;
    return result;
  };
  if (editor.standardColumnSettings !== undefined) {
    if (!editor.standardColumnSettings || typeof editor.standardColumnSettings !== 'object'
      || Array.isArray(editor.standardColumnSettings)) return null;
    const settings = {};
    for (const [id, value] of Object.entries(editor.standardColumnSettings)) {
      const style = withoutIcon(value);
      if (!style) return null;
      if (Object.keys(style).length) settings[id] = style;
    }
    if (Object.keys(settings).length) editor.standardColumnSettings = settings;
    else delete editor.standardColumnSettings;
  }
  if (editor.customColumns !== undefined) {
    if (!Array.isArray(editor.customColumns)) return null;
    const columns = editor.customColumns.map(withoutIcon);
    if (columns.some(column => !column)) return null;
    editor.customColumns = columns;
  }
  return _sn2HistoryLayoutKey({ ...doc, editor });
}

function _sn2HistoryWithoutColumnLayoutKey(doc) {
  const editor = { ...(doc.editor || {}) };
  delete editor.columnWidths; delete editor.columnOrder;
  return _sn2HistoryLayoutKey({ ...doc, editor });
}

function _sn2CaptureSnapshotFocus(editor) {
  let focusRowId = null;
  let focusRowIdx = -1;
  // 取り消し・やり直しの前のアクティブなセル（列と編集中か）も覚え、復元後に同じ状態へ戻す（設計意図§12）。
  const activeColId = editor._activeCellRowId ? (editor._activeCellColId || null) : null;
  let editing = !!(editor._activeCellRowId && editor._cellEditMode);
  try {
    const sel = window.getSelection();
    const activeElement = document.activeElement;
    // 直接クリックで編集中の本文（アクティブなセルの記録なし）も編集中として扱う。
    if (!editing && activeElement?.matches?.('.sn2-text[contenteditable="true"], .sn2-custom-text[contenteditable="true"]')
        && editor.host?.contains(activeElement)) editing = true;
    const recordedRow = editor._activeCellRowId
      ? editor.host?.querySelector(`.sn2-row[data-row-id="${MeldexEscape.cssIdent(editor._activeCellRowId)}"]`)
      : null;
    const activeRow = recordedRow
      || _sn2FindRowFromNode(activeElement)
      || _sn2FindRowFromNode(sel?.anchorNode)
      || _sn2FindRowFromNode(sel?.focusNode);
    if (activeRow && editor.host?.contains(activeRow)) {
      focusRowId = activeRow.dataset.rowId || null;
      if (focusRowId) focusRowIdx = editor.doc.rows.findIndex((row) => row.id === focusRowId);
    }
  } catch {}
  return { focusRowId, focusRowIdx, activeColId, editing };
}

// 復元後のフォーカスを、アクティブなセルの記録と一致する形で戻す（M-014 S24）。
// 以前は描き直しで消えたセルの記録を残したまま本文へフォーカスしていたため、記録とフォーカスが
// 食い違い、続く矢印・Enter が記録側のセルから動いていた。戻した位置（行・列・フォーカス要素）を返す。
function _sn2RestoreSnapshotFocus(editor, focusState) {
  const restoreText = _sn2FindRestoreTarget(editor, focusState);
  if (!restoreText) return null;
  const rowId = restoreText.closest('.sn2-row')?.dataset?.rowId || '';
  // 描き直し前のセルの記録は、新しい DOM には当てはまらないので先に外す。
  editor._cellEditMode = false;
  if (!rowId || editor._rowSelection?.size || typeof editor._setActiveCell !== 'function') {
    // 行の選択を残す時は、セルをアクティブにしない（行の選択とアクティブなセルは相互排他）。
    editor._activeCellRowId = null;
    editor._activeCellColId = null;
    editor._focusText(restoreText, 'end');
  } else {
    let colId = focusState?.activeColId || '_text';
    if (!editor._getCellElement?.(rowId, colId)) colId = '_text';
    const cellEl = editor._getCellElement?.(rowId, colId);
    const textLike = !!cellEl?.classList?.contains('sn2-text') || !!cellEl?.classList?.contains('sn2-custom-text');
    editor._activeCellRowId = null;
    editor._activeCellColId = null;
    editor._setActiveCell(rowId, colId, !!(focusState?.editing && textLike && !editor._readOnly));
  }
  restoreText.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  return { rowId: editor._activeCellRowId, colId: editor._activeCellColId, focused: document.activeElement };
}

function _sn2FindRestoreTarget(editor, focusState) {
  if (!editor.host) return null;
  const { focusRowId, focusRowIdx } = focusState || {};
  if (focusRowId) {
    const byId = editor.host.querySelector(`.sn2-row[data-row-id="${focusRowId}"] .sn2-text`);
    if (byId) return byId;
  }
  if (focusRowIdx >= 0 && Array.isArray(editor.doc.rows) && editor.doc.rows.length) {
    const tryIdx = (index) => {
      if (index < 0 || index >= editor.doc.rows.length) return null;
      const rowId = editor.doc.rows[index]?.id;
      if (!rowId) return null;
      return editor.host.querySelector(`.sn2-row[data-row-id="${rowId}"] .sn2-text`);
    };
    return tryIdx(focusRowIdx - 1)
      || tryIdx(focusRowIdx)
      || tryIdx(Math.min(focusRowIdx, editor.doc.rows.length - 1))
      || tryIdx(editor.doc.rows.length - 1);
  }
  return editor.host.querySelector('.sn2-row .sn2-text');
}

// 取り消し・やり直しで内容が変わった最初の行を探す（設計意図§12「元の行かその直前の行にカーソル」）。
// 変わった行が残っていればその行、消えた行なら復元後の同じ位置（無ければ直前）の行を返す。
function _sn2ChangedRowFocus(beforeRows, afterRows) {
  const key = row => {
    try { return JSON.stringify([row?.id, row?.text, row?.role, row?.character, row?.status, row?.typeRef, row?.characterRef, row?.columns, row?.textStyles]); }
    catch { return String(row?.id || ''); }
  };
  const before = Array.isArray(beforeRows) ? beforeRows : [];
  const after = Array.isArray(afterRows) ? afterRows : [];
  const length = Math.max(before.length, after.length);
  for (let index = 0; index < length; index += 1) {
    // 同じ行オブジェクトは内容も同じ。文字列化して比べるのは別オブジェクトの行だけにする。
    if (before[index] === after[index] && before[index]) continue;
    if (key(before[index]) === key(after[index])) continue;
    const beforeId = before[index]?.id;
    const afterIndex = beforeId ? after.findIndex(row => row?.id === beforeId) : -1;
    if (afterIndex >= 0 && key(after[afterIndex]) !== key(before[index])) return { focusRowId: beforeId, focusRowIdx: afterIndex };
    // 行が消えた（追加の取り消し等）時は直前の行、行が戻った時はその行。
    const removed = beforeId && afterIndex < 0;
    const targetIndex = Math.max(0, Math.min(removed ? index - 1 : index, after.length - 1));
    const target = after[targetIndex];
    return target ? { focusRowId: target.id, focusRowIdx: targetIndex } : null;
  }
  return null;
}

let _sn2HistoryScopeSeq = 0;
function _sn2NewHistoryScopeId() {
  _sn2HistoryScopeSeq += 1;
  return 'sn-' + Date.now().toString(36) + '-' + _sn2HistoryScopeSeq.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function _sn2PrepareHistoryNavigation(scope) {
  if (!String(scope || '').startsWith('scriptnote:')) return true;
  const editor = typeof _sn2EditorByScope === 'function' ? _sn2EditorByScope(scope) : null;
  if (!editor || editor._readOnly || editor._imeComposing) return false;
  editor._pushUndo('編集');
  return true;
}

// 取り消し・やり直し用の控え。以前は1手ごとに全文を1本の文字列で持っていた（1万行で1手あたり数MB）。
// 行ごとの文字列を前後の控えと共有し、変わった行の分だけ新しく持つ。文字列へ戻す（String(控え)）と
// 従来の全文の控えと同じ内容になるので、復元の手順と履歴の単位は変わらない。
class _Sn2HistorySnapshot {
  constructor(prefix, suffix, rows) {
    this.prefix = prefix;
    this.suffix = suffix;
    this.rows = rows;
  }

  toString() {
    return this.prefix + '[' + this.rows.join(',') + ']' + this.suffix;
  }
}

function _sn2SameHistorySnapshot(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left instanceof _Sn2HistorySnapshot && right instanceof _Sn2HistorySnapshot) {
    if (left.rows.length !== right.rows.length || left.prefix !== right.prefix || left.suffix !== right.suffix) return false;
    const a = left.rows;
    const b = right.rows;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
    return true;
  }
  return String(left) === String(right);
}

// 現在の文書の控えを作る。内容が直前の控えと同じなら、同じオブジェクトを返す。
function _sn2TakeHistorySnapshot(editor) {
  const parts = typeof scriptNoteSerializedParts === 'function' ? scriptNoteSerializedParts(editor.doc) : null;
  if (!parts) return _sn2LegacySnapshotText(editor);
  // 表示中のビューは表示の切替なので履歴の比較・復元に含めない。
  delete parts.head.activeViewId;
  const pieces = _scriptNoteSpliceRows(JSON.stringify(parts.head), '"rows":' + JSON.stringify(SCRIPTNOTE_ROWS_SENTINEL));
  if (!pieces) return _sn2LegacySnapshotText(editor);
  const rows = new Array(parts.rows.length);
  for (let index = 0; index < rows.length; index += 1) rows[index] = parts.rows[index].compact;
  const snapshot = new _Sn2HistorySnapshot(pieces[0] + '"rows":', pieces[1], rows);
  const last = editor._lastHistorySnapshot;
  if (last && _sn2SameHistorySnapshot(last, snapshot)) return last;
  editor._lastHistorySnapshot = snapshot;
  return snapshot;
}

function _sn2LegacySnapshotText(editor) {
  const data = serializeScriptNoteDoc(editor.doc);
  if (data && typeof data === 'object') delete data.activeViewId;
  return JSON.stringify(data);
}

// 新規タイプ・キャラの初期書式は既存の行や管理表には表示しない。
// 行の控えをそのまま比較し、残りも初期書式と保存印以外が一致した場合だけ差し替える。
function _sn2RestoreStyleDefaults(doc, current, target) {
  if (!(current instanceof _Sn2HistorySnapshot) || !(target instanceof _Sn2HistorySnapshot)
      || (current.prefix === target.prefix && current.suffix === target.suffix)
      || current.rows.length !== target.rows.length || current.rows.length !== doc.rows.length) return false;
  for (let i = 0; i < current.rows.length; i++) {
    if (current.rows[i] !== target.rows[i]) return false;
  }
  const head = snap => JSON.parse(snap.prefix + '[]' + snap.suffix);
  const before = head(current);
  const after = head(target);
  const keys = ['defaultType', 'defaultCharacterStyle'];
  const changed = keys.filter(key => JSON.stringify(before.editor[key]) !== JSON.stringify(after.editor[key]));
  if (!changed.length) return false;
  const apply = editor => {
    for (const key of changed) {
      if (Object.hasOwn(after.editor, key)) editor[key] = after.editor[key];
      else delete editor[key];
    }
  };
  apply(before.editor);
  for (const data of [before, after]) {
    if (data.meldex) delete data.meldex.save_stamp;
  }
  if (_sn2HistoryValueKey(before) !== _sn2HistoryValueKey(after)) return false;
  apply(doc.editor);
  return true;
}

// 行だけが違う控えへ戻す時は、変わった行だけを作り直す（全文の解析と全行の比較をしない）。
// 行以外（タイプ・キャラ・表示設定など）が1文字でも違う時は null を返し、従来の全体復元へ任せる。
function _sn2RowsOnlyRestoreData(editor, target, current) {
  if (!(target instanceof _Sn2HistorySnapshot) || typeof createScriptNoteDoc !== 'function') return null;
  if (!(current instanceof _Sn2HistorySnapshot)
      || current.prefix !== target.prefix || current.suffix !== target.suffix) return null;
  const liveRows = editor.doc.rows;
  if (current.rows.length !== liveRows.length) return null;
  const liveByText = new Map();
  for (let index = 0; index < liveRows.length; index += 1) liveByText.set(current.rows[index], liveRows[index]);
  const rows = new Array(target.rows.length);
  const changed = [];
  for (let index = 0; index < target.rows.length; index += 1) {
    const live = liveByText.get(target.rows[index]);
    if (live) rows[index] = live;
    else changed.push(index);
  }
  // 大半の行が変わる復元は、まとめて作り直す従来の経路のほうが確実で速い。
  if (changed.length > 64 && changed.length > target.rows.length / 4) return null;
  if (changed.length) {
    const head = JSON.parse(target.prefix + '[' + changed.map(index => target.rows[index]).join(',') + ']' + target.suffix);
    const restored = createScriptNoteDoc(head).rows;
    if (!Array.isArray(restored) || restored.length !== changed.length) return null;
    for (let position = 0; position < changed.length; position += 1) rows[changed[position]] = restored[position];
  }
  return { rows };
}

function _sn2RecordHistoryTransition(editor, label, rowsetChange) {
  editor._syncAllFromDom();
  const snap = _sn2TakeHistorySnapshot(editor);
  if (!rowsetChange && _sn2SameHistorySnapshot(editor._lastPushedSnap, snap)) return;
  const previous = editor._lastPushedSnap;
  editor._lastPushedSnap = snap;
  const scope = editor._historyScope();
  if (previous && typeof historyPush === 'function') {
    // 行セットの編集中の値は文書に未保存でも、テンプレート適用と一緒に戻す。
    historyPush(label,
      () => editor._applySnapshot(previous, rowsetChange?.before, rowsetChange?.selected),
      () => editor._applySnapshot(snap, rowsetChange?.after), scope);
  }
}

Object.assign(ScriptNoteEditor.prototype, {

  // 全文を1本の文字列にした控え（比較・退避用）。内容は従来と同じ。
  _takeSnapshot() {
    return String(_sn2TakeHistorySnapshot(this));
  },

  // 履歴の基準に置く控え。行ごとに分けた形で持つと、行だけを戻す取り消しが変わった行の処理で済む。
  // 文字列にすれば _takeSnapshot() と同じ全文になる。
  _takeHistorySnapshot() {
    return _sn2TakeHistorySnapshot(this);
  },

  _historyScope() {
    if (!this._historyScopeId) {
      this._historyScopeId = _sn2NewHistoryScopeId();
      this._historyScopePath = this._path || '';
    }
    return 'scriptnote:' + this._historyScopeId;
  },

  _pushUndo(label = '', rowsetChange) {
    if (this._pushUndoSuppressed) return;
    if (this._undoTimer) {
      clearTimeout(this._undoTimer);
      this._undoTimer = null;
    }
    _sn2RecordHistoryTransition(this, label);
    if (label === '初期状態') return;
    // 操作前に呼ぶ列・タイプ編集も、同じ操作の終了時に遷移を確定する。
    // skipUndoの編集でもボタンとパネルへ直ちに反映し、次の操作へ混ぜない。
    const document = this.doc;
    const scopeId = this._historyScopeId;
    queueMicrotask(() => {
      if (this.doc !== document || this._historyScopeId !== scopeId
          || this._pushUndoSuppressed || this._readOnly || this._imeComposing) return;
      try { _sn2RecordHistoryTransition(this, label, rowsetChange); }
      catch (error) { if (typeof showStatus === 'function') showStatus('履歴の記録に失敗しました: ' + (error?.message || error), true); }
    });
  },

  undo() {
    if (this._readOnly || this._imeComposing) return;
    // 操作前の記録と、入力後の遅延記録を同じ遷移へまとめる。
    this._pushUndo('編集');
    const scope = this._historyScope();
    if (typeof historyUndo === 'function') return historyUndo(scope);
  },

  redo() {
    if (this._readOnly || this._imeComposing) return;
    this._pushUndo('編集');
    const scope = this._historyScope();
    if (typeof historyRedo === 'function') return historyRedo(scope);
  },

  _applySnapshot(snap, rowset, selectedPreset) {
    if (!this.doc || !this.host || this._readOnly || this._imeComposing) return false;
    if (rowset) this._restoreTemplateRowset(rowset, selectedPreset);
    const focusState = _sn2CaptureSnapshotFocus(this);
    const rowsBefore = this.doc.rows;
    this._pushUndoSuppressed = true;
    try {
      // 書式ポップアップはタイプオブジェクトを捕捉するため、配列を復元する前に閉じる。
      // 復元後も残すと、切断済みオブジェクトへの変更が保存されずに消える。
      if (typeof closeAllPalettePopups === 'function') closeAllPalettePopups();
      if (typeof closeAllFormatPopups === 'function') closeAllFormatPopups();
      // 現在の控えを初期書式だけの復元と、行だけの復元の判定で共用する。
      const current = snap instanceof _Sn2HistorySnapshot ? _sn2TakeHistorySnapshot(this) : null;
      if (_sn2RestoreStyleDefaults(this.doc, current, snap)) {
        // 入力中のセル、選択範囲、スクロール位置も DOM ごと保持する。
        this._dirty = true;
        this._scheduleSave();
        this._lastPushedSnap = _sn2TakeHistorySnapshot(this);
        window.dispatchEvent(new CustomEvent('meldex:scriptnote-history-restored', { detail: { editor: this } }));
        return true;
      }
      const rowsOnlyData = _sn2RowsOnlyRestoreData(this, snap, current);
      const data = rowsOnlyData || createScriptNoteDoc(JSON.parse(snap));
      const rowsOnly = !!rowsOnlyData || _sn2HistoryLayoutKey(this.doc) === _sn2HistoryLayoutKey(data);
      const withoutIcons = !rowsOnly ? _sn2HistoryWithoutColumnIconsKey(this.doc) : null;
      const headerIconsPatched = !rowsOnly && withoutIcons !== null
        && withoutIcons === _sn2HistoryWithoutColumnIconsKey(data)
        && _sn2HistoryValueKey(rowsBefore) === _sn2HistoryValueKey(data.rows)
        && this._restoreColumnHeaderIconSnapshot?.(data) === true;
      const columnLayoutPatched = !rowsOnly && !headerIconsPatched
        && _sn2HistoryWithoutColumnLayoutKey(this.doc) === _sn2HistoryWithoutColumnLayoutKey(data)
        && _sn2HistoryValueKey(rowsBefore) === _sn2HistoryValueKey(data.rows)
        && this._restoreColumnLayoutSnapshot?.(data) === true;
      const noneCharacterPaintPatched = !rowsOnly && !headerIconsPatched && !columnLayoutPatched
        && this._restoreNoneCharacterPaintSnapshot?.(data) === true;
      const roleBodyPatched = !rowsOnly && !headerIconsPatched && !columnLayoutPatched && !noneCharacterPaintPatched
        && this._restoreRoleManagementBodySnapshot?.(data) === true;
      const roleStylePatched = !rowsOnly && !headerIconsPatched && !columnLayoutPatched && !noneCharacterPaintPatched && !roleBodyPatched
        && this._restoreRoleStyleSnapshot?.(data) === true;
      // pageSettingsは印刷DOMだけが読む。本文も他の書式も同じなら、紙面設定だけを戻す。
      const printSettingsPatched = !rowsOnly && !headerIconsPatched && !columnLayoutPatched && !noneCharacterPaintPatched && !roleBodyPatched && !roleStylePatched
        && _sn2HistoryValueKey(rowsBefore) === _sn2HistoryValueKey(data.rows)
        && _sn2HistoryLayoutKey({ ...this.doc, pageSettings: undefined }) === _sn2HistoryLayoutKey({ ...data, pageSettings: undefined });
      if (printSettingsPatched) {
        if (Object.prototype.hasOwnProperty.call(data, 'pageSettings')) this.doc.pageSettings = data.pageSettings;
        else delete this.doc.pageSettings;
      }
      const layoutPatched = headerIconsPatched || columnLayoutPatched || noneCharacterPaintPatched || roleBodyPatched || roleStylePatched || printSettingsPatched;
      if (rowsOnly && !rowsOnlyData) {
        // 残すセルのハンドラーが参照する行と書式も、現在の文書のオブジェクトに保つ。
        const previousById = new Map(rowsBefore.map(row => [row.id, row]));
        data.rows = data.rows.map(row => {
          const previous = previousById.get(row.id);
          return previous && _sn2HistoryValueKey(previous) === _sn2HistoryValueKey(row) ? previous : row;
        });
      }
      if (!rowsOnly && !layoutPatched) {
        this._rebindRoleFilters?.(
          [...(this.doc.scenarioTypes || []), ...(this.doc.characters || [])],
          [...data.scenarioTypes, ...data.characters],
        );
        this.doc.fileType = data.fileType;
        this.doc.version = data.version;
        this.doc.title = data.title;
        this.doc.layoutMode = data.layoutMode;
        // 版付きテンプレートと紙面設定も本文と同じ履歴単位で復元する。
        // 欠けている旧文書へ戻す時は、現在値を残さず明示的に取り除く。
        ['templateId', 'templateVersion', 'templatePurpose', 'templateSourceRefs', 'pageSettings'].forEach((key) => {
          if (Object.prototype.hasOwnProperty.call(data, key)) this.doc[key] = data[key];
          else delete this.doc[key];
        });
        this.doc.editor = data.editor;
        this.doc.scenarioTypes = data.scenarioTypes;
        this.doc.characters = data.characters;
        this.doc.characterDb = data.characterDb;
        this.doc.notes = data.notes;
        this.doc.rubyRules = data.rubyRules || [];
        this.doc.rubyPresentation = data.rubyPresentation;
        this.doc.rows = data.rows;
        this.doc.source = data.source;
        // ビュー一覧は本文と同じ履歴単位で戻す。表示中のビューは戻さない（表示の切替は履歴に入れない）。
        if (Array.isArray(data.views)) this.doc.views = data.views;
        else delete this.doc.views;
        if (typeof this._ensureScenarioViews === 'function') {
          this._ensureScenarioViews();
          this._applyScenarioViewFilter?.(this._activeScenarioView(), { render: false });
          this._refreshScenarioViewTabs?.();
        }
      } else if (!layoutPatched) {
        this.doc.rows = data.rows;
        this._refreshScenarioViewTabs?.();
      }
      // カーソルは、取り消し・やり直しで変わった行へ置く（変わった行が無ければ操作前の位置）。
      const changedFocus = _sn2ChangedRowFocus(rowsBefore, data.rows);
      if (changedFocus) Object.assign(focusState, changedFocus);
      if (!rowsOnly && !layoutPatched) this._ensureDefaultChara();
      this._calcCache = null;
      if (!layoutPatched && (!rowsOnly || !this._renderRowsIncrementally?.(rowsBefore))) this._render();
      this._syncAllFromDom();
      if (this._rowSelection instanceof Set) {
        const rowIds = createScriptNoteRowIdSet(this.doc);
        for (const rowId of [...this._rowSelection]) {
          if (!rowIds.has(rowId)) this._rowSelection.delete(rowId);
        }
      }
      if (typeof this._updateRowSelectionUI === 'function') this._updateRowSelectionUI();
      this._dirty = true;
      this._scheduleSave();
      this._refreshDetailPanel({ columnLayoutOnly: layoutPatched, rowsOnly: !!rowsOnlyData });
      this._lastPushedSnap = _sn2TakeHistorySnapshot(this);
      window.dispatchEvent(new CustomEvent('meldex:scriptnote-history-restored', { detail: { editor: this } }));
    } finally {
      this._pushUndoSuppressed = false;
    }
    // 復元の直後に同期でフォーカスを戻し、次のフレームでは描き直しの後始末でフォーカスが外れた時だけ
    // 戻し直す。その間に利用者が別のセルを選んだり編集を始めたりしていたら、遅れて奪わない（M-014 S24）。
    let restored = this.host ? _sn2RestoreSnapshotFocus(this, focusState) : null;
    requestAnimationFrame(() => {
      if (!this.host) return;
      const ae = document.activeElement;
      const userMoved = !restored
        || this._activeCellRowId !== restored.rowId
        || this._activeCellColId !== restored.colId
        || (ae && ae !== restored.focused && ae !== document.body && ae.isConnected);
      if (!userMoved && (!restored.focused?.isConnected || ae !== restored.focused)) {
        restored = _sn2RestoreSnapshotFocus(this, focusState);
      }
      if (this._caretSelChangeHandler) this._caretSelChangeHandler();
      requestAnimationFrame(() => {
        if (this._caretSelChangeHandler) this._caretSelChangeHandler();
      });
    });
    return true;
  },

  _refreshDetailPanel(options = {}) {
    if (document.querySelector('.gb-tool-file-theme [data-file-theme-panel="scriptnote"]')
      && typeof _fsRefreshThemePanels === 'function') _fsRefreshThemePanels('scriptnote');
    const container = document.getElementById('detail-tab-sn2-main');
    if (!container) return;
    const panel = container.querySelector('.sn2-detail-wrap');
    if (!panel || panel.style.display === 'none') return;
    const activeTab = this._detailActiveTab || 'roles';
    if (activeTab === 'style') {
      if (typeof renderFileStyleTab === 'function') renderFileStyleTab('scriptnote');
    } else if (activeTab === 'ruby' && typeof this.renderRubyPanel === 'function') {
      this.renderRubyPanel(panel);
    } else if (activeTab === 'theme' && typeof this.renderThemePanel === 'function') {
      this.renderThemePanel(panel);
    } else if (activeTab === 'rowset' && typeof this.renderRowsetPanel === 'function') {
      this.renderRowsetPanel(panel);
    } else {
      if (options.columnLayoutOnly && this._canReuseRoleManagementPanel?.(panel, options)) return;
      // タイプ・キャラの管理欄は行の内容を表示しない（行の編集では元々描き直していない）。
      // 行だけを戻した時は、同じ文書・同じタイプ／キャラ一覧で描いた欄をそのまま使う
      // （描き直すたびに全文を2回文字列化していた。1,000行で約15ms、行数に比例）。
      const rendered = options.rowsOnly ? this._lastRoleManagementRender : null;
      if (rendered && rendered.container === panel && panel.isConnected
          && rendered.doc === this.doc && rendered.editor === this.doc?.editor
          && rendered.types === this.doc?.scenarioTypes && rendered.characters === this.doc?.characters
          && rendered.readOnly === !!this._readOnly && rendered.path === (this._path || '')
          && rendered.roleRoot && rendered.roleRoot === panel.querySelector('.sn2-role-management')) return;
      this.renderDetailPanel(panel);
    }
  },

});

(function _sn2PatchHistoryScopePerEditor() {
  if (typeof ScriptNoteEditor === 'undefined') return;
  const proto = ScriptNoteEditor?.prototype;
  if (!proto || typeof proto.loadDoc !== 'function' || proto.loadDoc.__sn2HistoryScopePatched) return;
  const originalLoadDoc = proto.loadDoc;
  proto.loadDoc = function(parsed, path = '') {
    const nextPath = String(path || '');
    const previousId = this._historyScopeId;
    const previousPath = this._historyScopePath;
    // 新規文書・同じパスの再読込も新しい履歴にする。以前の全文を保存し直さない。
    this._historyScopeId = _sn2NewHistoryScopeId();
    this._historyScopePath = nextPath;
    try {
      const result = originalLoadDoc.apply(this, arguments);
      if (result !== false) return result;
      this._historyScopeId = previousId;
      this._historyScopePath = previousPath;
      return result;
    } catch (error) {
      this._historyScopeId = previousId;
      this._historyScopePath = previousPath;
      throw error;
    }
  };
  proto.loadDoc.__sn2HistoryScopePatched = true;
})();
