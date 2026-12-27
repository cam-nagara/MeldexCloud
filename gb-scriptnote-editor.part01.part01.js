/* gb-scriptnote-editor.js: 軽量シナリオエディタ v2
   シナリオエンジンに依存しない、Word方式の段落ベースエディタ */

/* ================================
   ルビマークアップのエスケープ
   ================================
   ルビ表記 {漢字|ルビ} と、ユーザーが入力した生の `{` `|` `}` を区別するために
   エスケープ機構を使う。保存時: 生の `\ { | }` を `\\ \{ \| \}` に置き換え。
   復元時: 逆変換する。古いデータ（エスケープなし）も引き続き解釈できるよう、
   正規表現は \{x\|y\} と {x|y} の両方のパターンを受け付ける。 */
function _sn2EscapeRubyText(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/([\\{|}])/g, '\\$1');
}
function _sn2UnescapeRubyText(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/\\([\\{|}])/g, '$1');
}
// ルビマークアップ用の正規表現パターン。内部文字として \{ \| \} \\ のエスケープを許容する
const _SN2_RUBY_PATTERN = '\\{((?:\\\\[\\\\{|}]|[^{|}\\\\])+)\\|((?:\\\\[\\\\{|}]|[^{|}\\\\])+)\\}';
const _SN2_MANUAL_LINK_PATTERN = '\\[((?:\\\\.|[^\\]])+)\\]\\(ml:([^)]+)\\)';
function _sn2NewRubyRegex() { return new RegExp(_SN2_RUBY_PATTERN, 'g'); }
function _sn2NewVisibleMarkupRegex() { return new RegExp(_SN2_RUBY_PATTERN + '|' + _SN2_MANUAL_LINK_PATTERN, 'g'); }
function _sn2EscapeScriptNotePlainText(s) {
  if (typeof s !== 'string') return '';
  return _sn2EscapeRubyText(s).replace(new RegExp(_SN2_MANUAL_LINK_PATTERN, 'g'), (matched) => {
    return matched.replace(/([\[\]])/g, '\\$1');
  });
}
function _sn2UnescapeScriptNotePlainText(s) {
  if (typeof s !== 'string') return '';
  return _sn2UnescapeRubyText(s.replace(/\\([\[\]])/g, '$1'));
}
function _sn2DecodeManualLinkLabel(label) {
  return _sn2UnescapeRubyText(String(label || '').replace(/\\([\[\]\\])/g, '$1'));
}
function _sn2BuildManualLinkMarkup(label, target) {
  const safeLabel = _sn2EscapeRubyText(String(label || '')).replace(/([\\\[\]])/g, '\\$1');
  const encodedTarget = encodeURIComponent(String(target || ''))
    .replace(/[()]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `[${safeLabel}](ml:${encodedTarget})`;
}
// 本文中のルビをプレーンテキストに変換（エスケープの逆変換も行う）
function _sn2StripRubyToPlain(s) {
  if (typeof s !== 'string') return '';
  return _sn2UnescapeScriptNotePlainText(
    s
      .replace(new RegExp(_SN2_MANUAL_LINK_PATTERN, 'g'), (_m, label) => _sn2DecodeManualLinkLabel(label))
      .replace(_sn2NewRubyRegex(), (_m, kanji) => kanji)
  );
}

function _sn2SplitEscapedPlainSegment(raw, visibleOffset) {
  if (visibleOffset <= 0) return ['', raw];
  let rawIndex = 0;
  let visibleIndex = 0;
  while (rawIndex < raw.length && visibleIndex < visibleOffset) {
    const ch = raw[rawIndex];
    const next = raw[rawIndex + 1];
    if (ch === '\\' && next && '\\{|}[]'.includes(next)) rawIndex += 2;
    else rawIndex += 1;
    visibleIndex += 1;
  }
  return [raw.slice(0, rawIndex), raw.slice(rawIndex)];
}

function _sn2BuildRubyMarkup(base, ruby) {
  if (!base) return '';
  if (!ruby) return _sn2EscapeScriptNotePlainText(base);
  return `{${_sn2EscapeRubyText(base)}|${_sn2EscapeRubyText(ruby)}}`;
}

function _sn2CollectVisibleSegments(raw) {
  const segments = [];
  const re = _sn2NewVisibleMarkupRegex();
  let last = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    if (match.index > last) segments.push({ type: 'plain', raw: raw.slice(last, match.index) });
    if (match[1] != null) {
      segments.push({
        type: 'ruby',
        raw: match[0],
        plain: _sn2UnescapeRubyText(match[1]),
        ruby: _sn2UnescapeRubyText(match[2]),
      });
    } else {
      let target = match[4] || '';
      try { target = decodeURIComponent(target); } catch {}
      segments.push({
        type: 'manual-link',
        raw: match[0],
        plain: _sn2StripRubyToPlain(_sn2DecodeManualLinkLabel(match[3])),
        target,
      });
    }
    last = match.index + match[0].length;
  }
  if (last < raw.length) segments.push({ type: 'plain', raw: raw.slice(last) });
  return segments;
}

function _sn2SplitRawTextByVisibleOffset(rawText, visibleOffset) {
  const raw = String(rawText || '');
  let remaining = Math.max(0, Number(visibleOffset) || 0);
  let before = '';
  let after = '';
  let done = false;
  const segments = _sn2CollectVisibleSegments(raw);
  segments.forEach((segment) => {
    if (done) {
      after += segment.raw;
      return;
    }
    const plain = (segment.type === 'ruby' || segment.type === 'manual-link')
      ? segment.plain
      : _sn2UnescapeScriptNotePlainText(segment.raw);
    const len = plain.length;
    if (remaining <= 0) {
      after += segment.raw;
      done = true;
      return;
    }
    if (remaining >= len) {
      before += segment.raw;
      remaining -= len;
      return;
    }
    if (segment.type === 'ruby') {
      const baseBefore = plain.slice(0, remaining);
      const baseAfter = plain.slice(remaining);
      const ruby = segment.ruby || '';
      const rubySplit = plain.length ? Math.round((ruby.length * remaining) / plain.length) : 0;
      before += _sn2BuildRubyMarkup(baseBefore, ruby.slice(0, rubySplit));
      after += _sn2BuildRubyMarkup(baseAfter, ruby.slice(rubySplit));
    } else if (segment.type === 'manual-link') {
      const labelBefore = plain.slice(0, remaining);
      const labelAfter = plain.slice(remaining);
      before += labelBefore ? _sn2BuildManualLinkMarkup(labelBefore, segment.target) : '';
      after += labelAfter ? _sn2BuildManualLinkMarkup(labelAfter, segment.target) : '';
    } else {
      const [segBefore, segAfter] = _sn2SplitEscapedPlainSegment(segment.raw, remaining);
      before += segBefore;
      after += segAfter;
    }
    done = true;
  });
  return [before, after];
}

function _sn2ReplaceRawTextByVisibleRange(rawText, startOffset, endOffset, replacement) {
  const [prefixAndMatch, after] = _sn2SplitRawTextByVisibleOffset(rawText, endOffset);
  const [before] = _sn2SplitRawTextByVisibleOffset(prefixAndMatch, startOffset);
  return before + _sn2EscapeScriptNotePlainText(String(replacement || '')) + after;
}

// ファイル保存後の削除・復元を順番に反映する。保存拒否ではここへ来ない。
// このエディタの行削除で孤児になったコメントだけを戻し、元から孤児のものは保つ。
function _sn2QueueRowCommentSync(editor, path, removed, added) {
  const states = editor._rowCommentStates ||= new Map();
  const key = editor.doc?.meldex?.document_id || path;
  if (!states.has(key) && !removed.length) return Promise.resolve();
  if (!states.has(key)) states.set(key, { removed: new Set(), restored: new Set(), ids: new Map() });
  const state = states.get(key);
  const matches = (row, id) => {
    let ref = row.target_ref;
    try { if (typeof ref === 'string') ref = JSON.parse(ref); } catch (_) { return false; }
    if (!ref || row.type !== 'comment') return false;
    const sameFile = String(ref.file || path).replace(/\\/g, '/') === String(path).replace(/\\/g, '/');
    return sameFile && ((row.target_kind === 'scriptnote_line' && ref.lineId === id)
      || (ref.container?.kind === 'scriptnote_line' && ref.container.id === id));
  };
  const orphaned = row => row.orphan === true || Number(row.orphan) === 1;
  const run = async () => {
    for (const id of removed) { state.removed.add(id); state.restored.delete(id); }
    for (const id of added) {
      if (state.ids.has(id) || state.removed.has(id)) state.restored.add(id);
      state.removed.delete(id);
    }
    if (!state.removed.size && !state.restored.size) return;
    const result = await apiFetch('/annotations?target=' + encodeURIComponent(path) + '&type=comment', { silentError: true, skipBrowseCache: true });
    const rows = Array.isArray(result) ? result : (result?.annotations || result?.items || []);
    for (const id of [...state.removed]) {
      const ids = state.ids.get(id) || new Set();
      for (const row of rows) if (matches(row, id) && !orphaned(row)) ids.add(String(row.id));
      state.ids.set(id, ids);
      await apiPost('/annotations/orphan-by-target', {
        target_kind: 'scriptnote_line', target_file: path, item_id: id, cascade_container: true,
      }, { silentError: true });
      state.removed.delete(id);
    }
    for (const id of [...state.restored]) {
      const ids = state.ids.get(id) || new Set();
      for (const row of rows) {
        if (!ids.has(String(row.id)) || !matches(row, id) || !orphaned(row)) continue;
        await apiPut('/annotations/' + encodeURIComponent(row.id), {
          orphan: 0, orphaned_at: null, expected_modified: row.modified || row.modified_at || '',
        }, { silentError: true });
      }
      state.restored.delete(id);
    }
    if (typeof CommentBadges !== 'undefined' && editor._path === path && editor.host) {
      CommentBadges.invalidate(path);
      CommentBadges.refreshScriptnote(path, editor.host);
    }
  };
  editor._rowCommentSync = (editor._rowCommentSync || Promise.resolve()).then(run).catch(error => {
    console.warn('行のコメントを整理できませんでした:', error);
    if (typeof showStatus === 'function') showStatus(`シナリオは保存しましたが、コメント${state.removed.size + state.restored.size}件を整理できませんでした（${error?.message || error}）`, true);
  });
  return editor._rowCommentSync;
}

class ScriptNoteEditor {
  constructor(hostEl) {
    this.host = hostEl;
    if (this.host) this.host.__meldexScriptNoteEditor = this;
    this.doc = null;
    this._path = '';
    // 工程2-C項目3: 読込時に受け取ったetag（保存コーディネーター経由のif_match_etag送信に使う）。
    this._lastSavedEtag = '';
    this._lastSavedTransportRevision = '';
    this._dirty = false;
    this._readOnly = false;
    this._readOnlySnapshot = '';
    this._readOnlyDisabledState = new WeakMap();
    this._saveTimer = null;
    this._bound = false;
    this._roleMenu = null;
    this._roleMenuRow = null;
    this._roleMenuCloseHandler = null;
    this._calcCache = null;
    this._undoTimer = null;
    this._lastPushedSnap = '';
    this._pushUndoSuppressed = false;
    this._textInputUndoOpen = false;
    this._textInputUndoTimer = null;
    this._wrapResizeObserver = null;
    this._wrapResizeRaf = null;
    this._wrapResizeTimer = null;
    this._wrapResizeWindowHandler = null;
    this._wrapResizeInterval = null;
    this._wrapResizeLastSize = 0;
    this._gridCellSelection = new Set();
    this._gridCellAnchor = null;
  }

  // === ドキュメント操作 ===

  _canKeepRenderedEditingText() {
    if (!this.host || !Array.isArray(this.doc?.rows) || this._imeComposing
        || (this._activeCellColId && this._activeCellColId !== '_text')
        || typeof this._syncRowFromDom !== 'function') return false;
    const active = document.activeElement;
    if (active && this.host.contains(active) && active.closest?.('.sn2-custom-cell')) return false;
    // 保存と同じルビ・リンク・改行の解釈で照合する。同期先は行の複製に限定し、
    // 現在の本文・dirty・履歴・保存待ちを変更しない。
    const byId = new Map(this.doc.rows.map(row => [row.id, row]));
    if (byId.size !== this.doc.rows.length) return false;
    const probe = {
      doc: { rows: [] },
      _formatManualLinkMarkup: this._formatManualLinkMarkup?.bind(this),
      _isTerminalSentinelBrNode: this._isTerminalSentinelBrNode?.bind(this),
    };
    try {
      for (const text of this.host.querySelectorAll('.sn2-text')) {
        const row = byId.get(text.dataset.rowId);
        if (!row) return false;
        const copy = { ...row }; probe.doc.rows = [copy];
        this._syncRowFromDom.call(probe, text, { skipUndo: true, skipDirty: true });
        if (copy.text !== row.text) return false;
      }
      return true;
    } catch (_) { return false; }
  }

