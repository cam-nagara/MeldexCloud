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
  if (createdItems.length === 1 && typeof pushCreatedOutlinerItemHistory === 'function') {
    pushCreatedOutlinerItemHistory(createdItems[0], '複製: ' + createdItems[0].name, { scope: historyScope, ...(typeof options.refresh === 'function' ? { refresh: options.refresh } : {}) });
  } else if (createdItems.length > 1) {
    _pushCreatedOutlinerItemsHistory(createdItems, `複製: ${createdItems.length} 件`, historyScope, options);
  }
  };
  if (reservation) reservation.capture(register); else register();
  return result;
  } finally { reservation?.cancel(); }
}

// 複数の作ったものを1つの取り消しの記録にする（取り消し=全部をゴミ箱へ、やり直し=ゴミ箱から全部戻す）。
function _pushCreatedOutlinerItemsHistory(createdItems, label, scope, options = {}) {
  if (typeof historyPush !== 'function' || !createdItems.length) return null;
  const records = createdItems.map(item => ({ ...item, trashRef: null }));
  const refresh = async () => {
    _outlinerInMemorySyncedFolders.clear();
    if (typeof options.refresh === 'function') { await options.refresh(); return; }
    await _outlinerSyncFoldersOrReload(records.map(record => _outlinerParentPath(record.path)));
  };
  const entry = historyPush(label,
    async () => {
      // 一部だけ移せた時も、成功した画像のごみ箱参照を保持して残りだけを再試行する。
      const pending = records.filter(record => !record.trashRef);
      if (!pending.length) { await refresh(); return; }
      const targets = pending.map(record => ({ path: record.path, kind: record.kind }));
      const results = await _deleteCopiedOutlinerItems(targets);
      const failures = [];
      pending.forEach((record, index) => {
        const outcome = results[index];
        const ref = outcome?.status === 'fulfilled' ? _outlinerTrashRefFromResponse(outcome.value) : null;
        if (ref) record.trashRef = ref; else failures.push(record);
      });
      await refresh();
      if (failures.length) throw new Error(`${failures.length} 件をゴミ箱へ移せませんでした`);
    },
    async () => {
      const pending = records.filter(record => record.trashRef);
      const outcomes = await restoreTrashRefsWithConflicts(pending.map(record => record.trashRef), { batchMinimum: 2 });
      const failures = pending.filter((record, index) => {
        const result = outcomes[index];
        if (!result?.ok || result.skipped) return true;
        record.path = result.value?.restored_to || result.value?.restored_path || record.path;
        record.trashRef = null;
        return false;
      });
      await refresh();
      if (failures.length) throw new Error(`${failures.length} 件をゴミ箱から戻せませんでした`);
    },
    scope);
  const companionOwner = records.length === 2 && records.some(record => record.type === 'database' && record.kind === 'folder')
    ? records.find(record => record.type === 'form-app' && record.kind === 'file' && record.path === options.companionOwner)?.path || '' : '';
  if (typeof historyMarkFileEffects === 'function') historyMarkFileEffects(entry, { undoDeletes: records.map(record => record.path),
    ...(companionOwner ? { undoCompanionOwner: companionOwner } : {}) });
  return entry;
}

async function _deleteCopiedOutlinerItems(targets) {
  const warning = typeof MeldexDeleteImpactWarning !== 'undefined' ? MeldexDeleteImpactWarning : null;
  if (targets.length > OUTLINER_DELETE_BATCH_CHUNK && warning?.authorizeReversibleDelete) {
    return _deleteOutlinerTargetsInChunks(targets, { silentError: true });
  }
  const confirmation = warning?.authorizeReversibleDelete
    ? await warning.authorizeReversibleDelete(targets) : { confirmed: true, operation: 'trash' };
  if (!confirmation) throw new Error('参照の確認ができなかったため取り消しを中止しました');
  return _deleteOutlinerTargetsSequentially(targets, { confirmation, silentError: true });
}

function _outlinerReportBatchResult(result, verbDone, failMessage) {
  const reason = result.failed ? _outlinerFailureReason(result.error) : '';
  const suffix = reason ? `：${reason}` : '';
  if (!result.failed) {
    showStatus(`${result.ok}件を${verbDone}`);
  } else if (!result.ok) {
    showStatus(`${failMessage}${suffix}`, true);
  } else {
    showStatus(`${result.ok}件を${verbDone}。${result.failed}件は失敗しました${suffix}`, true);
  }
}

