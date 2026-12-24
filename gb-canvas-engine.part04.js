/* gb-canvas-engine.part04.js */
  // 接続線もコピー（選択ノード間のもの）
  (_bdClipboardConnections || []).forEach(c => {
    if (idMap[c.from] && idMap[c.to]) {
      const copiedConnection = {
      id: bdId(),
      from:idMap[c.from],
      to:idMap[c.to],
      arrow:c.arrow,
      label:c.label,
      style:c.style,
      semanticId:c.semanticId,
      styleRef:c.styleRef,
      width:c.width,
      straight:c.straight,
      pathType:c.pathType,
      hidden:c.hidden,
      color:c.color,
      labelTextColor:c.labelTextColor,
      labelBgColor:c.labelBgColor,
      labelBorderColor:c.labelBorderColor,
      labelBorderWidth:c.labelBorderWidth,
      fontBold:c.fontBold,
      fontItalic:c.fontItalic,
      fontFamily:c.fontFamily,
      textVisible:c.textVisible,
      textAlongPath:c.textAlongPath,
      textAutoFlip:c.textAutoFlip,
      textShadowWidth:c.textShadowWidth,
      textShadowColor:c.textShadowColor,
      fromAnchor:c.fromAnchor,
      toAnchor:c.toAnchor,
      branchRatio:c.branchRatio,
      cornerRadius:c.cornerRadius,
      controlPoints: Array.isArray(c.controlPoints) && c.controlPoints.length === 2
        ? [{ dx: c.controlPoints[0].dx, dy: c.controlPoints[0].dy },
           { dx: c.controlPoints[1].dx, dy: c.controlPoints[1].dy }]
        : undefined,
      };
      bd.connections.push(copiedConnection);
      newConnectionIds.push(copiedConnection.id);
    }
  });
  // 新ノードを選択
  bd.selected = new Set(newNodes.map(n=>n.id));
  bdClearConnectionSelection();
  if (typeof bdInvalidateConnectionRuntimeIndex === 'function') bdInvalidateConnectionRuntimeIndex();
  if (typeof bdRefreshNodesPartial === 'function') {
    bdRefreshNodesPartial(newNodes.map(node => node.id), 'paste-nodes', {
      frames: true,
      minimap: true,
      boardUi: true,
      detailPanel: true,
    });
    newConnectionIds.forEach(id => {
      if (typeof bdMarkConnectionDirty === 'function') bdMarkConnectionDirty(id, 'paste-connections');
    });
  } else if (typeof bdRunFullRender === 'function') bdRunFullRender('paste-fallback');
  else bdRender();
  bdDirty();
  showStatus(newNodes.length + '\u500b\u306e\u30ce\u30fc\u30c9\u3092\u30da\u30fc\u30b9\u30c8\u3057\u307e\u3057\u305f');
}

// --- アンドゥ/リドゥ ---
// v0.6.198 フェーズ3-3: 本体アプリ（gb-history.js を読み込む環境）では bdPushUndo/bdUndo/
// bdRedo/bdClearUndoStacks は 'board:<パス>' スコープの共通履歴（historyPush/historyUndo/
// historyRedo）へ委譲し、履歴パネルとも連動する。単独起動アプリ（board-standalone.html 等、
// gb-history.js を読み込まない）では historyPush 等が未定義のため、従来どおり
// _bdUndoStack/_bdRedoStack の自己完結スタックにフォールバックする（挙動を変えない後方互換）。
const _bdUndoStack = [], _bdRedoStack = [], _BD_UNDO_MAX = 30;
function _bdHasCommonHistory() {
  return typeof historyPush === 'function' && typeof historyUndo === 'function' && typeof historyRedo === 'function';
}
function _bdHistoryScope(path) {
  const p = path != null ? path : (typeof bd !== 'undefined' ? bd.path : '');
  if (typeof bd !== 'undefined' && bd._historyScope && (path == null || path === bd.path)) return bd._historyScope;
  return 'board:' + String(p || '').replace(/\\/g, '/');
}
function _bdFastCloneDeepValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    const len = val.length;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) out[i] = _bdFastCloneDeepValue(val[i]);
    return out;
  }
  const out = {};
  for (const key in val) {
    if (Object.prototype.hasOwnProperty.call(val, key)) {
      out[key] = _bdFastCloneDeepValue(val[key]);
    }
  }
  return out;
}

function _bdFastCloneRecord(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  const copy = { ...rec };
  for (const key in copy) {
    const v = copy[key];
    if (v !== null && typeof v === 'object') {
      copy[key] = _bdFastCloneDeepValue(v);
    }
  }
  return copy;
}

function _bdBuildSnapshotObject(cloneRecords) {
  const mapList = list => {
    if (!Array.isArray(list)) return [];
    return cloneRecords ? list.map(_bdFastCloneRecord) : list;
  };
  const maybeClone = val => (cloneRecords ? _bdFastCloneDeepValue(val) : val);
  return {
    historyPath: bd.path,
    nodes: mapList(bd.nodes),
    connections: mapList(bd.connections),
    groups: mapList(bd.groups),
    topicViewDocument: maybeClone(bd.topicViewDocument),
    activeBoardViewId: bd.activeBoardViewId,
    camera: { panX: bd.panX, panY: bd.panY, zoom: bd.zoom, rotation: bd.rotation },
    hiddenTopicRefs: maybeClone(bd.hiddenTopicRefs),
    topicStyleOverrides: maybeClone(bd.topicStyleOverrides),
    // 課題10-2 (2026-08-14): undo/redo のたびに選択が全解除されていたため、選択集合も
    // スナップショットへ含めて復元時に再選択する (_bdApplySnapshot 側で現存IDへ絞る)。
    selectedNodeIds: [...((bd.selected instanceof Set) ? bd.selected : [])],
    selectedConnIds: typeof bdGetSelectedConnectionIds === 'function' ? [...bdGetSelectedConnectionIds()] : [],
    cardStyles: mapList(bd.cardStyles),
    lineStyles: mapList(bd.lineStyles),
    depthStyles: mapList(bd.depthStyles),
    activeDepthStylePreset: bd.activeDepthStylePreset || '',
    activeCardStyle: bd.activeCardStyle,
    newCardStyleRef: bd.newCardStyleRef || '',
    activeLineStyle: bd.activeLineStyle,
    stylePresetSeedVersion: bd._stylePresetSeedVersion || 0,
    themeId: bd.themeId || '',
    displayLayers: bd.displayLayers ? { ...bd.displayLayers } : null,
    statuses: mapList(bd.statuses),
    displayFilters: maybeClone(bd.displayFilters),
    globalStyleDefaults: maybeClone(typeof bdCaptureGlobalStyleDefaults === 'function' ? bdCaptureGlobalStyleDefaults() : null),
    _numbering: bd._numbering || false,
    _bgColor: bd._bgColor || '',
    _fileStyle: maybeClone(bd._fileStyle || null),
    llmSemantics: maybeClone(bd.llmSemantics || (typeof bdDefaultLlmSemantics === 'function' ? bdDefaultLlmSemantics() : null)),
    _showShadow: !!bd._showShadow,
    _textRotateOnLine: !!bd._textRotateOnLine,
    gapSiblings: bd.gapSiblings ?? null,
    gapLevels: bd.gapLevels ?? null,
    autoAlign: bd.autoAlign !== false,
  };
}