  loadDoc(parsed, path = '', etag = '', conflictGeneration = null, identity = null, options = {}) {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    let documentKey = path;
    if (coordinator && path) {
      documentKey = coordinator.bindDocumentIdentity(path, identity || {}) || coordinator.documentKeyForPath(path);
    }
    if (coordinator && path && conflictGeneration != null) {
      const current = coordinator.getConflict?.(documentKey);
      if (!current || current.generation !== conflictGeneration) return false;
    }
    const previousDocument = this.doc;
    const sameRowsetFile = previousDocument && path && path === this._path;
    const previousFilter = JSON.stringify(this._captureScenarioViewFilter?.() ?? null);
    const canKeepReloadBody = !!(previousDocument && path && path === this._path
      && !this._dirty && !this._imeComposing
      && (!this._cellEditMode || this._canKeepRenderedEditingText())
      && this.host?.querySelector('.sn2-scroll') && typeof this._adoptScriptNoteRenderedDocument === 'function');
    if (this._undoTimer) { clearTimeout(this._undoTimer); this._undoTimer = null; }
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    const previousRegisteredPath = this._sn2RegisteredPath || '';
    const previousRegisteredScopeId = this._sn2RegisteredScopeId || '';
    const _prevDocumentKey = (coordinator && this._path)
      ? coordinator.documentKeyForPath(this._path) : '';
    this._path = path;
    // 工程2-C項目3: 読込時のetagを保持する。競合の解決として再読込した場合だけ、
    // 読込開始時に捕捉した世代と一致する保留状態を描画完了後に解除する。
    this._lastSavedEtag = etag || '';
    this._lastSavedTransportRevision = coordinator
      ? coordinator.normalizeTransportRevision(
        coordinator.currentTransportName(),
        identity?.transport_revision || etag || '',
      )
      : (etag || '');
    if (coordinator && path) {
      if (documentKey !== _prevDocumentKey) coordinator.unregisterParticipant(_prevDocumentKey, this);
      coordinator.registerParticipant(documentKey, this);
    }
    this._dirty = false;
    this.doc = createScriptNoteDoc(parsed);
    // 同じファイルの再読み込みでは未登録の組み合わせを維持する。
    const rowsetSettings = doc => JSON.stringify([doc.layoutMode, doc.editor?.rowsetTemplate, doc.editor?.templateRowset]);
    if (!sameRowsetFile || rowsetSettings(previousDocument) !== rowsetSettings(this.doc)) {
      this._restoreTemplateRowset?.(this.doc.editor.templateRowset);
    }
    // 削除検知用の行ID スナップショット
    this._lastSavedRowIds = createScriptNoteRowIdSet(this.doc);
    // rowsで使用中のタイプをcharactersに自動登録
    this._syncCharactersFromRows();
    // 役割が空の行に適用するデフォルトタイプを末尾に確保
    this._ensureDefaultChara();
    if (typeof GBScriptNoteRoleModel !== 'undefined') GBScriptNoteRoleModel.ensureDocument(this.doc);
    // 一元化移行の完了後にのみ補完される初期値（（なし）行の区切り背景=透明）を初回描画前に確定させる
    this._ensureDefaultChara();
    if (typeof this._ensureStatusConfig === 'function') this._ensureStatusConfig();
    this._calcCache = null;
    this._lastPushedSnap = '';
    // セル範囲選択の残留を防止（別ファイルへ切替後に古い選択が再度有効化されるのを防ぐ）
    this._gridCellSelection = new Set();
    this._gridCellAnchor = null;
    this._textCellSelection = new Set();
    this._textCellAnchorIdx = -1;
    // エディタレジストリに登録（マルチインスタンス対応）
    if (typeof _sn2Editors !== 'undefined') {
      if (previousRegisteredPath && previousRegisteredPath !== this._path && _sn2Editors[previousRegisteredPath] === this) {
        delete _sn2Editors[previousRegisteredPath];
      }
      if (previousRegisteredScopeId && previousRegisteredScopeId !== this._historyScopeId && _sn2Editors[previousRegisteredScopeId] === this) {
        delete _sn2Editors[previousRegisteredScopeId];
      }
      if (this._path) _sn2Editors[this._path] = this;
      if (this._historyScopeId) _sn2Editors[this._historyScopeId] = this;
      this._sn2RegisteredPath = this._path || '';
      this._sn2RegisteredScopeId = this._historyScopeId || '';
    }
    // ビュー（ファイル内に保存）を確定し、表示中のビューの絞り込みで初回描画する。
    if (typeof this._ensureScenarioViews === 'function') {
      this._ensureScenarioViews();
      this._applyScenarioViewFilter?.(this._activeScenarioView(), { render: false });
    }
    // 保存版・履歴・選択は読込として更新する。本文も書式も同じなら、
    // 同じ文書の編集欄や段組みを壊して全体を配置し直す必要はない。
    let keepReloadBody = false;
    if (canKeepReloadBody && typeof _sn2HistoryValueKey === 'function'
        && previousFilter === JSON.stringify(this._captureScenarioViewFilter?.() ?? null)
        && previousDocument.meldex?.document_id === this.doc.meldex?.document_id) {
      try {
        const contentKey = doc => {
          const content = { ...doc }; delete content.meldex;
          // 保存先には無いことがある、管理表の固定の表示用IDだけを正規化する。
          if (content.editor?.noneType?.id === 'none') {
            content.editor = { ...content.editor, noneType: { ...content.editor.noneType } };
            delete content.editor.noneType.id;
          }
          return _sn2HistoryValueKey(content);
        };
        keepReloadBody = contentKey(previousDocument) === contentKey(this.doc);
      } catch (_) { /* 比較できない拡張値があれば通常どおり描画する。 */ }
    }
    // 読込済みの新本文へ、古い編集欄を同期してはいけない。入力の区切りだけを終了する。
    this._cellEditMode = false;
    this._endTextInputUndo?.();
    this._clearActiveCell?.();
    const selection = window.getSelection?.();
    if (selection?.anchorNode && this.host?.contains(selection.anchorNode)) selection.removeAllRanges();
    if (keepReloadBody && this._adoptScriptNoteRenderedDocument(previousDocument, this.doc)) {
      const metadata = this.doc.meldex;
      const hasMetadata = Object.prototype.hasOwnProperty.call(this.doc, 'meldex');
      // 文書の区切りは新しくし、古い確認・ポップアップの変更は無効にする。
      // 表示中の行と書式の参照だけを、内容が同じ新しい文書へ引き継ぐ。
      Object.assign(this.doc, previousDocument);
      // 同一内容を再利用する場合も、処理途中だったAIルビを新しい文書へ引き継ぐ。
      if (this._snRubyState?.doc === previousDocument) {
        this._snRubyState.doc = this.doc;
        for (const cell of this.host.querySelectorAll('.sn2-text')) {
          if (cell._snAiRuby && !cell.querySelector('[data-auto-ruby="ai"]')) this._queueAiRuby?.(cell);
        }
      }
      if (hasMetadata) this.doc.meldex = metadata; else delete this.doc.meldex;
      this._updateGridCellSelectionUI?.();
      this._updateTextCellSelectionUI?.();
      this._updateRowSelectionUI?.();
      this._applyReadOnlyDom?.();
    } else if (!previousDocument && options?.prepareRows && (this.doc.rows.length >= 200 || window._meldexStartupRestoring)
        && this.doc.editor?.viewMode === 'vertical' && this.doc.editor.wrapMode) {
      // 新規の非アクティブ面だけ。編集中の再読込・競合解決は同期のままにする。
      options.prepareRows(this._renderSteps(true));
    } else this._render();
    this._pushUndo('初期状態');
    if (coordinator && path && conflictGeneration != null) {
      const resolved = coordinator.resolveConflict(documentKey, conflictGeneration);
      if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
    } else if (coordinator?.getConflict?.(documentKey)) {
      this._showConflictPending(documentKey, path);
    }
    return true;
  }

  collectDoc() {
    if (!this.doc) return null;
    this._syncAllFromDom();
    return serializeScriptNoteDoc(this.doc);
  }

  // 保存・下書きへ渡す文字列。JSON.stringify(this.collectDoc(), null, 2) と同じ結果を、
  // 変わっていない行の変換結果を使い回して作る。内容が同じなら同じ文字列を返す。
  collectDocJson() {
    // collectDoc を差し替えた利用側（検証・拡張）と、再利用の仕組みが無い環境では従来どおり全文から作る。
    if (!this.doc || this.collectDoc !== ScriptNoteEditor.prototype.collectDoc
        || typeof scriptNoteSerializedJson !== 'function') return JSON.stringify(this.collectDoc(), null, 2);
    this._syncAllFromDom();
    return scriptNoteSerializedJson(this.doc);
  }

  setReadOnly(readOnly) {
    const next = !!readOnly;
    if (next === this._readOnly) {
      if (next && this.doc && !this._readOnlySnapshot) {
        this._readOnlySnapshot = JSON.stringify(serializeScriptNoteDoc(this.doc));
      }
      this._applyReadOnlyDom?.();
      return;
    }
    if (next && this.doc) {
      // 外部でロックされた瞬間にDOM上の入力を失わない。dirtyは維持し、
      // 以後の変更操作だけを止める。
      try { this._syncAllFromDom(); } catch {}
    }
    this._readOnly = next;
    this._readOnlySnapshot = next && this.doc
      ? JSON.stringify(serializeScriptNoteDoc(this.doc))
      : '';
    if (next && this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this.doc) this._render();
    else this._applyReadOnlyDom?.();
  }

  _applyReadOnlyDom() {
    if (!this.host) return;
    const readOnly = !!this._readOnly;
    const flag = readOnly ? 'true' : 'false';
    const setAttributeIfChanged = (node, name, value) => {
      if (node.getAttribute(name) !== value) node.setAttribute(name, value);
    };
    setAttributeIfChanged(this.host, 'data-read-only', flag);
    setAttributeIfChanged(this.host, 'aria-readonly', flag);
    this.host.querySelectorAll('.sn2-text, .sn2-custom-text').forEach((el) => {
      setAttributeIfChanged(el, 'contenteditable', readOnly ? 'false' : 'true');
      setAttributeIfChanged(el, 'aria-readonly', flag);
    });
    this.host.querySelectorAll('button, input, select, textarea').forEach((el) => {
      if (readOnly) {
        if (!this._readOnlyDisabledState.has(el)) this._readOnlyDisabledState.set(el, !!el.disabled);
        if (!el.disabled) el.disabled = true;
      } else if (this._readOnlyDisabledState.has(el)) {
        const disabled = this._readOnlyDisabledState.get(el);
        if (el.disabled !== disabled) el.disabled = disabled;
        this._readOnlyDisabledState.delete(el);
      }
    });
    this.host.querySelectorAll('[draggable="true"]').forEach((el) => {
      if (el.draggable !== !readOnly) el.draggable = !readOnly;
    });
    this.host.querySelectorAll('.sn2-handle, .sn2-col-resizer').forEach((el) => {
      const pointerEvents = readOnly ? 'none' : '';
      if (el.style.pointerEvents !== pointerEvents) el.style.pointerEvents = pointerEvents;
      setAttributeIfChanged(el, 'aria-disabled', flag);
    });
  }

  _showConflictPending(documentKey, path) {
    window.MeldexConflictPendingBanner?.show?.(documentKey, {
      label: '競合を保留中',
      e2eId: 'scriptnote-conflict-pending-banner',
      onConfirm: () => { this._reviewConflict(path, documentKey); },
    });
  }

  _restoreConflictReview(documentKey, record, path) {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    if (coordinator && record) {
      const current = coordinator.getConflict?.(documentKey);
      if (!current || current.generation !== record.generation) return;
      coordinator.restoreConflict?.(documentKey, record);
    }
    this._showConflictPending(documentKey, path);
  }

