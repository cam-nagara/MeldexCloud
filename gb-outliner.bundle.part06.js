      const confirmation = await MeldexDeleteImpactWarning.authorizeReversibleDelete(chunk.map(item => ({
        path: item.path, kind: item.type === 'folder' || item.kind === 'folder' ? 'folder' : 'file',
        ...(item.assetId ? { assetId: item.assetId } : {}),
      })));
      if (!confirmation) {
        // 確認できなかった塊と、その後の塊は削除しない（すでに削除した塊は成功のまま扱う）
        stopped = '参照の確認に失敗したため削除を中止しました';
        chunk.forEach(item => { try { options.onFailure?.(item, stopped); } catch {} results.push({ status: 'rejected', reason: stopped }); });
        continue;
      }
      if (typeof purgeAppPathReferences === 'function') purgeAppPathReferences(chunk.map(item => item.path));
      const chunkResults = await _deleteOutlinerTargetsSequentially(chunk, { ...options, confirmation });
      results.push(...chunkResults);
      progress?.updateOperation?.(results.length, null, token);
    }
  } finally {
    const failed = results.filter(result => result.status !== 'fulfilled').length + Math.max(0, targets.length - results.length);
    progress?.finishOperation?.(token, {
      failed,
      label: failed ? '削除' : `${targets.length}件を削除しました`,
      summary: failed ? `${targets.length - failed}件を削除・${failed}件は削除できませんでした（元の場所に残っています）` : '',
    });
  }
  return results;
}

