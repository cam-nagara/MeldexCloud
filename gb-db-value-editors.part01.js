/* 型別値エディタ・ドロップダウン — gb-db-property-types.js から分離 */

// 日付値の表示用フォーマット: 時刻部分があれば "YYYY-MM-DD HH:MM" で表示
function _formatDateDisplay(v, ptc) {
  if (typeof _dbDateFormatDisplay === 'function') return _dbDateFormatDisplay(v, ptc);
  if (!v || typeof v !== 'string') return v || '';
  const m = v.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (m) return m[1] + ' ' + m[2];
  return v;
}
// ストア値からinput用の値に変換（datetime-local形式: "YYYY-MM-DDTHH:MM"）
function _toInputDateValue(v, wantTime) {
  if (typeof _dbDateToInputValue === 'function') return _dbDateToInputValue(v, wantTime);
  if (!v || typeof v !== 'string') return '';
  if (wantTime) {
    // datetime-local expects "YYYY-MM-DDTHH:MM"
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return v.substring(0, 16);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v + 'T00:00';
    return v;
  } else {
    // date input expects "YYYY-MM-DD"
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.substring(0, 10);
    return v;
  }
}

function _valueEditorDbPath(entityPath, anchorEl) {
  const fromEntity = typeof _dbPathFromEntityPath === 'function' ? _dbPathFromEntityPath(entityPath) : '';
  if (fromEntity) return fromEntity;
  if (typeof _dbPivotContextFromTarget === 'function' && typeof _dbPivotPathForContext === 'function') {
    const ctx = _dbPivotContextFromTarget(anchorEl, { entityPath });
    const fromCtx = _dbPivotPathForContext(ctx, '');
    if (fromCtx) return fromCtx;
  }
  return state.currentDbPath || '';
}

function _valueEditorContext(entityPath, anchorEl, dbPath) {
  const targetDbPath = dbPath || _valueEditorDbPath(entityPath, anchorEl);
  if (typeof _dbPivotContextFromTarget === 'function') {
    const ctx = _dbPivotContextFromTarget(anchorEl, { entityPath, dbPath: targetDbPath });
    if (ctx) return ctx;
  }
  if (targetDbPath && typeof _dbFindPaneContextForPath === 'function') {
    const ctx = _dbFindPaneContextForPath(targetDbPath);
    if (ctx) return ctx;
  }
  return typeof _currentPaneState === 'function' ? _currentPaneState() : null;
}

function _typedCellControlE2eId(kind, entityPath, propName) {
  const token = (typeof _dbE2eToken === 'function')
    ? _dbE2eToken
    : (value) => String(value == null ? '' : value)
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'item';
  return `db-cell-${token(kind)}-${token(entityPath)}-${token(propName)}`;
}

function _valueEditorLockMessage(dbPath, propName, ctx) {
  return typeof checkColumnEditable === 'function' ? checkColumnEditable(dbPath, propName, ctx) : '';
}

function _valueEditorReload(dbPath, ctx) {
  if (!dbPath || typeof selectDatabase !== 'function') return undefined;
  const reloadCtx = ctx || (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null);
  if (typeof _dbEntityCreateIsEditing === 'function' && _dbEntityCreateIsEditing(reloadCtx)) {
    return typeof _dbReloadAfterEntityCreate === 'function' ? _dbReloadAfterEntityCreate(reloadCtx, dbPath) : undefined;
  }
  return selectDatabase(dbPath, reloadCtx || undefined, { silent: true });
}