async function _outlinerRunDuplicate(items) {
  const result = await _outlinerDuplicateItems(items);
  if (result.ok > 0) {
    // 複製は元と同じフォルダにできる。そのフォルダだけを差分で反映する（全体の読み直しをしない）。
    const panelAlreadyReflected = () => result.created?.length > 0 && result.created.every(path =>
      result.panelReflectedPaths?.includes(path)
      && typeof _folderPath !== 'undefined' && typeof _folderItems !== 'undefined'
      && typeof _folderDropPathsEqual === 'function'
      && _folderDropPathsEqual(_folderPath, _outlinerParentPath(path))
      && _folderItems.some(item => _folderDropPathsEqual(item.path, path)));
    // Recheck after tree reconciliation: the user may have switched panels
    // while it was pending. History replay keeps the usual refresh path.
    try { await _outlinerSyncFoldersOrReload((items || []).map(item => _outlinerParentPath(item.path)), { panelAlreadyReflected }); }
    catch (error) { console.error('[outliner duplicate] 表示の更新に失敗', error); }
  }
  _outlinerReportBatchResult(result, '複製しました', '複製に失敗しました');
  return result;
}

// ソースフォルダの表示名変更。失敗は原因つきで表示し、成功表示は保存と再読込の後だけ。
async function _outlinerRenameSourceFolder(nodeData) {
  let reservation = null;
  try {
    const roots = await apiFetch('/outliner-roots');
    const baseRoots = _cloneOutlinerRootsForBase(roots);
    const root = roots.find(r => r.path === nodeData.path);
    if (!root) {
      showStatus('名前を変更できませんでした：ソースフォルダの登録が見つかりません', true);
      return false;
    }
    const newName = await cfPrompt('表示名を入力:', root.name);
    if (!newName) return false;
    reservation = typeof historyReserve === 'function' ? historyReserve('設定: ソースフォルダ表示名', '') : null;
    const before = await captureOutlinerRootsSettingsSnapshot();
    root.name = newName;
    await _putOutlinerRootsWithBase(roots, baseRoots);
    const after = { ...before, roots };
    const register = () => pushOutlinerRootsSettingsHistory('設定: ソースフォルダ表示名', before, after, newName, '');
    if (reservation) reservation.capture(register); else register();
    await loadOutliner();
    showStatus('名前を変更しました');
    return true;
  } catch (error) {
    console.warn('[outliner source folder] 名前の変更に失敗（画面に原因を表示済み）', error);
    _outlinerReportFailure('名前を変更できませんでした', error);
    return false;
  } finally {
    reservation?.cancel();
  }
}

async function _outlinerUnregisterSourceFolder(nodeData) {
  let reservation = null;
  try {
    // 実際に消えるのはフォルダツリーの一覧からだけ。フォルダ本体とファイルは
    // 消えない（gb-settings-cloud-link.js の confirmDeleteSourceFolder と同じ言い回しに揃える）。
    if (!await cfConfirm('ソースフォルダ「' + nodeData.name + '」の登録を解除しますか？\n（フォルダとファイルはそのまま残ります。フォルダツリーの一覧から外れるだけです）', { okLabel: '登録解除' })) return false;
    const roots = await apiFetch('/outliner-roots');
    const baseRoots = _cloneOutlinerRootsForBase(roots);
    const newRoots = roots.filter(r => r.path !== nodeData.path);
    if (newRoots.length === roots.length) {
      showStatus('登録を解除できませんでした：ソースフォルダの登録が見つかりません', true);
      return false;
    }
    reservation = typeof historyReserve === 'function' ? historyReserve('設定: ソースフォルダ登録解除', '') : null;
    const before = await captureOutlinerRootsSettingsSnapshot();
    await _putOutlinerRootsWithBase(newRoots, baseRoots);
    const after = { ...before, roots: newRoots };
    const register = () => pushOutlinerRootsSettingsHistory('設定: ソースフォルダ登録解除', before, after, nodeData.name, '');
    if (reservation) reservation.capture(register); else register();
    await loadOutliner();
    showStatus('ソースフォルダの登録を解除しました');
    return true;
  } catch (error) {
    console.warn('[outliner source folder] 登録解除に失敗（画面に原因を表示済み）', error);
    _outlinerReportFailure('ソースフォルダの登録を解除できませんでした', error);
    return false;
  } finally {
    reservation?.cancel();
  }
}