  async _chooseConflictAction() {
    if (!window.GBUI?.createModal) {
      const overwrite = typeof cfConfirm === 'function'
        ? await cfConfirm('このシナリオは他の場所で更新されています。今の編集内容で上書きしますか？')
        : false;
      return overwrite ? 'overwrite' : 'defer';
    }
    return new Promise((resolve) => {
      let selected = 'defer';
      let finished = false;
      const description = document.createElement('div');
      description.className = 'gb-section-desc';
      description.id = 'scriptnote-conflict-description';
      description.textContent = '自分の未保存内容と、相手が保存した最新版があります。残し方を選んでください。';
      const makeButton = (action, label, primary = false) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'gb-btn gb-btn-sm' + (primary ? ' gb-btn-primary' : '');
        button.dataset.conflictAction = action;
        button.dataset.e2eId = `scriptnote-conflict-${action}`;
        button.textContent = label;
        return button;
      };
      const overwrite = makeButton('overwrite', '自分の編集で上書き', true);
      const reload = makeButton('reload', '相手の最新版を再読込');
      const saveAs = makeButton('save-as', '別名保存');
      const defer = makeButton('defer', '保留');
      const modalApi = window.GBUI.createModal({
        id: 'scriptnote-conflict-dialog',
        title: 'シナリオの保存競合',
        body: description,
        footer: [overwrite, reload, saveAs, defer],
        variant: 'standard',
        geometryKey: 'scriptnote-conflict-dialog',
        initialFocus: overwrite,
        returnFocus: this.host,
        closeOnEsc: true,
        closeOnOverlay: true,
        onClose: () => {
          if (finished) return;
          finished = true;
          resolve(selected);
        },
      });
      modalApi.overlay.dataset.e2eId = 'scriptnote-conflict-dialog-overlay';
      modalApi.modal.dataset.e2eId = 'scriptnote-conflict-dialog';
      modalApi.modal.setAttribute('aria-describedby', description.id);
      modalApi.overlay.addEventListener('click', (event) => {
        const action = event.target?.closest?.('[data-conflict-action]')?.dataset?.conflictAction;
        if (!action || finished) return;
        selected = action;
        modalApi.close('choice');
      });
      modalApi.open();
    });
  }

  async _reviewConflict(path, documentKey) {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    const record = coordinator?.requestConflictReview?.(documentKey) || null;
    if (coordinator && !record) return;
    const generation = record?.generation ?? null;
    window.MeldexConflictPendingBanner?.hide?.(documentKey);
    try {
      const action = await this._chooseConflictAction();
      if (this._path !== path) {
        this._restoreConflictReview(documentKey, record, path);
        return;
      }
      if (action === 'defer') {
        this._restoreConflictReview(documentKey, record, path);
        return;
      }
      if (action === 'overwrite') {
        const documentAtRequest = this.doc;
        const json = this.collectDocJson();
        const savedRowIds = createScriptNoteRowIdSet(this.doc);
        // 保存先へ書けた時点と、版の確定通知は別の時刻になる。後続の保存は
        // 競合解除と版の反映まで待ち、その間の追加入力を保存済みにしない。
        const pending = (async () => {
          const result = await apiPut('/file?path=' + encodeURIComponent(path), {
            content: json,
            force_overwrite: true,
          }, { backgroundFileWrite: true });
          const resolved = coordinator?.resolveConflict?.(documentKey, generation);
          if (coordinator && !resolved) {
            throw new Error('シナリオの競合状態が更新されたため、上書き結果を確定できません');
          }
          const sameDocument = this._path === path && this.doc === documentAtRequest;
          const unchanged = sameDocument && this.collectDocJson() === json;
          if (sameDocument) {
            this._lastSavedEtag = result?.etag || this._lastSavedEtag;
            if (coordinator && (result?.transport_revision || result?.etag)) {
              this._lastSavedTransportRevision = coordinator.normalizeTransportRevision(
                coordinator.currentTransportName(),
                result.transport_revision || result.etag,
              );
              coordinator.bindDocumentIdentity(path, result);
            }
            this._lastSavedRowIds = savedRowIds;
            this._dirty = !unchanged;
          }
          if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
          if (unchanged) await window.MeldexDraftRecovery?.markSynced?.(path);
          if (typeof showStatus === 'function') showStatus('自分の編集でシナリオを上書き保存しました');
        })();
        this._conflictWritePending = pending;
        try {
          await pending;
        } finally {
          if (this._conflictWritePending === pending) this._conflictWritePending = null;
        }
        return;
      }

      if (action === 'save-as') {
        const localJson = this.collectDocJson();
        await window.MeldexDraftRecovery?.saveDraft?.(path, localJson, this._lastSavedEtag || '');
        const fallback = path.replace(/\.scriptnote\.json$/i, '_copy.scriptnote.json')
          .replace(/\.mel-scenario$/i, '_copy.mel-scenario')
          .replace(/\.mscn$/i, '_copy.mscn');
        const nextPath = typeof cfPrompt === 'function'
          ? await cfPrompt('別名保存', fallback === path ? path + '_copy' : fallback)
          : '';
        if (!nextPath) {
          this._restoreConflictReview(documentKey, record, path);
          return;
        }
        const targetExists = typeof _sn2ScriptNoteFileExists === 'function'
          ? await _sn2ScriptNoteFileExists(nextPath)
          : false;
        if (targetExists && typeof cfConfirm === 'function' && !await cfConfirm(
          '同名のシナリオが既にあります。上書きしますか？',
          { danger: true, okLabel: '上書き', cancelLabel: 'キャンセル' },
        )) {
          this._restoreConflictReview(documentKey, record, path);
          return;
        }
        const exportDoc = JSON.parse(localJson);
        const prepared = typeof _sn2PrepareSaveAsDocument === 'function'
          ? await _sn2PrepareSaveAsDocument(exportDoc, nextPath, path, targetExists)
          : { doc: exportDoc, text: localJson, independentCopy: true };
        const result = await apiPut('/file?path=' + encodeURIComponent(nextPath), {
          content: prepared.text,
          ...(targetExists ? { force_overwrite: true } : { create_only: true }),
        }, { backgroundFileWrite: true });
        if (this._path !== path) throw new Error('表示中のシナリオが切り替わったため、別名保存結果を確定できません');
        const resolved = coordinator?.resolveConflict?.(documentKey, generation);
        if (coordinator && !resolved) throw new Error('シナリオの競合状態が更新されました');
        this.doc = createScriptNoteDoc(prepared.doc || exportDoc);
        const component = typeof getActiveScriptNoteComponent === 'function'
          ? getActiveScriptNoteComponent()
          : null;
        if (typeof _sn2SetActiveScriptNotePath === 'function') {
          _sn2SetActiveScriptNotePath({ comp: component?._editor === this ? component : null, editor: this }, nextPath, result || {});
        } else {
          this._path = nextPath;
          this._dirty = false;
          this._lastSavedEtag = result?.etag || '';
        }
        this._render();
        if (resolved) window.MeldexConflictPendingBanner?.hide?.(documentKey);
        await window.MeldexDraftRecovery?.markSynced?.(path);
        if (typeof showStatus === 'function') showStatus('シナリオを別名で保存しました');
        return;
      }

      const localJson = this.collectDocJson();
      await window.MeldexDraftRecovery?.saveDraft?.(path, localJson, this._lastSavedEtag || '');
      const component = typeof getActiveScriptNoteComponent === 'function'
        ? getActiveScriptNoteComponent()
        : null;
      if (component?._editor === this && typeof component._loadScenario === 'function') {
        const loaded = await component._loadScenario(path, {
          skipNavPush: true,
          skipRecent: true,
          skipAutoVersion: true,
          skipSaveLastView: true,
          conflictGeneration: generation,
        });
        if (!loaded) throw new Error('最新版の読み込みに失敗しました');
      } else {
        const data = await apiFetch('/file?path=' + encodeURIComponent(path));
        const parsed = typeof _sn2ParseScenarioContent === 'function'
          ? _sn2ParseScenarioContent(data.content, path)
          : JSON.parse(String(data.content || '{}').replace(/^\uFEFF/, ''));
        if (typeof _sn2ExpandDefaultFileStyle === 'function') _sn2ExpandDefaultFileStyle(parsed);
        if (typeof isScriptNoteFileDoc === 'function' && !isScriptNoteFileDoc(parsed)) {
          throw new Error('シナリオ形式ファイルではありません');
        }
        if (!this.loadDoc(parsed, path, data.etag || '', generation, data)) {
          throw new Error('競合状態が更新されたため、再読込を中止しました');
        }
      }
      const current = coordinator?.getConflict?.(documentKey);
      if (current?.generation === generation) throw new Error('競合の解除に失敗しました');
      if (typeof showStatus === 'function') showStatus('相手の変更を読み込みました');
    } catch (error) {
      this._restoreConflictReview(documentKey, record, path);
      if (typeof showStatus === 'function') showStatus('競合の解決に失敗しました: ' + error.message, true);
    }
  }

  async save() {
    if (this._conflictWritePending) {
      try { await this._conflictWritePending; } catch (_) {}
      if (!this._dirty) return true;
    }
    if (!this.doc) return true;
    if (this._readOnly) {
      if (this._dirty && typeof showStatus === 'function') {
        showStatus('編集ロック中です。未保存の内容は保持しています。ロック解除後に保存してください', true);
      }
      return !this._dirty;
    }
    if (!this._path) {
      if (this._dirty && typeof showStatus === 'function') {
        showStatus('保存先が未確定のシナリオは閉じられません。名前を付けて保存してください', true);
      }
      return !this._dirty;
    }
    // タイトルの確定でファイル名を変えている間は待ち、変更後のパスと版の印で保存する
    // （旧名への保存は移動と重なり、見つからない・競合になる）。
    if (this._fileRenamePending) {
      try { await this._fileRenamePending; } catch (_) {}
    }
    const savePath = this._path;
    if (typeof markAutoVersionDirty === 'function') markAutoVersionDirty(savePath, 'file');
    const json = this.collectDocJson();
    const prevIds = this._lastSavedRowIds || new Set();
    const currIds = createScriptNoteRowIdSet(this.doc);
    const coordinator = window.MeldexDocumentSaveCoordinator;
    const documentKey = coordinator ? coordinator.documentKeyForPath(savePath) : savePath;
    const transportRevisionAtRequestTime = this._lastSavedTransportRevision || this._lastSavedEtag || '';
    const sendFn = (previousResult) => {
      const chainedRevision = previousResult?.transport_revision || previousResult?.etag || '';
      const revisionForWrite = chainedRevision && coordinator
        ? coordinator.normalizeTransportRevision(coordinator.currentTransportName(), chainedRevision)
        : transportRevisionAtRequestTime;
      return apiPut('/file?path=' + encodeURIComponent(savePath), {
        content: json,
        if_match_etag: revisionForWrite && coordinator
          ? coordinator.revisionTokenForWrite(revisionForWrite, coordinator.currentTransportName())
          : (chainedRevision || this._lastSavedEtag || ''),
        transport_revision: revisionForWrite || '',
        skip_if_missing: true,
      }, { backgroundFileWrite: true });
    };
    try {
      // 工程2-C項目3: 2秒自動保存・flush()・書式変換保存を同じ文書キューへ接続する
      // （coordinator未ロード時は従来通り直接送信するフォールバック）。
      const saveResult = coordinator
        ? await coordinator.requestSave(documentKey, this, savePath, json, sendFn, { reason: 'scriptnote-auto' })
        : await sendFn();
      if (saveResult?.conflictPending) {
        this._dirty = true;
        await window.MeldexDraftRecovery?.saveDraft?.(savePath, json, this._lastSavedEtag || '');
        this._showConflictPending(documentKey, savePath);
        return false;
      }
      if (saveResult?.skipped || saveResult?.missing || saveResult?.queued) {
        this._dirty = true;
        if (typeof showStatus === 'function') showStatus('保存先が見つかりません。名前を付けて保存してください', true);
        return false;
      }
      if (saveResult?.etag && this._path === savePath) this._lastSavedEtag = saveResult.etag;
      if (coordinator && this._path === savePath && (saveResult?.transport_revision || saveResult?.etag)) {
        this._lastSavedTransportRevision = coordinator.normalizeTransportRevision(
          coordinator.currentTransportName(),
          saveResult.transport_revision || saveResult.etag,
        );
        coordinator.bindDocumentIdentity(savePath, saveResult);
      }
      const unchanged = this._path === savePath && this.collectDocJson() === json;
      if (this._path === savePath) {
        this._lastSavedRowIds = currIds;
        if (unchanged) this._dirty = false;
      }
      // 保存要求と現在内容が一致する時だけ回復用下書きを同期済みにする。
      // 保存中に追加編集された場合は、その新しい下書きを消さない。
      if (unchanged) await window.MeldexDraftRecovery?.markSynced?.(savePath);
      // 同じシナリオを開いている別のパネルへ、保存した内容を届ける（設計意図§31。S2）
      if (unchanged && this._path === savePath) this._syncSiblingEditorsAfterSave(documentKey, savePath, json, saveResult);
      // 削除された行IDを抽出し、該当コメントを孤児化 (annotation_unification_plan.md §5.3)
      const removed = [...prevIds].filter(id => !currIds.has(id));
      const added = [...currIds].filter(id => !prevIds.has(id));
      // 保存自体は完了しているので待たない。失敗は表示し、次の保存で再試行する。
      _sn2QueueRowCommentSync(this, savePath, removed, added);
      // Audit-P1 H-3: 保存完了後にコメントバッジキャッシュを無効化し、
      // 行並び替え・行挿入・行削除の結果を即座に反映する（3 秒 TTL キャッシュで
      // 古いバッジが残るのを防ぐ）。
      if (typeof CommentBadges !== 'undefined' && this._path === savePath && this.host) {
        try {
          CommentBadges.invalidate(savePath);
          CommentBadges.refreshScriptnote(savePath, this.host);
        } catch (_) {}
      }
      return true;
    } catch (e) {
      if (coordinator && (e?.status === 409 || e?.meldexCode === 'etag_conflict')) {
        // 工程2-C項目3: 409を受けた文書をconflict-pendingへ遷移させ、以後の
        // 自動保存（2秒タイマー）をコーディネーター入口で止める（工程2-Aと同じ契約）。
        this._dirty = true;
        coordinator.reportConflict(documentKey, {
          path: savePath,
          localMd: json,
          localEtag: this._lastSavedTransportRevision || this._lastSavedEtag || '',
          serverDetail: (e && e.meldexDetail && typeof e.meldexDetail === 'object') ? e.meldexDetail : null,
        });
        await window.MeldexDraftRecovery?.saveDraft?.(savePath, json, this._lastSavedEtag || '');
        this._showConflictPending(documentKey, savePath);
        showStatus('シナリオは上書きされていません。別の端末で更新されています。最新のシナリオを開き直してから編集内容を反映してください', true);
        return false;
      }
      await window.MeldexDraftRecovery?.saveDraft?.(savePath, json, this._lastSavedEtag || '');
      if (typeof showStatus === 'function') showStatus('保存失敗: ' + e.message, true);
      return false;
    }
  }

  // 同じシナリオ（同じ文書キー）を開いている別のエディタのうち、未保存の変更を持たないものへ、
  // いま保存した内容と新しい版を反映する。未保存の変更・保存中・競合の保留・編集ロック・入力中
  // （キャレットがある）のエディタには触らない（従来どおり、その保存は版の照合で競合として止まる）。
  // 反映したエディタは再読込と同じく取り消しの履歴を新しくする（古い内容へ戻して相手の保存を消さない）。
  _syncSiblingEditorsAfterSave(documentKey, savePath, json, saveResult) {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    if (!coordinator?.getParticipants || !documentKey) return;
    let participants = [];
    try { participants = coordinator.getParticipants(documentKey) || []; } catch { return; }
    const siblings = participants.filter(other => other && other !== this
      && other instanceof ScriptNoteEditor && other.doc && other.host?.isConnected);
    if (!siblings.length) return;
    let savedDoc = null;
    try { savedDoc = JSON.parse(json); } catch { return; }
    siblings.forEach((other) => {
      try {
        if (other._readOnly || other._imeComposing || other._saveTimer) return;
        if (coordinator.getConflict?.(documentKey) || coordinator.hasUnsettledSaveFrom?.(documentKey, other)) return;
        const otherKey = other._path ? coordinator.documentKeyForPath(other._path) : '';
        if (otherKey !== documentKey) return;
        if (other._cellEditMode && other.host.contains(document.activeElement)) return;
        other._syncAllFromDom();
        if (other._dirty) return;
        const registry = typeof _sn2Editors !== 'undefined' ? _sn2Editors : null;
        const registeredForPath = registry ? registry[other._path] : null;
        const wasActive = typeof _sn2GetActiveEditor === 'function' && _sn2GetActiveEditor() === other;
        // 取り消しの履歴は新しいスコープで始める（再読込と同じ）
        other._historyScopeId = null;
        const loaded = other.loadDoc(JSON.parse(JSON.stringify(savedDoc)), other._path, saveResult?.etag || '', null, {
          ...(saveResult || {}),
          transport_revision: saveResult?.transport_revision || saveResult?.etag || '',
        });
        // パスごとのエディタの登録は、保存した側の対応を奪わない
        if (registry && registeredForPath && registeredForPath !== other && registeredForPath.doc) {
          registry[other._path] = registeredForPath;
        }
        if (!loaded) return;
        if (wasActive && typeof historySetScope === 'function') historySetScope(other._historyScope());
        // タイトル欄・ツールバーの切替表示など、文書の外側の表示も同じ内容へ合わせる
        window.dispatchEvent(new CustomEvent('meldex:scriptnote-history-restored', { detail: { editor: other } }));
      } catch (error) {
        console.warn('[Meldex] 別のパネルのシナリオへ保存内容を反映できませんでした', error);
      }
    });
  }

  preserveDraftForUnload() {
    if (!this.doc) return true;
    try {
      this._syncAllFromDom();
      if (!this._dirty) return true;
      if (!this._path) return false;
      const json = this.collectDocJson();
      // 読込・終了時は IndexedDB と250msの保管タイマーを待てない。
      // 通常入力の遅延直列化は維持し、離れる瞬間だけ同期の予約を残す。
      return window.MeldexDraftRecovery?.reserveDraft?.(this._path, json, this._lastSavedEtag || '')?.ok === true;
    } catch (_) {
      return false;
    }
  }

  async preserveDraftForClose() {
    if (!this._path || !this.doc) return false;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      this._syncAllFromDom();
      const path = this._path;
      const json = this.collectDocJson();
      const saved = await window.MeldexDraftRecovery?.saveDraft?.(path, json, this._lastSavedEtag || '');
      this._syncAllFromDom();
      if (!saved?.ok || this._path !== path || this.collectDocJson() !== json) return false;
      const coordinator = window.MeldexDocumentSaveCoordinator;
      const key = coordinator?.documentKeyForPath?.(path) || path;
      if (coordinator?.getConflict?.(key)) coordinator.reportConflict(key, {
        path, localMd: json, localEtag: this._lastSavedTransportRevision || this._lastSavedEtag || '',
      });
      window.MeldexConflictPendingBanner?.show?.(key, {
        label: 'シナリオの下書きをこの端末に保管しました',
        onConfirm: async () => {
          if (coordinator?.isConflictPending?.(key) && typeof openScenarioInScriptNote === 'function') {
            await openScenarioInScriptNote(path, this.doc?.title || 'シナリオ');
          } else await window.MeldexDraftRecovery?.showRecoveryDialog?.();
        },
      });
      if (typeof showStatus === 'function') showStatus('未保存のシナリオをこの端末の下書きに保管して閉じます');
      return true;
    } catch (_) {
      return false;
    }
  }

  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._conflictWritePending) {
      return this._conflictWritePending.catch(() => {}).then(() => this.flush());
    }
    this._syncAllFromDom();
    if (this._dirty) return this.save();
    return Promise.resolve(true);
  }

  // === モード別カウント定義 ===
  // 設定駆動方針: 区切り/プロットの判定はタイプのオプション設定 (chara.isBreak / chara.isSummary)
  // で行う。MODE_COUNT_DEFS は label のデフォルト値の供給だけに使う。

  static get MODE_COUNT_DEFS() {
    if (ScriptNoteEditor._modeCountDefsCache) return ScriptNoteEditor._modeCountDefsCache;
    return (ScriptNoteEditor._modeCountDefsCache = {
      manga:   { primaryLabel: 'p', secondaryLabel: 'コマ' },
      drama:   { primaryLabel: '頁', secondaryLabel: 'カット' },
      afureko: { primaryLabel: '頁', secondaryLabel: 'カット' },
      stage:   { primaryLabel: '頁', secondaryLabel: 'カット' },
    });
  }

  _getCountDef() {
    const mode = this.doc?.layoutMode || 'manga';
    const base = ScriptNoteEditor.MODE_COUNT_DEFS[mode] || ScriptNoteEditor.MODE_COUNT_DEFS.manga;
    const custom = this.doc?.editor?.countConfig || {};
    return {
      primaryLabel: custom.primaryLabel || base.primaryLabel,
      secondaryLabel: custom.secondaryLabel || base.secondaryLabel,
    };
  }

  // chara のオプション設定で区切り/プロットフラグが立っているタイプ名集合を返す
  _getRoleFlagSets() {
    const breakNames = new Set();
    const summaryNames = new Set();
    const roleModel = globalThis.GBScriptNoteRoleModel;
    const subjects = [
      ...(roleModel?.buildRoleChoices?.(this.doc) || []),
      ...(this.doc?.rows || []),
    ];
    subjects.forEach((subject) => {
      const effective = roleModel?.getEffectiveRole?.(this.doc, subject);
      const name = String(effective?.name || subject?.role || subject?.name || '');
      if (!name) return;
      const type = effective?.type || effective?.style || null;
      if (type?.isBreak || type?.kind === 'break') breakNames.add(name);
      if (type?.isSummary || type?.kind === 'summary') summaryNames.add(name);
    });
    return { breakNames, summaryNames };
  }

  // === ページ/コマ番号計算 ===

  _calcPagePanel() {
    if (this._calcCache && this._calcCache.length === this.doc.rows.length) return this._calcCache;
    const rows = this.doc.rows;
    const { breakNames, summaryNames } = this._getRoleFlagSets();
    const isBreakRow = (role) => !!role && breakNames.has(role);
    const isSummaryRow = (role) => !!role && summaryNames.has(role);
    const result = [];
    let page = 1, panel = 1;
    for (let i = 0; i < rows.length; i++) {
      const role = rows[i].role;
      const text = rows[i].text;
      const isPageBreak = isBreakRow(role);
      const isPageReset = isPageBreak;
      const isSummary = isSummaryRow(role);

      // ページ番号: 区切り行で+1
      if (i > 0 && isPageBreak) page++;

      // コマ番号: リセットまたはインクリメント
      if (isPageReset || isSummary) {
        panel = 1;
      } else if (i > 0) {
        const prevRole = rows[i - 1].role;
        if (isBreakRow(prevRole) || isSummaryRow(prevRole)) {
          panel = 1;
        } else if (!role && !text) {
          panel++;
        }
      }

      const showPage = isPageBreak || isSummary || (i === 0);
      const showPanel = !isPageBreak && !isSummary && (role || text);
      result.push({ page, panel, showPage, showPanel });
    }
    this._calcCache = result;
    return result;
  }

  _fmtCount(label, num, cfg) {
    const pad = cfg.pad ?? 2;
    const pos = cfg.pos || 'before';
    if (pad === 0) return label; // 0桁 → 単位テキストのみ
    const n = pad > 0 ? String(num).padStart(pad, '0') : String(num);
    if (pos === 'after') return n + label;
    if (pos === 'both') return (cfg.labelBefore ?? label) + n + (cfg.labelAfter ?? label);
    return label + n;
  }

  _formatGutter(calc) {
    if (!calc) return '';
    const def = this._getCountDef();
    const cc = this.doc?.editor?.countConfig || {};
    const parts = [];
    parts.push(this._fmtCount(def.primaryLabel, calc.page, {
      pad: cc.primaryPad ?? cc.padDigits ?? 2,
      pos: cc.primaryPos ?? cc.labelPosition ?? 'before',
      labelBefore: cc.primaryLabelBefore,
      labelAfter: cc.primaryLabelAfter,
    }));
    if (calc.showPanel) parts.push(this._fmtCount(def.secondaryLabel, calc.panel, {
      pad: cc.secondaryPad ?? cc.padDigits ?? 2,
      pos: cc.secondaryPos ?? cc.labelPosition ?? 'before',
      labelBefore: cc.secondaryLabelBefore,
      labelAfter: cc.secondaryLabelAfter,
    }));
    return parts.join(' ');
  }

  _formatGutterPrimary(calc) {
    if (!calc) return '';
    const def = this._getCountDef();
    const cc = this.doc?.editor?.countConfig || {};
    return this._fmtCount(def.primaryLabel, calc.page, {
      pad: cc.primaryPad ?? cc.padDigits ?? 2,
      pos: cc.primaryPos ?? cc.labelPosition ?? 'before',
      labelBefore: cc.primaryLabelBefore,
      labelAfter: cc.primaryLabelAfter,
    });
  }

  _formatGutterSecondary(calc) {
    if (!calc || !calc.showPanel) return '';
    const def = this._getCountDef();
    const cc = this.doc?.editor?.countConfig || {};
    return this._fmtCount(def.secondaryLabel, calc.panel, {
      pad: cc.secondaryPad ?? cc.padDigits ?? 2,
      pos: cc.secondaryPos ?? cc.labelPosition ?? 'before',
      labelBefore: cc.secondaryLabelBefore,
      labelAfter: cc.secondaryLabelAfter,
    });
  }

  // === キャラクタースタイル ===

  _resolveCharaColors(chara, colId) {
    if (!chara) return { bgColor: '', textColor: '' };
    return { bgColor: chara.bgColor || '', textColor: chara.textColor || '' };
  }

  _getCharaStyle(role, kind = 'type') {
    if (!role) return null;
    const character = kind === 'character'
      ? (globalThis.GBScriptNoteRoleModel?.findCharacterByName?.(this.doc, role)
        || this.doc.characters.find(c => !c.isDefault && c.name === role))
      : null;
    const chara = character
      || globalThis.GBScriptNoteRoleModel?.getEffectiveStyle?.(this.doc, role)
      || this.doc.scenarioTypes?.find?.(item => item.name === role)
      || this.doc.characters.find(c => !c.isDefault && c.name === role);
    if (!chara) return null;
    const { bgColor, textColor } = this._resolveCharaColors(chara, '_role');
    const rs = chara.roleStyle || {};
    const parts = [];
    if (rs.bgColor || bgColor) parts.push(`background:${rs.bgColor || bgColor}`);
    if (rs.textColor || chara.nameColor || textColor) parts.push(`color:${rs.textColor || chara.nameColor || textColor}`);
    if (rs.fontWeight === 'bold') parts.push('font-weight:bold');
    if (rs.fontStyle === 'italic') parts.push('font-style:italic');
    if (rs.fontSize) parts.push(`font-size:${rs.fontSize}px`);
    if (rs.fontFamily) parts.push(`font-family:${rs.fontFamily}`);
    if (rs.textStrokeColor) parts.push(`-webkit-text-stroke-color:${rs.textStrokeColor}`);
    if (rs.textStrokeWidth) parts.push(`-webkit-text-stroke-width:${rs.textStrokeWidth}px`);
    if (rs.leftAccent) parts.push(`box-shadow:inset 3px 0 0 ${rs.accentColor || chara.accentColor || rs.textColor || textColor || 'var(--accent)'}`);
    if (rs.underline) parts.push(`text-decoration:underline;text-decoration-color:${rs.accentColor || chara.accentColor || rs.textColor || textColor || 'var(--accent)'}`);
    return parts.length ? parts.join(';') : null;
  }

  _applyRowStyle(rowEl, role, options = {}) {
    const textEl = rowEl.querySelector('.sn2-text');
    const characterBtn = rowEl.querySelector('.sn2-character-btn');
    const roleBtn = rowEl.querySelector('.sn2-role-btn');
    const statusBtn = rowEl.querySelector('.sn2-status-btn');
    const gutterEl = rowEl.querySelector('.sn2-gutter:not(.sn2-gutter2)');
    const gutter2El = rowEl.querySelector('.sn2-gutter2');
    const rowId = rowEl.dataset.rowId;
    const rowData = this.doc?.rows?.find((item) => item.id === rowId) || null;
    const character = globalThis.GBScriptNoteRoleModel?.resolveRowCharacter?.(this.doc, rowData || role)?.character || null;
    const chara = globalThis.GBScriptNoteRoleModel?.getEffectiveStyle?.(this.doc, rowData || role)
      || (role
        ? this.doc.characters.find(c => !c.isDefault && c.name === role)
        : this.doc.characters.find(c => c.isDefault));
    // 列スタイル設定
    const colStyles = this.doc.editor?.columnStyles || {};
    // スタイル解決: タイプ別設定（具体的）が列全体設定（汎用的）を常に上書き
    const resolve = (colStyle, roleStyle) => {
      const pick = (rVal, cVal) => rVal || cVal || '';
      return {
        bgColor: pick(roleStyle?.bgColor, colStyle?.bgColor),
        textColor: pick(roleStyle?.textColor, colStyle?.textColor),
        fontWeight: pick(roleStyle?.fontWeight, colStyle?.fontWeight),
        fontStyle: pick(roleStyle?.fontStyle, colStyle?.fontStyle),
        fontSize: pick(roleStyle?.fontSize, colStyle?.fontSize),
        fontFamily: pick(roleStyle?.fontFamily, colStyle?.fontFamily),
        textStrokeColor: pick(roleStyle?.textStrokeColor, colStyle?.textStrokeColor),
        textStrokeWidth: pick(roleStyle?.textStrokeWidth, colStyle?.textStrokeWidth),
        leftAccent: roleStyle?.leftAccent || colStyle?.leftAccent || false,
        underline: roleStyle?.underline || colStyle?.underline || false,
        accentColor: pick(roleStyle?.accentColor, colStyle?.accentColor),
      };
    };
    const resolveScopedOverride = (colStyle, roleStyle) => {
      const read = (key, fallback = '') => (
        roleStyle && Object.prototype.hasOwnProperty.call(roleStyle, key)
          ? roleStyle[key]
          : (colStyle?.[key] ?? fallback)
      );
      return {
        bgColor: read('bgColor'),
        textColor: read('textColor'),
        fontWeight: read('fontWeight'),
        fontStyle: read('fontStyle'),
        fontSize: read('fontSize'),
        fontFamily: read('fontFamily'),
        textStrokeColor: read('textStrokeColor'),
        textStrokeWidth: read('textStrokeWidth'),
        leftAccent: !!read('leftAccent', false),
        underline: !!read('underline', false),
        accentColor: read('accentColor'),
      };
    };
    // 背景未設定時はページ背景色にフォールバック（行のhover/focusグレーが透けるのを防止）
    const pageBg = 'var(--sn2-page-bg, var(--content-bg, var(--bg)))';
    const baseTextColor = 'var(--sn2-base-text-color, var(--fg))';
    const setStyle = (el, s, keepAlign) => {
      const align = keepAlign ? el.style.textAlign : '';
      el.style.background = s.bgColor || pageBg;
      el.style.color = s.textColor || baseTextColor;
      el.style.fontWeight = s.fontWeight === 'bold' ? 'bold' : '';
      el.style.fontStyle = s.fontStyle === 'italic' ? 'italic' : '';
      el.style.fontSize = s.fontSize ? s.fontSize + 'px' : '';
      el.style.fontFamily = s.fontFamily || '';
      const accentColor = s.accentColor || s.textColor || 'var(--accent)';
      el.style.webkitTextStrokeColor = s.textStrokeColor || '';
      el.style.webkitTextStrokeWidth = s.textStrokeWidth ? s.textStrokeWidth + 'px' : '';
      el.style.paintOrder = (s.textStrokeColor || s.textStrokeWidth) ? 'stroke fill' : '';
      el.style.boxShadow = s.leftAccent ? `inset 3px 0 0 ${accentColor}` : '';
      el.style.textDecorationLine = s.underline ? 'underline' : '';
      el.style.textDecorationColor = s.underline ? accentColor : '';
      if (align) el.style.textAlign = align;
    };
    // ガターのスタイル適用ヘルパー
    const applyGutterStyle = (el, colStyleKey) => {
      if (!el) return;
      // 表示タブの全体設定を既定値とし、タイプのオプション設定を優先上書きする。
      const roleGutter = colStyleKey === '_gutter2' ? chara?.gutter2Style : chara?.gutterStyle;
      const r = resolveScopedOverride(colStyles[colStyleKey], roleGutter);
      const ccBg = el.dataset.ccBg || '';
      const ccColor = el.dataset.ccColor || '';
      const ccWeight = el.dataset.ccWeight || '';
      const ccSize = el.dataset.ccSize || '';
      const align = el.style.textAlign;
      el.style.background = ccBg || r.bgColor || pageBg;
      // Older documents can retain an explicit dark type background. Keep that
      // background and any chosen text color, but make inherited text readable.
      const explicitBg = ccBg || r.bgColor || '';
      const backgroundText = /^#[0-9a-f]{6}$/i.test(explicitBg)
        ? globalThis.MeldexThemeManager?.getAccentTextColor?.(explicitBg) : '';
      el.style.color = ccColor || r.textColor || backgroundText || baseTextColor;
      el.style.fontWeight = ccWeight || (r.fontWeight === 'bold' ? 'bold' : '');
      el.style.fontStyle = r.fontStyle === 'italic' ? 'italic' : '';
      el.style.fontSize = ccSize ? ccSize + 'px' : (r.fontSize ? r.fontSize + 'px' : '');
      el.style.fontFamily = r.fontFamily || '';
      const accentColor = r.accentColor || r.textColor || 'var(--accent)';
      el.style.webkitTextStrokeColor = r.textStrokeColor || '';
      el.style.webkitTextStrokeWidth = r.textStrokeWidth ? r.textStrokeWidth + 'px' : '';
      el.style.paintOrder = (r.textStrokeColor || r.textStrokeWidth) ? 'stroke fill' : '';
      el.style.boxShadow = r.leftAccent ? `inset 3px 0 0 ${accentColor}` : '';
      el.style.textDecorationLine = r.underline ? 'underline' : '';
      el.style.textDecorationColor = r.underline ? accentColor : '';
      if (align) el.style.textAlign = align;
    };
    // 配置・折返しは列設定だけを正本とする。タイプや追加方法にかかわらず同じ列は同じ配置になる。
    const stdColSettings = this.doc.editor?.standardColumnSettings || {};
    const customColDefs = this.doc.editor?.customColumns || [];
    const alignmentColSettings = (colId) => {
      if (typeof _scriptNoteColumnLayoutSettings === 'function') return _scriptNoteColumnLayoutSettings(this.doc, colId);
      const raw = colId.startsWith('_') ? (stdColSettings[colId] || {}) : (customColDefs.find(c => c.id === colId) || {});
      return { align: raw.align || 'left', valign: raw.valign || 'top', overflow: raw.overflow || 'wrap' };
    };
    const applyCellAlignment = (el, colId, opts = {}) => {
      if (!el) return;
      const colSet = alignmentColSettings(colId);
      const align = colSet.align || 'left';
      const valign = colSet.valign || 'top';
      const overflow = colSet.overflow || 'wrap';
      el.style.textAlign = align;
      if (opts.alignDataset) {
        if (align) el.dataset.align = align; else delete el.dataset.align;
      }
      if (valign) el.dataset.valign = valign; else delete el.dataset.valign;
      const overflowEl = 'overflowEl' in opts ? opts.overflowEl : el;
      if (overflowEl) {
        if (overflow) overflowEl.dataset.overflow = overflow; else delete overflowEl.dataset.overflow;
      }
    };
    // ガター列（大区切り）
    applyGutterStyle(gutterEl, '_gutter');
    applyCellAlignment(gutterEl, '_gutter');
    // ガター2列（小区切り）
    applyGutterStyle(gutter2El, '_gutter2');
    applyCellAlignment(gutter2El, '_gutter2');
    // 番号だけの変更では本文・キャラ・タイプの属性や文字組みを触らない。
    if (options?.guttersOnly === true) return;
    // 行背景は設定しない（ハンドル列はCSS側でページ背景色を使う）
    rowEl.style.background = '';
    // キャラ列。キャラ固有の名前書式だけを適用し、本文書式とは分離する。
    if (characterBtn) {
      const nameStyle = character ? character.roleStyle || {} : GBScriptNoteRoleModel.emptyCharacterStyle(this.doc, chara);
      const characterStyle = {
        bgColor: nameStyle.bgColor || character?.bgColor,
        textColor: nameStyle.textColor || character?.nameColor || character?.textColor,
        fontWeight: nameStyle.fontWeight,
        fontStyle: nameStyle.fontStyle,
        fontSize: nameStyle.fontSize,
        fontFamily: nameStyle.fontFamily,
        textStrokeColor: nameStyle.textStrokeColor,
        textStrokeWidth: nameStyle.textStrokeWidth,
        leftAccent: nameStyle.leftAccent,
        underline: nameStyle.underline,
        accentColor: nameStyle.accentColor || character?.accentColor,
      };
      setStyle(characterBtn, resolve(colStyles._character, characterStyle), true);
      applyCellAlignment(characterBtn, '_character');
    }
    // タイプ列
    if (roleBtn) {
      const ecRole = this._resolveCharaColors(chara, '_role');
      const rs = chara?.roleStyle || {};
      const roleRole = { bgColor: rs.bgColor || ecRole.bgColor, textColor: rs.textColor || ecRole.textColor, fontWeight: rs.fontWeight, fontStyle: rs.fontStyle, fontSize: rs.fontSize, fontFamily: rs.fontFamily, textStrokeColor: rs.textStrokeColor, textStrokeWidth: rs.textStrokeWidth, leftAccent: rs.leftAccent, underline: rs.underline, accentColor: rs.accentColor || chara?.accentColor };
      setStyle(roleBtn, resolve(colStyles._role, roleRole), true);
      applyCellAlignment(roleBtn, '_role');
    }
    // テキスト列
    if (textEl) {
      const ecText = this._resolveCharaColors(chara, '_text');
      const ts = chara?.textStyle || {};
      if (!!textEl._snAiRuby !== (ts.aiRuby === true)) {
        textEl._snAiRuby = ts.aiRuby === true;
        if (textEl._snAiRuby) this._queueAiRuby?.(textEl);
        else {
          textEl._snRubyTicket?.controller?.abort();
          this._snRubyState?.pending.delete(textEl);
          textEl._snRubyTicket = null;
          textEl.querySelectorAll('[data-auto-ruby="ai"]').forEach(span => span.replaceWith(span.textContent));
        }
      }
      const roleText = { bgColor: ts.bgColor || ecText.bgColor, textColor: ts.textColor || ecText.textColor, fontWeight: ts.fontWeight || chara?.fontWeight, fontStyle: ts.fontStyle || chara?.fontStyle, fontSize: ts.fontSize || chara?.fontSize, fontFamily: ts.fontFamily || chara?.fontFamily, textStrokeColor: ts.textStrokeColor || chara?.textStrokeColor, textStrokeWidth: ts.textStrokeWidth || chara?.textStrokeWidth, leftAccent: ts.leftAccent, underline: ts.underline, accentColor: ts.accentColor || chara?.accentColor };
      setStyle(textEl, resolve(colStyles._text, roleText), false);
      textEl.style.paddingLeft = '';
      textEl.style.paddingTop = '';
      if (chara?.indent) {
        const indVal = String(chara.indent).trim();
        const cssVal = /^\d+(\.\d+)?$/.test(indVal) ? indVal + 'em' : indVal;
        const isVert = this.doc.editor?.viewMode === 'vertical';
        if (isVert) textEl.style.paddingTop = cssVal;
        else textEl.style.paddingLeft = cssVal;
      }
      // textStyle を優先、chara レベルにフォールバック（?? で空文字は有効値として扱う）
      const effBefore = ts.textBefore ?? chara?.textBefore;
      if (effBefore) textEl.dataset.before = effBefore; else delete textEl.dataset.before;
      // 前の文字列はセルの余白へぶら下げる。○など約物以外の全角記号は余白より大きく、
      // セルの外へはみ出していたため、記号の幅ぶんだけ行頭側の余白を広げる。
      // 横書きで半角幅に詰める約物（「（等）は従来どおり8pxの余白に収まる。
      if (effBefore) {
        const vertical = this.doc.editor?.viewMode === 'vertical';
        const halved = /[「『（〔［｛〈《【〘〖“‘、。，．・：；]/u;
        let em = 0;
        for (const ch of String(effBefore)) {
          const cp = ch.codePointAt(0);
          const wide = cp >= 0x1100 && !(cp >= 0xff61 && cp <= 0xffdc);
          em += !wide ? 0.6 : (!vertical && halved.test(ch) ? 0.5 : 1);
        }
        textEl.style.setProperty('--sn2-before-reserve', em.toFixed(2) + 'em');
      } else {
        textEl.style.removeProperty('--sn2-before-reserve');
      }
      const effAfter = ts.textAfter ?? chara?.textAfter;
      if (effAfter) textEl.dataset.after = effAfter; else delete textEl.dataset.after;
      const textColSet = alignmentColSettings('_text');
      const effAlign = textColSet.align;
      if (effAlign) textEl.dataset.align = effAlign; else delete textEl.dataset.align;
      const effValign = textColSet.valign;
      if (effValign) textEl.dataset.valign = effValign; else delete textEl.dataset.valign;
      const effOverflow = textColSet.overflow;
      if (effOverflow) textEl.dataset.overflow = effOverflow; else delete textEl.dataset.overflow;
      // テキスト位置オフセット（1列 = 隣接セルの設定幅）
      // 横書き: translateX、縦書き: translateY で描画位置だけをずらす（レイアウト・枠線位置は固定）
      // 前回ずらしで隠したセルを先に戻す（列数を減らした時に、再描画なしでも隠れたままにならないように）
      rowEl.querySelectorAll('[data-sn2-shift-hidden]').forEach(cell => {
        cell.style.visibility = '';
        cell.style.borderColor = '';
        delete cell.dataset.sn2ShiftHidden;
      });
      if (chara?.textShiftDir && chara?.textShiftCols) {
        const isVert = this.doc.editor?.viewMode === 'vertical';
        const cols = Number(chara.textShiftCols) || 1;
        const hideCell = (el) => {
          el.dataset.sn2ShiftHidden = '1';
          el.style.visibility = 'hidden'; el.style.background = pageBg; el.style.borderColor = 'transparent';
        };
        const defaultWidths = { _gutter: 40, _gutter2: 48, _character: 88, _role: 88, _status: 92, _text: 300 };
        const widthFallback = (colId) => defaultWidths[colId]
          || Number(customColDefs.find(column => column.id === colId)?.width)
          || 80;
        // 列幅の数値を描画時に焼き込まず、リサイズ処理が更新するCSS変数を参照する。
        // これにより、本文を前後へずらした行の幅・移動量・見出し枠線もドラッグ中に追従する。
        const widthTerm = (colId) => {
          const horizontal = `var(--sn2-col-${colId}, ${widthFallback(colId)}px)`;
          return isVert ? `var(--sn2-vcol-${colId}, ${horizontal})` : horizontal;
        };
        const positiveOffset = terms => terms.length === 1 ? terms[0] : `calc(${terms.join(' + ')})`;
        const negativeOffset = terms => `calc(0px - ${terms.join(' - ')})`;
        const shiftedWidth = (base, terms) => terms.length ? `calc(${base} + ${terms.join(' + ')})` : base;
        // ずらし先は「実際の表示順でテキスト列の隣にある列」から数える。
        // 以前は キャラ/タイプ の固定順を使っていたため、列順を変えると
        // テキストが重なる列と隠れる列が食い違い、キャラ列までずれて見えていた。
        const standardCells = { _status: statusBtn, _role: roleBtn, _character: characterBtn, _gutter2: gutter2El, _gutter: gutterEl };
        const cellFor = id => standardCells[id] !== undefined
          ? standardCells[id]
          : [...rowEl.querySelectorAll('.sn2-custom-cell')].find(cell => cell.dataset.colId === id) || null;
        const order = (typeof this._getVisibleColumnIds === 'function' ? this._getVisibleColumnIds() : [])
          .filter(id => id !== '_handle');
        const textIndex = order.indexOf('_text');
        let neighbourIds;
        if (textIndex >= 0) {
          neighbourIds = chara.textShiftDir === 'after' ? order.slice(textIndex + 1) : order.slice(0, textIndex).reverse();
        } else if (chara.textShiftDir === 'after') {
          // 表示順を取れない時（部分的な描画）は従来の並び（テキストの後ろ=カスタム列）
          neighbourIds = [...rowEl.querySelectorAll('.sn2-custom-cell')].map(cell => cell.dataset.colId);
        } else {
          neighbourIds = ['_status', '_role', '_character', '_gutter2', '_gutter'];
        }
        const neighbours = neighbourIds
          .map(id => ({ id, el: cellFor(id) }))
          .filter(c => c.el);
        const offsetTerms = [];
        for (let j = 0; j < cols && j < neighbours.length; j++) {
          offsetTerms.push(widthTerm(neighbours[j].id));
          hideCell(neighbours[j].el);
        }
        if (chara.textShiftDir === 'after') {
          // 後にずらす: 横書き=右、縦書き=下
          const offset = offsetTerms.length ? positiveOffset(offsetTerms) : '0px';
          textEl.style.transform = isVert ? `translateY(${offset})` : `translateX(${offset})`;
        } else {
          const negative = offsetTerms.length ? negativeOffset(offsetTerms) : '0px';
          if (isVert) {
            // 縦書き: 高さ拡張+translateY+負マージンで下端レイアウトを維持
            textEl.style.setProperty('height', shiftedWidth('100%', offsetTerms), 'important');
            textEl.style.marginBottom = negative;
            textEl.style.transform = `translateY(${negative})`;
          } else {
            // 横書き: 幅拡張+translateX+負マージンで右端レイアウトを維持
            textEl.style.width = shiftedWidth(widthTerm('_text'), offsetTerms);
            textEl.style.marginRight = negative;
            textEl.style.transform = `translateX(${negative})`;
          }
        }
        textEl.style.marginLeft = '';
      } else {
        textEl.style.transform = '';
        textEl.style.width = '';
        textEl.style.height = '';
        textEl.style.marginLeft = '';
        textEl.style.marginRight = '';
        textEl.style.marginBottom = '';
      }
    }
    if (statusBtn && rowData && typeof this._renderRowStatusButton === 'function') {
      this._renderRowStatusButton(statusBtn, rowData);
    }
    // カスタム列（textShiftで非表示にされたセルはスキップ）
    rowEl.querySelectorAll('.sn2-custom-cell').forEach(cell => {
      if (cell.style.visibility === 'hidden') return;
      const colId = cell.dataset.colId;
      const cs = colStyles[colId] || {};
      const ecCustom = this._resolveCharaColors(chara, colId);
      const rs = chara?.customStyles?.[colId] || {};
      const roleCustom = {
        bgColor: rs.bgColor || ecCustom.bgColor,
        textColor: rs.textColor || ecCustom.textColor,
        fontWeight: rs.fontWeight,
        fontStyle: rs.fontStyle,
        fontSize: rs.fontSize,
        fontFamily: rs.fontFamily,
        textStrokeColor: rs.textStrokeColor,
        textStrokeWidth: rs.textStrokeWidth,
        leftAccent: rs.leftAccent,
        underline: rs.underline,
        accentColor: rs.accentColor,
      };
      const r = resolve(cs, roleCustom);
      cell.style.background = r.bgColor || '';
      cell.style.color = r.textColor || '';
      cell.style.fontWeight = r.fontWeight === 'bold' ? 'bold' : '';
      cell.style.fontStyle = r.fontStyle === 'italic' ? 'italic' : '';
      cell.style.fontSize = r.fontSize ? r.fontSize + 'px' : '';
      cell.style.fontFamily = r.fontFamily || '';
      const accentColor = r.accentColor || r.textColor || 'var(--accent)';
      cell.style.webkitTextStrokeColor = r.textStrokeColor || '';
      cell.style.webkitTextStrokeWidth = r.textStrokeWidth ? r.textStrokeWidth + 'px' : '';
      cell.style.paintOrder = (r.textStrokeColor || r.textStrokeWidth) ? 'stroke fill' : '';
      cell.style.boxShadow = r.leftAccent ? `inset 3px 0 0 ${accentColor}` : '';
      cell.style.textDecorationLine = r.underline ? 'underline' : '';
      cell.style.textDecorationColor = r.underline ? accentColor : '';
      applyCellAlignment(cell, colId, { alignDataset: true, overflowEl: cell.querySelector('.sn2-custom-text') });
    });
  }

  // 列間枠線: どの列の右側に線を引くかのSetを返す
  _getColumnBorderSet() {
    const cb = this.doc.editor?.columnBorders;
    if (!cb) return new Set();
    // 新形式: 配列 ['_gutter', '_role', ...]
    if (Array.isArray(cb)) return new Set(cb);
    // 旧形式: 文字列を変換
    if (cb === 'gutter-role') return new Set(['_gutter']);
    if (cb === 'role-text') return new Set(['_character', '_role']);
    if (cb === 'all-cols') {
      const s = new Set(['_gutter', '_gutter2', '_character', '_role', '_text']);
      if (this.doc.editor?.statusEnabled) s.add('_status');
      (this.doc.editor?.customColumns || []).forEach(c => s.add(c.id));
      return s;
    }
    return new Set();
  }

  // === レンダリング ===

  _teardownWrapResizeObserver() {
    if (this._wrapResizeObserver) {
      this._wrapResizeObserver.disconnect();
      this._wrapResizeObserver = null;
    }
    if (this._wrapResizeWindowHandler) {
      window.removeEventListener('resize', this._wrapResizeWindowHandler);
      this._wrapResizeWindowHandler = null;
    }
    if (this._wrapResizeInterval != null) {
      clearInterval(this._wrapResizeInterval);
      this._wrapResizeInterval = null;
    }
    if (this._wrapResizeRaf != null) {
      cancelAnimationFrame(this._wrapResizeRaf);
      this._wrapResizeRaf = null;
    }
    if (this._wrapResizeTimer != null) {
      clearTimeout(this._wrapResizeTimer);
      this._wrapResizeTimer = null;
    }
    this._wrapResizeLastSize = 0;
  }

  _setupWrapResizeObserver(scroll, viewMode, wrapMode, measuredSize = null) {
    this._teardownWrapResizeObserver();
    if (!scroll || !wrapMode) return;
    const isVertical = viewMode === 'vertical';
    const readSize = () => {
      if (!scroll.isConnected) return 0;
      const rect = scroll.getBoundingClientRect();
      const size = isVertical ? rect.width : rect.height;
      return Number.isFinite(size) ? Math.round(size) : 0;
    };
    // 段組みで直前に読んだ実寸を使う。監視コールバックでは毎回実測し、以後の変更も検出する。
    let lastSize = Number.isFinite(measuredSize) && measuredSize > 0 ? Math.round(measuredSize) : readSize();
    this._wrapResizeLastSize = lastSize;
    const currentWindowSize = () => {
      const view = isVertical ? scroll.ownerDocument?.defaultView : null;
      return view ? view.innerWidth + 'x' + view.innerHeight : '';
    };
    let lastWindowSize = currentWindowSize();
    const scheduleRender = () => {
      // 境界を動かす間だけ連続する通知をまとめる。最後の通知の実寸で段を確定する。
      // ウィンドウの大きさを変えている間も同じ。通知のたびに全行を詰め直すと1回100ms以上かかり、
      // ウィンドウの枠の動きそのものが引っかかる（300行で1回約130ms。2026-12-24 実測）。
      const windowSize = currentWindowSize();
      const windowResizing = lastWindowSize !== windowSize;
      lastWindowSize = windowSize;
      const resizing = windowResizing || (isVertical && scroll.ownerDocument.querySelector('.gb-split-handle.active'));
      if (this._wrapResizeTimer != null) {
        if (!isVertical) return;
        clearTimeout(this._wrapResizeTimer);
      }
      this._wrapResizeTimer = setTimeout(() => {
        this._wrapResizeTimer = null;
        if (!this.host || !this.doc || !scroll.isConnected || !this.host.contains(scroll)) return;
        const state = this.doc.editor || {};
        const currentMode = state.viewMode || 'horizontal';
        if (!state.wrapMode || currentMode !== viewMode) return;
        // 分割中にタイマーから矩形を読むと、書換え直後のシートも同期配置される。
        if (isVertical && scroll.ownerDocument.querySelector('.gb-split-handle.active')) {
          scheduleRender();
          return;
        }
        // 予約から実行までに隠れた場合も、次の表示時まで段組みを保留する。
        if (readSize() <= 0) {
          lastSize = 0;
          this._wrapResizeLastSize = 0;
          return;
        }
        this._repackWrapForResize?.();
        if (typeof GBLayout !== 'undefined') GBLayout.noteHeavyLayout?.();
        const editor = scroll.querySelector?.('.sn2-editor');
        if (editor) this._setupPanSpacer?.(scroll, editor, currentMode);
      }, resizing ? 80 : 0);
    };
    const checkSize = () => {
      const nextSize = readSize();
      if (nextSize <= 0) {
        if (scroll.isConnected) {
          lastSize = 0;
          this._wrapResizeLastSize = 0;
        }
        return;
      }
      if (Math.abs(nextSize - lastSize) < 2) return;
      lastSize = nextSize;
      this._wrapResizeLastSize = nextSize;
      scheduleRender();
    };
    if (typeof ResizeObserver === 'function') {
      this._wrapResizeObserver = new ResizeObserver(checkSize);
      this._wrapResizeObserver.observe(scroll);
      if (this.host && this.host !== scroll) this._wrapResizeObserver.observe(this.host);
      const root = this.host?.closest?.('.gb-scriptnote-root');
      if (root && root !== this.host && root !== scroll) this._wrapResizeObserver.observe(root);
      requestAnimationFrame(checkSize);
    } else {
      this._wrapResizeWindowHandler = checkSize;
      window.addEventListener('resize', this._wrapResizeWindowHandler);
    }
    // ResizeObserver がある時も倍率変更等の見落としを補う。ドラッグ中の
    // ポーリングだけを省き、通常の寸法通知と最終幅の検査は維持する。
    this._wrapResizeInterval = setInterval(() => {
      if (!isVertical || !scroll.ownerDocument.querySelector('.gb-split-handle.active')) checkSize();
    }, 180);
  }

  _getCustomColumns() {
    return Array.isArray(this.doc.editor?.customColumns) ? this.doc.editor.customColumns : [];
  }

  _getVisibleColumnIds(options = {}) {
    const includeHandle = options.includeHandle !== false;
    const statusEnabled = !!this.doc.editor?.statusEnabled;
    const visible = {
      _handle: true, _gutter: true, _gutter2: true, _character: true, _role: true,
      _status: statusEnabled, _text: true,
      ...(this.doc.editor?.visibleStandardColumns || {}),
    };
    visible._handle = true;
    if (!statusEnabled) visible._status = false;
    const standard = ['_handle', '_gutter', '_gutter2', '_character', '_role', '_status', '_text']
      .filter(id => (includeHandle || id !== '_handle') && visible[id] !== false);
    const custom = this._getCustomColumns().filter(column => column?.id && column.visible !== false).map(column => column.id);
    const ids = [...standard, ...custom];
    const order = Array.isArray(this.doc.editor?.columnOrder) ? this.doc.editor.columnOrder : [];
    const handle = ids.includes('_handle');
    const rest = ids.filter(id => id !== '_handle');
    rest.sort((left, right) => {
      const li = order.indexOf(left);
      const ri = order.indexOf(right);
      if (li >= 0 && ri >= 0) return li - ri;
      if (li >= 0) return -1;
      if (ri >= 0) return 1;
      return 0;
    });
    return handle ? ['_handle', ...rest] : rest;
  }

  _measurementHtmlWithoutAria(html) {
    // 本文やコメントに含まれる文字列は保持し、HTMLタグ内の補助ラベルだけを除く。
    return html.replace(/<!--[\s\S]*?-->|<(?:[^>"']|"[^"]*"|'[^']*')*>/g,
      tag => tag.startsWith('<!--') ? tag : tag.replace(/\saria-label="[^"]*"/g, ''));
  }

  _wrapRowMeasurementKey(el, viewMode) {
    let key = this._measurementHtmlWithoutAria(el.outerHTML);
    if (viewMode === 'horizontal') {
      el.querySelectorAll('.sn2-gutter[data-overflow="overflow"]').forEach(node => {
        if (node.children.length) return;
        const original = this._measurementHtmlWithoutAria(node.outerHTML);
        const copy = node.cloneNode(true);
        copy.textContent = node.textContent.replace(/[0-9]/g, '0');
        key = key.replace(original, this._measurementHtmlWithoutAria(copy.outerHTML));
      });
    }
    return key;
  }

  _findWrapRowSizeCache(globalKey) {
    return [this._wrapRowSizeCache, this._previousWrapRowSizeCache]
      .find(cache => cache?.globalKey === globalKey) || null;
  }

  _rememberWrapRowSizeCache(cache) {
    if (this._wrapRowSizeCache?.globalKey !== cache.globalKey) {
      this._previousWrapRowSizeCache = this._wrapRowSizeCache;
    }
    this._wrapRowSizeCache = cache;
  }

  _render() {
    this._renderSteps(false).next();
  }

  *_renderSteps(cooperative) {
    if (!this.host || !this.doc) return;
    if (this._snRubyState && this._snRubyState.doc !== this.doc) this._stopAiRuby?.();
    const renderId = this._renderId = (this._renderId || 0) + 1;
    this._repackWrapForResize = null;
    this._wrapRowSizeUnchanged = null;
    this._prepareWrapRowHeights = null;
    this._refreshScriptNoteColumnLayout = null;
    this._adoptScriptNoteRenderedDocument = null;
    this._teardownWrapResizeObserver();
    if (typeof this._sanitizeRowSelection === 'function') this._sanitizeRowSelection();
    // フロートバーを除去（document.body上にあるため host.innerHTML='' では消えない）
    document.querySelectorAll('.sn2-row-bulk-bar').forEach(el => el.remove());
    // スクロール位置を保存（DOM再構築で失われるため）
    const prevScroll = this.host.querySelector('.sn2-scroll');
    const savedScrollTop = prevScroll ? prevScroll.scrollTop : 0;
    const savedScrollLeft = prevScroll ? prevScroll.scrollLeft : 0;
    // 初回の段分けの目安だけを旧領域から読む。新しい本文を置いた後に
    // settleWrapPackingが現在の実寸で全行の収まりを確定する。
    const previousViewportRect = prevScroll?.getBoundingClientRect()
      ?? (this.doc.editor?.wrapMode && this.doc.editor.viewMode === 'vertical'
        ? this.host.getBoundingClientRect() : null);
    this._calcCache = null;
    const calc = this._calcPagePanel();
    const viewMode = this.doc.editor?.viewMode || 'horizontal';
    const statusEnabled = !!this.doc.editor?.statusEnabled;
    const wrapMode = !!this.doc.editor?.wrapMode;
    const customCols = this._getCustomColumns();
    const colWidths = this.doc.editor?.columnWidths || {};

    const scroll = document.createElement('div');
    scroll.className = 'sn2-scroll' + (viewMode === 'vertical' ? ' sn2-vertical' : '') + (wrapMode ? ' sn2-wrap' : '');
    if (this.doc.editor?.pageBreakSpacing === false) scroll.classList.add('sn2-no-page-break-spacing');
    const pageBreakGap = Number(this.doc.editor?.pageBreakGap);
    scroll.style.setProperty('--sn2-page-break-gap', `${Number.isFinite(pageBreakGap) ? Math.max(0, Math.min(200, pageBreakGap)) : 24}px`);
    const spreadBorderGap = Number(this.doc.editor?.spreadBorder?.gap);
    scroll.style.setProperty('--sn2-spread-border-gap', `${Number.isFinite(spreadBorderGap) ? Math.max(0, Math.min(200, spreadBorderGap)) : 0}px`);
    // 余白
    const marginRaw = this.doc.editor?.margin || '';
    const marginVal = marginRaw ? (/^\d+$/.test(marginRaw) ? marginRaw + 'px' : marginRaw) : '';
    if (marginVal) scroll.style.setProperty('--sn2-margin', marginVal);
    // 段間隔（折り返しの段と段の間。未指定なら余白と同じ）
    const wrapGapRaw = String(this.doc.editor?.wrapGap ?? '').trim();
    const wrapGapVal = wrapGapRaw ? (/^\d+$/.test(wrapGapRaw) ? wrapGapRaw + 'px' : wrapGapRaw) : '';
    if (wrapGapVal) scroll.style.setProperty('--sn2-wrap-gap', wrapGapVal);
    const editor = document.createElement('div');
    editor.className = 'sn2-editor';
    // 縦書き時のテキスト行数制限
    if (viewMode === 'vertical') {
      const vLines = this.doc.editor?.textWidth || 20;
      editor.style.setProperty('--sn2-vtext-lines', String(vLines));
    }
    // 段組み幅: ヘッダーの幅を基準にする（レンダリング後に測定）
    if (wrapMode && viewMode !== 'vertical') {
      // 一旦仮の値で設定、レンダリング後にヘッダーの実幅で更新
      const estWidth = (colWidths._handle || 20) + (colWidths._gutter || 40) + (colWidths._gutter2 || 48)
        + (colWidths._character || 88) + (colWidths._role || 88) + (statusEnabled ? (colWidths._status || 92) : 0)
        + (colWidths._text || 300) + customCols.reduce((s, c) => s + (colWidths[c.id] || c.width || 80), 0);
      editor.style.setProperty('--sn2-column-width', estWidth + 'px');
    }
    this._syncRoleManagementDirection?.(viewMode);
    editor.dataset.border = this.doc.editor?.borderMode || 'all';
    editor.style.setProperty('--sn2-border-color', this.doc.editor?.borderColor || 'var(--border)');
    { const bw = String(this.doc.editor?.borderWidth || '1px');
      editor.style.setProperty('--sn2-border-width', /^\d+(\.\d+)?$/.test(bw) ? bw + 'px' : bw);
    }
    if (typeof applyFileStyleToElement === 'function') {
      [this.host, scroll, editor].forEach(target => applyFileStyleToElement(this.doc.editor || {}, target, 'scriptnote'));
    } else if (this.doc.editor?.themeId && typeof MeldexThemeManager !== 'undefined' && typeof MeldexThemeManager.getThemeById === 'function') {
      const themeVars = MeldexThemeManager.getThemeById(this.doc.editor.themeId)?.ui?.cssVars || {};
      [this.host, scroll, editor].forEach(target => {
        if (!target) return;
        Object.entries(themeVars).forEach(([key, value]) => {
          if (typeof COMMON_THEME_SURFACE_STYLE_KEYS !== 'undefined' && COMMON_THEME_SURFACE_STYLE_KEYS.has(key)) return;
          if (key.startsWith('--')) target.style.setProperty(key, value);
        });
      });
    }
    // テーマ設定
    if (this.doc.editor?.hoverBgColor) editor.style.setProperty('--sn2-hover-bg', this.doc.editor.hoverBgColor);
    if (this.doc.editor?.dropIndicatorColor) editor.style.setProperty('--sn2-drop-color', this.doc.editor.dropIndicatorColor);
    if (this.doc.editor?.spreadBorderColor) editor.style.setProperty('--sn2-spread-border-color', this.doc.editor.spreadBorderColor);
    if (this.doc.editor?.caretColor) editor.style.setProperty('--sn2-caret-color', this.doc.editor.caretColor);
    if (this.doc.editor?.dragSelectColor) editor.style.setProperty('--sn2-drag-select-color', this.doc.editor.dragSelectColor);
    if (this.doc.editor?.selectionColor) scroll.style.setProperty('--sn2-selection-color', this.doc.editor.selectionColor);
    if (this.doc.editor?.selectionTextColor) scroll.style.setProperty('--sn2-selection-fg', this.doc.editor.selectionTextColor);
    if (this.doc.editor?.caretWidth) {
      const cw = String(this.doc.editor.caretWidth);
      editor.style.setProperty('--sn2-caret-width', /^\d+(\.\d+)?$/.test(cw) ? cw + 'px' : cw);
    }
    if (this.doc.editor?.spreadBorderWidth) {
      const sbw = String(this.doc.editor.spreadBorderWidth);
      editor.style.setProperty('--sn2-spread-border-width', /^\d+(\.\d+)?$/.test(sbw) ? sbw + 'px' : sbw);
    }
    if (this.doc.editor?.dropIndicatorWidth) {
      const dw = String(this.doc.editor.dropIndicatorWidth);
      editor.style.setProperty('--sn2-drop-width', /^\d+(\.\d+)?$/.test(dw) ? dw + 'px' : dw);
    }
    // 基本テキスト設定
    if (this.doc.editor?.baseTextColor) scroll.style.setProperty('--sn2-base-text-color', this.doc.editor.baseTextColor);
    if (this.doc.editor?.baseTextFontFamily) scroll.style.setProperty('--sn2-base-text-font-family', this.doc.editor.baseTextFontFamily);
    if (this.doc.editor?.baseTextBold) scroll.style.setProperty('--sn2-base-text-bold', this.doc.editor.baseTextBold);
    if (this.doc.editor?.baseTextItalic) scroll.style.setProperty('--sn2-base-text-italic', this.doc.editor.baseTextItalic);
    if (this.doc.editor?.baseTextFontSize) scroll.style.setProperty('--sn2-base-text-font-size', this.doc.editor.baseTextFontSize + 'px');
    const lineHeight = viewMode === 'vertical'
      ? (this.doc.editor?.baseTextLineHeightV ?? this.doc.editor?.baseTextLineHeightH ?? this.doc.editor?.baseTextLineHeight)
      : (this.doc.editor?.baseTextLineHeightH ?? this.doc.editor?.baseTextLineHeightV ?? this.doc.editor?.baseTextLineHeight);
    if (lineHeight != null && lineHeight !== '') {
      scroll.style.setProperty('--sn2-base-text-line-height', String(lineHeight));
    }
    const letterSpacing = viewMode === 'vertical'
      ? (this.doc.editor?.baseTextLetterSpacingV ?? this.doc.editor?.baseTextLetterSpacingH ?? this.doc.editor?.baseTextLetterSpacing)
      : (this.doc.editor?.baseTextLetterSpacingH ?? this.doc.editor?.baseTextLetterSpacingV ?? this.doc.editor?.baseTextLetterSpacing);
    if (letterSpacing != null && letterSpacing !== '') {
      const ls = String(letterSpacing);
      scroll.style.setProperty('--sn2-base-text-letter-spacing', /^-?\d+(\.\d+)?$/.test(ls) ? ls + 'em' : ls);
    }
    // ルビ設定（3つの設定入口で共有するRubyPresentationを一度だけ適用）
    if (typeof MeldexRubyPresentation !== 'undefined') MeldexRubyPresentation.applyToEditor(this, scroll);
    else {
      if (this.doc.editor?.rubyFontSize) scroll.style.setProperty('--sn2-ruby-size', this.doc.editor.rubyFontSize + 'em');
      if (this.doc.editor?.rubyOffset != null) scroll.style.setProperty('--sn2-ruby-offset', this.doc.editor.rubyOffset + 'px');
    }

    // ヘッダー生成
    const colLabels = this.doc.editor?.columnLabels || {};
    const countDef = this._getCountDef();
    const defaultLabels = { _gutter: countDef.primaryLabel, _gutter2: countDef.secondaryLabel, _character: 'キャラ', _role: 'タイプ', _status: '採用状況', _text: 'テキスト' };
    const buildColumns = () => {
      const colWidths = this.doc.editor?.columnWidths || {};
      const textWidth = colWidths._text || 0;
      const allStdCols = [
        { id: '_handle', label: '', width: colWidths._handle || 54 },
        { id: '_gutter', label: colLabels._gutter || defaultLabels._gutter, width: colWidths._gutter || 40 },
        { id: '_gutter2', label: colLabels._gutter2 || defaultLabels._gutter2, width: colWidths._gutter2 || 48 },
        { id: '_character', label: colLabels._character || defaultLabels._character, width: colWidths._character || 88 },
        { id: '_role', label: colLabels._role || defaultLabels._role, width: colWidths._role || 88 },
        { id: '_status', label: colLabels._status || defaultLabels._status, width: colWidths._status || 92 },
        { id: '_text', label: colLabels._text || defaultLabels._text, width: textWidth },
      ];
      // 列のアイコン（列メニューの「アイコンを変更」で選ぶ）。固定列は standardColumnSettings、追加列は列定義に持つ。
      const stdHeaderSettings = this.doc.editor?.standardColumnSettings || {};
      allStdCols.forEach(col => { col.icon = typeof stdHeaderSettings[col.id]?.icon === 'string' ? stdHeaderSettings[col.id].icon : ''; });
      return [
        ...allStdCols,
        ...customCols.map(c => ({ id: c.id, label: c.label || c.id, width: colWidths[c.id] || c.width || 80, icon: typeof c.icon === 'string' ? c.icon : '' })),
      ];
    };
    const allColumns = buildColumns();
    const columnsById = new Map(allColumns.map(column => [column.id, column]));
    const cols = this._getVisibleColumnIds().map(id => columnsById.get(id)).filter(Boolean);
    const buildHeader = (withResizer = true, instanceKey = '') => {
      const h = document.createElement('div');
      h.className = 'sn2-header' + (viewMode === 'vertical' ? ' sn2-header-vertical' : '');
      const safeId = (value) => String(value || 'col').replace(/[^a-zA-Z0-9_-]/g, '-');
      const e2eSuffix = instanceKey ? `-${safeId(instanceKey)}` : '';
      const colLabel = (col) => String(col?.label || defaultLabels[col?.id] || '列').trim() || '列';
      cols.forEach((col, ci) => {
        // リサイザーをセルの前に配置（前のセルとの境界）
        if (withResizer && ci > 0 && cols[ci - 1].id !== '_handle') {
          const resizeCol = cols[ci - 1];
          const resizer = document.createElement('div');
          resizer.className = 'sn2-col-resizer';
          resizer.dataset.colId = resizeCol.id;
          resizer.dataset.e2eId = `sn2-col-resizer-${safeId(resizeCol.id)}${e2eSuffix}`;
          resizer.tabIndex = 0;
          resizer.setAttribute('role', 'separator');
          resizer.setAttribute('aria-orientation', viewMode === 'vertical' ? 'horizontal' : 'vertical');
          resizer.setAttribute('aria-label', `${colLabel(resizeCol)}列の幅を調整`);
          // ドラッグで前のセルのサイズを変える
          resizer.addEventListener('pointerdown', (e) => this._startColResize(e, resizeCol.id, resizer));
          resizer.addEventListener('keydown', (e) => this._handleColResizerKeydown?.(e, resizeCol.id));
          h.appendChild(resizer);
        }
        const cell = document.createElement('div');
        const isTextFlex = col.id === '_text' && !col.width;
        cell.className = 'sn2-header-cell' + (isTextFlex ? ' sn2-header-flex' : '');
        cell.textContent = col.label;
        cell.dataset.colId = col.id;
        cell.dataset.colLabel = col.label;
        cell.dataset.e2eId = `sn2-header-cell-${safeId(col.id)}${e2eSuffix}`;
        if (viewMode === 'vertical' && col.id !== '_handle') this._wrapTcy(cell);
        if (col.id !== '_handle') this._prependScriptNoteHeaderIcon?.(cell, this._getScriptNoteColumnIcon?.(col.id) ?? col.icon);
        if (col.width) cell.style.width = viewMode === 'vertical' ? '' : `var(--sn2-col-${col.id}, ${col.width}px)`;
        // ヘッダーセルのD&D並べ替え（_handle以外）
        if (col.id !== '_handle') {
          cell.draggable = true;
          cell.addEventListener('dragstart', (ev) => {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', col.id);
            cell.style.opacity = '0.4';
          });
          cell.addEventListener('dragend', () => { cell.style.opacity = ''; });
          cell.addEventListener('dragover', (ev) => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; cell.style.borderBottom = '2px solid var(--blue, #4a90d9)'; });
          cell.addEventListener('dragleave', () => { cell.style.borderBottom = ''; });
          cell.addEventListener('drop', (ev) => {
            ev.preventDefault();
            cell.style.borderBottom = '';
            const dragId = ev.dataTransfer.getData('text/plain');
            if (!dragId || dragId === col.id) return;
            const order = cols.filter(c => c.id !== '_handle').map(c => c.id);
            const fromIdx = order.indexOf(dragId);
            const toIdx = order.indexOf(col.id);
            if (fromIdx < 0 || toIdx < 0) return;
            order.splice(fromIdx, 1);
            order.splice(toIdx, 0, dragId);
            this._pushUndo('列順序変更');
            if (!this.doc.editor) this.doc.editor = {};
            this.doc.editor.columnOrder = order;
            if (!this._refreshScriptNoteColumnLayout?.()) this._render();
            this._markDirty();
          });
        }
        // ハンドル列ヘッダー: クリックで全選択/全解除メニュー
        if (col.id === '_handle') {
          cell.style.cursor = 'pointer';
          cell.tabIndex = 0;
          cell.setAttribute('role', 'button');
          cell.setAttribute('aria-label', '行選択メニュー');
          cell.setAttribute('aria-haspopup', 'menu');
          cell.setAttribute('aria-expanded', 'false');
          cell.dataset.e2eId = 'sn2-header-select-menu-trigger' + e2eSuffix;
          const openSelectMenu = (ev) => {
            ev.stopPropagation();
            document.querySelectorAll('.sn2-header-popup').forEach(el => el.remove());
            document.querySelectorAll('[data-e2e-id^="sn2-header-select-menu-trigger"][aria-expanded="true"]').forEach(el => {
              el.setAttribute('aria-expanded', 'false');
            });
            const popup = document.createElement('div');
            popup.id = `sn2-header-select-menu-${Date.now()}`;
            popup.className = 'sn2-header-popup sn2-header-select-popup';
            popup.dataset.e2eId = 'sn2-header-select-menu';
            popup.setAttribute('role', 'menu');
            popup.setAttribute('aria-label', '行選択メニュー');
            let closeHandler = null;
            let escapeHandler = null;
            const closePopup = (restoreFocus = false) => {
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
              if (restoreFocus) cell.focus();
            };
            const mkBtn = (text, actionId, fn) => {
              const b = document.createElement('button');
              b.className = 'sn2-header-popup-item'; b.type = 'button'; b.textContent = text;
              b.dataset.e2eId = `sn2-header-select-menu-${actionId}`;
              b.setAttribute('role', 'menuitem');
              b.addEventListener('click', () => { closePopup(false); fn(); });
              return b;
            };
            popup.appendChild(mkBtn('全選択', 'select-all', () => this._selectAllRows()));
            popup.appendChild(mkBtn('全選択解除', 'clear', () => this._clearRowSelection()));
            popup.style.cssText = 'position:fixed;z-index:10000;';
            document.body.appendChild(popup);
            cell.setAttribute('aria-expanded', 'true');
            cell.setAttribute('aria-controls', popup.id);
            positionPopup(popup, cell.getBoundingClientRect());
            if (typeof clampPopupToViewport === 'function') clampPopupToViewport(popup);
            closeHandler = (e) => {
              if (!popup.contains(e.target) && e.target !== cell) closePopup(false);
            };
            escapeHandler = (e) => {
              if (e.key !== 'Escape') return;
              // メニューが別の経路で取り除かれていたら、Escape を横取りせずに後始末だけする。
              if (!popup.isConnected) { closePopup(false); return; }
              e.preventDefault();
              e.stopPropagation();
              closePopup(true);
            };
            document.addEventListener('keydown', escapeHandler, true);
            requestAnimationFrame(() => popup.querySelector('.sn2-header-popup-item')?.focus());
            setTimeout(() => {
              if (popup.isConnected) document.addEventListener('pointerdown', closeHandler, true);
            }, 0);
          };
          cell.addEventListener('click', openSelectMenu);
          cell.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            ev.preventDefault();
            openSelectMenu(ev);
          });
        }
        // ヘッダーセルのイベント（_handle以外、段ヘッダーでもメニュー表示可）
        if (col.id !== '_handle') {
          let clickTimer = null;
          cell.tabIndex = 0;
          cell.setAttribute('role', 'button');
          cell.setAttribute('aria-haspopup', 'menu');
          cell.setAttribute('aria-expanded', 'false');
          cell.setAttribute('aria-label', `${colLabel(col)}列メニュー`);
          if (!this._readOnly) cell.dataset.gbTooltipKey = 'scenario.column';
          cell.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }
            clickTimer = setTimeout(() => { clickTimer = null; this._showHeaderMenu(cell, col.id); }, 250);
          });
          cell.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            ev.preventDefault();
            if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
            this._showHeaderMenu(cell, col.id);
          });
          cell.addEventListener('dblclick', (ev) => {
            ev.stopPropagation();
            if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
            // メニューが開いていたら閉じる
            document.querySelectorAll('.sn2-header-popup, .sn2-header-sub-popup').forEach(el => el.remove());
            this._startHeaderLabelEdit(cell, col.id);
          });
          cell.style.cursor = 'pointer';
        }
        h.appendChild(cell);
      });
      // 最後のセル（テキスト or カスタム列）の下端/右端のリサイザー
      if (withResizer && cols.length > 0) {
        const lastCol = cols[cols.length - 1];
        const resizer = document.createElement('div');
        resizer.className = 'sn2-col-resizer';
        resizer.dataset.colId = lastCol.id;
        resizer.dataset.e2eId = `sn2-col-resizer-${safeId(lastCol.id)}${e2eSuffix}`;
        resizer.tabIndex = 0;
        resizer.setAttribute('role', 'separator');
        resizer.setAttribute('aria-orientation', viewMode === 'vertical' ? 'horizontal' : 'vertical');
        resizer.setAttribute('aria-label', `${colLabel(lastCol)}列の幅を調整`);
        resizer.addEventListener('pointerdown', (e) => this._startColResize(e, lastCol.id, resizer));
        resizer.addEventListener('keydown', (e) => this._handleColResizerKeydown?.(e, lastCol.id));
        h.appendChild(resizer);
      }
      // スペーサー（ヘッダーの残り領域をページ背景色に）
      const spacer = document.createElement('div');
      spacer.className = 'sn2-header-spacer';
      h.appendChild(spacer);
      return h;
    };
    // 折り返しでは段ごとに見出しを作る。通常表示用の未使用のイベント付き見出しは作らない。
    const header = wrapMode ? null : buildHeader(true);

    // CSS変数で列幅/高さを設定
    const setColVars = (el) => {
      cols.forEach(col => {
        if (col.width) {
          el.style.setProperty(`--sn2-col-${col.id}`, col.width + 'px');
          if (viewMode === 'vertical') el.style.setProperty(`--sn2-vcol-${col.id}`, col.width + 'px');
        } else {
          el.style.removeProperty(`--sn2-col-${col.id}`);
          el.style.removeProperty(`--sn2-vcol-${col.id}`);
        }
      });
      el.style.setProperty('--sn2-text-flex', this.doc.editor?.columnWidths?._text > 0 ? '0 0 auto' : '0 1 auto');
    };
    setColVars(scroll);
    setColVars(editor);

    // 全行を生成（フィルタ適用）
    const mergeDisplay = !!this.doc.editor?.mergeDisplay;
    const sb = this.doc.editor?.spreadBorder;
    const allRowEls = [];
    const allRowCalcs = []; // 見開き区切り判定用
    // DOMに接続する前の生成だけを小分けにする。表示・保存の対象に部分的な本文を渡さない。
    let sliceStart = cooperative ? performance.now() : 0;
    let prevVisibleRow = null;
    let prevVisibleCalc = null;
    for (let i = 0; i < this.doc.rows.length; i++) {
      if (cooperative && performance.now() - sliceStart >= 12) {
        yield;
        if (this._renderId !== renderId) return;
        sliceStart = performance.now();
      }
      // フィルタで非表示
      if (!this._isRoleVisible(this.doc.rows[i])) continue;
      const prevRow = prevVisibleRow;
