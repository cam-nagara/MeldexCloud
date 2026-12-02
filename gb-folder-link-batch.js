/* One-history batch operations for folder links. */
function _folderLinkRequestId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function _folderLinkBatchItems(items) {
  const unique = new Map();
  (items || []).forEach(item => {
    const path = item?.file_path || item?.path || '';
    const fileId = item?.file_id || '';
    const key = fileId || path;
    if (key && !unique.has(key)) unique.set(key, { file_path: path, file_id: fileId });
  });
  return Array.from(unique.values());
}

function _refreshFolderLinkBatch(items, folderPath, tagsContainer, options = {}) {
  items.forEach(item => {
    if (typeof _folderInvalidateMembershipsForPath === 'function') _folderInvalidateMembershipsForPath(item.file_path);
  });
  // 情報欄の「所属フォルダ」は表示中の1件だけを読み直し、ツリー・一覧の読み直しも一括で1回にする（M-029 方針9。
  // 以前は一括の件数ぶん、同じ欄の /file-folders とツリー・一覧の読み直しを繰り返していた）。
  // 欄が何を表示中か分からない時は、以前の最後の状態（最後の項目）に合わせる。
  const shown = tagsContainer?.dataset?.fileFoldersPath;
  const shownItem = !tagsContainer ? null
    : shown ? items.find(item => item.file_path === shown) || null : items[items.length - 1] || null;
  if (options.deferViewRefresh) {
    if (shownItem && typeof loadFileFolderTags === 'function') loadFileFolderTags(shownItem.file_path, tagsContainer);
  } else if (typeof _refreshFolderLinkUi === 'function' && items.length) {
    _refreshFolderLinkUi((shownItem || items[0]).file_path, folderPath, shownItem ? tagsContainer : null);
  }
}

function _pushFolderLinkBatchHistory(label, undoPath, redoPath, items, folderPath, folderId, tagsContainer, options = {}) {
  if (typeof historyPush !== 'function' || !items.length) return;
  let undoPending = _folderLinkBatchItems(items);
  let redoPending = [];
  const itemKey = item => String(item?.file_id || item?.file_path || item?.path || '');
  const appendUnique = (target, additions) => _folderLinkBatchItems(target.concat(additions));
  const refresh = typeof options.historyRefresh === 'function' ? options.historyRefresh : null;
  const run = async (path, takePending, setPending, addOpposite) => {
    const requested = takePending();
    if (!requested.length) { if (refresh) await refresh(); return; }
    const result = await apiPost(path, {
      items: requested,
      ...(folderId ? { folder_id: folderId } : { folder_path: folderPath }),
      request_id: _folderLinkRequestId('history'),
    });
    const rows = new Map((result?.results || []).map(row => [itemKey(row), row]));
    const failed = [];
    const transitioned = [];
    const ownedStatus = path.endsWith('/add') ? 'created' : 'removed';
    requested.forEach(item => {
      const row = rows.get(itemKey(item));
      if (!row || row.status === 'failed') failed.push(item);
      else if (row.status === ownedStatus) transitioned.push(item);
    });
    setPending(failed);
    addOpposite(transitioned);
    _refreshFolderLinkBatch(requested, folderPath, tagsContainer, { deferViewRefresh: !!refresh });
    if (refresh) await refresh();
    if (failed.length) throw new Error(`${failed.length} 件のリンク操作に失敗しました。成功分を反映し、残りは再試行できます`);
  };
  historyPush(label, async () => run(
    undoPath,
    () => undoPending,
    value => { undoPending = value; },
    value => { redoPending = appendUnique(redoPending, value); },
  ), async () => run(
    redoPath,
    () => redoPending,
    value => { redoPending = value; },
    value => { undoPending = appendUnique(undoPending, value); },
  ), '', `${items.length} 件 → ${folderPath || folderId}`);
}

async function addFolderLinksBatchWithHistory(items, folderPath, options = {}) {
  const normalized = _folderLinkBatchItems(items);
  const folderId = options.folderId || '';
  const payload = {
    items: normalized,
    ...(folderId ? { folder_id: folderId } : { folder_path: folderPath }),
    request_id: options.requestId || _folderLinkRequestId('add'),
  };
  const result = await apiPost('/folder-links/batch/add', payload);
  const created = (result?.results || []).filter(row => row.status === 'created');
  _pushFolderLinkBatchHistory('所属フォルダリンク: 一括登録', '/folder-links/batch/remove', '/folder-links/batch/add', created, folderPath, folderId, options.tagsContainer || null);
  _refreshFolderLinkBatch(normalized, folderPath, options.tagsContainer || null, options);
  return result;
}

async function removeFolderLinksBatchWithHistory(items, folderPath, options = {}) {
  const normalized = _folderLinkBatchItems(items);
  const folderId = options.folderId || '';
  const payload = {
    items: normalized,
    ...(folderId ? { folder_id: folderId } : { folder_path: folderPath }),
    request_id: options.requestId || _folderLinkRequestId('remove'),
  };
  const result = await apiPost('/folder-links/batch/remove', payload);
  const removed = (result?.results || []).filter(row => row.status === 'removed');
  _pushFolderLinkBatchHistory('所属フォルダリンク: 一括解除', '/folder-links/batch/add', '/folder-links/batch/remove', removed, folderPath, folderId, options.tagsContainer || null, options);
  _refreshFolderLinkBatch(normalized, folderPath, options.tagsContainer || null, options);
  return result;
}

async function handleDisplayedFolderLinkDelete(items, fallbackFolderPath, options = {}) {
  const targets = Array.isArray(items) ? items : [];
  if (targets.some(item => item?.contained_reference)) {
    showStatus('ファイル内参照のリンクは、参照元の文書で変更してください', true);
    return { handled: true, result: null };
  }
  const linked = targets.filter(item => item?.linked);
  if (!linked.length) return { handled: false, result: null };
  if (linked.length !== targets.length) {
    showStatus('リンク解除と実ファイル削除は分けて実行してください', true);
    return { handled: true, result: null };
  }
  const folderPath = linked[0].link_folder_path || fallbackFolderPath || '';
  if (!folderPath || linked.some(item => (item.link_folder_path || folderPath) !== folderPath)) {
    showStatus('表示元フォルダを特定できないため、リンク解除を中止しました', true);
    return { handled: true, result: null };
  }
  // リンクの解除は元に戻す・やり直し・ヒストリーの3経路で戻せるので確認を出さない（app/AGENTS.md。
  // 2026-11-22 M-014 フォルダパネル網羅テストで、取り消せるのに確認が出ていたため外した）。
  let result;
  const refresh = typeof options.refresh === 'function' ? options.refresh : null;
  try {
    result = await removeFolderLinksBatchWithHistory(linked, folderPath, { deferViewRefresh: !!refresh, historyRefresh: refresh });
  } catch (error) {
    showStatus('リンクを解除できませんでした: ' + (error?.userMessage || error?.message || error || ''), true);
    return { handled: true, result: null };
  }
  if (refresh) await refresh();
  const removed = result?.removed_count || 0;
  const failed = result?.failed_count || 0;
  if (failed) showStatus(`${removed} 件のリンクを解除し、${failed} 件は解除できませんでした（元ファイルは残ります）`, true);
  else showStatus(removed ? `${removed} 件のリンクを解除しました（元ファイルは残ります）` : 'リンクはすでに解除されています');
  return { handled: true, result };
}