function _bdCloneSnapshotObjectForApply(snap) {
  if (!snap || typeof snap !== 'object') return snap;
  return {
    ...snap,
    nodes: Array.isArray(snap.nodes) ? snap.nodes.map(_bdFastCloneRecord) : [],
    connections: Array.isArray(snap.connections) ? snap.connections.map(_bdFastCloneRecord) : [],
    groups: Array.isArray(snap.groups) ? snap.groups.map(_bdFastCloneRecord) : [],
    topicViewDocument: _bdFastCloneDeepValue(snap.topicViewDocument),
    camera: snap.camera ? { ...snap.camera } : undefined,
    hiddenTopicRefs: _bdFastCloneDeepValue(snap.hiddenTopicRefs),
    topicStyleOverrides: _bdFastCloneDeepValue(snap.topicStyleOverrides),
    selectedNodeIds: Array.isArray(snap.selectedNodeIds) ? [...snap.selectedNodeIds] : [],
    selectedConnIds: Array.isArray(snap.selectedConnIds) ? [...snap.selectedConnIds] : [],
    cardStyles: Array.isArray(snap.cardStyles) ? snap.cardStyles.map(_bdFastCloneRecord) : snap.cardStyles,
    lineStyles: Array.isArray(snap.lineStyles) ? snap.lineStyles.map(_bdFastCloneRecord) : snap.lineStyles,
    depthStyles: Array.isArray(snap.depthStyles) ? snap.depthStyles.map(_bdFastCloneRecord) : snap.depthStyles,
    displayLayers: snap.displayLayers ? { ...snap.displayLayers } : snap.displayLayers,
    statuses: Array.isArray(snap.statuses) ? snap.statuses.map(_bdFastCloneRecord) : snap.statuses,
    displayFilters: _bdFastCloneDeepValue(snap.displayFilters),
    globalStyleDefaults: _bdFastCloneDeepValue(snap.globalStyleDefaults),
    _fileStyle: _bdFastCloneDeepValue(snap._fileStyle),
    llmSemantics: _bdFastCloneDeepValue(snap.llmSemantics),
  };
}

function _bdSnapshot() {
  return JSON.stringify(_bdBuildSnapshotObject(false));
}
const _bdDefaultSnapshotRef = _bdSnapshot;

function _bdCaptureHistorySnapshot() {
  if (typeof _bdSnapshot === 'function' && _bdSnapshot !== _bdDefaultSnapshotRef) {
    return _bdSnapshot();
  }
  const totalEntities = (Array.isArray(bd?.nodes) ? bd.nodes.length : 0)
    + (Array.isArray(bd?.connections) ? bd.connections.length : 0);
  if (totalEntities >= 200) {
    return _bdBuildSnapshotObject(true);
  }
  return _bdSnapshot();
}

function _bdMaterializeHistorySnapshot(snap) {
  if (typeof snap === 'string') return JSON.parse(snap);
  return _bdCloneSnapshotObjectForApply(snap);
}
// このボードの自動リンクの状態（boardUi.autoLinks）を表示へ登録する。トピックの描画はこの値を見る。
function bdSyncDisplayLayers(path) {
  const target = path || bd?.path || '';
  if (!(typeof globalThis.MeldexDisplayLayers?.registerApp === 'function') || !target) return;
  _bdRegisterDisplayLayers();
  MeldexDisplayLayers.setFileState(target, bd.displayLayers, { supportsAutoRuby: false });
  MeldexDisplayLayers.refreshControls();
}

function _bdRegisterDisplayLayers() {
  if (_bdRegisterDisplayLayers.done || !(typeof globalThis.MeldexDisplayLayers?.registerApp === 'function')) return;
  _bdRegisterDisplayLayers.done = true;
  MeldexDisplayLayers.registerApp('board', {
    supportsAutoRuby: false,
    pathForButton() { return (typeof bd !== 'undefined' && bd?.path) ? bd.path : ''; },
    async write(path, next) {
      if (typeof bd === 'undefined' || bd.path !== path) return false;
      if (typeof isItemLocked === 'function' && isItemLocked(path)) {
        if (typeof showStatus === 'function') showStatus('編集ロック中のため変更できません', true);
        return false;
      }
      bdPushUndo('自動リンクの切り替え');
      bd.displayLayers = { autoLinks: !!next.autoLinks };
      bdSyncDisplayLayers(path);
      if (typeof bdRunFullRender === 'function') bdRunFullRender('display-layers');
      else if (typeof bdRender === 'function') bdRender();
      if (typeof bdDirty === 'function') bdDirty();
      return true;
    },
  });
}