async function deleteOutlinerItemsWithHistory(items, options = {}) {
  const requestedTargets = (Array.isArray(items) ? items : []).filter(item => item && item.path);
  if (requestedTargets.some(item => item.linked)) {
    if (typeof showStatus === 'function') showStatus('リンク表示中の項目は実ファイルとして削除できません。表示中のフォルダからリンク解除してください', true);
    return { targets: [], requestedTargets, succeeded: [], skipped: requestedTargets, failed: [], failedCount: 0, deletedCount: 0, deletedPaths: [], trashNames: [], trashRefs: [] };
  }
  const targets = _prepareOutlinerDeleteTargets(requestedTargets);
  if (!targets.length) {
    return { targets: [], requestedTargets, succeeded: [], skipped: [], failedCount: 0, deletedCount: 0, deletedPaths: [], trashNames: [] };
  }

  const targetPaths = targets.map(item => item.path).filter(Boolean);
  // 履歴の枠は操作の時点で取る（画面からは先に消えるので、保存の完了を待たずに Ctrl+Z を押すと、
  // 削除ではなくその前の操作が取り消されていた: 2026-11-22 M-014 フォルダツリー網羅テスト。v0.7.529 のシートと同じ型）。
  // 枠は取り消し・やり直しの側で中身が入るまで待たれる。削除できなかった時は枠を外す。
  const historyReservation = typeof historyReserve === 'function'
    ? historyReserve(options.label || (targets.length + ' 件を削除'), options.scope || '', options.detail || targetPaths.join(', '))
    : null;
  try {
  _markOutlinerDeletePending(targetPaths, { preserveReferences: true });
  if (typeof options.onOptimisticDelete === 'function') {
    try { options.onOptimisticDelete(targets); } catch {}
  }

  // 件数が多い時は、参照の確認と削除を塊ごとに行う（呼び出し元が確認済みの控えを渡した時は、従来どおり1回で送る）
  const deleteInChunks = typeof _outlinerDeleteNeedsChunks === 'function' && _outlinerDeleteNeedsChunks(targets, options);
  const confirmation = deleteInChunks ? { confirmed: true, operation: 'trash', chunked: true } : options.confirmation || (typeof MeldexDeleteImpactWarning !== 'undefined'
    ? await MeldexDeleteImpactWarning.authorizeReversibleDelete(targets.map(item => ({
      path: item.path, kind: item.type === 'folder' || item.kind === 'folder' ? 'folder' : 'file',
      ...(item.assetId ? { assetId: item.assetId } : {}),
    }))) : { confirmed: true, operation: 'trash' });
  if (!confirmation) {
    _clearOutlinerDeletePending(targetPaths);
    const failed = targets.map(item => ({ ...item, error: '参照の確認に失敗したため削除を中止しました' }));
    await _runOutlinerDeleteHistoryRefresh(options.refresh, 'failure', { failed, failedPaths: targetPaths });
    historyReservation?.cancel();
    return { targets, requestedTargets, succeeded: [], skipped: [], failed, failedCount: targets.length, deletedCount: 0, deletedPaths: [], trashNames: [], trashRefs: [] };
  }
  // 確認が済むまでは、未保存のエディタやタブの参照を保つ（塊ごとに削除する時は、塊の確認が済んでから外す）。
  if (!deleteInChunks && typeof purgeAppPathReferences === 'function') purgeAppPathReferences(targetPaths);

  const results = await (deleteInChunks ? _deleteOutlinerTargetsInChunks : _deleteOutlinerTargetsSequentially)(targets, {
    ...(deleteInChunks ? {} : { confirmation }),
    onSuccess: (item, response) => {
      if (typeof options.onItemDeleted === 'function') options.onItemDeleted(item, response);
    },
    onFailure: (item, reason) => {
      if (typeof options.onItemDeleteFailed === 'function') options.onItemDeleteFailed(item, reason);
    },
  });
  const succeeded = [];
  const skipped = [];
  const failed = [];
  results.forEach((result, index) => {
    const trashRef = result.status === 'fulfilled' ? _outlinerTrashRefFromResponse(result.value) : null;
    if (!trashRef) {
      if (result.status === 'fulfilled' && result.value?.ok) skipped.push(targets[index]);
      else failed.push({ ...targets[index], error: result.reason });
      return;
    }
    succeeded.push({ ...targets[index], ...trashRef });
  });
  const deletedPaths = succeeded.map(item => item.path);
  const deletedCount = requestedTargets.filter(item => deletedPaths.some(path => _isOutlinerPathWithin(item.path, path))).length || succeeded.length;
  const failedCount = targets.length - succeeded.length - skipped.length;
  _clearOutlinerDeletePending(targetPaths);
  if (deletedPaths.length && typeof purgeAppPathReferences === 'function') {
    purgeAppPathReferences(deletedPaths);
  }
  if (failed.length) {
    await _runOutlinerDeleteHistoryRefresh(options.refresh, 'failure', {
      succeeded,
      skipped,
      failed,
      deletedPaths,
      failedPaths: failed.map(item => item.path),
    });
  }

  const deleteRecords = succeeded.map(item => ({
    item,
    currentPath: item.path,
    deleted: true,
    trashRef: _outlinerTrashRefFromResponse(item),
  }));
  let trashRefs = deleteRecords.filter(record => record.deleted).map(record => record.trashRef).filter(Boolean);
  let trashNames = _outlinerTrashRefsToNames(trashRefs);
  if (succeeded.length && typeof historyPush === 'function') {
    const label = options.label || (succeeded.length + ' 件を削除');
    const detail = options.detail || succeeded.map(item => item.path).join(', ');
    const pushDeleteEntry = () => historyPush(
      label,
      async () => {
        const { restored, failures: restoreFailures } = await _restoreOutlinerDeleteRecords(deleteRecords);
        trashRefs = deleteRecords.filter(record => record.deleted).map(record => record.trashRef).filter(Boolean);
        trashNames = _outlinerTrashRefsToNames(trashRefs);
        await _runOutlinerDeleteHistoryRefresh(options.refresh, 'undo', {
          succeeded,
          deletedPaths: deleteRecords.filter(record => record.deleted).map(record => record.currentPath),
          trashNames,
          failedCount: restoreFailures.length,
          restoredPaths: restored.map(result => result?.restored_to || result?.restored_path).filter(Boolean),
        });
        if (restoreFailures.length) {
          throw new Error(`${restoreFailures.length} 件を復元できませんでした。成功した項目は再試行しません`);
        }
        if (typeof showStatus === 'function') {
          const kept = deleteRecords.filter(record => record.deleted).length;
          showStatus(restored.length + ' 件を復元しました' + (kept ? `（${kept} 件は戻さず、ゴミ箱に残しました）` : ''));
        }
      },
      async () => {
        const pendingRecords = deleteRecords.filter(record => !record.deleted);
        if (!pendingRecords.length) return true;
        const redoTargets = pendingRecords.map(record => ({
          path: record.currentPath,
          kind: record.item.type === 'folder' || record.item.kind === 'folder' ? 'folder' : 'file',
          ...(record.item.assetId ? { assetId: record.item.assetId } : {}),
        }));
        const confirmed = typeof MeldexDeleteImpactWarning !== 'undefined'
          ? await MeldexDeleteImpactWarning.authorizeReversibleDelete(redoTargets)
          : { confirmed: true, operation: 'trash' };
        if (!confirmed) throw new Error('削除の参照確認に失敗しました');
        const redoFailures = [];
        let redoSkippedCount = 0;
        const pendingPaths = pendingRecords.map(record => record.currentPath);
        if (pendingPaths.length) _markOutlinerDeletePending(pendingPaths);
        // 確認の控えは対象集合に結び付く。個別の要求に分割せず、初回と同じ経路で送る。
        const redoResults = await _deleteOutlinerTargetsSequentially(redoTargets, { confirmation: confirmed });
        for (const [index, record] of pendingRecords.entries()) {
          const item = record.item;
          const result = redoResults[index];
          const res = result?.status === 'fulfilled' ? result.value : null;
          if (!res) redoFailures.push({ item, error: result?.reason || new Error('削除結果がありません') });
          const ref = _outlinerTrashRefFromResponse(res);
          if (ref) {
            record.trashRef = ref;
            record.deleted = true;
          }
          else if (res) redoFailures.push({ item, error: new Error('取り消しに必要なゴミ箱情報がありません') });
        }
        if (pendingPaths.length) _clearOutlinerDeletePending(pendingPaths);
        trashRefs = deleteRecords.filter(record => record.deleted).map(record => record.trashRef).filter(Boolean);
        trashNames = _outlinerTrashRefsToNames(trashRefs);
        const redonePaths = pendingRecords.filter(record => record.deleted).map(record => record.currentPath);
        if (redonePaths.length && typeof purgeAppPathReferences === 'function') {
          purgeAppPathReferences(redonePaths);
        }
        await _runOutlinerDeleteHistoryRefresh(options.refresh, 'redo', { succeeded, deletedPaths: redonePaths, trashNames, failedCount: redoFailures.length, skippedCount: redoSkippedCount }, !!options.refreshSuccessfulRedo);
        if (redoFailures.length) {
          throw new Error(`${redoFailures.length} 件の削除をやり直せませんでした。成功した項目は再試行しません`);
        }
        if (typeof showStatus === 'function') showStatus(trashNames.length + ' 件を削除しました');
      },
      options.scope || '',
      detail
    );
    const deleteEntry = historyReservation ? historyReservation.capture(pushDeleteEntry) : pushDeleteEntry();
    // やり直すと同じファイルをもう一度消す（共通履歴の守りが使う）。
    if (typeof historyMarkFileEffects === 'function') historyMarkFileEffects(deleteEntry, { redoDeletes: succeeded.map(item => item.path) });
  } else {
    historyReservation?.cancel();
  }

  return { targets, requestedTargets, succeeded, skipped, failed, failedCount, deletedCount, deletedPaths, trashNames, trashRefs };
  } catch (error) {
    _clearOutlinerDeletePending(targetPaths);
    try { await _runOutlinerDeleteHistoryRefresh(options.refresh, 'failure', { failedPaths: targetPaths }); } catch {}
    historyReservation?.cancel();
    throw error;
  }
}

const MAIN_CALENDAR_SETTINGS_KEYS = ['main-calendar-path', 'main-calendar-id'];

function _refreshMainCalendarSettingAfterHistory() {
  if (typeof loadOutliner === 'function') loadOutliner();
  if (typeof renderHomeFolderTree === 'function') renderHomeFolderTree();
}

function _captureMainCalendarSettingsHistory() {
  if (typeof captureLocalStorageSettings !== 'function') return null;
  if (typeof isLocalStorageSettingsHistorySuppressed === 'function'
    && isLocalStorageSettingsHistorySuppressed()) return null;
  return captureLocalStorageSettings(MAIN_CALENDAR_SETTINGS_KEYS);
}

