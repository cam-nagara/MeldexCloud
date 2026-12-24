      caret.style.top = ((rect.top - elRect.top) / zoom) + 'px';
      caret.style.height = (rect.height || 18) + 'px';
    }
    caret.style.display = '';
  };
  el._bdCaretUpdate = updateCaret;
  document.addEventListener('selectionchange', updateCaret);
  setTimeout(updateCaret, 0);
}
// 課題8: contentEditable='false' への代入がブラウザによっては同期的に blur を誘発し、
// blur ハンドラ (bdEditNode 側) が bdFinishEdit() を再入呼び出しすることがある。
// 再入すると bd.editing が途中で null 化され、外側の呼び出しが `bd.nodes.find(...===bd.editing)`
// で自ノードを見失い、確定処理 (bdPushUndo/text 反映) が丸ごと skip される実害があるため、
// 実行中フラグで多重実行そのものを防ぐ。
let _bdFinishEditRunning = false;
const _bdPendingNodeTextWrites = new WeakMap();
function bdHasPendingNodeTextWrite(node) {
  return _bdPendingNodeTextWrites.has(node);
}
function bdWaitPendingNodeTextWrites(nodes) {
  const writes = (nodes || []).map(node => _bdPendingNodeTextWrites.get(node)?.promise).filter(Boolean);
  return writes.length ? Promise.all(writes).then(results => results.every(result => result !== false)) : null;
}
function bdRestoreSnapshotNodeTextWrites(previousNodes, restoredNodes) {
  const previous = new Map((previousNodes || []).map(node => [node.id, node]));
  for (const node of restoredNodes || []) {
    const before = previous.get(node.id);
    if (!before?.topicRef || !node?._topicCanonicalOnly || !node?.topicRef
      || before.topicRef.sourceId !== node.topicRef.sourceId
      || before.topicRef.topicId !== node.topicRef.topicId) continue;
    const pending = _bdPendingNodeTextWrites.get(before);
    if (pending) {
      _bdPendingNodeTextWrites.delete(before);
      pending.node = node;
      _bdPendingNodeTextWrites.set(node, pending);
    }
    if (node.text !== before.text) void bdPersistEditedNodeText(node, before.text, undefined, before.textFormat);
  }
}
function bdPersistEditedNodeText(node, beforeText, onFailure, beforeFormat, edits) {
  if (!node?._topicCanonicalOnly || !node?.topicRef) {
    if (node?.topicRef && Array.isArray(bd?.nodes)) {
      bd.nodes.forEach(visual => {
        if (visual === node || visual.topicRef?.sourceId !== node.topicRef.sourceId
            || visual.topicRef?.topicId !== node.topicRef.topicId) return;
        if (visual.textFormat) {
          const next = bdRebaseTextFormat(visual.textFormat, visual.text, node.text, visual.text === beforeText ? edits : undefined);
          if (next) visual.textFormat = next;
          else delete visual.textFormat;
        }
        visual.text = node.text;
        if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(visual.id, 'shared-topic-text');
      });
    }
    bdDirty();
    return;
  }
  const attemptedText = node.text, attemptedFormat = node.textFormat;
  const state = _bdPendingNodeTextWrites.get(node)
    || { promise: Promise.resolve(), committedText: beforeText, committedFormat: beforeFormat, node };
  const write = state.promise
    .then(() => window.MeldexTopicPlacementUI.updateProjectedBoardText(node, attemptedText))
    .then(() => {
      state.committedText = attemptedText;
      state.committedFormat = attemptedFormat;
      return true;
    })
    .catch((error) => {
      const currentNode = state.node;
      if (state.promise === write && currentNode.text === attemptedText) {
        currentNode.text = state.committedText;
        if (state.committedFormat) currentNode.textFormat = state.committedFormat;
        else delete currentNode.textFormat;
      }
      if (typeof showStatus === 'function') showStatus(error?.message || 'トピックの保存に失敗しました', true);
      if (typeof onFailure === 'function') onFailure(currentNode);
      else if (typeof bdRender === 'function' && bd.nodes?.includes(currentNode)) bdRender();
      if (bd.nodes?.includes(currentNode)) window.MeldexBoardTopicIntegration?.mountToolbar?.(bd);
      return false;
    });
  state.promise = write;
  _bdPendingNodeTextWrites.set(node, state);
  void write.then(() => {
    if (_bdPendingNodeTextWrites.get(state.node)?.promise === write) _bdPendingNodeTextWrites.delete(state.node);
  });
  return write;
}
function bdFinishEdit() {
  if (!bd.editing || _bdFinishEditRunning) return;
  _bdFinishEditRunning = true;
  try {
    const el = _bdEditNodeElement(bd.editing);
    const session = _bdActiveTextEdit;
    if (!session?.currentEdit() || !el?.classList.contains('bd-editing')) {
      session?.close();
      bd.editing = null;
      return;
    }
    let editedNode = null;
    let changed = false;
    let beforeText = '', beforeFormat;
    if (el) {
      const txt = el.querySelector('.bd-text');
      session.close();
      editedNode = session.node;
      if (editedNode) {
        beforeText = editedNode.text || '';
        beforeFormat = editedNode.textFormat;
        const edit = txt.innerHTML === session.initial
          ? { text: beforeText, format: beforeFormat }
          : bdReadTextEdit(txt);
        changed = edit.text !== beforeText || JSON.stringify(edit.format || null) !== JSON.stringify(beforeFormat || null);
        if (changed) {
          bdPushUndo();
          editedNode.text = edit.text;
          if (edit.format) editedNode.textFormat = edit.format;
          else delete editedNode.textFormat;
        }
        if (editedNode.textFormat && typeof bdFillNodeText === 'function') {
          bdFillNodeText(txt, editedNode, el.dataset.shape, { showImageNames: bd.displayFilters?.showImageNames !== false }, '', -1);
        } else {
          txt.innerHTML = applyAutoLinks(esc(editedNode.text).replace(/\n/g,'<br>'), bd.path);
        }
      }
    }
    bd.editing = null;
    if (changed) {
      // 装飾はこのカードの表示情報。共有トピックの本文は文字が変わった時だけ更新する。
      if (editedNode.text !== beforeText) void bdPersistEditedNodeText(editedNode, beforeText, undefined, beforeFormat);
      if (editedNode.text === beforeText || (editedNode._topicCanonicalOnly && (beforeFormat || editedNode.textFormat))) bdDirty();
    }
    // 編集解除後も `.bd-selection-rect` の `is-editing` を外すため再同期
    if (editedNode && typeof bdMeasureNodeElement === 'function') bdMeasureNodeElement(editedNode, el);
    if (changed && editedNode && typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(editedNode.id, 'finish-edit');
    if (editedNode && typeof bdMarkSelectionDirty === 'function') bdMarkSelectionDirty([editedNode.id], 'finish-edit');
    if (changed && editedNode && typeof bdMarkExtrasDirty === 'function') bdMarkExtrasDirty({ minimap: true, boardUi: true, comments: [editedNode.id] }, 'finish-edit');
    if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(editedNode?.id || '');
    else if (typeof bdSyncResizeHandles === 'function') bdSyncResizeHandles();
    // テキスト編集でカード高さが変わっていた場合は、構造ツリーの全体整列をリクエストする。
    // 高さ差で周囲のカードと重なるケースを救済するため、autoAlign が on かつ構造ありで実行。
    if (changed && editedNode && typeof bd !== 'undefined' && bd.autoAlign !== false) {
      const _editedRoot = (typeof bdRoot === 'function') ? bdRoot(editedNode.id) : null;
      if (_editedRoot?.structure) {
        if (typeof bdRequestAutoLayout === 'function') bdRequestAutoLayout(_editedRoot.id);
        else if (typeof bdAutoLayout === 'function') bdAutoLayout(_editedRoot.id);
      }
    }
    document.getElementById('bd-canvas').focus();
  } finally {
    _bdFinishEditRunning = false;
  }
}

// --- 削除 ---
function _bdSelectedConnectionIdsForDelete() {
  return typeof bdGetSelectedConnectionIds === 'function' ? bdGetSelectedConnectionIds() : [];
}

async function bdDeleteSelected(options = {}) {
  if (bdDropboxReadOnly()) return false;
  if (!_bdSelectedConnectionIdsForDelete().length && bd.selected.size===0) return;
  const selectedConnIdsBeforeDelete = _bdSelectedConnectionIdsForDelete();
  if (!selectedConnIdsBeforeDelete.length && bd.selected.size===0) return;
  bdPushUndo();
  if (bd.selected.size === 0 && selectedConnIdsBeforeDelete.length) {
    const removedConnections = (bd.connections || []).filter(conn => selectedConnIdsBeforeDelete.includes(conn?.id));
    const previousEndpointPairs = removedConnections.map(conn => ({ from: conn.from, to: conn.to }));
    selectedConnIdsBeforeDelete.forEach(connId => {
      if (typeof bdRemoveConnection === 'function') bdRemoveConnection(connId, { skipRender: true, skipDirty: true, skipSelection: true });
    });
    if (typeof bdInvalidateConnectionRuntimeIndex === 'function') bdInvalidateConnectionRuntimeIndex();
    bdClearConnectionSelection();
    bdDrawConns({ connIds: selectedConnIdsBeforeDelete, previousEndpointPairs, reason: 'delete-lines' });
    bdDirty();
    if (typeof bdMarkExtrasDirty === 'function') {
      bdMarkExtrasDirty({ minimap: true, boardUi: true, detailPanel: true }, 'delete-lines');
    } else if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
    return;
  }
  const deletedIds = [...bd.selected];
  const anchorId = (bd._activeNode && bd.selected.has(bd._activeNode)) ? bd._activeNode : deletedIds[0];
  const anchorNode = anchorId ? bd.nodes.find(n => n.id === anchorId) : null;
  const anchorEl = anchorId ? document.getElementById('bdn-' + anchorId) : null;
  const anchorPoint = anchorNode ? {
    x: anchorNode.x + ((anchorEl?.offsetWidth || anchorNode.w || 160) / 2),
    y: anchorNode.y + ((anchorEl?.offsetHeight || anchorNode.h || 36) / 2),
  } : null;
  // Phase 4: カード/ライン混在選択時、単独選択されたラインも削除する
  const selectedConnIds = new Set(selectedConnIdsBeforeDelete);
  const removedConnections = bd.connections
    .filter(c => c && (bd.selected.has(c.from) || bd.selected.has(c.to) || selectedConnIds.has(c.id)));
  const removedConnIds = removedConnections
    .map(c => c.id)
    .filter(Boolean);
  const previousEndpointPairs = removedConnections.map(conn => ({ from: conn.from, to: conn.to }));
  const affectedNodeIds = new Set();
  const affectedFrameIds = new Set();
  (bd.groups || []).forEach(group => {
    if ((group.nodeIds || []).some(id => bd.selected.has(id))) {
      const groupId = group.groupId || group.id;
      if (groupId) affectedFrameIds.add(groupId);
    }
  });
  if (removedConnIds.length && typeof apiPost === 'function' && bd?.path) {
    removedConnIds.forEach(connId => {
      apiPost('/annotations/orphan-by-target', {
        target_kind: 'board_line',
        target_file: bd.path,
        item_id: connId,
        cascade_container: true,
      }).catch(() => {});
    });
  }
  bd.connections = bd.connections.filter(c =>
    !bd.selected.has(c.from) && !bd.selected.has(c.to) && !selectedConnIds.has(c.id));
  if (typeof bdInvalidateConnectionRuntimeIndex === 'function') bdInvalidateConnectionRuntimeIndex();
  if (typeof bdInvalidateFastBoardIndexes === 'function') bdInvalidateFastBoardIndexes();
  // 削除されるコンテナノードに contained されていた子を外に出す
  // (contained のままだとレンダ時に非表示になるため)
  const _deletedContainers = bd.nodes.filter(n => bd.selected.has(n.id) && n.container);
  if (_deletedContainers.length) {