function bdPushUndo(label) {
  const _bdUndoPerf = typeof bdPerfStart === 'function' ? bdPerfStart('bdPushUndo') : 0;
  if (typeof bdClearUndoCoalesce === 'function') bdClearUndoCoalesce();
  if (_bdHasCommonHistory()) {
    const snap = _bdCaptureHistorySnapshot();
    historyPush(label || 'ボード編集', () => {
      if (_bdApplySnapshot(_bdMaterializeHistorySnapshot(snap), true) !== true) {
        if (typeof bdRunFullRender === 'function') bdRunFullRender('history-undo-common');
        else if (typeof bdRender === 'function') bdRender();
      }
      if (typeof bdDirty === 'function') bdDirty();
    }, null, _bdHistoryScope());
  } else {
    _bdUndoStack.push(_bdCaptureHistorySnapshot()); if(_bdUndoStack.length>_BD_UNDO_MAX) _bdUndoStack.shift(); _bdRedoStack.length=0;
  }
  if (typeof bdPerfEnd === 'function') bdPerfEnd('bdPushUndo', _bdUndoPerf);
  if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
}
function bdClearUndoStacks(path) {
  if (_bdHasCommonHistory() && typeof _historyStacks !== 'undefined') {
    const stack = _historyStacks[_bdHistoryScope(path)];
    if (stack) { stack.undo.length = 0; stack.redo.length = 0; }
  }
  _bdUndoStack.length = 0; _bdRedoStack.length = 0;
  if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
}
function _bdRestoreSnapshotSelection(s) {
  bd.editing = null;
  // 課題10-2: 選択集合をスナップショットから復元する。現存しなくなった (削除された等) IDは
  // 除外する。旧スナップショット (selectedNodeIds 未保存) を undo/redo する場合は空扱いで
  // 従来どおり全解除になる。
  // 少数選択の復元で全カード分の一時配列・Setを作らない。選択順は履歴の順を保つ。
  const selected = Array.isArray(s.selectedNodeIds) ? s.selectedNodeIds : [];
  if (selected.length <= 4) {
    bd.selected = new Set(selected.filter(id => bd.nodes.some(n => n.id === id)));
  } else {
    const existing = new Set(bd.nodes.map(n => n.id));
    bd.selected = new Set(selected.filter(id => existing.has(id)));
  }
  bdEnsureConnectionRuntime(bd.connections);
  if (typeof bdSetConnectionSelection === 'function') {
    bdSetConnectionSelection(Array.isArray(s.selectedConnIds) ? s.selectedConnIds : []);
  } else {
    bdClearConnectionSelection();
  }
}

function _bdApplySnapshot(rawSnap, renderHistory = false) {
  const s = (typeof rawSnap === 'string') ? JSON.parse(rawSnap) : rawSnap;
  // 課題8: undo/redo は bd.nodes を丸ごと差し替えるため、編集中のカードがあると
  // contentEditable 側にしか無い未確定のキー入力が確定される機会もないまま消える。
  // スナップショット適用前に確定しておく（gb-board-find.js の
  // _bdCommitActiveBoardTextEditBeforeFind と同型のガード）。
  if (bd.editing && typeof bdFinishEdit === 'function') bdFinishEdit();
  const previousNodes = bd.nodes;
  const plan = renderHistory && typeof bdPlanHistoryRender === 'function' ? bdPlanHistoryRender(s) : null;
  if (plan) {
    bd.nodes = plan.cards.items.map(node => {
      if (!plan.moved.has(node.id)) return node;
      const live = plan.cards.old.get(node.id);
      live.x = node.x;
      live.y = node.y;
      return live;
    });
    bd.connections = plan.lines.items;
  } else {
    bd.nodes = s.nodes; bd.connections = s.connections; bd.groups = s.groups || [];
  }
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  if (renderHistory && typeof bdPruneMissingHistoryUpdates === 'function') bdPruneMissingHistoryUpdates();
  if (typeof bdRestoreSnapshotNodeTextWrites === 'function') {
    bdRestoreSnapshotNodeTextWrites(previousNodes, bd.nodes);
  }
  if (plan) {
    _bdRestoreSnapshotSelection(s);
    return bdRenderHistoryChanges(plan);
  }
  if (s.topicViewDocument !== undefined) bd.topicViewDocument = s.topicViewDocument;
  if (s.activeBoardViewId !== undefined) bd.activeBoardViewId = s.activeBoardViewId || '';
  if (s.camera) Object.assign(bd, s.camera);
  if (s.hiddenTopicRefs !== undefined) bd.hiddenTopicRefs = s.hiddenTopicRefs || [];
  if (s.topicStyleOverrides !== undefined) bd.topicStyleOverrides = s.topicStyleOverrides || {};
  bd.cardStyles = s.cardStyles || bd.cardStyles;
  bd.lineStyles = s.lineStyles || bd.lineStyles;
  bd.depthStyles = s.depthStyles || bd.depthStyles;
  bd.activeDepthStylePreset = s.activeDepthStylePreset || '';
  bd.activeCardStyle = s.activeCardStyle || bd.activeCardStyle;
  bd.newCardStyleRef = s.newCardStyleRef || '';
  bd.activeLineStyle = s.activeLineStyle || bd.activeLineStyle;
  bd._stylePresetSeedVersion = s.stylePresetSeedVersion || 0;
  bd.themeId = s.themeId || '';
  if (s.displayLayers !== undefined) {
    bd.displayLayers = s.displayLayers ? { ...s.displayLayers } : null;
    bdSyncDisplayLayers();
  }
  if (s.statuses !== undefined) bd.statuses = s.statuses;
  if (s.displayFilters !== undefined) bd.displayFilters = s.displayFilters || {};
  if (s.globalStyleDefaults !== undefined && typeof bdRestoreGlobalStyleDefaults === 'function') {
    bdRestoreGlobalStyleDefaults(s.globalStyleDefaults);
  }
  if (s._numbering !== undefined) bd._numbering = !!s._numbering;
  if (s.llmSemantics !== undefined) bd.llmSemantics = s.llmSemantics || (typeof bdDefaultLlmSemantics === 'function' ? bdDefaultLlmSemantics() : null);
  if (s._showShadow !== undefined) bd._showShadow = !!s._showShadow;
  if (s._textRotateOnLine !== undefined) bd._textRotateOnLine = !!s._textRotateOnLine;
  if (s.gapSiblings !== undefined) bd.gapSiblings = s.gapSiblings;
  if (s.gapLevels !== undefined) bd.gapLevels = s.gapLevels;
  if (s.autoAlign !== undefined) bd.autoAlign = !!s.autoAlign;
  if (s._bgColor !== undefined) {
    bd._bgColor = s._bgColor || '';
  }
  // 後方互換: 旧スナップショットの _fileTheme も読み取る
  if (s._fileStyle !== undefined) bd._fileStyle = s._fileStyle || null;
  else if (s._fileTheme !== undefined) bd._fileStyle = s._fileTheme || null;
  if (typeof bdLoadBoardBackgroundFromStyle === 'function') bdLoadBoardBackgroundFromStyle();
  const canvasEl = typeof document !== 'undefined' && document.getElementById('bd-canvas');
  if (typeof document !== 'undefined' && typeof bdApplyBoardFileStyleAndTheme === 'function') {
    bdApplyBoardFileStyleAndTheme(canvasEl, document.getElementById('bd-world'));
  } else if (canvasEl) {
    if (typeof bdApplyCanvasBackground === 'function') bdApplyCanvasBackground(canvasEl);
    else canvasEl.style.background = bd._bgColor || '';
  }
  _bdRestoreSnapshotSelection(s);
  if (typeof MeldexBoardTopicIntegration !== 'undefined' && bd.topicViewDocument) {
    MeldexBoardTopicIntegration.teardownMixedSheetView(bd);
    MeldexBoardTopicIntegration.mountToolbar(bd);
  }
  const depthPanel = typeof document !== 'undefined' && document.getElementById('detail-tab-board-depth-style');
  if (depthPanel?.childElementCount && typeof _bdRenderDepthStyleInPanel === 'function') {
    // 非表示時は通常の選択変更と同様、タブを開く処理で最新の内容を同期する。
    if (renderHistory && depthPanel.hidden) depthPanel._bdDepthSelectionRefreshPending = true;
    else _bdRenderDepthStyleInPanel(depthPanel, typeof _bdLastDepthEditIndex !== 'undefined' ? _bdLastDepthEditIndex : 0);
  }
  if (typeof bdTransform === 'function') bdTransform();
  if (typeof document !== 'undefined' && document.querySelector('.gb-tool-file-theme [data-file-theme-panel="board"]')
    && typeof _fsRefreshThemePanels === 'function') _fsRefreshThemePanels('board');
}
async function _bdReplayLocalTitleCommand(from, to, kind) {
  if (bd._titleHistoryBusy) return;
  const entry = from[from.length - 1];
  bd._titleHistoryBusy = true;
  try {
    await entry[kind]();
    // 通信中に別のファイルへ切り替えた場合は、新しいファイルの履歴へ移さない。
    if (from[from.length - 1] === entry) {
      from.pop();
      to.push(entry);
    }
  } catch (error) {
    showStatus('ボード名の' + (kind === 'undo' ? '取り消し' : 'やり直し') + 'に失敗: ' + (error?.message || error), true);
  } finally {
    bd._titleHistoryBusy = false;
    if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
  }
}
function bdUndo() {
  if (_bdHasCommonHistory()) { return historyUndo(_bdHistoryScope()); }
  if (!_bdUndoStack.length) return;
  if (typeof _bdUndoStack[_bdUndoStack.length - 1]?.undo === 'function') {
    return _bdReplayLocalTitleCommand(_bdUndoStack, _bdRedoStack, 'undo');
  }
  _bdRedoStack.push(_bdCaptureHistorySnapshot());
  if (_bdApplySnapshot(_bdMaterializeHistorySnapshot(_bdUndoStack.pop()), true) !== true) {
    if (typeof bdRunFullRender === 'function') bdRunFullRender('history-undo-local');
    else bdRender();
  }
  bdDirty();
  showStatus('\u5143\u306b\u623b\u3057\u307e\u3057\u305f');
  if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
}
function bdRedo() {
  if (_bdHasCommonHistory()) { return historyRedo(_bdHistoryScope()); }
  if (!_bdRedoStack.length) return;
  if (typeof _bdRedoStack[_bdRedoStack.length - 1]?.redo === 'function') {
    return _bdReplayLocalTitleCommand(_bdRedoStack, _bdUndoStack, 'redo');
  }
  _bdUndoStack.push(_bdCaptureHistorySnapshot());
  if (_bdApplySnapshot(_bdMaterializeHistorySnapshot(_bdRedoStack.pop()), true) !== true) {
    if (typeof bdRunFullRender === 'function') bdRunFullRender('history-redo-local');
    else bdRender();
  }
  bdDirty();
  showStatus('\u3084\u308a\u76f4\u3057\u307e\u3057\u305f');
  if (typeof updateUndoRedoButtonStates === 'function') updateUndoRedoButtonStates();
}