async function _outlinerCopyLink(nodeData) {
  const linkPath = nodeData?.path;
  if (!linkPath) return false;
  const linkName = nodeData.name || linkPath.split(/[/\\]/).pop() || linkPath;
  if (typeof MeldexBroadcast === 'undefined' || typeof MeldexBroadcast.copyMeldexLink !== 'function') {
    showStatus('URLをコピーできませんでした：この画面ではコピー機能を使えません', true);
    return false;
  }
  try {
    const ok = await MeldexBroadcast.copyMeldexLink(linkName, linkPath, nodeData.type);
    if (ok) showStatus('URLをコピーしました');
    else showStatus('URLをコピーできませんでした：クリップボードに書き込めませんでした', true);
    return !!ok;
  } catch (error) {
    _outlinerReportFailure('URLをコピーできませんでした', error);
    return false;
  }
}

function _outlinerAppendMenuSeparator(menu) {
  const separator = document.createElement('div');
  separator.className = 'gb-context-menu-sep cm-sep';
  separator.setAttribute('role', 'separator');
  menu.appendChild(separator);
  return separator;
}

function _outlinerAppendSubmenu(menu, label, icon, panel) {
  const trigger = _outlinerAppendMenuItem(menu, { label, icon, hasSubmenu: true, className: 'tree-ctx-item' });
  const setExpanded = (expanded) => trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  trigger.addEventListener('mouseenter', () => setExpanded(true));
  trigger.addEventListener('mouseleave', () => setTimeout(() => {
    if (panel.style.display === 'none') setExpanded(false);
  }, 220));
  trigger.addEventListener('click', () => {
    trigger.dispatchEvent(new MouseEvent('mouseenter', { cancelable: true }));
    setExpanded(true);
  });
  panel.addEventListener('mouseenter', () => setExpanded(true));
  panel.addEventListener('mouseleave', () => setExpanded(false));
  attachHoverSubmenu(trigger, panel);
  return trigger;
}

function _outlinerPlaceContextMenu(menu) {
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const z = _getZoom();
  if (rect.right > window.innerWidth) menu.style.left = ((window.innerWidth - rect.width - 4) / z) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = ((window.innerHeight - rect.height - 4) / z) + 'px';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  const first = menu.querySelector('button.gb-context-menu-item:not(:disabled)');
  first?.focus?.({ preventScroll: true });
  _outlinerBindContextMenuClose(menu);
}

function _outlinerBindContextMenuClose(menu) {
  let removed = false;
  let pointerArmed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    document.removeEventListener('keydown', keyHandler, true);
    if (pointerArmed) document.removeEventListener('pointerdown', pointerHandler, true);
    _outlinerContextMenuCleanups.delete(cleanup);
  };
  const keyHandler = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeTreeContextMenu();
  };
  const pointerHandler = (event) => {
    const inAnyMenu = [...document.querySelectorAll('.gb-context-menu')].some(m => m.contains(event.target));
    if (!inAnyMenu) closeTreeContextMenu();
  };
  _outlinerContextMenuCleanups.add(cleanup);
  document.addEventListener('keydown', keyHandler, true);
  pointerArmed = true;
  document.addEventListener('pointerdown', pointerHandler, true);
}