function _pushMainCalendarSettingsHistory(label, beforeSnapshot, detail) {
  if (!beforeSnapshot || typeof historyPush !== 'function'
    || typeof captureLocalStorageSettings !== 'function'
    || typeof restoreLocalStorageSettings !== 'function'
    || typeof _normalizeLocalStorageSettingsSnapshots !== 'function') return false;
  const snapshots = _normalizeLocalStorageSettingsSnapshots(
    beforeSnapshot,
    captureLocalStorageSettings(MAIN_CALENDAR_SETTINGS_KEYS)
  );
  let beforeKey = '';
  let afterKey = '';
  try {
    beforeKey = JSON.stringify(snapshots.before);
    afterKey = JSON.stringify(snapshots.after);
  } catch {}
  if (beforeKey && beforeKey === afterKey) return false;
  historyPush(
    label || 'カレンダー: メインカレンダー設定',
    () => restoreLocalStorageSettings(snapshots.before, _refreshMainCalendarSettingAfterHistory),
    () => restoreLocalStorageSettings(snapshots.after, _refreshMainCalendarSettingAfterHistory),
    'calendar:settings',
    detail || ''
  );
  return true;
}

// --- ホバー追加メニュー ---
function _cloudPhase1CreateItems(items) {
  items = (items || []).filter(item => (Array.isArray(item) ? item[1] : item?.type) !== 'map'
    || typeof MeldexMapDocument !== 'undefined' && MeldexMapDocument.isAvailable());
  return window.MeldexCloudBootstrap?.filterPhase1CreateItems?.(items) || items;
}

function _isCloudPhase1BlockedCreateType(type) {
  if (type === 'map' && (typeof MeldexMapDocument === 'undefined' || !MeldexMapDocument.isAvailable())) return true;
  return !!window.MeldexCloudBootstrap?.isPhase1UnsupportedCreateType?.(type);
}

function _showCloudPhase1BlockedCreate(type) {
  if (window.MeldexCloudBootstrap?.showPhase1Unsupported) return window.MeldexCloudBootstrap.showPhase1Unsupported(type);
  showStatus('ブラウザ版Meldexではまだ未対応の作成タイプです', true);
  return false;
}

const _outlinerContextMenuCleanups = new Set();
let _outlinerContextMenuOpenSeq = 0;

function _outlinerEscHtml(value) {
  return MeldexEscape.html(value);
}

function _outlinerMenuIconHtml(icon, size = 14) {
  if (!icon || typeof lucide !== 'function') return '';
  return '<span class="menu-icon">' + lucide(icon, size) + '</span>';
}

function _outlinerCreateContextMenu(label, x, y) {
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  return menu;
}

function _outlinerCreateSubmenu(label) {
  const panel = document.createElement('div');
  panel.className = 'gb-context-menu';
  panel.setAttribute('role', 'menu');
  panel.setAttribute('aria-label', label);
  panel.style.cssText = 'display:none;min-width:140px;';
  return panel;
}

function _outlinerAppendMenuItem(menu, options) {
  const item = document.createElement('button');
  item.type = 'button';
  item.dataset.e2eId = options?.e2eId || ('outliner-menu-' + encodeURIComponent(String(options?.label || options?.title || options?.icon || 'item')));
  item.className = 'gb-context-menu-item' + (options?.danger ? ' danger' : '') + (options?.className ? ' ' + options.className : '');
  item.setAttribute('role', options?.role || 'menuitem');
  if (options?.disabled) {
    item.disabled = true;
    item.classList.add('disabled');
  }
  if (options?.title) {
    item.title = options.title;
    item.dataset.gbTooltip = options.title;
  }
  if (options?.checked) {
    item.classList.add('active');
    item.setAttribute('aria-checked', 'true');
  }
  if (options?.html != null) {
    item.innerHTML = options.html;
  } else {
    const iconName = options?.icon === false ? '' : (options?.icon || window.MeldexMenuIcons?.resolve?.(options?.label) || '');
    item.innerHTML = _outlinerMenuIconHtml(iconName) + '<span>' + _outlinerEscHtml(options?.label || '') + '</span>';
  }
  if (options?.hasSubmenu) {
    item.classList.add('has-submenu');
    item.setAttribute('aria-haspopup', 'menu');
    item.setAttribute('aria-expanded', 'false');
  }
  item.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (item.disabled) return;
    if (typeof options?.action === 'function') {
      void _outlinerRunMenuAction(options.action, event, options?.label || options?.title || '');
    }
  });
  menu.appendChild(item);
  return item;
}

// 失敗の理由を、利用者向けの短い文に整える（通信の状態コードや内部の例外名は出さない）。
function _outlinerFailureReason(error) {
  if (!error) return '';
  if (error.name === 'AbortError') return '中断されました';
  const raw = String(error?.userMessage || error?.message || (typeof error === 'string' ? error : '') || '').trim();
  if (/failed to fetch|networkerror|load failed/i.test(raw)) return 'サーバーに接続できませんでした';
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError || error instanceof RangeError) {
    return '予期しないエラーが発生しました';
  }
  let text = raw
    .replace(/^HTTP\s*\d+\s*:\s*/i, '')
    .replace(/\(\d+秒\)\s*:\s*\S+$/, '')
    .replace(/https?:\/\/\S+/g, '')
    .trim();
  if (text.length > 120) text = text.slice(0, 120) + '…';
  return text;
}

function _outlinerReportFailure(message, error) {
  const reason = _outlinerFailureReason(error);
  if (typeof showStatus === 'function') showStatus(reason ? `${message}：${reason}` : message, true);
}

// 右クリックメニューの実行。非同期の処理も待ち、失敗を握り潰さずに原因つきで表示する。
async function _outlinerRunMenuAction(action, event, label) {
  try {
    return await action(event);
  } catch (error) {
    if (typeof console !== 'undefined') console.error('[outliner menu] 実行に失敗', error);
    _outlinerReportFailure(label ? `「${label}」を実行できませんでした` : '操作を実行できませんでした', error);
    return undefined;
  }
}