function bdIsCurrentBoardOpenRequest(path) {
  if (typeof state === 'undefined') return true;
  if (state.view && state.view !== 'board') {
    // メインのノートが表示状態を戻しても、サブパネル自身の読込は継続する。
    // タブの交換・閉鎖、共有キャンバスの所有者交代後には古い応答を適用しない。
    const owner = typeof CanvasComponent !== 'undefined' && CanvasComponent._runtimeOwner;
    const pane = owner && typeof GBLayout !== 'undefined' && GBLayout.paneMap?.[owner.paneId];
    const tab = pane?.node?.tabs?.[pane.node.activeTabIndex];
    if (pane?.surface !== 'subpanel' || !owner.el?.isConnected || !path
        || tab?.id !== owner.tabId || tab.type !== 'board' || tab.path !== path
        || owner.state?.boardPath !== path) return false;
  }
  const currentPath = typeof _bdNormalizePathForGuard === 'function'
    ? _bdNormalizePathForGuard(state.currentBoardPath || '')
    : String(state.currentBoardPath || '').replace(/\\/g, '/');
  const requestedPath = typeof _bdNormalizePathForGuard === 'function'
    ? _bdNormalizePathForGuard(path || '')
    : String(path || '').replace(/\\/g, '/');
  return !currentPath || !requestedPath || currentPath === requestedPath;
}

// ボード切替は保存・Dropbox/NAS読込・関連索引の確定を含む。共通HTTP層より
// 先に30秒で失敗扱いにせず、長時間ファイル操作と同じ上限まで待つ。
const BD_BOARD_OPEN_IO_TIMEOUT_MS = 300000;
let _bdPendingOpenRollback = null;

function _bdTimeoutError(label, timeoutMs) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return new Error(label + 'がタイムアウトしました（' + seconds + '秒）');
}