// 読み込み済みのツリーの子を、作り直さず・一覧を取り直さずに新しい並び順へ並べ替える（M-025: 並べ替えのたびに
// ツリー全体を読み直し、開閉・スクロールが一度崩れていた）。並べ替えに必要な情報（更新日時・大きさ等）が
// 手元に無い・仮想スクロールやページ送りで一部だけを持っている枝がある時は false を返し、従来どおり読み直す。
function _outlinerResortLoadedInPlace() {
  const containers = Array.from(document.querySelectorAll('#outliner-tree .tree-children, #body-home .tree-children'));
  const virtual = window.GBOutlinerVirtualRender;
  const plans = [];
  const hasValue = (item, sort) => {
    if (item?.type === 'folder' || item?.type === 'database') return true;
    if (sort === 'modified' || sort === 'created') return !!(item?.modified || item?.mtime || item?.created || item?.created_at);
    if (sort === 'size') return item?.size != null;
    if (sort === 'createdBy') return item?.createdBy != null || item?.created_by != null;
    if (sort === 'modifiedBy') return item?.modifiedBy != null || item?.modified_by != null;
    return true;
  };
  for (const container of containers) {
    const parent = container.parentElement?.closest?.('.tree-node');
    const parentItem = parent?._nodeData;
    if (!parentItem) continue;
    if (!parentItem._isRoot && parentItem.type !== 'folder') continue; // シートの中のトピック等は対象外
    const nodes = Array.from(container.children).filter(el => el.classList?.contains('tree-node') && el._nodeData);
    if (nodes.length < 2) continue;
    if (container.dataset.virtual === 'true' || container.dataset.pagedTotal || virtual?.isVirtualContainer?.(container)) return false;
    const key = parentItem._isRoot ? '_root' : (parentItem.path || '_root');
    const cfg = getSortForFolder(key);
    const items = nodes.map(node => node._nodeData);
    if (cfg.sort !== 'manual' && !items.every(item => hasValue(item, cfg.sort))) return false;
    const sorted = cfg.sort === 'manual' && typeof _sortItemsByManualOrder === 'function'
      ? _sortItemsByManualOrder([...items], key)
      : [...items].sort((a, b) => compareItemsForFolderSort(a, b, cfg.sort, cfg.order));
    const byItem = new Map(nodes.map(node => [node._nodeData, node]));
    const order = sorted.map(item => byItem.get(item)).filter(Boolean);
    if (order.length !== nodes.length) return false;
    plans.push({ container, nodes, order });
  }
  const tree = document.getElementById('tree-scroll-container');
  const scrollTop = tree ? tree.scrollTop : 0;
  for (const { container, nodes, order } of plans) {
    if (order.every((node, index) => node === nodes[index])) continue;
    const after = nodes[nodes.length - 1].nextSibling;
    order.forEach(node => container.insertBefore(node, after));
  }
  if (tree && tree.scrollTop !== scrollTop) tree.scrollTop = scrollTop;
  return true;
}

async function _refreshOutlinerSort() {
  if (!(typeof _outlinerResortLoadedInPlace === 'function' && _outlinerResortLoadedInPlace())) {
    const results = await refreshOutliner({ force: true, reason: 'outliner-sort' });
    if (results?.some(result => result.status === 'rejected')) showStatus('並び順を保存しましたが、ツリーの一部を更新できませんでした', true);
  }
  // フォルダパネル（メイン・サブパネル）は作り直さず、表示中のカードの並びだけを変える
  if (typeof _folderResortAllSurfaces === 'function') await _folderResortAllSurfaces();
  else if (typeof renderFolderGrid === 'function' && typeof _folderPath !== 'undefined' && _folderPath) {
    await renderFolderGrid({ preserveSelectedPaths: _folderSelectedItems.map(item => item?.path).filter(Boolean) });
  }
}

