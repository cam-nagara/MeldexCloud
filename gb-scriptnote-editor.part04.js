      targetOffset = 0;
    } else {
      let last = null;
      let node;
      while ((node = walker.nextNode())) last = node;
      targetNode = last;
      targetOffset = last ? last.nodeValue.length : 0;
    }
    if (targetNode) {
      range.setStart(targetNode, targetOffset);
      range.collapse(true);
    } else {
      // 空セル: 従来通り要素を指定
      range.selectNodeContents(textEl);
      range.collapse(place === 'start');
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // === 行操作 ===

  _splitRow(textEl, opts) {
    const row = textEl.closest('.sn2-row');
    if (!row) return;
    const rowId = row.dataset.rowId;
    const idx = this.doc.rows.findIndex(r => r.id === rowId);
    if (idx < 0) return;

    // ルビ対応: DOMを同期してからテキストを分割
    // 行追加の最後に一度だけdirty化する。ここで回復用文書を作ると、分割前と
    // 分割後の全体JSON化が同じEnter操作内で重複する。
    this._syncRowFromDom(textEl, { skipUndo: true, skipDirty: true });
    const fullText = this.doc.rows[idx].text;
    const sel = window.getSelection();
    let beforeText = fullText, afterText = '';
    const providedVisibleOffset = Number.isFinite(opts?.visibleOffset) ? opts.visibleOffset : -1;
    if (providedVisibleOffset >= 0 || (sel && sel.isCollapsed && sel.rangeCount > 0)) {
      const visibleOffset = providedVisibleOffset >= 0 ? providedVisibleOffset : this._getTextOffset(textEl);
      if (visibleOffset >= 0) {
        [beforeText, afterText] = _sn2SplitRawTextByVisibleOffset(fullText, visibleOffset);
      }
    }

    this.doc.rows[idx].text = beforeText;

    // タイプ決定: keepRole=trueなら同じタイプ、falseなら空（なし）
    // フィルタで1タイプだけ表示中ならそのタイプを使用
    let newRole = opts?.keepRole ? this.doc.rows[idx].role : '';
    if (this._filterRoles && this._filterRoles.size === 1) {
      newRole = [...this._filterRoles][0];
    }
    let newStatus = this.doc.rows[idx].status || '';
    if (this._filterStatuses && this._filterStatuses.size === 1) {
      newStatus = [...this._filterStatuses][0];
    }
    const newRow = {
      id: `sn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: newRole,
      character: opts?.keepRole ? (this.doc.rows[idx].character || '') : '',
      status: newStatus,
      text: afterText,
      columns: {},
    };
    if (globalThis.GBScriptNoteRoleModel?.assignRowType) {
      const roleValue = opts?.keepRole && !this._filterRoles?.size
        ? (this.doc.rows[idx].typeRef || this.doc.rows[idx].roleRef || newRole)
        : newRole;
      globalThis.GBScriptNoteRoleModel.assignRowType(this.doc, newRow, roleValue);
      globalThis.GBScriptNoteRoleModel.assignRowCharacter(
        this.doc,
        newRow,
        opts?.keepRole ? (this.doc.rows[idx].characterRef || this.doc.rows[idx].character || '') : '',
      );
    }
    this.doc.rows.splice(idx + 1, 0, newRow);
    this._calcCache = null;
    // 横書きでは変更した2行だけを差し替える。縦書きの折返し・絞り込み・まとめ表示など
    // 全体描画が必要な状態は従来の処理へ戻す。
    if (!this._renderSplitRowsIncrementally(row, idx, newRow)) this._render();
    this._markDirty({ skipUndo: true });
    // 新しい行にフォーカス。E2E/高速操作では rAF だけだと次操作が先行するため即時にも反映する。
    const focusNewRow = (again = false) => {
      const newRowEl = this._rowElementById?.(newRow.id)
        || this.host?.querySelector(`.sn2-row[data-row-id="${newRow.id}"]`);
      const newText = newRowEl?.querySelector('.sn2-text');
      if (newText) {
        // 次フレームの再実行時に既に新しい行で入力中なら、キャレットを行頭へ戻さず表示だけ合わせる。
        if (again === true && document.activeElement === newText) {
          if (this._caretSelChangeHandler) this._caretSelChangeHandler();
          return;
        }
        this._focusText(newText, 'start');
        document.dispatchEvent(new Event('selectionchange'));
        if (this._caretSelChangeHandler) this._caretSelChangeHandler();
      }
    };
    focusNewRow();
    requestAnimationFrame(() => focusNewRow(true));
  }

  _renderSplitRowsIncrementally(previousRowEl, rowIndex, newRow) {
    if (!previousRowEl?.isConnected || !this.host) return false;
    if (this.doc.editor?.spreadBorder?.enabled) return false;
    // 折返し表示（横書き・縦書き）と、絞り込み・非表示・まとめ表示の最中は、取り消しと同じ
    // 「変わった行だけ差し替える」処理へ渡す（表示する行の判定と名前の省略はそちらが扱う）。
    const narrowed = !!(this.doc.editor?.mergeDisplay || this._filterRoles || this._filterStatuses
        || (this._hideRoles && this._hideRoles.size)
        || (this._hideStatuses && this._hideStatuses.size));
    // 折返しなしの横書きも同じ処理へ渡す（行番号の読み上げ文を全体描画と同じ形で付ける）。
    if (this.doc.editor?.wrapMode || narrowed || this.doc.editor?.viewMode !== 'vertical') {
      // 縦書きの折返しでの行追加は、従来どおり全体描画に任せる（既存の検査が全体描画を前提にしている）。
      if (this.doc.editor?.wrapMode && this.doc.editor?.viewMode === 'vertical') return false;
      if (!this.doc.rows[rowIndex] || this.doc.rows[rowIndex + 1] !== newRow) return false;
      const previousRows = this.doc.rows.filter(row => row !== newRow);
      // 分割前のセルも作り直す。それ以外の行の参照と画面部品は保持する。
      previousRows[rowIndex] = { ...previousRows[rowIndex] };
      return this._renderRowsIncrementally(previousRows);
    }
    const editorEl = previousRowEl.parentElement;
    if (!editorEl?.classList?.contains('sn2-editor')) return false;
    const oldRow = this.doc.rows[rowIndex];
    if (!oldRow || this.doc.rows[rowIndex + 1] !== newRow) return false;

    const calc = this._calcPagePanel();
    const customCols = this._getCustomColumns();
    const visibleCols = Array.from(previousRowEl.children)
      .map(cell => cell.dataset?.colId)
      .filter(Boolean)
      .map(id => ({ id }));
    const prevRow = rowIndex > 0 ? this.doc.rows[rowIndex - 1] : null;
    const prevCalc = rowIndex > 0 ? calc[rowIndex - 1] : null;
    const rebuiltOld = this._buildRowEl(oldRow, rowIndex, calc[rowIndex], false, prevRow, prevCalc, customCols, visibleCols);
    const newRowEl = this._buildRowEl(newRow, rowIndex + 1, calc[rowIndex + 1], false, oldRow, calc[rowIndex], customCols, visibleCols);
    if (this.doc.editor?.viewMode === 'vertical' && previousRowEl.style.height) {
      rebuiltOld.style.height = previousRowEl.style.height;
      newRowEl.style.height = previousRowEl.style.height;
    }
    previousRowEl.replaceWith(rebuiltOld, newRowEl);
    this._updateGuttersFrom(rowIndex);
    const rowIndexById = new Map(this.doc.rows.map((row, index) => [row.id, index]));
    const customColumnById = new Map(customCols.map(col => [col.id, col]));
    this.host.querySelectorAll('.sn2-row').forEach(rowEl => {
      const currentIndex = rowIndexById.get(rowEl.dataset.rowId);
      if (!Number.isInteger(currentIndex) || currentIndex < rowIndex) return;
      const ordinal = currentIndex + 1;
      const model = this.doc.rows[currentIndex];
      // 値が同じ属性は書かない。
      const setLabel = (target, value) => {
        if (target && target.getAttribute('aria-label') !== value) target.setAttribute('aria-label', value);
      };
      setLabel(rowEl.querySelector('.sn2-row-check'), `行を選択: ${ordinal}`);
      setLabel(rowEl.querySelector('.sn2-text'), `本文、${ordinal}行、タイプ${model?.role || '未設定'}`);
      if (!customColumnById.size) return;
      rowEl.querySelectorAll('.sn2-custom-cell').forEach(cell => {
        const col = customColumnById.get(cell.dataset.colId);
        if (!col) return;
        const control = cell.querySelector('.sn2-custom-input, .sn2-custom-select, .sn2-custom-text');
        setLabel(control, `${col.label || col.id || '列'}列、${ordinal}行`);
      });
    });
    this._adjustRubySpacing();
    const scroll = this.host.querySelector('.sn2-scroll');
    if (scroll) this._setupPanSpacer(scroll, editorEl, this.doc.editor?.viewMode || 'horizontal');
    if (this._path && typeof CommentBadges !== 'undefined') {
      try { CommentBadges.refreshScriptnote(this._path, this.host); } catch {}
    }
    return true;
  }

  // 本文だけの履歴復元と行の分割。書式や見開き区切り線は従来の全体描画へ戻す。
  _renderRowsIncrementally(previousRows) {
    if (!this.host || this.doc.editor?.spreadBorder?.enabled) return false;
    // 折返しなしは横書きだけ扱う（行が見出しの直後に一列に並ぶ）。折返しなしの縦書きは、
    // 行の高さと幅を全体描画の次フレームで整えるので従来の全体描画へ戻す。
    const wrap = !!this.doc.editor?.wrapMode;
    if (wrap ? typeof this._repackWrapForResize !== 'function' : this.doc.editor?.viewMode === 'vertical') return false;
    const editor = this.host.querySelector(wrap ? '.sn2-scroll.sn2-wrap .sn2-editor' : '.sn2-scroll:not(.sn2-wrap) .sn2-editor');
    const group = wrap ? editor?.querySelector('.sn2-column-group') : editor;
    if (!group || (!wrap && editor.querySelector('.sn2-column-group'))) return false;
    // 本文を差し替える前の位置を保持する。途中の配置で読むと不要な再配置と
    // 一時的な縮小による位置の切り詰めが起こる。
    const scroll = editor.closest('.sn2-scroll');
    const previousScroll = { top: scroll.scrollTop, left: scroll.scrollLeft };
    const oldElements = new Map([...editor.querySelectorAll('.sn2-row')].map(row => [row.dataset.rowId, row]));
    const oldModels = new Map(previousRows.map(row => [row.id, row]));
    const oldVisibleRows = previousRows.filter(row => this._isRoleVisible(row));
    const visibleRows = this.doc.rows.filter(row => this._isRoleVisible(row));
    const oldPredecessors = new Map(oldVisibleRows.map((row, index) => [row.id, oldVisibleRows[index - 1]]));
    const indices = new Map(this.doc.rows.map((row, index) => [row.id, index]));
    const mergeDisplay = !!this.doc.editor?.mergeDisplay;
    const mergedNames = (row, previous) => [
      !!(previous && row.role && previous.role === row.role),
      !!(previous && row.character && previous.character === row.character),
    ].join(',');
    if (!this.doc.rows.some(row => oldModels.get(row.id) === row && oldElements.has(row.id))) return false;
    const sample = oldElements.values().next().value;
    // 見出し自体は変えない操作なので、行を差し替える前に寸法を読む。
    // 同じ呼出しの最終段組みまでMapを渡し、差替え途中の全文の再配置を避ける。
    const measurements = new Map();
    const rowHeights = new Map([...oldElements.values()].map(row => [row, row.style.height]));
    if (this._prepareWrapRowHeights?.(measurements) === false) return false;
    const visibleColumns = [...sample.children].map(cell => cell.dataset?.colId).filter(Boolean).map(id => ({ id }));
    const customColumns = this._getCustomColumns();
    const calc = this._calcPagePanel();
    const retainedIds = new Set();
    const rubyRows = new Set();
    const placed = wrap ? null : [];
    visibleRows.forEach((row, visibleIndex) => {
      const index = indices.get(row.id);
      const previousVisible = visibleRows[visibleIndex - 1];
      retainedIds.add(row.id);
      const previous = oldElements.get(row.id);
      // 前行が変わっても名前の省略が同じなら本文を残す。省略が変わる行は作り直す。
      if (previous && oldModels.get(row.id) === row
          && (!mergeDisplay || mergedNames(row, oldPredecessors.get(row.id))
            === mergedNames(row, previousVisible))) { placed?.push(previous); return; }
      const next = this._buildRowEl(row, index, calc[index], mergeDisplay,
        previousVisible || null, previousVisible ? calc[indices.get(previousVisible.id)] : null, customColumns, visibleColumns);
      // 新しい行も接続前に現在の行高へ合わせ、本文を未確定の高さで配置しない。
      // その後の実寸検査は既存の段組み処理で行う。
      if (this.doc.editor?.viewMode === 'vertical') next.style.height = (previous || sample).style.height;
      rubyRows.add(next);
      placed?.push(next);
      if (previous) previous.replaceWith(next);
      else group.appendChild(next);
    });
    for (const [id, element] of oldElements) if (!retainedIds.has(id)) element.remove();
    if (placed) {
      // 折返しなし: 行は見出しの直後に文書の順で並ぶ。位置の合っている行は動かさない。
      const header = editor.querySelector(':scope > .sn2-header');
      let before = null;
      for (const element of placed) {
        const actual = element.previousElementSibling;
        if (before ? actual !== before : (header ? actual !== header : !!actual?.classList?.contains('sn2-row'))) {
          if (before) before.after(element);
          else if (header) header.after(element);
          else editor.prepend(element);
        }
        before = element;
      }
    }
    // 行番号とラベルは「何行目か」で決まる。並びが変わった最初の位置より前の行は触らない。
    // 並びが同じ（本文だけの変更）なら、作り直した行は生成時に正しい値を持つので何もしない。
    let firstMoved = 0;
    const rowCount = this.doc.rows.length;
    while (firstMoved < rowCount && firstMoved < previousRows.length
        && previousRows[firstMoved]?.id === this.doc.rows[firstMoved].id) firstMoved += 1;
    const orderChanged = firstMoved < rowCount || previousRows.length !== rowCount;
    this._updateGuttersFrom(orderChanged ? firstMoved : 0, { movedRowIds: [], documentOrder: true });
    // 読み上げ用ラベルの行番号は、変更位置の近くだけすぐ直し、離れた行は小分けにして後から直す。
    // 全行のラベルを一度に書き換えると、1行追加のたびに文書全体の表示計算が走る。
    if (orderChanged) {
      const customById = new Map(customColumns.map(column => [column.id, column]));
      const immediateEnd = firstMoved + 24;
      // 値が同じ属性は書かない。
      const setLabel = (target, value) => {
        if (target && target.getAttribute('aria-label') !== value) target.setAttribute('aria-label', value);
      };
      editor.querySelectorAll('.sn2-row').forEach(element => {
        const index = indices.get(element.dataset.rowId);
        if (!(index >= firstMoved && index < immediateEnd)) return;
        const row = this.doc.rows[index];
        setLabel(element.querySelector('.sn2-handle'), `${index + 1}行目のメニュー`);
        setLabel(element.querySelector('.sn2-row-check'), `行を選択: ${index + 1}`);
        setLabel(element.querySelector('.sn2-text'), `本文、${index + 1}行、キャラ${row.character || '未設定'}、タイプ${row.role || '未設定'}`);
        if (!customById.size) return;
        element.querySelectorAll('.sn2-custom-cell').forEach(cell => {
          const column = customById.get(cell.dataset.colId);
          const control = cell.querySelector('.sn2-custom-input, .sn2-custom-select, .sn2-custom-text');
          if (column) setLabel(control, `${column.label || column.id || '列'}列、${index + 1}行`);
        });
      });
      if (immediateEnd < rowCount) this._deferRowLabelRenumber?.(immediateEnd);
    }
    this._updateRowSelectionUI?.();
    this._updateRoleCellSelectionUI?.();
    this._updateGridCellSelectionUI?.();
    this._updateTextCellSelectionUI?.();
    // 本文・書式・高さが同じ行は字形の相対位置も同じ。残したDOMの補正を外して
    // 全文を配置し直さず、新しい行と高さが変わった行だけをまとめて測る。
    for (const [row, height] of rowHeights) if (row.isConnected && row.style.height !== height) rubyRows.add(row);
    if (rubyRows.size) this._adjustRubySpacing({
      isConnected: editor.isConnected,
      querySelectorAll: selector => [...rubyRows].flatMap(row => [...row.querySelectorAll(selector)]),
    });
    if (wrap) {
      if (!this._repackWrapForResize(true, measurements, previousScroll)) return false;
    }
    this._setupPanSpacer(scroll, editor, this.doc.editor?.viewMode || 'horizontal');
    if (!wrap) {
      if (scroll.scrollTop !== previousScroll.top) scroll.scrollTop = previousScroll.top;
      if (scroll.scrollLeft !== previousScroll.left) scroll.scrollLeft = previousScroll.left;
    }
    if (this._path && typeof CommentBadges !== 'undefined') {
      try { CommentBadges.refreshScriptnote(this._path, this.host); } catch {}
    }
    const activeCell = this._activeCellRowId && this._getCellElement?.(this._activeCellRowId, this._activeCellColId);
    if (!this._pushUndoSuppressed && activeCell && !activeCell.classList.contains('sn2-cell-active')) this._restoreActiveCellHighlight?.();
    return true;
  }

  _mergeWithPrev(textEl) {
    const row = textEl.closest('.sn2-row');
    if (!row) return;
    let prev = row.previousElementSibling;
    // 折り返しモード: 段の最初の行なら前の段の最後の行を探す
    if (!prev || !prev.classList.contains('sn2-row')) prev = this._findAdjacentRow(row, true);
    if (!prev) return;
    const prevText = prev.querySelector('.sn2-text');
    if (!prevText) return;

    const rowId = row.dataset.rowId;
    const prevId = prev.dataset.rowId;
    const idx = this.doc.rows.findIndex(r => r.id === rowId);
    const prevIdx = this.doc.rows.findIndex(r => r.id === prevId);
    if (idx < 0 || prevIdx < 0) return;

    // ルビ対応: DOM同期してからテキスト結合
    this._syncRowFromDom(prevText, { skipUndo: true });
    this._syncRowFromDom(textEl, { skipUndo: true });
    const cursorPos = this.doc.rows[prevIdx].text.length;
    // 結合前の並びを控え、結合先の行と消える行だけを画面で差し替える（全行を作り直さない）。
    const previousRows = this.doc.rows.slice();
    previousRows[prevIdx] = { ...previousRows[prevIdx] };
    this.doc.rows[prevIdx].text += this.doc.rows[idx].text;
    this.doc.rows.splice(idx, 1);
    this._calcCache = null;
    if (!this._renderRowsIncrementally(previousRows)) this._render();
    this._markDirty({ skipUndo: true });
    // 結合位置にカーソル
    const focusMergedRow = () => {
      const newPrevEl = this.host?.querySelector(`.sn2-row[data-row-id="${prevId}"]`);
      const newPrevText = newPrevEl?.querySelector('.sn2-text');
      if (newPrevText) this._focusTextAt(newPrevText, cursorPos);
    };
    focusMergedRow();
    requestAnimationFrame(focusMergedRow);
  }

  // セル末尾に改行 (\n / <br>) があるかを判定する (DOM 変更なし)
  _hasTrailingLineBreak(textEl) {
    if (!textEl) return false;
    let last = textEl.lastChild;
    while (last && last.nodeType === 3 && last.textContent === '') {
      last = last.previousSibling;
    }
    if (!last) return false;
    if (last.nodeType === 3 && last.textContent.endsWith('\n')) return true;
    if (last.nodeType === 1 && last.tagName === 'BR') return true;
    return false;
  }

  _isTerminalSentinelBrNode(node, root) {
    if (!node || node.nodeType !== 1 || node.tagName !== 'BR' || !root) return false;
    let next = node.nextSibling;
    while (next && next.nodeType === 3 && next.textContent === '') next = next.nextSibling;
    if (next) return false;
    let prev = node.previousSibling;
    while (prev && prev.nodeType === 3 && prev.textContent === '') prev = prev.previousSibling;
    return !!(prev && prev.nodeType === 1 && prev.tagName === 'BR' && root.contains(prev));
  }

  _logicalTextLenWithBr(textEl) {
    if (!textEl) return 0;
    const total = this._textLenWithBr(textEl);
    let last = textEl.lastChild;
    while (last && last.nodeType === 3 && last.textContent === '') last = last.previousSibling;
    return this._isTerminalSentinelBrNode(last, textEl) ? Math.max(0, total - 1) : total;
  }

  // セル末尾の末尾改行 (\n / <br>) を 1 段階ぶん削除する。
  // - 最後の text node の末尾が \n ならそれを削除
  // - 最後の子が <br> なら削除。直前も <br> (sentinel との組) なら両方削除して
  //   可視的な改行が 1 回で消えるようにする
  // 何か削除した場合は true を返す
  _removeTrailingLineBreak(textEl) {
    if (!textEl) return false;
    // 末尾の空 text node を掃除
    let last = textEl.lastChild;
    while (last && last.nodeType === 3 && last.textContent === '') {
      const prev = last.previousSibling;
      last.remove();
      last = prev;
    }
    if (!last) return false;
    // 末尾が \n で終わる text node
    if (last.nodeType === 3 && last.textContent.endsWith('\n')) {
      last.textContent = last.textContent.slice(0, -1);
      return true;
    }
    // 末尾が <br>
    if (last.nodeType === 1 && last.tagName === 'BR') {
      const prev = last.previousSibling;
      last.remove();
      // Shift+Enter は <br> (ユーザー改行) + <br> (sentinel) のペアを作るので、
      // 末尾 <br> の前も <br> ならペアとみなして両方削除する
      if (prev && prev.nodeType === 1 && prev.tagName === 'BR') {
        prev.remove();
      }
      return true;
    }
    return false;
  }

  _mergeWithNext(textEl) {
    const row = textEl.closest('.sn2-row');
    if (!row) return;
    let next = row.nextElementSibling;
    // 折り返しモード: 段の最後の行なら次の段の最初の行を探す
    if (!next || !next.classList.contains('sn2-row')) next = this._findAdjacentRow(row, false);
    if (!next) return;
    const nextText = next.querySelector('.sn2-text');
    if (!nextText) return;

    const rowId = row.dataset.rowId;
    const nextId = next.dataset.rowId;
    const idx = this.doc.rows.findIndex(r => r.id === rowId);
    const nextIdx = this.doc.rows.findIndex(r => r.id === nextId);
    if (idx < 0 || nextIdx < 0) return;

    // ルビ対応: DOM同期してからテキスト結合
    this._syncRowFromDom(textEl, { skipUndo: true });
    this._syncRowFromDom(nextText, { skipUndo: true });
    const cursorPos = this.doc.rows[idx].text.length;
    this.doc.rows[idx].text += this.doc.rows[nextIdx].text;
    this.doc.rows.splice(nextIdx, 1);
    this._calcCache = null;
    this._render();
    this._markDirty({ skipUndo: true });
    const focusMergedRow = () => {
      const newRowEl = this.host?.querySelector(`.sn2-row[data-row-id="${rowId}"]`);
      const newText = newRowEl?.querySelector('.sn2-text');
      if (newText) this._focusTextAt(newText, cursorPos);
    };
    focusMergedRow();
    requestAnimationFrame(focusMergedRow);
  }

  _focusTextAt(textEl, offset) {
    textEl.focus();
    this._setTextOffset(textEl, offset);
    document.dispatchEvent(new Event('selectionchange'));
    if (this._caretSelChangeHandler) this._caretSelChangeHandler();
  }

  // options.movedRowIds: 行の入れ替えなどで動いた行。渡すと、表示が変わらない行は書き直さない
  // （840行のシナリオで Ctrl+矢印 の入れ替えが約0.85秒→ 以後の全行の番号とスタイルを書き直していた。2026-11-21）。
  _updateGuttersFrom(startIdx, options = {}) {
    const moved = options.movedRowIds ? new Set(options.movedRowIds) : null;
    const calc = this._calcPagePanel();
    const cc = this.doc.editor?.countConfig || {};
    const rows = [...this.host.querySelectorAll('.sn2-row')];
    const isVert = this.doc.editor?.viewMode === 'vertical';
    const mergeDisplay = !!this.doc.editor?.mergeDisplay;
    const rowIndexById = new Map(this.doc.rows.map((row, index) => [row.id, index]));
    // 段組み前の差分更新ではDOMがまだ旧順のことがある。絞り込み等の通常経路はDOM順を保つ。
    if (options.documentOrder) rows.sort((a, b) => rowIndexById.get(a.dataset.rowId) - rowIndexById.get(b.dataset.rowId));
    const clearCc = (el) => { delete el.dataset.ccBg; delete el.dataset.ccColor; delete el.dataset.ccWeight; delete el.dataset.ccSize; };
    const setCc = (el, gs) => { if (gs.bgColor) el.dataset.ccBg = gs.bgColor; if (gs.textColor) el.dataset.ccColor = gs.textColor; if (gs.fontWeight) el.dataset.ccWeight = gs.fontWeight; if (gs.fontSize) el.dataset.ccSize = gs.fontSize; };
    const sameGutter = (el, text, gs) => el.textContent === text
      && (el.dataset.ccBg || '') === ((text && gs?.bgColor) || '') && (el.dataset.ccColor || '') === ((text && gs?.textColor) || '')
      && (el.dataset.ccWeight || '') === ((text && gs?.fontWeight) || '') && (el.dataset.ccSize || '') === String((text && gs?.fontSize) || '');
    let prevVisibleCalc = null;
    for (const rowEl of rows) {
      const rowId = rowEl.dataset.rowId;
      const docIdx = rowIndexById.get(rowId) ?? -1;
      if (docIdx < 0) continue;
      const rowCalc = calc[docIdx];
      if (!rowCalc) continue;
      const prevCalc = prevVisibleCalc;
      if (docIdx >= startIdx && (!options.onlyMoved || moved?.has(rowId))) {
        let changed = !moved || moved.has(rowId);
        const gutter = rowEl.querySelector('.sn2-gutter:not(.sn2-gutter2)');
        const gutter2 = rowEl.querySelector('.sn2-gutter2');
        const gutterText = this._formatGutterPrimary(rowCalc);
        const showGutterText = !(mergeDisplay && prevCalc && gutterText === this._formatGutterPrimary(prevCalc));
        const gutter2Text = this._formatGutterSecondary(rowCalc);
        const showGutter2Text = !(mergeDisplay && prevCalc && gutter2Text === this._formatGutterSecondary(prevCalc));
        const primary = { el: gutter, text: showGutterText ? gutterText : '', style: showGutterText ? cc.primaryStyle : null };
        const secondary = { el: gutter2, text: showGutter2Text ? gutter2Text : '', style: showGutter2Text ? cc.secondaryStyle : null };
        for (const part of [primary, secondary]) {
          if (!part.el) continue;
          // 表示が同じなら書き直さない（動いた行を渡された時だけ。従来の呼び出しは全部書き直す）
          if (moved && sameGutter(part.el, part.text, part.style)) continue;
          changed = true;
          part.el.textContent = part.text;
          // 縦書き: 半角英数字を縦中横に再ラップ (textContent 設定で tcy span が消えるため)
          if (isVert) this._wrapTcy(part.el, 'sn2-tcy-wide');
          clearCc(part.el);
          if (part.text && part.style) setCc(part.el, part.style);
        }
        // スタイル再適用（番号が変わった行と動いた行だけ。スタイルは行の位置に依らない）
        const row = this.doc.rows[docIdx];
        if (row && changed) this._applyRowStyle(rowEl, row.role, { guttersOnly: !!moved && !moved.has(rowId) });
      }
      prevVisibleCalc = rowCalc;
    }
  }

  // === タイプ選択メニュー → gb-scriptnote-menu.js に移動 ===

  // === DOM同期 ===

  _beginTextInputUndo(label = '編集') {
    if (!this._textInputUndoOpen) {
      this._pushUndo(label);
      this._textInputUndoOpen = true;
    }
    if (this._textInputUndoTimer) clearTimeout(this._textInputUndoTimer);
    this._textInputUndoTimer = setTimeout(() => {
      this._textInputUndoTimer = null;
      this._textInputUndoOpen = false;
    }, 1000);
  }

  _endTextInputUndo() {
    if (this._textInputUndoTimer) {
      clearTimeout(this._textInputUndoTimer);
      this._textInputUndoTimer = null;
    }
    this._textInputUndoOpen = false;
  }

  _applyInlineTextStyles(textEl, styles) {
    if (!textEl || !Array.isArray(styles) || !styles.length) return;
    const allowed = new Set([
      'color', 'background-color', 'font-weight', 'font-style', 'font-size', 'font-family',
      '-webkit-text-stroke-color', '-webkit-text-stroke-width', 'paint-order',
      'text-decoration', 'text-decoration-line', 'text-decoration-color',
      'border-left', 'border-left-color', 'padding-left',
    ]);
    const sanitizeCss = (rawCss) => {
      const probe = document.createElement('span');
      for (const decl of String(rawCss || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon <= 0) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const val = decl.slice(colon + 1).trim();
        if (allowed.has(prop) && val) probe.style.setProperty(prop, val);
      }
      return probe.style.cssText.trim();
    };
    const collectLeaves = (root) => {
      const leaves = [];
      const visit = (node) => {
        if (node.nodeType === 3) {
          if (node.nodeValue) leaves.push({ kind: 'text', node, len: node.nodeValue.length });
          return;
        }
        if (node.nodeType !== 1) return;
        if (node.tagName === 'BR') {
          leaves.push({ kind: 'br', node, len: 1 });
          return;
        }
        if (node.dataset?.ruby || node.dataset?.manualLink) {
          const len = (node.textContent || '').length;
          if (len > 0) leaves.push({ kind: 'atom', node, len });
          return;
        }
        Array.from(node.childNodes).forEach(visit);
      };
      Array.from(root.childNodes).forEach(visit);
      return leaves;
    };
    for (const item of styles) {
      if (!item || !Number.isInteger(item.start) || !Number.isInteger(item.end) || item.end <= item.start) continue;
      const css = sanitizeCss(item.style);
      if (!css) continue;
      let pos = 0;
      for (const leaf of collectLeaves(textEl)) {
        const leafStart = pos;
        const leafEnd = pos + leaf.len;
        pos = leafEnd;
        const ovStart = Math.max(item.start, leafStart);
        const ovEnd = Math.min(item.end, leafEnd);
        if (ovEnd <= ovStart || leaf.kind === 'br') continue;
        if (leaf.kind === 'text') {
          let target = leaf.node;
          const relStart = ovStart - leafStart;
          const relEnd = ovEnd - leafStart;
          if (relEnd < leaf.len) target.splitText(relEnd);
          if (relStart > 0) target = target.splitText(relStart);
          const wrap = document.createElement('span');
          wrap.style.cssText = css;
          target.parentNode?.insertBefore(wrap, target);
          wrap.appendChild(target);
        } else if (leaf.kind === 'atom') {
          const wrap = document.createElement('span');
          wrap.style.cssText = css;
          leaf.node.parentNode?.insertBefore(wrap, leaf.node);
          wrap.appendChild(leaf.node);
        }
      }
    }
  }

  _syncRowFromDom(textEl, options = {}) {
    const rowId = textEl.dataset.rowId;
    // 照合用の仮の入れ物から呼ばれる時（行の索引を持たない）は、その場で探す。
    const row = typeof this._rowIndexById === 'function'
      ? this.doc.rows[this._rowIndexById(rowId)]
      : this.doc.rows.find(candidate => candidate.id === rowId);
    if (!row) return;
    if (typeof _scriptNotePerfCount === 'function') _scriptNotePerfCount('rowDomSync');
    const styleProps = [
      'color', 'background-color', 'font-weight', 'font-style', 'font-size', 'font-family',
      '-webkit-text-stroke-color', '-webkit-text-stroke-width', 'paint-order',
      'text-decoration', 'text-decoration-line', 'text-decoration-color',
      'border-left', 'border-left-color', 'padding-left',
    ];
    const extractOwnStyle = (el) => {
      if (el.nodeType !== 1 || el.tagName !== 'SPAN') return null;
      if (el.dataset?.autoRuby || el.dataset?.autoLink
          || el.classList?.contains('sn2-tcy') || el.classList?.contains('sn2-tcy-wide')
          || el.classList?.contains('auto-link')) return null;
      if (!el.getAttribute('style')) return null;
      let map = null;
      for (const prop of styleProps) {
        const val = el.style?.getPropertyValue?.(prop)?.trim();
        if (val) {
          if (!map) map = {};
          map[prop] = val;
        }
      }
      return map;
    };
    const styleMapToCss = (map) => {
      if (!map) return '';
      const keys = Object.keys(map).sort();
      return keys.length ? keys.map(k => `${k}: ${map[k]};`).join(' ') : '';
    };
    const styleRuns = [];
    let plainOffset = 0;
    const pushStyleRun = (len, css) => {
      if (len <= 0) return;
      if (css) {
        const prev = styleRuns[styleRuns.length - 1];
        if (prev && prev.end === plainOffset && prev.style === css) prev.end += len;
        else styleRuns.push({ start: plainOffset, end: plainOffset + len, style: css });
      }
      plainOffset += len;
    };
    // ルビスパンを {漢字|ルビ} 形式に変換（自動ルビはスキップ）。
    // プレーンテキスト部分は `\` `{` `|` `}` をエスケープして保存する（復元時に逆変換される）。
    let text = '';
    const walk = (node, inheritedStyle) => {
      if (node.nodeType === 3) {
        const raw = node.textContent || '';
        text += _sn2EscapeScriptNotePlainText(raw);
        pushStyleRun(raw.length, styleMapToCss(inheritedStyle));
        return;
      }
      if (node.nodeType === 1) {
        const ownStyle = extractOwnStyle(node);
        const activeStyle = ownStyle ? { ...(inheritedStyle || {}), ...ownStyle } : inheritedStyle;
        if (node.dataset?.manualLink && node.dataset?.path && typeof this._formatManualLinkMarkup === 'function') {
          const raw = node.textContent || '';
          text += this._formatManualLinkMarkup(raw, node.dataset.path);
          pushStyleRun(raw.length, styleMapToCss(activeStyle));
          return;
        }
        // 自動ルビ・自動リンクはテキストのみ出力（マークアップを保存しない）
        if (node.dataset?.autoRuby || node.dataset?.autoLink) {
          const raw = node.textContent || '';
          text += _sn2EscapeScriptNotePlainText(raw);
          pushStyleRun(raw.length, styleMapToCss(activeStyle));
          return;
        }
        if (node.dataset?.ruby) {
          const raw = node.textContent || '';
          text += `{${_sn2EscapeRubyText(raw)}|${_sn2EscapeRubyText(node.dataset.ruby)}}`;
          pushStyleRun(raw.length, styleMapToCss(activeStyle));
          return;
        }
        if (node.tagName === 'BR') {
          if (!this._isTerminalSentinelBrNode(node, textEl)) {
            text += '\n';
            plainOffset += 1;
          }
          return;
        }
        node.childNodes.forEach(child => walk(child, activeStyle));
      }
    };
    // \u4E2D\u8EAB\u3092\u6D88\u3057\u305F\u30BB\u30EB\u306B\u30D6\u30E9\u30A6\u30B6\u304C\u6B8B\u3059 <br> 1\u500B\u3060\u3051\u306E\u6642\u306F\u7A7A\u306E\u30BB\u30EB\u3068\u3057\u3066\u6271\u3046\uFF08\u6539\u884C\u3068\u3057\u3066\u4FDD\u5B58\u3057\u306A\u3044\uFF09\u3002
    const meaningful = Array.from(textEl.childNodes).filter(n => !(n.nodeType === 3 && n.textContent === ''));
    if (!(meaningful.length === 1 && meaningful[0].nodeType === 1 && meaningful[0].tagName === 'BR')) {
      textEl.childNodes.forEach(child => walk(child, null));
    }
    text = text.replace(/\u00A0/g, ' ');
    const prevStylesJson = Array.isArray(row.textStyles) && row.textStyles.length ? JSON.stringify(row.textStyles) : '';
    const nextStylesJson = styleRuns.length ? JSON.stringify(styleRuns) : '';
    if (row.text !== text || prevStylesJson !== nextStylesJson) {
      const wasEmpty = !row.text;
      const nowEmpty = !text;
      row.text = text;
      if (styleRuns.length) row.textStyles = styleRuns;
      else delete row.textStyles;
      if (wasEmpty !== nowEmpty) this._calcCache = null;
      if (!options.skipDirty) this._markDirty(options.skipUndo ? { skipUndo: true } : {});
    }
  }

  // 行IDから行の位置を引く索引。行の追加・削除・入れ替えは配列を直接書き換えるので、
  // 引いた結果をその場で確かめ、食い違った時だけ作り直す。
  _rowIndexById(rowId) {
    const rows = this.doc?.rows;
    if (!Array.isArray(rows) || !rowId) return -1;
    let map = this._rowIndexMap;
    if (map && this._rowIndexRows === rows) {
      const hit = map.get(rowId);
      if (hit !== undefined && rows[hit]?.id === rowId) return hit;
    }
    map = new Map();
    for (let index = 0; index < rows.length; index += 1) map.set(rows[index]?.id, index);
    this._rowIndexMap = map;
    this._rowIndexRows = rows;
    const found = map.get(rowId);
    return found === undefined ? -1 : found;
  }

  // 本文セルの中身が変わった時だけ、そのセルを「モデルへ写し直す候補」として覚える。
  // 以前は取り消しの記録や保存のたびに全行の本文を読み直していた（1,000行で1回8〜14ms）。
  // 監視はこのエディタの領域だけに限り、閉じる時に止める。
  _startTextDomTracking() {
    const host = this.host;
    if (!host || typeof MutationObserver === 'undefined') return;
    if (this._textDomObserver && this._textDomObserverHost === host) return;
    this._stopTextDomTracking();
    this._textDomPending = new Set(host.querySelectorAll('.sn2-text'));
    this._textDomObserver = new MutationObserver(records => this._collectTextDomRecords(records));
    this._textDomObserver.observe(host, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['style', 'data-ruby', 'data-path', 'data-manual-link', 'data-auto-ruby', 'data-auto-link', 'data-row-id'],
    });
    this._textDomObserverHost = host;
  }

  _stopTextDomTracking() {
    if (this._textDomObserver) {
      try { this._textDomObserver.disconnect(); } catch (_) {}
    }
    this._textDomObserver = null;
    this._textDomObserverHost = null;
    this._textDomPending = null;
  }

  _collectTextDomRecords(records) {
    const pending = this._textDomPending;
    if (!pending || !records) return;
    let last = null;
    for (const record of records) {
      const target = record.target;
      const element = target.nodeType === 1 ? target : target.parentElement;
      if (!element || element === last) continue;
      last = element;
      const text = element.closest('.sn2-text');
      if (text) pending.add(text);
    }
  }

  // 新しく作った行の本文も、作った直後に1度だけモデルと照合する（従来の全行同期と同じ結果にする）。
  _applyRowLabels(index, customById) {
    const row = this.doc?.rows?.[index];
    const element = row && this._rowElementById(row.id);
    if (!element) return;
    // 値が同じ属性は書かない。
    const setLabel = (target, value) => {
      if (target && target.getAttribute('aria-label') !== value) target.setAttribute('aria-label', value);
    };
    setLabel(element.querySelector('.sn2-handle'), `${index + 1}行目のメニュー`);
    setLabel(element.querySelector('.sn2-row-check'), `行を選択: ${index + 1}`);
    setLabel(element.querySelector('.sn2-text'), `本文、${index + 1}行、キャラ${row.character || '未設定'}、タイプ${row.role || '未設定'}`);
    if (!customById.size) return;
    element.querySelectorAll('.sn2-custom-cell').forEach(cell => {
      const column = customById.get(cell.dataset.colId);
      const control = cell.querySelector('.sn2-custom-input, .sn2-custom-select, .sn2-custom-text');
      if (column) setLabel(control, `${column.label || column.id || '列'}列、${index + 1}行`);
    });
  }

  // 変更位置から離れた行のラベルは、手が止まってから小分けに直す。
  _deferRowLabelRenumber(fromIndex) {
    this._rowLabelPendingFrom = Math.min(fromIndex, this._rowLabelPendingFrom ?? fromIndex);
    if (this._rowLabelTimer) clearTimeout(this._rowLabelTimer);
    this._rowLabelTimer = setTimeout(() => this._continueRowLabelRenumber(), 150);
  }

  _continueRowLabelRenumber(all = false) {
    if (this._rowLabelTimer) clearTimeout(this._rowLabelTimer);
    this._rowLabelTimer = null;
    const start = this._rowLabelPendingFrom;
    if (!Number.isInteger(start) || !this.host || !this.doc?.rows) { this._rowLabelPendingFrom = null; return; }
    const customById = new Map(this._getCustomColumns().map(column => [column.id, column]));
    const total = this.doc.rows.length;
    const end = all ? total : Math.min(total, start + 100);
    for (let index = start; index < end; index += 1) this._applyRowLabels(index, customById);
    if (end >= total) { this._rowLabelPendingFrom = null; return; }
    this._rowLabelPendingFrom = end;
    this._rowLabelTimer = setTimeout(() => this._continueRowLabelRenumber(), 30);
  }

  // 後回しにしたラベルの行番号を今すぐ全部直す（検査用。通常は自動で終わる）。
  _flushRowLabelRenumber() {
    this._continueRowLabelRenumber(true);
  }

  // 行IDから画面上の行を引く。生成時に覚えた要素が今も画面にあればそれを返し、
  // 無ければ1回だけ探して覚え直す（全行を並べ直して探さない）。
  _rowElementById(rowId) {
    if (!this.host || !rowId) return null;
    const known = this._rowElById?.get(rowId);
    if (known && known.dataset.rowId === rowId && this.host.contains(known)) return known;
    let found = null;
    for (const candidate of this.host.querySelectorAll('.sn2-row[data-row-id]')) {
      if (candidate.dataset.rowId === rowId) { found = candidate; break; }
    }
    if (!this._rowElById) this._rowElById = new Map();
    if (found) this._rowElById.set(rowId, found);
    else this._rowElById.delete(rowId);
    return found;
  }

  // 選択表示の更新で触る行。選択が少ない時は「選択中の行」だけを返す。
  // 多い時は null を返し、呼び出し側が従来どおり全行を見る。
  _selectionRowElements(rowIds) {
    const ids = rowIds ? [...rowIds] : [];
    if (ids.length > 200) return null;
    const rows = [];
    for (const id of ids) {
      const element = this._rowElementById(id);
      if (element) rows.push(element);
    }
    return rows;
  }

  _noteBuiltRowEl(rowEl) {
    // 全体描画の後処理が付ける読み取り専用の印を、行を個別に作った時にも最初から付ける。
    const handle = rowEl?.querySelector?.('.sn2-handle');
    if (handle && !handle.hasAttribute('aria-disabled')) handle.setAttribute('aria-disabled', this._readOnly ? 'true' : 'false');
    if (rowEl?.dataset?.rowId) {
      const known = this._rowElById || (this._rowElById = new Map());
      // 削除済みの行の要素を持ち続けない。
      if (known.size > (this.doc?.rows?.length || 0) * 2 + 256) {
        for (const [id, element] of known) if (!element.isConnected) known.delete(id);
      }
      known.set(rowEl.dataset.rowId, rowEl);
    }
    if (!this._textDomPending || !rowEl) return;
    const text = rowEl.querySelector('.sn2-text');
    if (text) this._textDomPending.add(text);
  }

  _syncAllFromDom() {
    if (!this.host) return;
    // sync-from-dom の最中に _markDirty → _pushUndo → _syncAllFromDom の再発火ループが
    // 起きないようガードフラグで抑制する
    this._inSyncingFromDom = true;
    try {
      if (!this._textDomObserver || this._textDomObserverHost !== this.host) {
        if (typeof _scriptNotePerfCount === 'function') _scriptNotePerfCount('fullDomSync');
        this.host.querySelectorAll('.sn2-text').forEach(el => this._syncRowFromDom(el));
        return;
      }
      this._collectTextDomRecords(this._textDomObserver.takeRecords());
      const pending = this._textDomPending;
      if (!pending.size) return;
      this._textDomPending = new Set();
      for (const el of pending) {
        if (el.isConnected && this.host.contains(el)) this._syncRowFromDom(el);
      }
    } finally {
      this._inSyncingFromDom = false;
    }
  }

  // B-MANGA と同じJIS系配置・隣接衝突解決をCSS座標へ反映する。
  _adjustRubySpacing(root = this.host) {
    if (!root) return;
    const model = typeof MeldexRubyPresentation !== 'undefined' ? MeldexRubyPresentation : null;
    if (!model) { this._adjustTcyAlignment(root); return; }
    model.refreshRubyNodes({ doc: this.doc, host: root });
    const presentation = model.ensureDocument(this.doc);
    const isVertical = this.doc?.editor?.viewMode === 'vertical';
    // 長い縦書きでは、画面から遠い段はブラウザが配置を省いている。そこのルビを測ると全文の配置を強制するので、
    // 近い段だけを配置し、遠い段は表示域に近づいた時に同じ計算で配置する。
    const longTiers = !!(root.classList?.contains('sn2-long-tiers') || root.querySelector?.('.sn2-long-tiers') || root.closest?.('.sn2-long-tiers'));
    const near = el => !longTiers || el.checkVisibility({contentVisibilityAuto: true});
    const spans = [...root.querySelectorAll('.sn2-text [data-ruby], .sn2-custom-text [data-ruby]')].filter(near);
    if (!spans.length) { this._adjustTcyAlignment(root); return; }
    const z = typeof _getZoom === 'function' ? _getZoom() : 1;
    // 最初の字形測定より前に末尾文字の計測要素も置き、同じ配置計算で測る。
    const suffixCells = [...root.querySelectorAll('.sn2-text[data-after]:not(:empty)')]
      .filter(cell => cell.querySelector('[data-ruby]') && near(cell));
    const suffixProbes = this._prepareAfterTextRubyBoundaries(suffixCells);
    try {
      this._adjustTcyAlignment(root);
      // 配置の計算はノートと共通（MeldexRubyPresentation.layoutRubySpans）。
      model.layoutRubySpans(spans, {
        presentation,
        isVertical,
        zoom: z,
        prefix: '--sn2-ruby',
        cellOf: span => span.closest('.sn2-text, .sn2-custom-text'),
        beforeResolve: (rows, spanToInfo) => this._appendAfterTextRubyBoundaries(rows, spanToInfo, isVertical, z, suffixProbes),
      });
    } finally {
      suffixProbes.forEach(entry => entry?.probe.remove());
    }
  }

  // 後の文字列（data-after）は::afterで描画され重なり解決の対象外だったため、
  // 最終文字のルビが閉じ括弧等に被る不具合があった。占有幅を「動かせない境界」
  // (span:null, minExtent===extent) として同じ行のresolveRubyOverlapsに参加させる。
  _appendAfterTextRubyBoundaries(rows, spanToInfo, isVertical, z, prepared = null) {
    const targets = [];
    this.host.querySelectorAll('.sn2-text[data-after]:not(:empty)').forEach(textEl => {
      const rubySpans = textEl.querySelectorAll('[data-ruby]');
      if (!rubySpans.length) return;
      const info = spanToInfo.get(rubySpans[rubySpans.length - 1]);
      if (!info || info._lineKey === undefined) return;
      targets.push({ textEl, lineKey: info._lineKey });
    });
    const boundaries = this._measureAfterTextRubyBoundaries(targets.map(target => target.textEl), isVertical, z, prepared);
    boundaries.forEach((boundary, index) => {
      if (boundary) rows.get(targets[index].lineKey)?.push(boundary);
    });
  }

  // data-after の実際の描画幅は::afterのため直接測れない。同じフォント文脈の
  // 子要素として一時的に不可視計測し、直後に取り除く（DOM変更は無し扱い）。
  _measureAfterTextRubyBoundary(textEl, isVertical, z) {
    return this._measureAfterTextRubyBoundaries([textEl], isVertical, z)[0];
  }

  _prepareAfterTextRubyBoundaries(textEls) {
    const entries = textEls.map(textEl => {
      const afterText = textEl.dataset.after || '';
      let lastChild = textEl.lastChild;
      // 編集用の空の文字ノードは矩形を持たない。DOMとキャレットを保ったまま、
      // 実際の末尾文字の位置を使う（空ノードを測ると0座標になってしまう）。
      while (lastChild?.nodeType === Node.TEXT_NODE && lastChild.textContent === '') lastChild = lastChild.previousSibling;
      if (!afterText || !lastChild) return null;
      const probe = document.createElement('span');
      probe.textContent = afterText;
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;left:-9999px;top:-9999px;';
      return { textEl, lastChild, probe };
    });
    entries.forEach(entry => { if (entry) entry.textEl.appendChild(entry.probe); });
    return entries;
  }

  _measureAfterTextRubyBoundaries(textEls, isVertical, z, prepared = null) {
    const byCell = prepared ? new Map(prepared.filter(Boolean).map(entry => [entry.textEl, entry])) : null;
    const entries = byCell ? textEls.map(cell => byCell.get(cell) || null) : this._prepareAfterTextRubyBoundaries(textEls);
    let measurements;
    let endRects;
    try {
      endRects = entries.map(entry => {
        if (!entry) return null;
        if (entry.lastChild.nodeType !== Node.TEXT_NODE) return entry.lastChild.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(entry.lastChild);
        range.collapse(false);
        return range.getBoundingClientRect();
      });
      measurements = entries.map(entry => entry ? entry.probe.getBoundingClientRect() : null);
    } finally {
      if (!prepared) entries.forEach(entry => entry?.probe.remove());
    }
    return entries.map((entry, index) => {
      if (!entry) return null;
      const endRect = endRects[index];
      const probeRect = measurements[index];
      const afterSize = (isVertical ? probeRect.height : probeRect.width) / z;
      if (!(afterSize > 0)) return null;
      const parentStart = (isVertical ? endRect.bottom : endRect.right) / z;
      return {
        parentStart,
        parentEnd: parentStart + afterSize,
        parentSpan: afterSize,
        parentCenter: parentStart + afterSize / 2,
        baseEm: 0,
        rubyEm: 0,
        count: 0,
        text: '',
        style: '',
        align: 'start',
        extent: afterSize,
        minExtent: afterSize,
        effectiveLetterSpacing: 0,
        condense: 1,
        gapPx: 0,
        groupId: '__sn2-after-boundary__',
        span: null,
      };
    });
  }

  // このシナリオの自動リンク・自動ルビの状態（ファイルの editor.autoLinks / editor.autoRuby）。
  // 保存していないファイルは、旧版の全体の値を初期値にする。自動ルビのルールを持つ旧ファイルは
  // 今までどおりルールのルビが見えるよう、自動ルビをオンで始める。
  _displayLayerState() {
    const editor = this.doc?.editor || {};
    const layers = typeof globalThis.MeldexDisplayLayers?.registerApp === 'function' ? MeldexDisplayLayers : null;
    if (!layers) return { autoLinks: false, autoRuby: true };
    const hasRules = Array.isArray(this.doc?.rubyRules) && this.doc.rubyRules.some(rule => rule && rule.text && rule.ruby);
    const next = layers.normalizeFileState(
      { autoLinks: editor.autoLinks, autoRuby: editor.autoRuby },
      { autoRubyDefault: hasRules },
    );
    const path = this._path || this.doc?.source?.path || '';
    if (path) layers.setFileState(path, next);
    return next;
  }

  // 自動ルビルールをテキスト要素に適用（表示のみ、data-auto-ruby属性で識別）。
  // 自動ルビがオンのファイルでだけ付ける。辞書のルビ（data-auto-ruby="dict"）は自動リンク側が持つ。
  _applyAutoRuby(textEl) {
    const rules = this.doc?.rubyRules;
    // 既存の自動ルビを除去（再適用時の二重表示を防止）
    textEl.querySelectorAll('[data-auto-ruby]:not([data-auto-ruby="dict"])').forEach(span => {
      span.replaceWith(document.createTextNode(span.textContent));
    });
    textEl.normalize();
    if (textEl._snAiRuby) this._queueAiRuby?.(textEl);
    if (!rules || !rules.length) return;
    if (!this._displayLayerState().autoRuby) return;
    // 既にルビが付いているテキストを避けるため、テキストノードのみを対象にする
    const textNodes = [];
    const collectTextNodes = (node) => {
      if (node.nodeType === 3 && node.textContent) textNodes.push(node);
      else if (node.nodeType === 1 && !node.dataset?.ruby && !node.dataset?.autoRuby) {
        node.childNodes.forEach(collectTextNodes);
      }
    };
    collectTextNodes(textEl);
    for (const tNode of textNodes) {
      let content = tNode.textContent;
      let matched = false;
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      // 全ルールをテキスト内で検索（先に見つかった位置優先）
      while (lastIdx < content.length) {
        let earliest = null;
        for (const rule of rules) {
          if (!rule.text || !rule.ruby) continue;
          const pos = content.indexOf(rule.text, lastIdx);
          if (pos >= 0 && (!earliest || pos < earliest.pos || (pos === earliest.pos && rule.text.length > earliest.rule.text.length))) {
            earliest = { pos, rule };
          }
        }
        if (!earliest) break;
        matched = true;
        if (earliest.pos > lastIdx) frag.appendChild(document.createTextNode(content.slice(lastIdx, earliest.pos)));
        const span = document.createElement('span');
        span.dataset.ruby = earliest.rule.ruby;
        if (['group', 'mono', 'jukugo'].includes(earliest.rule.style)) {
          span.dataset.rubyStyle = earliest.rule.style;
          span.dataset.rubyStyleSource = 'rule';
        }
        span.dataset.autoRuby = 'true';
        span.textContent = earliest.rule.text;
        frag.appendChild(span);
        lastIdx = earliest.pos + earliest.rule.text.length;
      }
      if (matched) {
        if (lastIdx < content.length) frag.appendChild(document.createTextNode(content.slice(lastIdx)));
        tNode.parentNode.replaceChild(frag, tNode);
      }
    }
  }

  // D&D: テキストセルへのファイル/ノードドロップハンドラ
  _setupTextCellDrop(textDiv) {
    textDiv.addEventListener('dragover', (e) => {
      if (this._readOnly || textDiv.getAttribute?.('contenteditable') === 'false') return;
      if (MeldexDnD.isPanelDnD(e.dataTransfer.types, e.ctrlKey)) return;
      if (!e.dataTransfer.types.includes('application/x-meldex-node') &&
          !e.dataTransfer.types.includes('application/x-annotation') &&
          !e.dataTransfer.types.includes('application/x-cal-event') &&
          !e.dataTransfer.types.includes('application/x-meldex-text') &&
          !e.dataTransfer.types.includes('text/plain')) return;
      e.preventDefault();
      e.stopPropagation();
      MeldexDnD.showDropCaret(textDiv, e);
    });
    textDiv.addEventListener('dragleave', (e) => {
      if (!textDiv.contains(e.relatedTarget)) MeldexDnD.hideDropCaret(textDiv);
    });
    textDiv.addEventListener('drop', (e) => {
      if (this._readOnly || textDiv.getAttribute?.('contenteditable') === 'false') {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (MeldexDnD.isPanelDnD(e.dataTransfer.types, e.ctrlKey)) return;
      e.preventDefault();
      e.stopPropagation();
      MeldexDnD.hideDropCaret(textDiv);
      MeldexDnD.setCaretFromPoint(e);

      const nodeData = MeldexDnD.parseMeldexNode(e);
      if (nodeData) {
        if (typeof this._insertLinkResultIntoText === 'function') {
          this._insertLinkResultIntoText(textDiv, null, { type: 'file', name: nodeData.name, path: nodeData.path });
          return;
        }
        // ファイル名テキストを挿入し、linkDict に登録して自動リンク化
        const { name, path } = nodeData;
        this._pushUndo('リンク挿入');
        document.execCommand('insertText', false, name);
        if (typeof linkDict !== 'undefined' && Array.isArray(linkDict)) {
          if (!linkDict.some(d => d.text === name && d.path === path)) {
            linkDict.push({ text: name, path });
          }
        }
        this._syncRowFromDom(textDiv, { skipUndo: true });
        this._applyAutoLinks(textDiv);
        return;
      }

      const annData = e.dataTransfer.getData('application/x-annotation');
      if (annData) {
        // 解析できない時に取り消し履歴だけが積まれないよう、解析を先に済ませる。
        let ann = null;
        try {
          ann = JSON.parse(annData);
        } catch (error) {
          if (typeof showStatus === 'function') showStatus('アノテートの内容を読み取れなかったため挿入しませんでした', true);
          return;
        }
        this._pushUndo('アノテートテキスト挿入');
        document.execCommand('insertText', false, ann?.text || '[メモ]');
        this._syncRowFromDom(textDiv, { skipUndo: true });
        return;
      }

      const calData = e.dataTransfer.getData('application/x-cal-event');
      if (calData) {
        const text = e.dataTransfer.getData('text/plain') || '[イベント]';
        this._pushUndo('イベントテキスト挿入');
        document.execCommand('insertText', false, text);
        this._syncRowFromDom(textDiv, { skipUndo: true });
        return;
      }
      let text = e.dataTransfer.getData('text/plain') || '';
      try {
        const payload = JSON.parse(e.dataTransfer.getData('application/x-meldex-text') || 'null');
        if (typeof payload?.text === 'string') text = payload.text;
      } catch {}
      if (text) {
        this._pushUndo('テキスト挿入');
        document.execCommand('insertText', false, text);
        this._syncRowFromDom(textDiv, { skipUndo: true });
      }
    });
  }

  // 自動リンク（linkDict）をテキスト要素に適用（表示のみ、data-auto-link属性で識別）
  _applyAutoLinks(textEl) {
    if (typeof MeldexAutoLink !== 'undefined') {
      MeldexAutoLink.applyToDom(textEl, this._path || this.doc?.source?.path || '', { state: this._displayLayerState() });
    }
  }

  _markDirty(options = {}) {
    this._detailDataRevision = (this._detailDataRevision || 0) + 1;
    if (this._readOnly) {
      // 詳細パネル等の間接入口が先にモデルを書き換えても、ロック取得時の
      // スナップショットへ戻してdirty化・下書き・PUTを発生させない。
      let restoreError = null;
      if (this._readOnlySnapshot) {
        try {
          this.doc = createScriptNoteDoc(JSON.parse(this._readOnlySnapshot));
          this._calcCache = null;
          this._render();
        } catch (error) {
          restoreError = error;
          console.warn('編集ロック中の表示を元に戻せませんでした:', error);
        }
      }
      if (typeof showStatus === 'function') {
        showStatus(restoreError
          ? `編集ロック中のため変更できません。表示を元に戻せなかったため、シナリオを開き直してください（${restoreError?.message || restoreError}）`
          : '編集ロック中のため変更できません', true);
      }
      return false;
    }
    this._dirty = true;
    // 本体の2秒autosaveより先に、通常編集を回復用ストアへ退避する。
    // 大きい文書の全体JSON化も250msのデバウンス満了後に行い、Enter連打や
    // 連続入力の同期区間で同じ文書を何度も直列化しない。
    if (this._path && this.doc) {
      try {
        const recovery = window.MeldexDraftRecovery;
        const draftDocument = this.doc;
        // 保存・取り消しの記録と同じ変換結果を使い回す（変わっていない行は変換し直さない）。
        const buildDraft = () => scriptNoteSerializedJson(draftDocument);
        if (typeof recovery?.queueDraftFactory === 'function') {
          recovery.queueDraftFactory(this._path, buildDraft, this._lastSavedEtag || '');
        } else {
          // 旧単独版やテスト用モックとの互換性を維持する。
          recovery?.queueDraft?.(this._path, buildDraft(), this._lastSavedEtag || '');
        }
      } catch (_) {
        // 下書き直列化の失敗で編集操作自体を壊さない。本体save()/flush()側でも
        // 失敗時にsaveDraft()をawaitし、閉鎖・遷移を停止する。
      }
    }
    this._scheduleSave();
    // sync-from-dom の最中（= 既に _pushUndo 処理中のフラッシュ経路）では
    // デバウンス undo を仕込み直さない。再発火ループ防止。
    if (this._inSyncingFromDom) return;
    // テキスト入力のundoは500msデバウンス（skipUndo指定時はスキップ）
    if (!options.skipUndo) {
      if (this._undoTimer) clearTimeout(this._undoTimer);
      this._undoTimer = setTimeout(() => { this._undoTimer = null; this._pushUndo('編集'); }, 500);
    }
  }

  _scheduleSave() {
    // 自動の版記録への「変更あり」の印は、保存待ちの始まりと保存の開始時（save）に付ける。
    // 1文字ごとに付け直すと、そのたびにブラウザの保存領域を読み書きする。
    if (!this._saveTimer && typeof markAutoVersionDirty === 'function') markAutoVersionDirty(this._path, 'file');
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.save(); }, 2000);
  }

  // === Undo/Redo → gb-scriptnote-history.js に移動 ===

  // === 行の複数選択 → gb-scriptnote-selection.js に移動 ===

  // === 詳細パネル → gb-scriptnote-detail.js に移動 ===
  // === 列リサイズ・カスタム列 → gb-scriptnote-columns.js に移動 ===

  // === フィルタ → gb-scriptnote-filter.js に移動 ===

  // === ルビ ===

  _insertRuby() {
    const context = this._rubySelectionContext();
    if (!context) return;
    // 書式ポップアップの selectionchange 再表示を抑止し、ルビ専用UIだけを開く。
    if (typeof window.GBTextSelectionFormat?.suppressFor === 'function') {
      window.GBTextSelectionFormat.suppressFor(1200);
    } else if (typeof window.GBTextSelectionFormat?.close === 'function') {
      window.GBTextSelectionFormat.close();
    }
    this._openLegacyRubyPopup(context);
  }

  // ルビ挿入可能な選択状態なら { sel, range, text, textEl } を返す（単一テキストセル内の非空選択のみ）
  _rubySelectionContext() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const range = sel.getRangeAt(0);
    const textEl = range.startContainer.closest?.('.sn2-text') || range.startContainer.parentElement?.closest?.('.sn2-text');
    if (!textEl || !this._rangeWithinElement(range, textEl)) return null;
    return { sel, range, text, textEl };
  }

  _selectedRubySpan(range, textEl) {
    if (!range || !textEl) return null;
    const start = range.startContainer?.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer?.parentElement;
    const end = range.endContainer?.nodeType === Node.ELEMENT_NODE
      ? range.endContainer
      : range.endContainer?.parentElement;
    const startSpan = start?.closest?.('[data-ruby]') || null;
    const endSpan = end?.closest?.('[data-ruby]') || null;
    if (!startSpan || startSpan !== endSpan || !textEl.contains(startSpan)) return null;
    return range.toString().trim() === String(startSpan.textContent || '').trim() ? startSpan : null;
  }

  // 選択範囲をルビスパンへ置き換えて保存・表示を更新する（レガシーポップアップと
  // 書式設定ポップアップ内ルビ入力の共通経路）。挿入できたら true
  _applyRubyToSelection(range, textEl, ruby, addRule) {
    if (!range || !textEl || !ruby) return false;
    const text = range.toString().trim();
    if (!text) return false;
    this._pushUndo('ルビ追加');
    let rubyNode = this._selectedRubySpan(range, textEl);
    if (rubyNode && !rubyNode.dataset.autoRuby && !rubyNode.dataset.autoLink) {
      rubyNode.dataset.ruby = ruby;
    } else {
      // 選択範囲を削除してルビスパンを挿入（インラインstyleはCSSに任せる）
      range.deleteContents();
      rubyNode = document.createElement('span');
      rubyNode.dataset.ruby = ruby;
      rubyNode.textContent = text;
      range.insertNode(rubyNode);
      // 自動装飾の中に手入力を残すと、本文同期時に自動装飾ごと読みが消える。
      // 一部分だけを選択した場合にも、前後の文字と新しい手動ルビを残す。
      let wrapper = rubyNode.parentElement?.closest('[data-auto-ruby], [data-auto-link]');
      while (wrapper && textEl.contains(wrapper)) {
        wrapper.replaceWith(...wrapper.childNodes);
        wrapper = rubyNode.parentElement?.closest('[data-auto-ruby], [data-auto-link]');
      }
    }
    // insertNodeが作る空テキストノードを除去して改行を防止
    textEl.normalize();
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      const newRange = document.createRange();
      newRange.setStartAfter(rubyNode);
      newRange.collapse(true);
      sel.addRange(newRange);
    }
    // DOMからrow.textに同期（ルビマークアップ {漢字|ルビ} をrow.textに保存）
    this._syncRowFromDom(textEl, { skipUndo: true });
    // 自動ルビルールにも追加
    if (addRule) {
      if (!this.doc.rubyRules) this.doc.rubyRules = [];
      const exists = this.doc.rubyRules.some(r => r.text === text && r.ruby === ruby);
      if (!exists) this.doc.rubyRules.push({ text, ruby, auto: true });
    }
    this._markDirty({ skipUndo: true });
    if (typeof MeldexRubyPresentation !== 'undefined') MeldexRubyPresentation.refreshRubyNodes(this);
    this._adjustRubySpacing();
    return true;
  }

  _openLegacyRubyPopup(context) {
    const { range, text, textEl } = context;
    if (typeof this._closeRubyPopup === 'function') this._closeRubyPopup({ restoreFocus: false });
    // ルビ入力ポップアップ
    const popup = document.createElement('div');
    popup.className = 'sn2-header-popup sn2-ruby-popup';
    popup.dataset.e2eId = 'sn2-ruby-popup';
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-modal', 'false');
    popup.setAttribute('aria-labelledby', 'sn2-ruby-label');

    const title = document.createElement('div');
    title.id = 'sn2-ruby-label';
    title.className = 'sn2-ruby-popup-title';
    title.dataset.e2eId = 'sn2-ruby-label';
    const existingRuby = this._selectedRubySpan(range, textEl);
    title.textContent = `「${text.slice(0, 20)}」のルビを${existingRuby ? '編集' : '追加'}`;

    const mainRow = document.createElement('div');
    mainRow.className = 'sn2-ruby-popup-main';
    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'sn2-ruby-input';
    input.className = 'gb-input-sm sn2-ruby-popup-input';
    input.dataset.e2eId = 'sn2-ruby-input';
    input.placeholder = 'ルビを入力...';
    input.value = existingRuby ? String(existingRuby.dataset.ruby || '') : '';
    input.setAttribute('aria-label', '選択文字のルビ');
    // 開くと同時に自動フォーカスされるため、フォーカス由来のツールチップは出さない
    input.setAttribute('data-gb-tooltip-disabled', 'true');
    const okButton = document.createElement('button');
    okButton.type = 'button';
    okButton.id = 'sn2-ruby-ok';
    okButton.className = 'gb-btn gb-btn-sm gb-btn-primary primary sn2-ruby-popup-ok';
    okButton.dataset.e2eId = 'sn2-ruby-ok';
    okButton.textContent = existingRuby ? '更新' : '追加';
    mainRow.append(input, okButton);

    const optionRow = document.createElement('div');
    optionRow.className = 'sn2-ruby-popup-options';
    const addRuleLabel = document.createElement('label');
    addRuleLabel.className = 'gb-check sn2-ruby-popup-check';
    addRuleLabel.dataset.e2eId = 'sn2-ruby-add-rule-label';
    const addRuleInput = document.createElement('input');
    addRuleInput.type = 'checkbox';
    addRuleInput.id = 'sn2-ruby-add-rule';
    addRuleInput.className = 'gb-checkbox';
    addRuleInput.dataset.e2eId = 'sn2-ruby-add-rule';
    const addRuleText = document.createElement('span');
    addRuleText.textContent = '自動ルビルールにも追加';
    addRuleLabel.append(addRuleInput, addRuleText);
    const autoButton = document.createElement('button');
    autoButton.type = 'button';
    autoButton.id = 'sn2-ruby-auto';
    autoButton.className = 'gb-btn gb-btn-sm gb-btn-quiet sn2-ruby-popup-auto';
    autoButton.dataset.e2eId = 'sn2-ruby-auto';
    autoButton.textContent = '読み取得';
    // 選択時書式ポップアップのルビ行と同じ並び（読み取得 → ルール追加）に揃える
    optionRow.append(autoButton, addRuleLabel);
    popup.append(title, mainRow, optionRow);
    const rr = range.getBoundingClientRect();
    // 「シートに登録」: 選択中の文字列とルビを、ふりがな列のあるシートへ登録する（ノートと共通の部品）
    const sheetRegister = window.MeldexRubySheetRegister;
    if (typeof sheetRegister?.attach === 'function') {
      sheetRegister.attach(popup, {
        getText: () => text,
        getRuby: () => input.value,
        rubyInput: input,
        getPath: () => this._path || '',
        reposition: () => { if (popup.isConnected) positionPopup(popup, rr); },
        close: () => closeRubyPopup(),
      });
    }
    const isSheetDialogOpen = () => !!sheetRegister?.isBusy?.(popup);
    popup.style.cssText += 'position:fixed;z-index:10000;min-width:240px;';
    positionPopup(popup, rr);
    input.focus();
    let closeHandler = null;
    let keyHandler = null;
    const restoreFocus = () => {
      if (!textEl?.isConnected) return;
      // 遅延実行の間に別のポップアップ等がフォーカスを取った場合は奪い返さない
      const ae = document.activeElement;
      if (ae && ae !== document.body && ae !== textEl && !textEl.contains(ae)) return;
      try { textEl.focus({ preventScroll: true }); }
      catch { textEl.focus(); }
    };
    const closeRubyPopup = (options = {}) => {
      if (typeof window.GBTextSelectionFormat?.suppressFor === 'function') {
        window.GBTextSelectionFormat.suppressFor(800);
      }
      popup.remove();
      if (closeHandler) document.removeEventListener('pointerdown', closeHandler);
      if (keyHandler) window.removeEventListener('keydown', keyHandler, true);
      if (this._rubyPopup === popup) {
        this._rubyPopup = null;
        this._closeRubyPopup = null;
      }
      if (options.restoreFocus !== false) {
        restoreFocus();
        requestAnimationFrame(restoreFocus);
      }
    };
    this._rubyPopup = popup;
    this._closeRubyPopup = closeRubyPopup;
    const apply = (ruby) => {
      if (!ruby) { closeRubyPopup(); return; }
      this._applyRubyToSelection(range, textEl, ruby, addRuleInput.checked);
      closeRubyPopup();
    };
    okButton.addEventListener('click', () => apply(input.value.trim()));
    input.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        apply(input.value.trim());
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeRubyPopup();
      }
    });
    autoButton.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/ruby?text=' + encodeURIComponent(text));
        if (res?.ruby) input.value = res.ruby;
        else if (typeof showStatus === 'function') showStatus('この語の読みは設定に登録されていません', true);
      } catch (err) {
        if (typeof showStatus === 'function') showStatus('自動ルビエラー: ' + err.message, true);
      }
    });
    closeHandler = (ev) => {
      // シート登録のダイアログ（フォルダ選択・確認）を操作中は閉じない
      if (isSheetDialogOpen()) return;
      if (!popup.contains(ev.target)) closeRubyPopup();
    };
    keyHandler = (ev) => {
      if (isSheetDialogOpen()) return;
      // Tab / Shift+Tab はポップアップ内の項目切り替え（選択時書式ポップアップと同じ挙動）
      if (ev.key === 'Tab') {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof gbCyclePopupFocus === 'function') gbCyclePopupFocus(popup, ev.shiftKey);
        return;
      }
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      closeRubyPopup();
    };
    window.addEventListener('keydown', keyHandler, true);
    setTimeout(() => document.addEventListener('pointerdown', closeHandler), 0);
  }

  // === 破棄 ===

  destroy() {
    this._stopAiRuby?.();
    this._panSpacerLayout = null;
    this._closeRoleMenu();
    if (typeof this._closeRubyPopup === 'function') this._closeRubyPopup({ restoreFocus: false });
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._undoTimer) { clearTimeout(this._undoTimer); this._undoTimer = null; }
    if (this._textInputUndoTimer) { clearTimeout(this._textInputUndoTimer); this._textInputUndoTimer = null; }
    if (typeof this._teardownWrapResizeObserver === 'function') this._teardownWrapResizeObserver();
    this._stopTextDomTracking();
    if (this._rowLabelTimer) clearTimeout(this._rowLabelTimer);
    this._rowLabelTimer = null;
    this._rowLabelPendingFrom = null;
    if (typeof this._stopRowBulkBarGuard === 'function') this._stopRowBulkBarGuard();
    const coordinator = window.MeldexDocumentSaveCoordinator;
    if (this._path && coordinator) coordinator.unregisterParticipant(coordinator.documentKeyForPath(this._path), this);
    // エディタレジストリから除去
    if (typeof _sn2Editors !== 'undefined') {
      const registeredPath = this._sn2RegisteredPath || this._path;
      const registeredScopeId = this._sn2RegisteredScopeId || this._historyScopeId;
      if (registeredPath && _sn2Editors[registeredPath] === this) delete _sn2Editors[registeredPath];
      if (registeredScopeId && _sn2Editors[registeredScopeId] === this) delete _sn2Editors[registeredScopeId];
    }
    if (this._caretSelChangeHandler) { document.removeEventListener('selectionchange', this._caretSelChangeHandler); this._caretSelChangeHandler = null; }
    if (this._copyHandler) { document.removeEventListener('copy', this._copyHandler); this._copyHandler = null; }
    if (typeof this._dragSelectionDocCleanup === 'function') {
      this._dragSelectionDocCleanup();
      this._dragSelectionDocCleanup = null;
    }
    // document.body上のフロートバー・一時UIを除去
    document.querySelectorAll('.sn2-row-bulk-bar, .gb-fmt-popup--bulk-edit, .sn2-drag-select-rect').forEach(el => el.remove());
    // セル範囲選択の表示クラスを除去（セル要素自体は残す。他インスタンスに影響しないようhost配下に限定）
    this.host?.querySelectorAll('.sn2-text-cell-selected, .sn2-grid-cell-selected').forEach(el => {
      el.classList.remove('sn2-text-cell-selected', 'sn2-grid-cell-selected');
    });
    if (this.host) this.host.innerHTML = '';
    this._bound = false;
  }
}

// 未表示のファイルは通常のrename APIへ委譲する。表示中の文書は自動保存と
// 同じ参加者で直列化し、タイトル変更だけで別ペインの古い本文をrebaseしない。
window.MeldexScriptNoteTitleSave = async function (body, preferredEditor = null) {
  if (typeof _sn2Editors === 'undefined') return null;
  const normalize = value => String(value || '').replace(/\\/g, '/');
  const path = String(body.old_path || '');
  const active = typeof _sn2GetActiveEditor === 'function' ? _sn2GetActiveEditor() : null;
  const editor = [preferredEditor, active, ...new Set(Object.values(_sn2Editors))].find(item =>
    item?.doc && normalize(item._path) === normalize(path));
  if (!editor) return null;
  if (editor._readOnly) throw new Error('編集ロック中のため名前を変更できません');
  const title = String(body.new_name || '').trim();
  if (!title) throw new Error('名前を入力してください');
  editor._syncAllFromDom();
  if (editor.doc.title !== title) {
    editor._pushUndo('タイトル変更');
    editor.doc.title = title;
    editor._markDirty();
  }
  if (await editor.flush() === false) throw new Error('名前を保存できませんでした。編集内容は保持しています');
  // etagを全参加者へ配らない。保存した参加者だけが新revisionを取得済み。
  return { ok: true, new_path: path, new_name: title, title_only: true,
    file_id: typeof _pathToFileId === 'function' ? _pathToFileId(path) : '' };
};

// Clip Studio / SEP 連携は gb-scriptnote-clipstudio.js に分離

function _sn2PreserveDraftsForUnload(event) {
  if (typeof _sn2Editors === 'undefined') return;
  const editors = new Set(Object.values(_sn2Editors));
  let preserved = true;
  for (const editor of editors) {
    if (typeof editor?.preserveDraftForUnload === 'function' && !editor.preserveDraftForUnload()) preserved = false;
  }
  if (!preserved && event.type !== 'pagehide') {
    event.preventDefault();
    event.returnValue = '';
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener?.('beforeunload', _sn2PreserveDraftsForUnload);
  window.addEventListener?.('pagehide', _sn2PreserveDraftsForUnload);
}