function _bdAwaitWithTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(_bdTimeoutError(label, timeoutMs)), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// --- ボード開閉 ---
async function bdOpenBoard(label, path, opts) {
  if (bd.editing && typeof bdFinishEdit === 'function') bdFinishEdit();
  const openOpts = opts || {};
  const titleEl = document.getElementById('bd-title');
  const prevTitle = titleEl ? titleEl.textContent : '';
  const nextPath = path || '';
  const coordinator = window.MeldexDocumentSaveCoordinator;
  let documentKeyAtOpen = coordinator ? coordinator.documentKeyForPath(nextPath) : nextPath;
  const conflictGenerationAtOpen = Object.prototype.hasOwnProperty.call(openOpts, 'conflictGeneration')
    ? openOpts.conflictGeneration
    : null;
  const requireExactConflictGeneration = Object.prototype.hasOwnProperty.call(openOpts, 'conflictGeneration')
    && conflictGenerationAtOpen != null;
  const openSeq = (bd._openSeq || 0) + 1;
  bd._openSeq = openSeq;
  if (typeof bdGetBoardElement === 'function') {
    bdGetBoardElement('world')?.querySelectorAll(':scope > .meldex-intake-card').forEach(card => card.remove());
  }
  const isCurrentOpenRequest = () => bd._openSeq === openSeq && bdIsCurrentBoardOpenRequest(nextPath);
  clearTimeout(window._bdTimer);
  if (bd.dirty && bd.path && !openOpts.skipDirtySave) {
    let saved = false;
    try {
      saved = await _bdAwaitWithTimeout(bdSave(), BD_BOARD_OPEN_IO_TIMEOUT_MS, '切替前のボード保存');
    } catch (err) {
      if (!isCurrentOpenRequest()) return false;
      if (titleEl) titleEl.textContent = prevTitle;
      showStatus('ボード切替前の保存に失敗しました: ' + (err.message || err), true);
      return false;
    }
    if (!saved || bd.dirty) {
      if (!isCurrentOpenRequest()) return false;
      if (titleEl) titleEl.textContent = prevTitle;
      if (saved && bd.dirty) showStatus('保存中に追加の編集があったため、ボード切替を中止しました。もう一度開いてください', true);
      return false;
    }
  }
  if (!isCurrentOpenRequest()) return false;
  const rollback = _bdPendingOpenRollback || {
    title: prevTitle,
    path: bd.path || '',
    loadedBoardPath: bd._loadedBoardPath || '',
    loadDamage: Array.isArray(bd._loadDamage) ? bd._loadDamage : [],
    dump: typeof bdDumpState === 'function' ? bdDumpState() : null,
  };
  _bdPendingOpenRollback = rollback;
  if (titleEl) titleEl.textContent = label || '';
  const prevPath = rollback.path || '';
  const prevLoadedBoardPath = rollback.loadedBoardPath || '';
  const prevDump = rollback.dump || null;
  // For a staged native open keep A's undo history intact until the host commits B.
  if (!openOpts.commitSelection) bdClearUndoStacks();
  bd._historyScope = '';
  bd.selected = new Set();
  if (typeof bdCancelLinkedSelectionPreview === 'function') bdCancelLinkedSelectionPreview();
  if (typeof bdCancelLinkedSelectionSync === 'function') bdCancelLinkedSelectionSync();
  bdClearConnectionSelection();
  bd.editing = null;
  bd.connecting = null;
  bd.tool = 'select';
  bd.displayFilters = {};
  bd.displayLayers = null;
  bd._stylePresetSeedVersion = 0;
  bd.themeId = '';
  bd._showShadow = false;
  bd._textRotateOnLine = false;
  bd._numbering = false;
  bd.statuses = (typeof BD_DEFAULT_STATUSES !== 'undefined') ? [...BD_DEFAULT_STATUSES] : [];
  bd.statusFilter = '';
  bd.zoom = 1;
  bd.panX = bd.panY = 0;
  bd.rotation = 0;
  // 前のボードの機能状態をリセット
  bd._bgColor = '';
  bd._bgImage = '';
  bd._bgImageFit = 'contain';
  bd._bgImageScale = 1;
  const _canvasEl = document.getElementById('bd-canvas');
  if (_canvasEl) {
    _canvasEl.style.background = '';
    _canvasEl.style.backgroundImage = '';
  }
  if (typeof _bdDrillRoot !== 'undefined') _bdDrillRoot = null;
  if (typeof _bdFocusSaved !== 'undefined') _bdFocusSaved = null;
  if (typeof MeldexThemeManager !== 'undefined' && typeof MeldexThemeManager.applyBoardThemeRuntime === 'function') {
    MeldexThemeManager.applyBoardThemeRuntime(bd);
  }
  if (typeof _bdSlideshow !== 'undefined' && _bdSlideshow) { clearTimeout(_bdSlideshow.timer); _bdSlideshow = null; }
  bdTransform();
  try {
    const data = await _bdAwaitWithTimeout(
      openOpts.preloadedBoard || apiFetch('/file?path=' + encodeURIComponent(nextPath)),
      BD_BOARD_OPEN_IO_TIMEOUT_MS,
      'ボードファイル読み込み'
    );
    if (bd._openSeq !== openSeq || !bdIsCurrentBoardOpenRequest(nextPath)) return false;
    if (openOpts.isDestinationCurrent && !openOpts.isDestinationCurrent()) {
      throw new Error('ボードの読込中に保存先が変わりました');
    }
    // 読込応答のasset/provider IDを文書キーへ束縛し、移動・改名の前後で
    // single-flight/競合世代が別文書として分裂しないようにする。
    if (coordinator) {
      documentKeyAtOpen = coordinator.bindDocumentIdentity(nextPath, data) || documentKeyAtOpen;
      coordinator.registerParticipant(documentKeyAtOpen, bd);
    }
    if (data.display_title) {
      if (typeof renameAppPathReferences === 'function') {
        renameAppPathReferences(nextPath, nextPath, { label: data.display_title, type: 'board' });
      } else if (titleEl) titleEl.textContent = data.display_title;
    }
    bd.label = data.display_title || label || '';
    const raw = data.content || '';
    if (typeof showLoadingBeforeHeavyWork === 'function') {
      await showLoadingBeforeHeavyWork(raw, '大きいボードを描画中...', { key: 'board:' + nextPath });
      if (bd._openSeq !== openSeq || !bdIsCurrentBoardOpenRequest(nextPath)) return false;
    }
    if (typeof _bdIsBoardWritablePath === 'function' && !_bdIsBoardWritablePath(nextPath)) {
      throw new Error('ボードとして開けない拡張子です: ' + nextPath);
    }
    if (typeof _bdRawLooksLikeBoardFile === 'function' && !_bdRawLooksLikeBoardFile(raw)) {
      throw new Error('ボード形式ファイルではありません');
    }
    const parsed = bdParseMd(raw);
    if (
      requireExactConflictGeneration
      && coordinator?.getConflict?.(documentKeyAtOpen)?.generation !== conflictGenerationAtOpen
    ) {
      throw new Error('ボードの競合状態が更新されたため、再読込を中止しました');
    }
    bd.path = nextPath;
    bd._loadedBoardPath = nextPath;
    // 工程2-C項目2: 読込時のetagを保持する（保存コーディネーター経由のif_match_etag送信に使う）。
    bd.lastSavedEtag = data.etag || '';
    bd.lastSavedTransportRevision = coordinator
      ? coordinator.normalizeTransportRevision(
        coordinator.currentTransportName(),
        data.transport_revision || data.etag || '',
      )
      : (data.etag || '');
    // フェーズ3-3: 読み込み直後のパスで取り消し履歴スコープを確定させる
    // （読み込み前に呼んだ bdClearUndoStacks() は「切替前のボード」のスコープを掃除するだけ
    //  なので、ここで新パスのスコープも明示的に掃除し、履歴パネルのアクティブスコープを合わせる）。
    if (!openOpts.commitSelection && typeof bdClearUndoStacks === 'function') bdClearUndoStacks(nextPath);
    if (typeof historySetScope === 'function') {
      historySetScope(typeof _bdHistoryScope === 'function' ? _bdHistoryScope(nextPath) : ('board:' + String(nextPath || '').replace(/\\/g, '/')));
    }
    bd._preservedFrontmatter = parsed.preservedFrontmatter || '';
    // 読込時に壊れていた部分。残っている間は上書き保存を止める（_bdCanSaveCurrentBoardPath）。
    bd._loadDamage = Array.isArray(parsed.loadDamage) ? parsed.loadDamage : [];
    window.MeldexFileLockBadge?.apply?.(titleEl, nextPath);
    bd.nodes = parsed.nodes || [];
    if (typeof bdNormalizeParentGraph === 'function') bdNormalizeParentGraph(bd.nodes);
    // 新規作成ボードの初期ルートカードには階層別スタイル (_autoStyle) とロジック図を既定で有効化する。
    // 「新規作成直後 = ノード 1 枚 / 親子関係・構造・コネクション・グループ無し / 追加メタ無し」
    // の形状にマッチする場合のみ true を立てる。親子・構造・スタイル等の付加情報が
    // すでに保存されているものには適用しない。
    if (
      bd.nodes.length === 1
      && (parsed.connections?.length || 0) === 0
      && (parsed.groups?.length || 0) === 0
    ) {
      const only = bd.nodes[0];
      const hasExplicitSize = (Number.isFinite(+only.w) && +only.w !== 160)
        || (Number.isFinite(+only.h) && +only.h !== 0);
      const hasBodyText = String(only.text || '').includes('\n');
      const hasAnyMeta = only.parent || only.structure || only.status || only.bgColor
        || only.container || only.contained || only.balloon || only.link || only.linkType || only.img
        || only.cardStyle || only.shape || only.note || only.progress || only.markers
        || only.fontSize || only.fontBold || only.fontItalic || only.textColor
        || only.textStrokeColor || only.borderColor || only.borderWidth || only.borderRadius
        || only.collapsed || only.minimized || only.flipH || only.flipV
        || only.rotate || only.opacity || only.locked
        || only._autoStyle || only._followChildren || hasExplicitSize || hasBodyText;
      if (!hasAnyMeta) {
        only._autoStyle = true;
        only.structure = 'logic';
      }
    }
    bd._lastSavedNodeIds = new Set(bd.nodes.map(n => n.id));
    bd.connections = parsed.connections || [];
    bd.llmSemantics = parsed.llmSemantics || (typeof bdDefaultLlmSemantics === 'function' ? bdDefaultLlmSemantics() : null);
    bdEnsureConnectionRuntime(bd.connections);
    bd.groups = parsed.groups || [];
    if (typeof MeldexBoardTopicIntegration !== 'undefined') {
      MeldexBoardTopicIntegration.hydrate(bd, parsed, nextPath);
    }
    bd.statuses = parsed.statusDefs || ((typeof BD_DEFAULT_STATUSES !== 'undefined') ? [...BD_DEFAULT_STATUSES] : []);
    bd.cardStyles = parsed.cardStyles || [];
    bd.lineStyles = parsed.lineStyles || [];
    bd.depthStyles = parsed.depthStyles || [];
    bd.activeDepthStylePreset = parsed.boardUi?.activeDepthStylePreset || '';
    // 全ボード共通の既定は、書式を持たないボードにだけ反映する。保存済みの書式を持つボードを
    // 開くたびに上書きすると、このボードで変えた標準書式（形状・色など）が消える。
    bd._globalStyleDefaultsApplied = !!((parsed.cardStyles && parsed.cardStyles.length) || (parsed.lineStyles && parsed.lineStyles.length));
    bd._globalDepthStylesApplied = false;
    bd.activeCardStyle = parsed.boardUi?.activeCardStyle || '';
    bd.newCardStyleRef = parsed.boardUi?.newCardStyleRef || '';
    bd.activeLineStyle = parsed.boardUi?.activeLineStyle || '';
    bd._stylePresetSeedVersion = parsed.boardUi?.stylePresetSeedVersion || 0;
    bd.themeId = parsed.boardUi?.themeId || '';
    bd.displayLayers = parsed.boardUi?.displayLayers ? { ...parsed.boardUi.displayLayers } : null;
    bdSyncDisplayLayers(nextPath);
    bd.displayFilters = parsed.boardUi?.displayFilters || {};
    bd._showShadow = !!parsed.boardUi?.showShadow;
    bd._textRotateOnLine = !!parsed.boardUi?.textRotateOnLine;
    if (typeof bdEnsureBoardUiState === 'function') bdEnsureBoardUiState();
    // 同一ボードの再読込では、直後の全描画で破棄する旧カードを先に外す。
    // テーマ変更後の CSS 計測に旧 DOM を巻き込まない。仮想表示と編集中は対象外。
    if (prevLoadedBoardPath === nextPath && !bd.editing && typeof bdIsMassiveBoardActive === 'function'
        && !bdIsMassiveBoardActive() && typeof bdGetRenderableNodesContainer === 'function') {
      bdGetRenderableNodesContainer()?.replaceChildren();
    }
    // テーマ適用: クリア → ファイルテーマ
    bd._fileStyle = parsed.fileTheme || null;
    if (typeof clearFileStyleForPanel === 'function') clearFileStyleForPanel('bd-canvas');
    else if (typeof clearFileStyle === 'function') clearFileStyle();
    if (parsed.fileTheme && typeof applyFileStyleToPanel === 'function') applyFileStyleToPanel(parsed.fileTheme, 'bd-canvas');
    if (typeof bdLoadBoardBackgroundFromStyle === 'function') bdLoadBoardBackgroundFromStyle();
    // スタイルタブ由来の --bd-shadow (新仕様) があれば bd._showShadow と同期。
    // ファイル側が未設定ならテーマ :root の値をフォールバック参照。
    if (bd._fileStyle && bd._fileStyle['--bd-shadow'] !== undefined) {
      const v = bd._fileStyle['--bd-shadow'];
      bd._showShadow = v !== '' && v !== '0';
    } else if (typeof getCssVar === 'function') {
      const t = (getCssVar('--bd-shadow') || '').trim();
      if (t !== '') bd._showShadow = t !== '0';
    }
    // 2026-04-18: レイアウト隙間 / 自動整列 設定の復元。未設定は null (= デフォルト)。
    // bd.gapSiblings/gapLevels が null のとき bdLayoutGaps() がテーマ値をフォールバック参照する。
    bd.gapSiblings = null; bd.gapLevels = null; bd.autoAlign = true;
    if (bd._fileStyle) {
      const gs = parseFloat(bd._fileStyle['--bd-gap-siblings']);
      if (Number.isFinite(gs) && gs >= 0) bd.gapSiblings = gs;
      const gl = parseFloat(bd._fileStyle['--bd-gap-levels']);
      if (Number.isFinite(gl) && gl >= 0) bd.gapLevels = gl;
      if (bd._fileStyle['--bd-auto-align'] !== undefined) {
        bd.autoAlign = bd._fileStyle['--bd-auto-align'] !== '0';
      } else if (typeof getCssVar === 'function') {
        const t = (getCssVar('--bd-auto-align') || '').trim();
        if (t !== '') bd.autoAlign = t !== '0';
      }
    } else if (typeof getCssVar === 'function') {
      const t = (getCssVar('--bd-auto-align') || '').trim();
      if (t !== '') bd.autoAlign = t !== '0';
    }
    bdResetIdCounter();
    bd.dirty = false;
    if (typeof bdApplyBoardFileStyleAndTheme === 'function') {
      bdApplyBoardFileStyleAndTheme();
    } else if (typeof bdApplyCanvasBackground === 'function') {
      bdApplyCanvasBackground();
    } else if (bd._bgColor) {
      const canvasEl = document.getElementById('bd-canvas');
      if (canvasEl) canvasEl.style.background = bd._bgColor;
    }
    // _autoStyle が有効な起点カード (絶対ルートとは限らない。入れ子起点も含め全て) には、
    // レンダリング前に階層別スタイルを適用しておく。
    // (これをしないと、ボード読込直後は _autoStyle = true だがスタイルが未反映で、
    //  一度チェックを外して再度 ON にするまで反映されない)
    // 課題18-案A: bdApplyAutoStyle は入れ子起点の子孫を書き換えないため (自分以外の
    // _autoStyle カードに到達したら打ち切る)、この forEach の処理順に依存せず安全に呼べる。
    if (typeof bdApplyAutoStyle === 'function') {
      bd.nodes.forEach(n => { if (n._autoStyle) bdApplyAutoStyle(n.id); });
    }
    if (typeof bdRunFullRender === 'function') bdRunFullRender('board-open');
    else bdRender({ boardOpen: true });
    if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
    if (typeof MeldexBoardTopicIntegration !== 'undefined') MeldexBoardTopicIntegration.mountToolbar(bd);
    // ノードが多い場合のみフィット（少ない場合はズーム100%で表示）
    if (bd.nodes.length > 5) bdFitAll();
    else bdTransform();
    showStatus('\u30ad\u30e3\u30f3\u30d0\u30b9: ' + label);
    // 競合確認からの明示的な再読込だけを、全描画と後続UI更新の成功後に
    // 解決済みとする。通常のタブ表示や、途中で失敗した読込で保留状態を消さない。
    if (coordinator && conflictGenerationAtOpen != null) {
      const resolved = coordinator.resolveConflict(documentKeyAtOpen, conflictGenerationAtOpen);
      if (!resolved) throw new Error('ボードの競合状態が更新されたため、再読込を確定できません');
      window.MeldexConflictPendingBanner?.hide?.(documentKeyAtOpen);
    } else if (coordinator?.getConflict?.(documentKeyAtOpen)) {
      // 再起動/再読込を跨いだ保留競合は、本文を自動送信せず非モーダル導線だけ復元する。
      _bdShowConflictPending(documentKeyAtOpen, nextPath);
    }
    // A native selection stays provisional until parsing and rendering succeed.
    if (openOpts.commitSelection) {
      if (!isCurrentOpenRequest() || bd.dirty) throw new Error('ボードの切替を中止しました');
      await openOpts.commitSelection();
      bdClearUndoStacks(prevPath);
      if (nextPath !== prevPath) bdClearUndoStacks(nextPath);
    }
    if (window.BoardStandaloneFS?._cloudAdapterInstalled) bd._cloudProviderId = String(data.provider_id || '');
    if (data.board_file_revision) bd._nativeFileRevision = data.board_file_revision;
    _bdPendingOpenRollback = null;
    // M-026: 描いた後に、リンク・画像カードの番号を裏で確かめる（開いただけではファイルを書かない）。
    if (typeof bdReferenceIdsAfterOpen === 'function') {
      Promise.resolve().then(() => bdReferenceIdsAfterOpen(bd)).catch(() => {});
    }
    if (bd._loadDamage.length && typeof _bdLoadDamageMessage === 'function') {
      try { console.warn('[board] 読込時に壊れていた部分:', nextPath, bd._loadDamage); } catch (_) {}
      showStatus(_bdLoadDamageMessage(bd._loadDamage), true);
    }
    return true;
  } catch (err) {
    if (bd._openSeq !== openSeq || !bdIsCurrentBoardOpenRequest(nextPath)) return false;
    bd.path = prevPath;
    bd._loadedBoardPath = prevLoadedBoardPath;
    bd._loadDamage = rollback.loadDamage || [];
    if (titleEl) titleEl.textContent = rollback.title || '';
    window.MeldexFileLockBadge?.apply?.(titleEl, prevPath);
    if (prevDump && typeof bdLoadState === 'function') {
      bdLoadState(prevDump);
    } else {
      const nodesEl = document.getElementById('bd-nodes');
      if (nodesEl) {
        nodesEl.replaceChildren();
        const msg = document.createElement('div');
        msg.style.cssText = 'padding:20px;color:var(--fg2);';
        msg.textContent = '読み込めませんでした: ' + (err.message || err);
        nodesEl.appendChild(msg);
      }
    }
    showStatus('ボード読み込みエラー: ' + (err.message || err), true);
    _bdPendingOpenRollback = null;
    return false;
  }
}