function showOutlinerSortMenu(event) {
  event?.preventDefault();
  event?.stopPropagation();
  closeTreeContextMenu();
  const trigger = document.getElementById('btn-tree-sort');
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const zoom = parseFloat(document.documentElement.style.zoom) || 1;
  const menu = _outlinerCreateContextMenu('フォルダツリーの並べ替え', rect.left / zoom, rect.bottom / zoom);
  menu.dataset.e2eId = 'outliner-sort-menu';
  const current = getSortSettings()._tree || { sort: 'manual', order: 'asc' };
  getFolderSortOptions().forEach(option => {
    const active = current.sort === option.sort && current.order === option.order;
    const button = _outlinerAppendMenuItem(menu, {
      label: option.label, checked: active, role: 'menuitemradio',
      action: async () => {
        closeTreeContextMenu();
        const keys = [SORT_SETTINGS_KEY, MANUAL_ORDER_KEY];
        const before = captureOutlinerSettingsHistory(keys);
        const settings = getSortSettings();
        Object.keys(settings).forEach(key => { settings[key] = { sort: option.sort, order: option.order }; });
        settings._tree = { sort: option.sort, order: option.order };
        localStorage.setItem(SORT_SETTINGS_KEY, JSON.stringify(settings));
        if (typeof pushLocalStorageSettingsHistory === 'function') {
          pushLocalStorageSettingsHistory('フォルダツリー: 並べ替え設定', before,
            captureOutlinerSettingsHistory(keys), option.label, _refreshOutlinerSort);
        }
        await _refreshOutlinerSort();
      },
    });
    button.dataset.sort = option.sort;
    button.dataset.order = option.order;
    button.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  _outlinerPlaceContextMenu(menu);
}

function _showTreeAddMenu(x, y, nodeEl, nodeData) {
  closeTreeContextMenu();
  const menu = _outlinerCreateContextMenu('フォルダツリー新規作成', x, y);
  // シートを選んでいるときは、シートの中に作れる「エントリ」を先頭に出す。
  // ほかの項目はシートの中には作らず、シートと同じ階層に作る。
  if (nodeData?.type === 'database' && nodeData.path) {
    _outlinerAppendMenuItem(menu, {
      label: 'トピック',
      icon: 'plus',
      action: async () => { closeTreeContextMenu(); await addSheetEntryAt(nodeData.path); },
    });
    _outlinerAppendMenuSeparator(menu);
  }
  _cloudPhase1CreateItems([['フォルダ','folder','folder'],['ノート','page','page'],['シナリオ','scriptnote','bookOpenText'],['シート','database','db'],['ボード','board','presentation'],['フォーム','form-app','clipboardList'],['マップ','map','map']]).forEach(([label,type,icon]) => {
    _outlinerAppendMenuItem(menu, {
      label,
      icon,
      action: async () => {
        closeTreeContextMenu();
        await addItemAt(getAddParentPath(nodeEl, nodeData, { insideTarget: true, itemType: type }), type, { anchorNode: nodeEl });
      },
    });
  });
  _outlinerPlaceContextMenu(menu);
}

// --- 右クリックメニュー ---
function closeTreeContextMenu() {
  _outlinerContextMenuOpenSeq += 1;
  _outlinerContextMenuCleanups.forEach(cleanup => {
    try { cleanup(); } catch {}
  });
  _outlinerContextMenuCleanups.clear();
  document.querySelectorAll('.gb-context-menu').forEach(el => {
    if (!el.parentElement?.closest?.('.gb-context-menu')) el.remove();
  });
}

// gb-path-utils.js（window.GBPathUtils）へ委譲。未ロード時は同等ロジックへフォールバックする。
function _outlinerPathIsAbsolute(path) {
  if (window.GBPathUtils?.isAbsolute) return window.GBPathUtils.isAbsolute(path);
  const value = String(path || '');
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[/\\]{2}/.test(value) || value.startsWith('/');
}

function _outlinerJoinPath(base, rel) {
  if (window.GBPathUtils?.join) return window.GBPathUtils.join(base, rel);
  const left = String(base || '').replace(/[\\/]+$/, '');
  const right = String(rel || '').replace(/^[\\/]+/, '');
  if (!left) return right;
  if (!right) return left;
  return left + '/' + right;
}

function _outlinerNativeClipboardPath(path) {
  if (window.GBPathUtils?.toNativeClipboard) return window.GBPathUtils.toNativeClipboard(path);
  const value = String(path || '');
  if (/^[a-zA-Z]:[\\/]/.test(value)) return value.replace(/\//g, '\\');
  if (/^[/\\]{2}/.test(value)) return '\\\\' + value.replace(/^[/\\]+/, '').replace(/\//g, '\\');
  return value;
}

function _outlinerLocalCopyPath(nodeEl, nodeData) {
  let path = String(nodeData?.path || '');
  if (!path) return '';
  if (!_outlinerPathIsAbsolute(path)) {
    const rootNode = nodeEl?.closest?.('#outliner-tree > .tree-node');
    const rootPath = rootNode?._nodeData?.path || '';
    const base = nodeEl?.closest?.('#body-home') && _homeFolderPath
      ? _homeFolderPath
      : (rootPath || (typeof state !== 'undefined' ? state.vaultPath : ''));
    if (base && _outlinerPathIsAbsolute(base)) path = _outlinerJoinPath(base, path);
  }
  return _outlinerNativeClipboardPath(path);
}

// フォルダツリーの右クリックからのコピー・切り取りの元（貼り付けの後に差分で反映するフォルダを決める）
let _outlinerClipboardOrigin = null;

// フォルダツリーの右クリックの貼り付けの後の反映。貼り付け先（と切り取りの元）のフォルダだけを差分で反映し、
// 全体の読み直しをしない（2026-11-22 M-014: 以前は2〜2.5秒）。フォルダパネルで開いているフォルダも読み直す。
// コピー・切り取りの元がツリー以外（フォルダパネル等）で分からない時は、差分の反映の後にツリー全体を裏で読み直す。
// 取り消し・やり直し（引数なし）の時は従来どおりツリー全体を読み直す。
async function _outlinerRefreshAfterTreePaste(destFolder, pastedPaths) {
  const panelRefresh = async () => {
    if (typeof _folderRefreshCurrentFolder === 'function' && typeof state !== 'undefined' && state.view === 'folder') {
      try { await _folderRefreshCurrentFolder(); } catch (error) { console.warn('[outliner paste] フォルダパネルの更新に失敗', error); }
    }
  };
  if (!Array.isArray(pastedPaths)) {
    if (typeof refreshOutliner === 'function') await refreshOutliner({ force: true, reason: 'outliner-paste-history' });
    await panelRefresh();
    return;
  }
  const origin = _outlinerClipboardOrigin;
  const folders = [destFolder];
  if (origin?.mode === 'cut') origin.paths.forEach(path => folders.push(_outlinerParentPath(path)));
  await _outlinerSyncFoldersOrReload(folders);
  // 次の貼り付けでは、その間にフォルダパネル等でコピー・切り取りされたかもしれないので、元が分からない扱いにする
  _outlinerClipboardOrigin = null;
  if (!origin && typeof refreshOutliner === 'function') {
    setTimeout(() => { refreshOutliner({ force: true, reason: 'outliner-paste-unknown-origin' }).catch?.(() => {}); }, 0);
  }
}

// フォルダツリーの選択中の項目を削除する（右クリックの削除・Delete キーの共通の入口）。
// 途中の失敗は原因つきで表示する（以前は右クリックの削除ボタンが例外を受け止めず、失敗が画面に出なかった:
// 2026-11-22 M-014 フォルダツリー網羅テスト）。削除済みと対象なしが混ざった時も表示を読み直す。
async function deleteOutlinerTreeSelection() {
  try {
      const targets = treeSelection.getNodeData().filter(item => {
        if (item.type === 'entity' || item._isRoot) return false;
        return item.path && !isItemLocked(item.path);
      });
      if (!targets.length) {
        showStatus('削除できる項目がありません', true);
        return;
      }
      // handleDisplayedFolderLinkDelete は gb-folder-link-batch.js 側の定義。読み込み漏れ等で
      // 未定義の場合にReferenceErrorで削除処理全体が止まらないよう、存在確認してから呼ぶ
      // （2026-08-19 実UI検査: 同スクリプトがMeldex.htmlに読み込まれておらず、フォルダツリーの
      // 削除ボタンがクリックしても無反応のまま静かに失敗していた）。
      const linkedDelete = typeof handleDisplayedFolderLinkDelete === 'function'
        ? await handleDisplayedFolderLinkDelete(targets, '', {
          refresh: async () => {
            const folders = [...new Set(targets.map(item => item.link_folder_path).filter(Boolean))];
            await _outlinerSyncFoldersOrReload(folders);
          },
        })
        : { handled: false, result: null };
      if (linkedDelete.handled) {
        if (linkedDelete.result) treeSelection.clear();
        return;
      }
      const names = targets.map(item => item.name).join('、');
      treeSelection.clear();
      const result = await deleteOutlinerItemsWithHistory(targets, {
        label: targets.length + ' 件を削除',
        detail: names,
        onItemDeleted: (item) => {
          _removeOutlinerNodesForPaths([item.path]);
        },
        refresh: async (_phase, historyResult) => {
          const paths = [...targets.map(item => item.path), ...(historyResult?.restoredPaths || [])];
          await _outlinerSyncFoldersOrReload(paths.map(path => _outlinerParentPath(path)));
        },
      });
      _removeOutlinerNodesForPaths(result.deletedPaths);
      _outlinerRefreshFolderPanelFor((result.deletedPaths || []).map(path => _outlinerParentPath(path)));
      if (result.failedCount) {
        const reason = result.failed?.[0]?.error;
        const detail = typeof reason === 'string' ? reason : reason?.message || reason?.detail?.message || reason?.detail || '';
        showStatus(`${result.deletedCount || result.succeeded.length}件を削除、${result.failedCount}件は失敗しました${detail ? ': ' + detail : ''}`, true);
        loadOutliner();
      } else if (result.succeeded.length) {
        showStatus(`${result.deletedCount || result.succeeded.length}件を削除しました（Undoで戻せます）`);
        // 先に画面から消した中に「見つからなかった」項目が混ざっていたら、実際の状態へ読み直す
        if (result.skipped.length) loadOutliner();
      } else if (result.skipped.length) {
        showStatus('削除対象が見つからなかったため、表示を更新しました', true);
        loadOutliner();
      }

  } catch (error) {
    if (typeof console !== 'undefined') console.error('[outliner] 削除に失敗', error);
    _outlinerReportFailure('削除に失敗しました', error);
  }
}

function _outlinerAppendOpenSubmenu(menu, nodeData, nodeEl, activate) {
  const isFolder = nodeData.type === 'folder';
  const openType = typeof _normalizeOpenTypeForNav === 'function'
    ? _normalizeOpenTypeForNav(nodeData.type)
    : (nodeData.type === 'database' ? 'pivot' : (nodeData.type === 'scenario' ? 'scriptnote' : (nodeData.type || 'page')));
  const openUrl = '/?open=' + encodeURIComponent(openType) + '&path=' + encodeURIComponent(nodeData.path) + '&label=' + encodeURIComponent(nodeData.name || '');
  const canUseRightSidebar = typeof GBPaneBridge === 'undefined'
    || typeof GBPaneBridge.canUseRightSidebarTools !== 'function'
    || typeof GBPaneBridge.surfaceOf !== 'function'
    || GBPaneBridge.canUseRightSidebarTools(GBPaneBridge.surfaceOf(nodeEl));
  const openPanel = _outlinerCreateSubmenu('開く');
  _outlinerAppendSubmenu(menu, '開く', 'folderOpen', openPanel);
  _outlinerAppendMenuItem(openPanel, {
    label: 'メインパネルで開く', icon: 'panelTop', action: () => {
      closeTreeContextMenu();
      return activate();
    },
  });
  _outlinerAppendMenuItem(openPanel, {
    label: '新しいタブで開く', icon: 'externalLink', action: () => {
      closeTreeContextMenu();
      _openInNewTab(nodeData.name || '', nodeData.path, openType);
    },
  });
  if (canUseRightSidebar && typeof openLinkedPathInRightSidebar === 'function') {
    _outlinerAppendMenuItem(openPanel, {
      label: 'サブパネルで開く', icon: 'panelRight', action: () => {
        closeTreeContextMenu();
        openLinkedPathInRightSidebar(nodeData.path, nodeData.name, { linkType: nodeData.type, sourceEl: nodeEl });
      },
    });
  }
  if (typeof openLinkedPathStandalone === 'function'
      && (typeof canOpenLinkedPathStandalone !== 'function' || canOpenLinkedPathStandalone(nodeData.path, nodeData.type))) {
    _outlinerAppendMenuItem(openPanel, {
      label: '単独アプリで開く', icon: 'appWindow', action: () => {
        closeTreeContextMenu();
        openLinkedPathStandalone(nodeData.path, nodeData.name, { linkType: nodeData.type });
      },
    });
  }
  _outlinerAppendMenuItem(openPanel, {
    label: '新しいウィンドウで開く', icon: 'monitor', action: () => {
      closeTreeContextMenu();
      if (typeof _open_app_window_js === 'function') _open_app_window_js(openUrl);
      else window.open(openUrl, '_blank', 'width=1200,height=800,menubar=no,toolbar=no,location=no');
    },
  });
  if (!isFolder && typeof openNative === 'function') {
    const needsExternalApp = !(typeof NATIVE_TYPES !== 'undefined' && NATIVE_TYPES.has(nodeData.type));
    _outlinerAppendMenuItem(openPanel, {
      label: 'アプリで開く', icon: needsExternalApp ? 'externalLink' : 'appWindow',
      action: () => { closeTreeContextMenu(); openNative(nodeData.path); },
    });
  }
  if (nodeData.type === 'image') {
    _outlinerAppendMenuItem(openPanel, {
      label: 'ビューワーで開く', icon: 'image', action: () => {
        closeTreeContextMenu();
        if (typeof openViewer === 'function') openViewer('/viewer?file=' + encodeURIComponent(nodeData.path));
      },
    });
    if (typeof openImageInCanvas === 'function') {
      _outlinerAppendMenuItem(openPanel, {
        label: 'ボードで開く', icon: 'presentation', action: () => {
          closeTreeContextMenu();
          return openImageInCanvas(nodeData, { directory: _outlinerParentPath(nodeData.archive_path || nodeData.path) });
        },
      });
    }
  }
  if ((nodeData.type === 'scriptnote') || (typeof isScriptNotePath === 'function' && isScriptNotePath(nodeData.path))) {
    _outlinerAppendMenuItem(openPanel, {
      label: 'シナリオで開く', icon: 'fileText', action: () => {
        closeTreeContextMenu();
        if (typeof openScenarioInScriptNote === 'function' && openScenarioInScriptNote(nodeData.path, nodeData.name || '', { fromExplorer: true })) return;
        showStatus('シナリオエディタを開けませんでした', true);
      },
    });
  } else if (nodeData.type === 'scenario') {
    _outlinerAppendMenuItem(openPanel, {
      label: 'シナリオへ取り込んで開く', icon: 'fileText', action: () => {
        closeTreeContextMenu();
        if (typeof openScenarioInScriptNote === 'function' && openScenarioInScriptNote(nodeData.path, nodeData.name || '', { fromExplorer: true })) return;
        showStatus('シナリオエディタを開けませんでした', true);
      },
    });
  }
}

async function showTreeContextMenu(x, y, nodeEl, nodeData, labelEl) {
  closeTreeContextMenu();
  const openSeq = ++_outlinerContextMenuOpenSeq;
  const menu = _outlinerCreateContextMenu('フォルダツリーメニュー', x, y);

  const selectedCount = treeSelection.items.size;
  const isMulti = selectedCount > 1;
  const isFolder = nodeData.type === 'folder';
  const isDB = nodeData.type === 'database';
  const isEntity = nodeData.type === 'entity';

  function addMenuItem(text, onclick, cls, icon, targetMenu = menu) {
    return _outlinerAppendMenuItem(targetMenu, {
      label: text,
      icon,
      danger: cls === 'danger',
      className: cls && cls !== 'danger' ? cls : '',
      action: onclick,
    });
  }
  function addSep() {
    _outlinerAppendMenuSeparator(menu);
  }

  // 複数選択時は先頭に件数見出しを置く（フォルダパネルの複数選択メニューと同じ）。
  if (isMulti) {
    menu.dataset.folderMultiSelection = String(selectedCount);
    const heading = document.createElement('div');
    heading.className = 'gb-context-menu-label';
    heading.dataset.e2eId = 'folder-tree-context-selection-count';
    heading.textContent = `${selectedCount}件を選択中`;
    menu.appendChild(heading);
  }

  const addParent = getAddParentPath(nodeEl, nodeData, { insideTarget: true });
  const contextOperationItems = (isMulti ? treeSelection.getNodeData() : [nodeData])
    .filter(item => item?.path && item.type !== 'entity' && !item._isRoot);
  const editableContextItems = contextOperationItems.filter(item => !isItemLocked(item.path));
  const deleteContextItems = async () => {
    closeTreeContextMenu();
    await deleteOutlinerTreeSelection();
  };

  if (typeof appendFolderOperationButtons === 'function') {
    appendFolderOperationButtons(menu, {
      e2ePrefix: 'folder-tree-context',
      closeMenu: closeTreeContextMenu,
      onCopy: () => { _outlinerClipboardOrigin = { mode: 'copy', paths: contextOperationItems.map(item => item.path) }; folderToolbarCopyItems(contextOperationItems); },
      onCut: () => { _outlinerClipboardOrigin = { mode: 'cut', paths: editableContextItems.map(item => item.path) }; folderToolbarCutItems(contextOperationItems); },
      onPaste: () => folderToolbarPasteToFolder(addParent, { revealTreeDestination: true, refresh: pasted => _outlinerRefreshAfterTreePaste(addParent, pasted) }),
      onDuplicate: () => _outlinerRunDuplicate(editableContextItems),
      onDelete: deleteContextItems,
      copyDisabled: contextOperationItems.length === 0,
      cutDisabled: editableContextItems.length === 0,
      pasteDisabled: !folderToolbarCanPasteTo(addParent),
      duplicateDisabled: editableContextItems.length === 0,
      deleteDisabled: editableContextItems.length === 0,
    });
    addSep();
  }

  if (!isMulti && isEntity && window.MeldexTopicPlacementUI) {
    const topicSource = window.MeldexTopicPlacementUI.treeSource(nodeData);
    if (topicSource) {