function _startNumberValueEdit(span, val, entityPath, propName, dbPath, options = {}) {
  const valueCtx = options.ctx || _valueEditorContext(entityPath, span, dbPath);
  const lockMsg = _valueEditorLockMessage(dbPath, propName, valueCtx);
  if (lockMsg) { showStatus(lockMsg); return; }
  if (span.querySelector('input')) return;
  const historyOptions = { dbPath, ctx: valueCtx,
    historyScope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope,
    onHistoryChanged: options.onHistoryChanged };
  const old = typeof _cellUiValueToString === 'function' ? _cellUiValueToString(val.value) : String(val.value || '');
  const editedTd = span.closest('td');
  const editedRoot = editedTd?.closest?.('.gb-pane') || editedTd?.closest?.('.gb-pane-content') || document;
  const editorSession = {};
  if (editedTd) editedTd._dbInlineEditorSession = editorSession;
  const ownsEditor = () => span.isConnected !== false
    && (!editedTd || (editedTd.isConnected !== false && editedTd._dbInlineEditorSession === editorSession));
  const restoreEditedCellSelection = (afterRender = false) => {
    const restore = () => {
      if (!ownsEditor()) return;
      const focused = document.activeElement;
      if (focused && focused !== document.body && focused !== input && !editedTd?.contains?.(focused)) return;
      const target = typeof _cellUiResolveRenderedCell === 'function'
        ? _cellUiResolveRenderedCell(editedTd, entityPath, propName, editedRoot)
        : editedTd;
      if (target && typeof setActiveCell === 'function') setActiveCell(target, { scroll: false });
    };
    restore();
    if (!afterRender) return;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    setTimeout(restore, 80);
  };
  let input = document.createElement('input');
  input.type = 'number';
  input.className = 'value-input cell-number-input';
  input.value = old;
  input.style.cssText = 'width:100%;padding:2px 4px;background:var(--bg2);color:var(--fg);border:1px solid var(--accent);border-radius:3px;font-size:12px;';
  span.textContent = '';
  span.appendChild(input);
  // 仮想表で表示済みの数値を押した時、入力欄へのフォーカスで先頭列が固定列の裏へ動かないようにする。
  input.focus({ preventScroll: !!editedTd?.closest?.('table')?._dbVirtualRows });
  input.select();
  let done = false;
  let failedDraft = null;
  const restore = () => { span.textContent = old; restoreEditedCellSelection(); };
  const finish = () => {
    if (done) return;
    if (typeof _cellUiRuntimeReadOnly === 'function' && _cellUiRuntimeReadOnly(input)) return;
    done = true;
    const nv = input.value.trim();
    if (nv && !Number.isFinite(Number(nv))) {
      showStatus('数値として保存できません', true);
      restore();
      return;
    }
    if (nv === old) { restore(); return; }
    span.textContent = nv;
    restoreEditedCellSelection();
    const saveRef = { ...val };
    val.value = nv;
    if (!editedTd) span.dataset.valueSaving = '1';
    const save = async () => {
      try {
        await _apiPutValue(saveRef, { new_value: nv });
        delete span.dataset.valueSaving;
        window.MeldexSheetCellRecovery?.clear({ entryPath: entityPath, property: propName,
          candidateIndex: saveRef.candidate_index, value: nv });
        if (failedDraft) window.MeldexSheetCellRecovery?.clear(failedDraft);
        failedDraft = null;
        if (typeof _syncValueRefAfterSave === 'function') _syncValueRefAfterSave(saveRef, val);
        else if (saveRef.file) val.file = saveRef.file;
        if (typeof _dbUndoValue === 'function') _dbUndoValue(propName + ': ' + old + ' → ' + nv, val, old, nv, undefined, undefined, historyOptions);
        if (ownsEditor()) {
          if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(span, entityPath, propName);
          restoreEditedCellSelection(true);
        }
      } catch (e) {
        delete span.dataset.valueSaving;
        failedDraft = window.MeldexSheetCellRecovery?.keep({ dbPath, entryPath: entityPath, property: propName,
          candidateIndex: saveRef.candidate_index, before: old, value: nv });
        if (editedTd) window.MeldexSheetCellRecovery?.render(editedTd, entityPath, propName, valueCtx);
        if (val.value === nv) val.value = old;
        showStatus('保存に失敗: ' + (e?.message || e), true);
        if (ownsEditor() && !editedTd) {
          // Topic/Form columns have no table cell in which to render Sheet recovery.
          // Keep the attempted value beside its retry action without taking focus.
          const attempted = input.value;
          input = input.cloneNode(false);
          input.value = attempted;
          bindInput();
          done = false;
          span.textContent = '';
          span.appendChild(input);
          const error = GBUI.createInlineError({
            message: propName + 'を保存できません。入力した値は保持しています。' + (e?.message || e),
            onRetry: finish,
          });
          error.addEventListener('click', event => event.stopPropagation());
          error.addEventListener('pointerdown', event => event.stopPropagation());
          span.appendChild(error);
        } else if (ownsEditor()) restore();
      }
    };
    if (typeof _cellUiScheduleAfterPaint === 'function') {
      _cellUiScheduleAfterPaint(save);
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(save));
    } else {
      setTimeout(save, 0);
    }
  };
  const bindInput = () => {
    const boundInput = input;
    const commit = () => { if (input === boundInput) finish(); };
    if (typeof attachInlineBlurCommit === 'function') attachInlineBlurCommit(boundInput, commit);
    else boundInput.addEventListener('blur', commit);
    boundInput.addEventListener('keydown', (e) => {
      if (input !== boundInput) return;
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); finish(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); done = true; restore(); }
    });
  };
  bindInput();
}

// 型に応じたセル描画