async function bdCloseBoard() {
  // 未保存があれば保存
  if (bd.dirty && bd.path) {
    await bdSave();
  }
}

// --- 複数ボードタブ対応: bd 全体の dump / restore ---
// 複数 CanvasComponent (multi:true) が1個のグローバル bd を共有しているため、
// タブ切替時にアクティブな state をコンポーネント側に dump / restore して独立性を保つ。
function bdDumpState() {
  const keys = Object.keys(bd);
  const snap = {};
  for (const k of keys) {
    if (['_titleMutation', '_titleHistoryBusy', '_saveOperations'].includes(k)) continue;
    const v = bd[k];
    if (v instanceof Set) snap[k] = [...v];
    else snap[k] = v;
  }
  // フェーズ3-3: 共通履歴が有効な環境（本体アプリ）では取り消し履歴は 'board:<パス>' スコープの
  // 共通履歴（グローバルな _historyStacks）に保持され、タブごとにダンプ/復元する必要がない
  // （スコープ文字列がボードごとに独立しているため、タブ切替時も自然に分離される）。
  // 単独起動アプリ（共通履歴なし）のみ、従来どおり自己完結スタックをダンプする。
  const hasCommonHistory = typeof historyPush === 'function' && typeof historyUndo === 'function' && typeof historyRedo === 'function';
  return {
    bd: snap,
    undoStack: hasCommonHistory ? [] : _bdUndoStack.slice(),
    redoStack: hasCommonHistory ? [] : _bdRedoStack.slice(),
    // gb-canvas-features.js のモジュールローカル state も dump
    drillRoot: (typeof _bdDrillRoot !== 'undefined') ? _bdDrillRoot : null,
    // v0.5.285: フォーカスモード廃止につき focusMode は捨てる。focusSaved はセッション内の復元用に残す。
    focusSaved: (typeof _bdFocusSaved !== 'undefined') ? _bdFocusSaved : null,
  };
}