// 複数項目の複製。部分失敗も件数と最初の原因を返し、表示で握り潰さない。
// フォルダパネルが同じフォルダを開いていれば、そのフォルダを読み直す（ツリーでの作成・改名・削除・複製・移動を
// フォルダパネルにもすぐ出す。以前は次の読み直しまで出ず、改名・削除は出ないままだった: 2026-11-22 M-014 横断の検査）。
function _outlinerFolderPanelShows(folderPaths) {
  if (typeof state === 'undefined' || state.view !== 'folder' || typeof _folderPath === 'undefined' || !_folderPath) return false;
  const current = String(_folderPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return (folderPaths || []).some(path => {
    const p = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return !!p && (p === current || current.endsWith('/' + p) || p.endsWith('/' + current));
  });
}

async function _outlinerRefreshFolderPanelFor(folderPaths) {
  if (!_outlinerFolderPanelShows(folderPaths) || typeof _folderRefreshCurrentFolder !== 'function') return;
  try { await _folderRefreshCurrentFolder(); } catch (error) { console.warn('[outliner] フォルダパネルの更新に失敗しました', error); }
}

// 直前のインメモリ差分（移動・貼り付け）で既にDOMへ反映済みのフォルダは、直後の確認用再取得を省く。
const _outlinerInMemorySyncedFolders = new Map();
function _outlinerFolderSyncKey(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}
function _outlinerMarkFolderSyncedInMemory(folderPath) {
  const key = _outlinerFolderSyncKey(folderPath);
  if (!key) return;
  _outlinerInMemorySyncedFolders.set(key, Date.now());
  if (_outlinerInMemorySyncedFolders.size > 128) {
    _outlinerInMemorySyncedFolders.delete(_outlinerInMemorySyncedFolders.keys().next().value);
  }
}
function _outlinerConsumeFolderSyncedInMemory(folderPath) {
  const key = _outlinerFolderSyncKey(folderPath);
  if (!key) return false;
  const at = _outlinerInMemorySyncedFolders.get(key);
  if (!at) return false;
  _outlinerInMemorySyncedFolders.delete(key);
  return Date.now() - at < 1500;
}
// 1つの操作（移動など）を始めてから差分で反映済みになったフォルダか。経過時間で判定すると、Dropboxでは
// 移動の後処理や前のフォルダの確認に数秒かかって印が切れ、毎回ホームフォルダ全体（中の各フォルダの種類判定
// まで）を読み直していた（2026-12-05 利用者の報告）。重なった別の操作も同じ印を見られるよう、印は消さない
// （操作の開始より古い印は見ないので、後の無関係な確認を省くことはない）。ソースフォルダでは行のパスと
// 移動のパスの書き方（絶対・相対）が違うため、末尾の一致でも同じフォルダとみなす。
function _outlinerFolderSyncedSince(folderPath, since) {
  const key = _outlinerFolderSyncKey(folderPath);
  if (!key || !Number.isFinite(since)) return false;
  for (const [marked, at] of _outlinerInMemorySyncedFolders) {
    if (at >= since && (marked === key || marked.endsWith('/' + key) || key.endsWith('/' + marked))) return true;
  }
  return false;
}

// 1つのフォルダの子だけを保存先の一覧に合わせる（複製・貼り付けの後の差分反映）。
// 以前は複製・貼り付けのたびにツリー全体を読み直し、反映まで1.3〜2.5秒かかっていた（app/AGENTS.md の0.3秒の目安を
// 大きく超える。2026-11-22 M-014 フォルダツリー網羅テスト）。開いていない（未読込の）フォルダは何もしない
// （開いた時に読む）。仮想化した大きなフォルダ・読めなかった時は false を返し、呼び出し側が全体を読み直す。
async function _outlinerSyncFolderChildren(folderPath) {
  const isHomeFolder = typeof _homeFolderPath !== 'undefined' && _homeFolderPath
    && (typeof _folderDropPathsEqual === 'function'
      ? _folderDropPathsEqual(folderPath, _homeFolderPath)
      : String(folderPath) === String(_homeFolderPath));
  if (isHomeFolder) {
    const homeContainer = typeof document !== 'undefined' ? document.getElementById('body-home') : null;
    if (!homeContainer) {
      if (typeof renderHomeFolderTree === 'function') await renderHomeFolderTree({ force: true, reason: 'outliner-sync' });
      return true;
    }
    if (typeof _homeFolderSectionExpanded === 'function' && !_homeFolderSectionExpanded()) return true;
    if (homeContainer.dataset?.loaded === 'true' && typeof _outlinerConsumeFolderSyncedInMemory === 'function'
        && _outlinerConsumeFolderSyncedInMemory(_homeFolderPath)) {
      return true;
    }
    if (homeContainer.dataset?.loaded !== 'true' || typeof _browseHomeFolderChildren !== 'function') {
      if (typeof renderHomeFolderTree === 'function') await renderHomeFolderTree({ force: true, reason: 'outliner-sync' });
      return true;
    }
    // すでに展開済みのホームフォルダは innerHTML を消去（「読み込み中...」表示）せず、子ノードだけをその場で差分更新する。
    const items = await _browseHomeFolderChildren(_homeFolderPath);
    if (!Array.isArray(items) || !homeContainer.isConnected) return false;
    if (typeof registerFileTypes === 'function') registerFileTypes(items);
    if (typeof _registerFileIds === 'function') _registerFileIds(items);
    if (typeof _registerOutlinerConflictPaths === 'function') _registerOutlinerConflictPaths(items);
    const sortCfg = getSortForFolder(_homeFolderPath);
    const ordered = sortCfg.sort === 'manual' ? _sortItemsByManualOrder(items, _homeFolderPath)
      : [...items].sort((a, b) => compareItemsForFolderSort(a, b, sortCfg.sort, sortCfg.order));
    const existing = new Map();
    homeContainer.querySelectorAll(':scope > .tree-node').forEach(node => {
      const path = node._nodeData?.path;
      if (path && !node.classList.contains('tree-node-pending-create')) existing.set(path, node);
    });
    const keep = new Set();
    let previous = null;
    for (const item of ordered) {
      if (!item?.path) continue;
      let node = existing.get(item.path);
      if (node?._nodeData?.provider_id && item.provider_id && node._nodeData.provider_id !== item.provider_id) node = null;
      if (!node) node = createTreeNodeFromBrowse(item, _homeFolderPath);
      else if (item.provider_id) node._nodeData.provider_id = item.provider_id;
      keep.add(node);
      const next = previous ? previous.nextSibling : homeContainer.firstChild;
      if (node !== next) homeContainer.insertBefore(node, next);
      previous = node;
    }
    existing.forEach(node => {
      if (keep.has(node)) return;
      if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(node);
      node.remove();
    });
    if (typeof applyGlobalFilter === 'function') applyGlobalFilter();
    return true;
  }
  const parentNode = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(folderPath) : null;
  if (!parentNode) return true;
  const container = parentNode.querySelector(':scope > .tree-children');
  if (!container || container.dataset.loaded !== 'true') return true;
  if (container.dataset.virtual === 'true') return false;
  // シートの子はSQLiteのエントリ。通常のファイル一覧で照合すると既存トピックを消してしまう。
  const sheet = parentNode._nodeData?.type === 'database';
  if (!sheet && typeof _outlinerConsumeFolderSyncedInMemory === 'function'
      && _outlinerConsumeFolderSyncedInMemory(folderPath)) {
    return true;
  }
  const sortCfg = getSortForFolder(folderPath);
  let items;
  if (sheet) {
    const pivot = await apiFetch('/pivot?path=' + encodeURIComponent(folderPath) + '&tree_only=true', { skipBrowseCache: true });
    if (!pivot?.entities || typeof pivot.entities !== 'object' || Array.isArray(pivot.entities)) return false;
    items = _outlinerSheetTreeItems(parentNode._nodeData, pivot);
  } else {
    items = await _outlinerFetchFolderListingForConfirm(folderPath, parentNode, {
      detail: !['manual', 'name'].includes(sortCfg.sort),
    });
  }
  if (!Array.isArray(items) || !container.isConnected) return false;
  const ordered = sortCfg.sort === 'manual' ? _sortItemsByManualOrder(items, folderPath)
    : [...items].sort((a, b) => compareItemsForFolderSort(a, b, sortCfg.sort, sortCfg.order));
  const existing = new Map();
  container.querySelectorAll(':scope > .tree-node').forEach(node => {
    const path = node._nodeData?.path;
    if (path && !node.classList.contains('tree-node-pending-create')) existing.set(path, node);
  });
  const keep = new Set();
  let previous = null;
  for (const item of ordered) {
    if (!item?.path) continue;
    let node = existing.get(item.path);
    if (node?._nodeData?.provider_id && item.provider_id && node._nodeData.provider_id !== item.provider_id) node = null;
    if (!node) node = createTreeNodeFromBrowse(item);
    else if (item.provider_id) node._nodeData.provider_id = item.provider_id;
    keep.add(node);
    const next = previous ? previous.nextSibling : container.firstChild;
    if (node !== next) container.insertBefore(node, next);
    previous = node;
  }
  existing.forEach(node => {
    if (keep.has(node)) return;
    if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(node);
    node.remove();
  });
  return true;
}

// 複数のフォルダを差分で反映し、どれかが差分で反映できなければツリー全体を読み直す。
async function _outlinerSyncFoldersOrReload(folderPaths, options = {}) {
  const unique = Array.from(new Set((folderPaths || []).map(path => String(path || '')).filter(Boolean)));
  let ok = unique.length > 0;
  for (const path of unique) {
    try { if (!(await _outlinerSyncFolderChildren(path))) ok = false; }
    catch (error) { console.warn('[outliner] 差分の反映に失敗しました', error); ok = false; }
  }
  if (!ok && options.reload === false) return false;
  if (!ok && typeof loadOutliner === 'function') await loadOutliner();
  if (options.panelAlreadyReflected?.() !== true) await _outlinerRefreshFolderPanelFor(unique);
  return ok;
}

async function _outlinerTrySyncMoveFolders(folderPaths, { panelUpdated } = {}) {
  if (!folderPaths.length || folderPaths.some(path => !path)) return false;
  const hasVirtualFolder = folderPaths.some(path => {
    const node = _findTreeNodeByPath(path);
    return node?.closest('.tree-children[data-virtual="true"]')
      || node?.querySelector(':scope > .tree-children[data-virtual="true"]');
  });
  if (hasVirtualFolder) return false;
  return _outlinerSyncFoldersOrReload(folderPaths, { reload: false, panelAlreadyReflected: () => panelUpdated === true });
}

function _outlinerParentPath(path) {
  const value = String(path || '').replace(/[\\/]+$/, '');
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return cut >= 0 ? value.slice(0, cut) : '';
}

// 保存済みの移動を差分で反映する。失敗した項目の行は動かさず、残りの一覧は後で照合する。
function _outlinerApplyCommittedMove(oldPath, newPath, name, fileId, item) {
  if (!newPath || oldPath === newPath || typeof _findTreeNodeByPath !== 'function') return;
  const oldParent = _outlinerParentPath(oldPath);
  const node = _findTreeNodeByPath(oldPath);
  const parentPath = _outlinerParentPath(newPath);
  const isHomeDest = typeof _homeFolderPath !== 'undefined' && _homeFolderPath
    && (typeof _folderDropPathsEqual === 'function'
      ? _folderDropPathsEqual(parentPath, _homeFolderPath)
      : String(parentPath) === String(_homeFolderPath));
  const insert = (container, node) => {
    const siblings = Array.from(container.children).filter(child => child !== node && child._nodeData);
    const nodesByItem = new Map(siblings.map(child => [child._nodeData, child]));
    const rows = [...nodesByItem.keys(), node._nodeData];
    const cfg = getSortForFolder(parentPath);
    const ordered = cfg.sort === 'manual' ? _sortItemsByManualOrder(rows, parentPath)
      : rows.sort((a, b) => compareItemsForFolderSort(a, b, cfg.sort, cfg.order));
    const next = ordered[ordered.indexOf(node._nodeData) + 1];
    container.insertBefore(node, nodesByItem.get(next) || null);
  };
  const parent = _findTreeNodeByPath(parentPath);
  const destIsSheet = parent?._nodeData?.type === 'database';
  if (!node) {
    if (item && !destIsSheet && typeof _folderInsertDroppedItemsIntoOutliner === 'function') {
      _folderInsertDroppedItemsIntoOutliner(parentPath, [{ ...item, path: newPath, name,
        file_id: fileId || item.file_id }], { includeCollapsedTree: true, insertNode: insert });
      const oldParentNode = _findTreeNodeByPath(oldParent);
      if (oldParentNode?.querySelector(':scope > .tree-children')?.dataset.virtual !== 'true') {
        _outlinerMarkFolderSyncedInMemory(oldParent);
      }
    }
    return;
  }
  const children = parent?.querySelector(':scope > .tree-children')
    || (isHomeDest && typeof document !== 'undefined' ? document.getElementById('body-home') : null);
  if (node.parentElement?.dataset.virtual === 'true') return;
  if (!destIsSheet && children?.dataset.loaded === 'true' && children.dataset.virtual !== 'true') {
    if (typeof _renameTreeNode === 'function') _renameTreeNode(oldPath, newPath, name, fileId);
    if (item?.provider_id && node._nodeData) node._nodeData.provider_id = item.provider_id;
    insert(children, node);
    _outlinerMarkFolderSyncedInMemory(oldParent);
    _outlinerMarkFolderSyncedInMemory(parentPath);
  } else {
    if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(node);
    node.remove();
    _outlinerMarkFolderSyncedInMemory(oldParent);
  }
}

function isOutlinerCopyPendingPath(path) {
  return [..._outlinerPendingCopyPreviews].some(record => typeof _folderDropPathsEqual === 'function'
    ? _folderDropPathsEqual(record.path, path)
    : _normalizeOutlinerPathForCompare(record.path) === _normalizeOutlinerPathForCompare(path));
}

function _outlinerSetCopyPendingNode(node, pending) {
  if (!node) return;
  if (pending && node.dataset.copyPending !== 'true') {
    node._copyPreviewPrevious = { inert: node.inert, opacity: node.style.opacity, busy: node.getAttribute?.('aria-busy') ?? null };
    node.dataset.copyPending = 'true'; node.inert = true; node.style.opacity = '0.62';
    node.setAttribute('aria-busy', 'true');
  } else if (!pending && node.dataset.copyPending === 'true') {
    node.inert = node._copyPreviewPrevious?.inert || false;
    node.style.opacity = node._copyPreviewPrevious?.opacity || '';
    const busy = node._copyPreviewPrevious?.busy;
    delete node._copyPreviewPrevious; delete node.dataset.copyPending;
    if (busy == null) node.removeAttribute('aria-busy');
    else node.setAttribute('aria-busy', busy);
  }
}

function _beginOutlinerPublishedCopyPreview(item, detail, queueRows) {
  const path = detail.new_path;
  const parent = _outlinerParentPath(path);
  const key = typeof _folderPathKeyer === 'function' ? _folderPathKeyer() : null;
  const wanted = key?.(path);
  const same = other => key ? !!other && wanted != null && key(other) === wanted
    : typeof _folderDropPathsEqual === 'function' ? _folderDropPathsEqual(path, other) : path === other;
  const findNode = () => (typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(path) : null)
    || Array.from(document.querySelectorAll('.tree-node[data-path]')).find(node => same(node.dataset.path));
  const hadTree = !!findNode();
  const hadPanel = typeof _folderItems !== 'undefined' && _folderItems.some(row => same(row.path));
  const record = { path }; _outlinerPendingCopyPreviews.add(record);
  let finished = false;
  const finish = outcome => {
    if (finished) return; finished = true; _outlinerPendingCopyPreviews.delete(record);
    if (outcome === 'abandon') return; // 接続切替後の別アカウントの表示には触れない。
    const stillPending = isOutlinerCopyPendingPath(path);
    if (outcome === false && !stillPending) {
      if (!hadPanel && typeof _removeFolderItemsForPaths === 'function') _removeFolderItemsForPaths([path]);
      if (!hadTree && typeof _removeOutlinerNodesForPaths === 'function') _removeOutlinerNodesForPaths([path]);
    }
    _outlinerSetCopyPendingNode(findNode(), stillPending);
    // The committed result is applied by the caller. Release the preview's
    // interaction guard in place instead of rebuilding the entire grid twice.
    for (const card of document.querySelectorAll('.fv-item[data-path]')) {
      if (same(card.dataset.path)) _outlinerSetCopyPendingNode(card, stillPending);
    }
    if (outcome === false && !stillPending && typeof _folderPath !== 'undefined' && typeof _folderDropPathsEqual === 'function' && _folderDropPathsEqual(_folderPath, parent)) {
      renderFolderGrid({ preserveSelectedPaths: (typeof _folderSelectedItems !== 'undefined' ? _folderSelectedItems : []).map(row => row.path) });
    }
  };
  const row = { item: { path, name: detail.new_name || item.name,
    type: item.type || 'page', kind: item.type === 'folder' ? 'folder' : 'file' } };
  const markPending = () => _outlinerSetCopyPendingNode(findNode(), true);
  if (queueRows) {
    queueRows(parent, row, markPending);
    return finish;
  }
  try {
    _folderApplySavedDropResults(parent, [row], []);
    markPending();
  } catch (error) { try { finish(false); } catch {} console.warn('[copy preview] 表示に失敗', error); }
  return finish;
}

function _outlinerRevealCopyDestination(path) {
  const node = (typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(path) : null)
    || Array.from(document.querySelectorAll('.tree-node[data-path]')).find(node => _folderDropPathsEqual(node.dataset.path, path));
  const toggle = node?.querySelector(':scope > .tree-node-row > .tree-toggle');
  if (toggle && toggle.dataset.expanded !== 'true') toggle.click();
}

function _outlinerUsesDesktopCopyProgress() {
  const runtime = window.MeldexRuntimeAdapter;
  return runtime?.isPwaMode?.() !== true && runtime?.isBrowserDataMode?.() !== true;
}

async function _outlinerPostCopyWithPreview(route, body, item, options = {}) {
  if (typeof window.addEventListener !== 'function' || typeof window.removeEventListener !== 'function') return apiPost(route, body);
  const prepared = window.MeldexStableCopyOperationIds?.prepare?.(route, body)
    || { body: { ...body, operation_id: crypto.randomUUID() }, key: '' };
  const origin = typeof state !== 'undefined' ? state.vaultPath : '';
  let active = true, succeeded = false, finishPreview = null;
  const abandon = () => {
    active = false;
    try { finishPreview?.('abandon'); } catch {} finishPreview = null;
  };
  const published = event => {
    const detail = event.detail || {};
    if (!active || finishPreview || detail.operation_id !== prepared.body.operation_id || !detail.new_path) return;
    if ((typeof state !== 'undefined' ? state.vaultPath : '') !== origin) { abandon(); return; }
    try { finishPreview = _beginOutlinerPublishedCopyPreview(item, detail); }
    catch (error) { console.warn('[copy preview] 表示に失敗', error); }
  };
  window.addEventListener('meldex:copy-published', published);
  window.addEventListener('meldex:dropbox-auth-session-changed', abandon);
  window.addEventListener('meldex:mode-changed', abandon);
  try {
    if (options.revealTreeDestination) _outlinerRevealCopyDestination(body.dest_folder || _outlinerParentPath(body.path));
    const nativeProgress = _outlinerUsesDesktopCopyProgress();
    const result = await apiPost(route, nativeProgress ? { ...prepared.body, copy_publish_stream: true,
      ...(options.nativeCopySnapshotGroup ? { copy_snapshot_group: options.nativeCopySnapshotGroup } : {}) } : prepared.body,
      nativeProgress ? { priority: 'high', copyPublishStream: { operationId: prepared.body.operation_id, sourcePath: prepared.body.path } } : {});
    succeeded = result?.ok !== false;
    if (succeeded && active) window.MeldexStableCopyOperationIds?.complete?.(prepared.key);
    return result;
  } finally {
    window.removeEventListener('meldex:copy-published', published);
    window.removeEventListener('meldex:dropbox-auth-session-changed', abandon);
    window.removeEventListener('meldex:mode-changed', abandon);
    try { finishPreview?.(succeeded); } catch (error) { console.warn('[copy preview] 表示の確定に失敗', error); }
  }
}

// ---- 複数の複製・貼り付けのコピーをまとめて送る（M-029 方針9。移動の move-batch と同じ考え方） ----
// 以前は複製を2件ずつ /outliner/duplicate、貼り付けのコピーを1件ずつ /outliner/save-as で送り、
// 1件ごとに編集ロックの取得・解除と表示の更新が走っていた（複製20件で約60回の要求・4.4秒）。
// 2件以上は /outliner/copy-batch へまとめる。サーバーは1件の要求と同じ処理を項目ごとに通し、結果を項目ごとに返す
// （ある項目の失敗は他へ影響しない）。項目ごとの operation_id は1件の要求と同じ作り方なので、応答を受け取れな
// かった項目の再試行は同じ記録を引き継ぐ。ブラウザ内保存とまとめての経路が無い古い本体は従来どおり。
const OUTLINER_COPY_BATCH_CHUNK = 100;
let _outlinerCopyBatchUnsupported = false;

function _outlinerCopyBatchUsable() {
  const runtime = window.MeldexRuntimeAdapter;
  return !_outlinerCopyBatchUnsupported && typeof apiPost === 'function'
    && (runtime?.isDropboxMode?.() === true || (runtime?.isBrowserDataMode?.() !== true && runtime?.isPwaMode?.() !== true));
}

function _outlinerCopyBatchError(entry) {
  const detail = entry?.detail;
  const text = typeof detail === 'string' ? detail
    : String(detail?.message || detail?.detail || (detail ? JSON.stringify(detail) : '') || 'コピーできませんでした');
  const error = new Error(text);
  error.status = Number(entry?.status) || 500;
  error.userMessage = text;
  error.payload = { detail };
  return error;
}

// operation: 'duplicate'（同じフォルダへ複製）か 'save-as'（destFolder へ貼り付けのコピー）。
// 戻り値: targets と同じ順の [{ target, res } | { target, error }]。まとめて送れない時は null（呼び出し側が1件ずつ送る）。
async function _outlinerPostCopyBatch(operation, targets, destFolder, options = {}) {
  const list = Array.from(targets || []);
  if (list.length < 2 || !_outlinerCopyBatchUsable()) return null;
  const route = operation === 'save-as' ? '/outliner/save-as' : '/outliner/duplicate';
  const outcomes = [];
  for (let start = 0; start < list.length; start += OUTLINER_COPY_BATCH_CHUNK) {
    const chunk = list.slice(start, start + OUTLINER_COPY_BATCH_CHUNK);
    const prepared = chunk.map(target => {
      const body = operation === 'save-as' ? { path: target.path, dest_folder: destFolder } : { path: target.path };
      return window.MeldexStableCopyOperationIds?.prepare?.(route, body)
        || { body: { ...body, operation_id: crypto.randomUUID() }, key: '' };
    });
    const previews = new Map();
    const originals = new Map(prepared.map((entry, index) => [entry.body.operation_id, chunk[index]]));
    const previewOnSurface = options.onSurface || (fn => fn());
    const previewGroups = new Map();
    let previewFrame = 0;
    let previewAbandoned = false;
    const cancelPreviewFrame = () => {
      if (previewFrame) cancelAnimationFrame(previewFrame);
      previewFrame = 0;
    };
    const abandonPreview = () => {
      previewAbandoned = true;
      cancelPreviewFrame();
      previewGroups.clear();
      previews.forEach(finish => finish('abandon'));
    };
    const abandonedOutcomes = () => {
      const error = new Error('接続先が変わったため、コピー結果は元の保存先で確認してください');
      list.slice(start).forEach(target => outcomes.push({ target, error }));
      return outcomes;
    };
    const queueRows = (parent, row, markPending) => {
      if (!previewGroups.has(parent)) previewGroups.set(parent, []);
      previewGroups.get(parent).push({ row, markPending });
    };
    const flushPreviews = () => {
      previewFrame = 0;
      previewOnSurface(() => {
        for (const [parent, group] of previewGroups) {
          try {
            _folderApplySavedDropResults(parent, group.map(entry => entry.row), []);
            group.forEach(entry => entry.markPending());
          } catch (error) { console.warn('[copy preview] 表示に失敗', error); }
        }
      });
      previewGroups.clear();
    };
    const published = ({ detail }) => {
      const target = originals.get(detail?.operation_id);
      if (previewAbandoned || !target || target.path !== detail.source_path || !detail.new_path || previews.has(target)) return;
      previewOnSurface(() => previews.set(target, _beginOutlinerPublishedCopyPreview(target, detail, queueRows)));
      if (!previewFrame && previewGroups.size) previewFrame = requestAnimationFrame(flushPreviews);
    };
    window.addEventListener?.('meldex:copy-published', published);
    window.addEventListener?.('meldex:dropbox-auth-session-changed', abandonPreview);
    window.addEventListener?.('meldex:mode-changed', abandonPreview);
    let payload;
    try {
      const items = prepared.map(entry => ({ path: entry.body.path, operation_id: entry.body.operation_id }));
      const nativeProgress = _outlinerUsesDesktopCopyProgress();
      payload = await apiPost('/outliner/copy-batch', {
        operation, ...(operation === 'save-as' ? { dest_folder: destFolder } : {}),
        items, ...(nativeProgress ? { copy_publish_stream: true } : {}),
      }, { silentError: true, ...(nativeProgress ? { priority: 'high', copyPublishStream: { items } } : {}) });
    } catch (error) {
      if (previewAbandoned) return abandonedOutcomes();
      previewOnSurface(() => previews.forEach(finish => finish(false)));
      if (!outcomes.length && [404, 405].includes(Number(error?.status))) {
        // まとめての経路が無い本体（古い版・単独アプリ）: 1件ずつ送る
        _outlinerCopyBatchUnsupported = true;
        return null;
      }
      // 応答を受け取れなかった（通信の中断・時間切れ）。一部は作られたかもしれない。operation_id は残すので、
      // 同じ項目の再試行は同じ記録を引き継ぐ（二重に作らない）。
      const uncertain = new Error('コピーの結果を確認できませんでした。一覧を読み直して状態を確認してください'
        + (error?.message ? `（${error.message}）` : ''));
      uncertain.status = Number(error?.status) || 0;
      uncertain.userMessage = uncertain.message;
      chunk.forEach(target => outcomes.push({ target, error: uncertain }));
      continue;
    } finally {
      cancelPreviewFrame();
      previewGroups.clear();
      window.removeEventListener?.('meldex:copy-published', published);
      window.removeEventListener?.('meldex:dropbox-auth-session-changed', abandonPreview);
      window.removeEventListener?.('meldex:mode-changed', abandonPreview);
    }
    if (previewAbandoned) return abandonedOutcomes();
    const results = Array.isArray(payload?.results) ? payload.results : [];
    chunk.forEach((target, index) => {
      const row = results.length === chunk.length ? results[index] : null;
      previewOnSurface(() => previews.get(target)?.(row?.ok === true));
      if (row?.ok) {
        window.MeldexStableCopyOperationIds?.complete?.(prepared[index].key);
        outcomes.push({ target, res: row.value || { ok: true, new_path: row.new_path, new_name: row.new_name } });
      } else {
        outcomes.push({ target, error: row ? _outlinerCopyBatchError(row)
          : Object.assign(new Error('コピーの結果を確認できませんでした。一覧を読み直して状態を確認してください'), { status: 0 }) });
      }
    });
  }
  return outcomes;
}

async function _outlinerDuplicateItems(items, options = {}) {
  const result = { ok: 0, failed: 0, error: null, created: [] };
  // 複製を取り消せるようにする（作ったものをゴミ箱へ移す。2026-11-21 ユーザー決定の「作る操作は取り消せる」。
  // ツール・メニューの複製は記録していたが、フォルダツリー・フォルダパネルの右クリックの複製は記録していなかった:
  // 2026-11-22 M-014 フォルダツリー網羅テスト）。複数を一度に複製した時は1回の取り消しで全部を戻す。
  const historyScope = '';
  const createdItems = [];
  const reservation = typeof historyReserve === 'function' ? historyReserve('複製', historyScope) : null;
  try {
  const targets = Array.from(items || []);
  // 2件以上はまとめて1回で送る（M-029 方針9）。まとめて送れない時は従来どおり2件ずつ。
  const batched = typeof _outlinerPostCopyBatch === 'function' ? await _outlinerPostCopyBatch('duplicate', targets) : null;
  for (let offset = 0; offset < targets.length; offset += batched ? targets.length : 2) {
    const copyOptions = targets.length - offset > 1 && _outlinerUsesDesktopCopyProgress()
      ? { ...options, nativeCopySnapshotGroup: crypto.randomUUID() } : options;
    const outcomes = batched || await Promise.all(targets.slice(offset, offset + 2).map(async target => {
      try { return { target, res: await _outlinerPostCopyWithPreview('/outliner/duplicate', { path: target.path }, target, copyOptions) }; }
      catch (error) { return { target, error }; }
    }));
    const reflectedByParent = new Map();
    for (const { target, res, error } of outcomes) {
      if (error) { result.failed += 1; if (!result.error) result.error = error; continue; }
      result.ok += 1;
      const createdPath = res?.new_path || '';
      if (createdPath) {
        result.created.push(createdPath);
        createdItems.push({ path: createdPath, type: target.type || '', kind: target.type === 'folder' ? 'folder' : 'file',
          name: res?.new_name || createdPath.split('/').pop() || createdPath });
        const parent = _outlinerParentPath(createdPath);
        if (!reflectedByParent.has(parent)) reflectedByParent.set(parent, []);
        reflectedByParent.get(parent).push(createdItems[createdItems.length - 1]);
      }
    }
    // 同じ保存先への確定済み2件は1回の描画で反映する。失敗した項目は含めない。
    for (const [parent, rows] of reflectedByParent) {
      try {
        if (typeof _folderApplySavedDropResults !== 'function') continue;
        const reflected = _folderApplySavedDropResults(parent, rows.map(item => ({ item })), []);
        if (reflected && typeof _folderPath !== 'undefined' && typeof _folderDropPathsEqual === 'function' && _folderDropPathsEqual(_folderPath, parent)) {
          (result.panelReflectedPaths ||= []).push(...rows.map(item => item.path));
        }
      } catch (error) { console.warn('[duplicate] 保存済みの表示反映に失敗', error); }
    }
  }
  const register = () => {