function bdLoadState(dump) {
  if (!dump || !dump.bd) return;
  // 既存プロパティを落とし、dump で作られた set のみにする
  for (const k of Object.keys(bd)) delete bd[k];
  for (const [k, v] of Object.entries(dump.bd)) {
    if (k === 'selected' || k === 'selectedConnIds' || k === '_lastSavedNodeIds') {
      bd[k] = new Set(Array.isArray(v) ? v : []);
    } else {
      bd[k] = v;
    }
  }
  // bd の Set プロパティが dump 時に欠けていた場合のフォールバック
  if (!(bd.selected instanceof Set)) bd.selected = new Set();
  if (!(bd.selectedConnIds instanceof Set)) bd.selectedConnIds = new Set();
  if (typeof bdNormalizeParentGraph === 'function') bdNormalizeParentGraph(bd.nodes || []);
  bdEnsureConnectionRuntime(bd.connections || []);
  // undo/redo スタックを復元（共通履歴が有効な環境ではスコープ別に独立して保持されるため、
  // ここでは単独起動アプリ向けの自己完結スタックのみ復元する。dump.undoStack/redoStack は
  // 共通履歴が有効な環境では常に空配列なので forEach は何もしない）。
  _bdUndoStack.length = 0;
  (dump.undoStack || []).forEach(s => _bdUndoStack.push(s));
  _bdRedoStack.length = 0;
  (dump.redoStack || []).forEach(s => _bdRedoStack.push(s));
  // 共通履歴が有効な環境では、復元したボードのパスに合わせてアクティブスコープも切り替える
  // （タブ切替時に historySetScope が呼ばれず履歴パネルが直前のタブのスコープのままになるのを防ぐ）。
  if (typeof historySetScope === 'function' && bd.path) {
    historySetScope(typeof _bdHistoryScope === 'function' ? _bdHistoryScope(bd.path) : ('board:' + String(bd.path).replace(/\\/g, '/')));
  }
  // features.js 側の変数を復元
  if (typeof _bdDrillRoot !== 'undefined') _bdDrillRoot = dump.drillRoot || null;
  if (typeof _bdFocusSaved !== 'undefined') _bdFocusSaved = dump.focusSaved || null;
  if (!bd.themeId && dump.grayscale) bd.themeId = 'builtin-dark';
  // slideshow は復元しない（タイマー実体の管理が複雑なため、タブ切替で必ず停止する）
  if (typeof _bdSlideshow !== 'undefined' && _bdSlideshow) { clearTimeout(_bdSlideshow.timer); _bdSlideshow = null; }
  // DOM 反映
  const canvasEl = document.getElementById('bd-canvas');
  if (typeof bdLoadBoardBackgroundFromStyle === 'function') bdLoadBoardBackgroundFromStyle();
  if (typeof bdApplyBoardFileStyleAndTheme === 'function') {
    bdApplyBoardFileStyleAndTheme(canvasEl, document.getElementById('bd-world'));
  } else if (canvasEl) {
    if (typeof bdApplyCanvasBackground === 'function') bdApplyCanvasBackground(canvasEl);
    else canvasEl.style.background = bd._bgColor || '';
  }
  const titleEl = document.getElementById('bd-title');
  if (titleEl && bd.path) titleEl.textContent = bd.path.split('/').pop() || '';
  bdTransform();
  if (typeof bdRunFullRender === 'function') bdRunFullRender('board-state-restore');
  else bdRender();
}

// ==============================
// ミニマップ（ビューワーペイン連携）
// ==============================
/* ミニマップ描画は gb-canvas-minimap.js に分離 */
