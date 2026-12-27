      }
    } else if (data.children) {
      node.children = data.children;
    }
    if (data.type !== 'entity') {
      tree.push(node);
    }
  });
  return tree;
}

async function saveOutlinerTree() {
  // ルートフォルダベースではファイルシステムがツリー構造そのもの。
  // D&Dによる並べ替えは localStorage のマニュアル順として永続化する。
}

function _normalizeOutlinerPathForCompare(path) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _isOutlinerPathWithin(path, basePath) {
  const normalizedPath = _normalizeOutlinerPathForCompare(path);
  const normalizedBase = _normalizeOutlinerPathForCompare(basePath);
  if (!normalizedPath || !normalizedBase) return false;
  if (normalizedPath === normalizedBase || normalizedPath.startsWith(normalizedBase + '/')) return true;
  return false;
}

// /outliner-roots のGET直後に呼び、以後の in-place 書き換え（名前変更・パス変更）に
// 影響されないディープコピーの控えを作る。フォルダツリー右クリックの「名前を変更」
// 「パスを変更」は取得した root オブジェクトを直接書き換えるため、浅いコピーでは
// baseRoots が変更後の値と同じになってしまい、サーバー側の台帳削除印(tombstone)
// 判定の基準として使えない。
function _cloneOutlinerRootsForBase(roots) {
  try {
    return JSON.parse(JSON.stringify(Array.isArray(roots) ? roots : []));
  } catch {
    return [];
  }
}

// フォルダツリー右クリック（名前を変更・このソースフォルダの登録を解除・パスを変更）から
// /outliner-roots を保存する共通ヘルパー。baseRoots には直前のGETで実際に見ていた
// 一覧のディープコピー（_cloneOutlinerRootsForBase の戻り値）を渡すこと。
// これを送らないと、共有台帳合流分（他端末・クラウド版が追加したroot）の削除が
// サーバー側で検出できず、次回のフォルダツリー読み込みで復活してしまう。
async function _putOutlinerRootsWithBase(nextRoots, baseRoots) {
  return apiPut('/outliner-roots', { roots: nextRoots, baseRoots });
}

const _outlinerPendingDeletePaths = new Set();

function _isOutlinerFreeLayoutUiEnabled() {
  if (typeof GBLayout === 'undefined') return true;
  return typeof GBLayout.isFreeLayoutUiEnabled === 'function'
    ? !!GBLayout.isFreeLayoutUiEnabled()
    : true;
}

function isOutlinerDeletePendingPath(path) {
  const normalizedPath = _normalizeOutlinerPathForCompare(path);
  if (!normalizedPath || !_outlinerPendingDeletePaths.size) return false;
  for (const pendingPath of _outlinerPendingDeletePaths) {
    if (_isOutlinerPathWithin(normalizedPath, pendingPath)) return true;
  }
  return false;
}

function _setOutlinerDeletePending(paths, pending) {
  const normalizedPaths = (paths || []).map(_normalizeOutlinerPathForCompare).filter(Boolean);
  normalizedPaths.forEach(path => {
    if (pending) _outlinerPendingDeletePaths.add(path);
    else _outlinerPendingDeletePaths.delete(path);
  });
  return normalizedPaths;
}

function _prepareOutlinerDeleteTargets(items) {
  const seen = new Set();
  const unique = (Array.isArray(items) ? items : [])
    .filter(item => item && item.path)
    .map(item => ({
      name: item.name || item.label || String(item.path).split('/').pop() || '',
      path: item.path,
      type: item.type || 'page',
      ...((item.assetId || item.asset_id) ? { assetId: String(item.assetId || item.asset_id) } : {}),
      _comparePath: _normalizeOutlinerPathForCompare(item.path),
    }))
    .filter(item => {
      if (!item._comparePath || seen.has(item._comparePath)) return false;
      seen.add(item._comparePath);
      return true;
    })
    .sort((a, b) => a._comparePath.split('/').length - b._comparePath.split('/').length);
  const roots = [];
  unique.forEach(item => {
    if (roots.some(root => _isOutlinerPathWithin(item._comparePath, root._comparePath))) return;
    roots.push(item);
  });
  return roots.map(({ _comparePath, ...item }) => item);
}

async function _deleteOutlinerTargetsSequentially(targets, options = {}) {
  const batchTargets = (Array.isArray(targets) ? targets : []).filter(item => item && item.path);
  const confirmationPayload = typeof MeldexDeleteImpactWarning !== 'undefined'
    ? MeldexDeleteImpactWarning.confirmationPayload(options.confirmation)
    : {};
  if (batchTargets.length) {
    try {
      const payload = await apiPost('/outliner/delete-batch', {
        items: batchTargets.map(item => ({
          path: item.path,
          kind: item.kind === 'folder' || item.type === 'folder' ? 'folder' : 'file',
          ...(item.assetId ? { assetId: item.assetId } : {}),
          ...((item.entry_id || item.entryId) ? { expected_entry_id: item.entry_id || item.entryId,
            expected_entry_name: item.name || undefined } : {}),
        })),
        ...confirmationPayload,
      }, { silentError: options.silentError === true });
      const batchResults = Array.isArray(payload?.results) ? payload.results : [];
      if (batchResults.length === batchTargets.length) {
        return batchResults.map((entry, index) => {
          const item = batchTargets[index];
          if (entry?.ok) {
            const value = entry.value || { ok: true };
            const trashRef = _outlinerTrashRefFromResponse(value);
            if (trashRef && typeof options.onSuccess === 'function') {
              try { options.onSuccess(item, value); } catch {}
            }
            return { status: 'fulfilled', value };
          }
          const reason = entry?.detail || entry?.error || '削除に失敗しました';
          if (typeof options.onFailure === 'function') {
            try { options.onFailure(item, reason); } catch {}
          }
          return { status: 'rejected', reason };
        });
      }
      throw new Error('削除結果を確認できませんでした。フォルダツリーを更新して状態を確認してください。');
    } catch (reason) {
      // Only an absent legacy endpoint permits a single-item fallback. A token
      // may already be consumed after a conflict, timeout or uncertain response.
      if (![404, 405].includes(Number(reason?.status))) {
        return batchTargets.map(item => {
          try { options.onFailure?.(item, reason); } catch {}
          return { status: 'rejected', reason };
        });
      }
    }
  }
  const results = [];
  for (const item of targets) {
    try {
      const value = await apiPost('/outliner/delete', {
        path: item.path,
        kind: item.kind === 'folder' || item.type === 'folder' ? 'folder' : 'file',
        ...(item.assetId ? { assetId: item.assetId } : {}),
        ...((item.entry_id || item.entryId) ? { expected_entry_id: item.entry_id || item.entryId,
          expected_entry_name: item.name || undefined } : {}),
        ...confirmationPayload,
      }, { silentError: options.silentError === true });
      results.push({ status: 'fulfilled', value });
      const trashRef = _outlinerTrashRefFromResponse(value);
      if (trashRef && typeof options.onSuccess === 'function') {
        try { options.onSuccess(item, value); } catch {}
      }
    } catch (reason) {
      results.push({ status: 'rejected', reason });
      if (typeof options.onFailure === 'function') {
        try { options.onFailure(item, reason); } catch {}
      }
    }
  }
  return results;
}

function _removeOutlinerNodesForPaths(paths) {
  const deletedPaths = (paths || []).map(_normalizeOutlinerPathForCompare).filter(Boolean);
  if (!deletedPaths.length) return;
  // 同じ項目はホーム、ワークスペース、固定ソース、仮想化ツリーなど複数面に
  // 現れ得る。コンテナIDを限定すると削除中の複製だけが残るため、安定pathを
  // 持つ全ツリーノードを同時に隠す。
  if (typeof GBOutlinerVirtualRender !== 'undefined') {
    GBOutlinerVirtualRender.removeMatchingPaths?.(path => {
      const normalizedPath = _normalizeOutlinerPathForCompare(path);
      return deletedPaths.some(dp => _isOutlinerPathWithin(normalizedPath, dp)
        || normalizedPath.endsWith('/' + dp) || normalizedPath.includes('/' + dp + '/'));
    });
  }
  const allTreeNodes = document.querySelectorAll('.tree-node');
  allTreeNodes.forEach(nodeEl => {
    const path = nodeEl?._nodeData?.path || nodeEl?.dataset?.path || nodeEl?._virtualPath || '';
    if (!path) return;
    const normalizedPath = _normalizeOutlinerPathForCompare(path);
    if (deletedPaths.some(dp => (
      _isOutlinerPathWithin(normalizedPath, dp)
      || normalizedPath.endsWith('/' + dp)
      || normalizedPath.includes('/' + dp + '/')
    ))) {
      if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(nodeEl);
      nodeEl.remove();
    }
  });
}

function _removeFolderItemsForPaths(paths) {
  const canonical = value => {
    const path = _normalizeOutlinerPathForCompare(value);
    const absolute = input => /^(?:[a-z]:\/|\/)/i.test(input);
    const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
    const resolved = path && !absolute(path) && base && absolute(base) ? base + '/' + path : path;
    return /^[a-z]:\//i.test(resolved) ? resolved.toLowerCase() : resolved;
  };
  const deletedPaths = (paths || []).map(canonical).filter(Boolean);
  if (!deletedPaths.length) return;
  const matches = path => deletedPaths.some(dp => _isOutlinerPathWithin(canonical(path), dp));

  // フォルダの表示は面（メイン／サブパネル）ごとに状態を持つ。削除した項目は、表示しているすべての面から外す。
  const applyToSurface = () => {
  const independentSurface = typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface();
  const surfaceCards = typeof _folderGridEl === 'function'
    ? (_folderGridEl()?.querySelectorAll('.fv-item') || [])
    : document.querySelectorAll('#folder-grid .fv-item');
  let removedCards = 0;
  surfaceCards.forEach(itemEl => {
    const path = itemEl?.dataset?.path || '';
    if (path && matches(path)) { itemEl.remove(); removedCards += 1; }
  });
  if (independentSurface && !removedCards
      && !(typeof _folderItems !== 'undefined' && Array.isArray(_folderItems) && _folderItems.some(item => matches(item?.path)))
      && !globalThis.MeldexFolderLarge?.active?.()) return;

  if (typeof _folderItems !== 'undefined' && Array.isArray(_folderItems)) {
    _folderItems = _folderItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderVisibleItems !== 'undefined' && Array.isArray(_folderVisibleItems)) {
    _folderVisibleItems = _folderVisibleItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderSelectedItems !== 'undefined' && Array.isArray(_folderSelectedItems)) {
    _folderSelectedItems = _folderSelectedItems.filter(item => !matches(item?.path));
  }
  if (typeof _folderSelected !== 'undefined' && _folderSelected && matches(_folderSelected.path)) {
    _folderSelected = _folderSelectedItems?.[_folderSelectedItems.length - 1] || null;
  }

  const countEl = independentSurface ? null : document.getElementById('folder-item-count');
  if (countEl && typeof _folderVisibleItems !== 'undefined' && typeof _folderItems !== 'undefined') {
    countEl.textContent = _folderVisibleItems.length + (_folderItems.length !== _folderVisibleItems.length ? ' / ' + _folderItems.length : '') + ' 項目';
  }
  if (typeof _syncFolderCheckboxes === 'function') _syncFolderCheckboxes();
  if (typeof _updateFolderBulkBar === 'function') _updateFolderBulkBar();
  // 大きなフォルダの表示は位置で並べているので、外したカードの分は一覧を取り直して詰める
  if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.refresh(); return; }
  if (typeof _scheduleWaterfallLayout === 'function') _scheduleWaterfallLayout();
  };
  if (typeof _folderForEachSurface === 'function') _folderForEachSurface(applyToSurface);
  else applyToSurface();
}

function _markOutlinerDeletePending(paths, options = {}) {
  const pendingPaths = _setOutlinerDeletePending(paths, true);
  if (!pendingPaths.length) return pendingPaths;
  _removeOutlinerNodesForPaths(pendingPaths);
  _removeFolderItemsForPaths(pendingPaths);
  if (!options.preserveReferences && typeof purgeAppPathReferences === 'function') {
    purgeAppPathReferences(pendingPaths);
  }
  return pendingPaths;
}

function _clearOutlinerDeletePending(paths) {
  return _setOutlinerDeletePending(paths, false);
}

function _outlinerTrashRefFromResponse(response) {
  if (!response?.trash_name) return null;
  return { trash_name: response.trash_name, trash_root: response.trash_root || '' };
}

function _outlinerTrashRefsToNames(refs) {
  return (refs || []).map(ref => ref?.trash_name).filter(Boolean);
}

// ---- ゴミ箱からの復元 ----
// 戻し先に同じ名前の項目がある時、本体は黙って上書きも別名にもせず「競合」を返す（409 RESTORE_CONFLICT）。
// ここで利用者に「置き換え／スキップ／両方残す」を選んでもらい、選んだ扱いを付けて送り直す。
// 多数の復元（多数の削除の取り消し）は、この件数ずつに分けて /outliner/restore-batch へ送る。
const OUTLINER_RESTORE_BATCH_CHUNK = 100;
const OUTLINER_RESTORE_BATCH_MIN = 8;
let _outlinerRestoreBatchUnsupported = false;

function _outlinerRestoreConflictDetail(source) {
  const detail = source?.payload?.detail?.code ? source.payload.detail : source?.detail;
  if (detail && typeof detail === 'object' && detail.code === 'RESTORE_CONFLICT') return detail;
  // Cloud（Dropbox）の経路は、エラーそのものに種別を持たせて返す
  const code = source?.code || source?.meldexCode || source?.error?.code || source?.error?.meldexCode;
  if (code === 'RESTORE_CONFLICT') {
    return { code, message: String(source?.message || source?.error?.message || ''), choices: ['skip', 'keep_both'] };
  }
  return null;
}

// 同じ名前の項目がある時の選択（共通のダイアログ部品）。{ policy: 'replace'|'skip'|'keep_both', applyAll } を返す。
// 閉じた・中止した時は null（呼び出し側は、残りを戻さずゴミ箱に残す）。
function askRestoreConflict(detail, remaining = 0) {
  if (typeof window.GBUI?.createModal !== 'function') return Promise.resolve(null);
  const choices = Array.isArray(detail?.choices) && detail.choices.length ? detail.choices : ['skip', 'keep_both'];
  return new Promise(resolve => {
    const opener = document.activeElement;
    const message = document.createElement('div');
    message.className = 'gb-restore-conflict-message';
    const conflictName = detail?.name || detail?.original_path || '';
    // シートのトピック（行）は、名前とIDのどちらかが重なると戻せない。扱いの説明もトピック用にする。
    const isRow = detail?.row === true;
    const unavailable = detail?.unavailable && typeof detail.unavailable === 'object' ? detail.unavailable : {};
    message.textContent = conflictName
      ? (isRow ? `復元先のシートに「${conflictName}」が既にあります。どうしますか？` : `復元先に「${conflictName}」が既にあります。どうしますか？`)
      : `${detail?.message || '復元先に同じ名前の項目があります'}。どうしますか？`;
    const where = document.createElement('div');
    where.className = 'gb-section-desc';
    where.textContent = String(detail?.original_path || '');
    const body = [message, where];
    let applyAll = null;
    if (remaining > 0) {
      const label = document.createElement('label');
      label.className = 'gb-restore-conflict-apply-all';
      applyAll = document.createElement('input');
      applyAll.type = 'checkbox';
      applyAll.dataset.e2eId = 'restore-conflict-apply-all';
      label.append(applyAll, document.createTextNode(` 残りの同じ名前の項目（${remaining} 件）にも同じ操作をする`));
      body.push(label);
    }
    let answer = null;
    let modalApi = null;
    const button = (policy, text, help, primary) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'gb-btn gb-btn-sm' + (primary ? ' gb-btn-primary' : '');
      element.textContent = text;
      element.dataset.e2eId = 'restore-conflict-' + policy;
      // 補足は共通のツールチップで出す（本文に長い説明を置かない）
      element.setAttribute('data-gb-tooltip', help);
      element.setAttribute('aria-label', `${text}（${help}）`);
      element.addEventListener('click', () => {
        answer = policy === 'cancel' ? null : { policy, applyAll: !!applyAll?.checked };
        modalApi.close(policy);
      });
      return element;
    };
    // 安全に選べない扱いは、押せないボタンとして残し、理由を共通のツールチップで示す
    const unavailableButton = (policy, text, reason) => {
      const wrap = document.createElement('span');
      wrap.className = 'gb-restore-conflict-unavailable';
      wrap.tabIndex = 0;
      wrap.dataset.e2eId = 'restore-conflict-' + policy + '-unavailable';
      wrap.setAttribute('role', 'note');
      wrap.setAttribute('data-gb-tooltip', reason);
      wrap.setAttribute('aria-label', `${text}は選べません（${reason}）`);
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'gb-btn gb-btn-sm';
      element.textContent = text;
      element.disabled = true;
      element.dataset.e2eId = 'restore-conflict-' + policy;
      wrap.append(element);
      return wrap;
    };
    const footer = [button('cancel', '中止', '残りは戻さず、ゴミ箱に残します')];
    footer.push(button('skip', 'スキップ', 'この項目は戻さず、ゴミ箱に残します'));
    if (choices.includes('replace')) {
      footer.push(button('replace', '置き換え', isRow ? '今あるトピックをゴミ箱へ移してから戻します' : '今ある方をゴミ箱へ移してから戻します'));
    } else if (unavailable.replace) footer.push(unavailableButton('replace', '置き換え', String(unavailable.replace)));
    if (choices.includes('keep_both')) {
      footer.push(button('keep_both', '両方残す', isRow ? '「名前_2」のような別の名前のトピックとして戻します' : '「名前 (2)」のような別の名前で戻します', true));
    } else if (unavailable.keep_both) footer.push(unavailableButton('keep_both', '両方残す', String(unavailable.keep_both)));
    modalApi = window.GBUI.createModal({
      id: 'gb-restore-conflict',
      title: '同じ名前の項目があります',
      body,
      footer,
      variant: 'standard',
      extraClass: 'gb-confirm',
      geometryKey: 'restore-conflict',
      initialFocus: () => [...footer].reverse().find(element => element.tagName === 'BUTTON') || footer[0],
      returnFocus: () => opener,
      closeLabel: '復元を中止',
      closeOnEsc: true,
      closeOnOverlay: false,
      onClose: () => resolve(answer),
    });
    modalApi.modal?.setAttribute?.('role', 'alertdialog');
    modalApi.open();
  });
}

// ゴミ箱の項目（{trash_name, trash_root}）を元の場所へ戻す。結果は refs と同じ並びで、
// { ok:true, value } / { ok:true, skipped:true }（戻さなかった。ゴミ箱に残る）/ { ok:false, error, status, detail }。
// options:
//   allowMissingOriginal  元の場所の記録が無い古い項目も戻す（ゴミ箱の画面からの復元）
//   singleRequest(ref, policy)  1件ずつ送る時の要求 { path, body }（ゴミ箱の画面は従来の /trash/restore を使う）
//   onProgress(done, total)     まとめて送った塊が済むたび
async function restoreTrashRefsWithConflicts(refs, options = {}) {
  const list = Array.isArray(refs) ? refs : [];
  const outcomes = new Array(list.length).fill(null);
  const attempts = new Array(list.length).fill(0);
  const ask = typeof options.ask === 'function' ? options.ask : askRestoreConflict;
  const itemFor = (index, policy) => ({
    trash_name: list[index].trash_name,
    ...(list[index].trash_root ? { trash_root: list[index].trash_root } : {}),
    ...(policy ? { conflict_policy: policy } : {}),
    ...(options.allowMissingOriginal ? { allow_missing_original: true } : {}),
  });
  const singleRequestFor = (index, policy) => {
    const custom = typeof options.singleRequest === 'function' ? options.singleRequest(list[index], policy) : null;
    return custom?.path ? custom : { path: '/outliner/restore', body: itemFor(index, policy) };
  };
  const failed = (error, status, detail) => ({
    ok: false, status: status || error?.status || 0, detail: detail ?? error?.payload?.detail ?? null,
    error: error || new Error(String(detail?.message || detail || '復元できませんでした')),
  });
  const sendSingles = async (indexes, policyFor) => {
    for (const index of indexes) {
      try {
        const request = singleRequestFor(index, policyFor(index));
        const value = await apiPost(request.path, request.body, { silentError: true });
        outcomes[index] = { ok: true, value, skipped: !!value?.skipped };
      } catch (error) {
        outcomes[index] = failed(error);
      }
    }
  };
  const send = async (indexes, policyFor) => {
    indexes.forEach(index => { attempts[index] += 1; });
    const useBatch = () => !_outlinerRestoreBatchUnsupported
      && indexes.length >= (options.batchMinimum || OUTLINER_RESTORE_BATCH_MIN);
    if (!useBatch()) { await sendSingles(indexes, policyFor); return; }
    for (let start = 0; start < indexes.length; start += OUTLINER_RESTORE_BATCH_CHUNK) {
      const chunk = indexes.slice(start, start + OUTLINER_RESTORE_BATCH_CHUNK);
      if (_outlinerRestoreBatchUnsupported) { await sendSingles(chunk, policyFor); continue; }
      try {
        const payload = await apiPost('/outliner/restore-batch', {
          items: chunk.map(index => itemFor(index, policyFor(index))),
        }, { silentError: true, timeoutMs: 600000 });
        const results = Array.isArray(payload?.results) ? payload.results : [];
        chunk.forEach((index, offset) => {
          const row = results[offset];
          if (row?.ok) outcomes[index] = { ok: true, value: row.value || {}, skipped: !!row.skipped };
          else outcomes[index] = failed(null, row?.status, row?.detail ?? '復元の結果を確認できませんでした');
        });
        if (typeof options.onProgress === 'function') options.onProgress(Math.min(start + chunk.length, indexes.length), indexes.length);
      } catch (error) {
        if (error?.status === 404 || error?.status === 405) {
          // 古い本体: まとめての復元が無い。1件ずつ送る。
          _outlinerRestoreBatchUnsupported = true;
          await sendSingles(chunk, policyFor);
        } else {
          chunk.forEach(index => { outcomes[index] = failed(error); });
        }
      }
    }
  };

  await send(list.map((_, index) => index).filter(index => list[index]?.trash_name), () => '');
  let applyAllPolicy = '';
  for (;;) {
    const conflicts = outcomes
      .map((outcome, index) => (outcome && !outcome.ok && _outlinerRestoreConflictDetail(outcome) && attempts[index] < 4 ? index : -1))
      .filter(index => index >= 0);
    if (!conflicts.length) break;
    const decided = new Map();
    for (let position = 0; position < conflicts.length; position += 1) {
      const index = conflicts[position];
      const detail = _outlinerRestoreConflictDetail(outcomes[index]);
      const choices = Array.isArray(detail.choices) ? detail.choices : [];
      let policy = applyAllPolicy && choices.includes(applyAllPolicy) ? applyAllPolicy : '';
      if (!policy) {
        const answer = await ask(detail, conflicts.length - position - 1);
        if (!answer) {
          // 中止: 残りは戻さない（ゴミ箱に残る）
          conflicts.slice(position).forEach(rest => { outcomes[rest] = { ok: true, skipped: true, conflict: true }; });
          break;
        }
        policy = answer.policy;
        if (answer.applyAll) applyAllPolicy = policy;
      }
      if (policy === 'skip') outcomes[index] = { ok: true, skipped: true, conflict: true };
      else decided.set(index, policy);
    }
    if (!decided.size) break;
    await send([...decided.keys()], index => decided.get(index));
  }
  return outcomes;
}

if (typeof window !== 'undefined') {
  window.MeldexRestoreConflict = {
    ask: askRestoreConflict,
    detail: _outlinerRestoreConflictDetail,
    restoreTrashRefs: restoreTrashRefsWithConflicts,
  };
}

// 復元する行はまだ無いので、戻る先のフォルダの行を「処理中」にして受け付け済みと分かるようにする
// （保存の往復が終わるまで何も変わらず、0.1秒以内の初動表示が無かった: 2026-12-22 M-014 被リンク）。
// 戻る先の行は操作できるままにし、再描画された別の行には触れず、元の状態を戻す。
function _showOutlinerRestorePending(records) {
  const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
  const parents = new Set();
  for (const record of records) {
    const path = _normalizeOutlinerPathForCompare(record?.item?.path || record?.currentPath || '');
    if (path) parents.add(_normalizeOutlinerPathForCompare(_outlinerParentPath(path)) || base);
  }
  return _showOutlinerPathsPending(parents);
}

// 指定した場所のツリーの行を「処理中」にし、元へ戻す関数を返す（通信の前に呼び、終わったら戻す）。
function _showOutlinerPathsPending(paths) {
  const marked = [];
  const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
  for (const raw of new Set(paths)) {
    const path = _normalizeOutlinerPathForCompare(raw || '');
    if (!path || typeof _pruneTreeNodeCache !== 'function') continue;
    const keys = [path];
    if (base && path !== base && !/^(?:[a-z]:\/|\/)/i.test(path)) keys.push(base + '/' + path);
    for (const key of keys) {
      for (const node of _pruneTreeNodeCache(key)) {
        const row = node.querySelector(':scope > .tree-node-row');
        if (!row || node.getAttribute('aria-busy') === 'true') continue;
        marked.push({ node, row, busy: node.getAttribute('aria-busy'), opacity: row.style.opacity });
        node.setAttribute('aria-busy', 'true');
        row.style.opacity = '0.62';
      }
    }
  }
  return () => {
    for (const { node, row, busy, opacity } of marked) {
      row.style.opacity = opacity;
      if (busy == null) node.removeAttribute('aria-busy');
      else node.setAttribute('aria-busy', busy);
    }
  };
}

async function _restoreOutlinerDeleteRecords(records) {
  const restored = [];
  const reflectedByParent = new Map();
  const failures = [];
  const skipped = [];
  const pending = (records || []).filter(record => record?.deleted && record.trashRef?.trash_name);
  const clearRestorePending = _showOutlinerRestorePending(pending);
  let outcomes;
  try {
    outcomes = await restoreTrashRefsWithConflicts(pending.map(record => record.trashRef));
  } finally {
    clearRestorePending();
  }
  pending.forEach((record, index) => {
    const outcome = outcomes[index];
    if (outcome?.ok && outcome.skipped) {
      skipped.push(record);   // 利用者が戻さないと選んだ（ゴミ箱に残る）
    } else if (outcome?.ok) {
      const result = outcome.value;
      record.currentPath = result?.restored_to || result?.restored_path || record.item.path;
      record.deleted = false;
      restored.push(result);
      // The API has confirmed this exact restored path. Keep its original
      // identity; renamed conflict results still use the normal disk refresh.
      const basename = path => String(path || '').replace(/\\/g, '/').split('/').pop();
      if (typeof _folderApplySavedDropResults === 'function' && basename(record.currentPath) === basename(record.item.path)) {
        const parent = _outlinerParentPath(record.currentPath);
        if (!reflectedByParent.has(parent)) reflectedByParent.set(parent, []);
        reflectedByParent.get(parent).push({ item: { ...record.item, path: record.currentPath,
          ...(result?.file_id ? { file_id: result.file_id } : {}) } });
      }
    } else {
      const error = outcome?.error || new Error('復元できませんでした');
      failures.push({ record, error });
    }
  });
  for (const [parent, rows] of reflectedByParent) {
    try {
      if (typeof _folderApplySavedDropResults === 'function') _folderApplySavedDropResults(parent, rows, []);
    } catch (error) { console.warn('[restore] 保存済みの表示反映に失敗', error); }
  }
  return { restored, failures, skipped };
}

async function _runOutlinerDeleteHistoryRefresh(refresh, phase, result, refreshSuccessfulRedo = false) {
  // Successful Redo already updated the tree model and DOM through pending deletion.
  if (phase === 'redo' && !result?.failedCount && !result?.skippedCount && !refreshSuccessfulRedo) return;
  if (typeof refresh === 'function') {
    await refresh(phase, result);
    return;
  }
  const jobs = [];
  if (typeof loadOutliner === 'function') jobs.push(Promise.resolve(loadOutliner()).catch(() => {}));
  if (typeof renderHomeFolderTree === 'function') jobs.push(Promise.resolve(renderHomeFolderTree()).catch(() => {}));
  if (typeof renderWorkspaceSidebar === 'function') jobs.push(Promise.resolve(renderWorkspaceSidebar()).catch(() => {}));
  if (typeof _folderPath !== 'undefined' && _folderPath && typeof openFolder === 'function') {
    jobs.push(Promise.resolve(openFolder(_folderPath.split('/').pop() || _folderPath, _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
      skipShowView: true,
      skipSaveLastView: true,
      skipNavPush: true,
      skipHighlight: true,
      skipGlobalUi: true,
    })).catch(() => {}));
  }
  await Promise.allSettled(jobs);
}

// ファイル・フォルダ・シートを作る操作（新規作成・別名で保存・複製）を取り消せるようにする（2026-11-21 ユーザー決定）。
// 取り消しは作ったものをゴミ箱へ移し、やり直しはゴミ箱から戻す（通常の削除と同じ参照の確認を通す）。
function pushCreatedOutlinerItemHistory(item, label, options = {}) {
  if (typeof historyPush !== 'function' || !item?.path) return null;
  const current = { ...item };
  let trashRef = null;
  // 種類の決め方は通常の削除（_deleteOutlinerTargetsSequentially）と同じ（シートは file として扱う）
  const kind = current.kind === 'folder' || current.type === 'folder' ? 'folder' : 'file';
  const refresh = async (phase) => {
    _outlinerInMemorySyncedFolders.clear();
    if (typeof options.refresh === 'function') { await options.refresh(phase, current); return; }
    await _runOutlinerDeleteHistoryRefresh(null, 'undo', {});
  };
  const entry = historyPush(label,
    async () => {
      if (typeof options.beforeUndo === 'function') await options.beforeUndo(current);
      const warning = typeof MeldexDeleteImpactWarning !== 'undefined' ? MeldexDeleteImpactWarning : null;
      const confirmation = warning?.authorizeReversibleDelete
        ? await warning.authorizeReversibleDelete([{ path: current.path, kind }])
        : { confirmed: true, operation: 'trash' };
      if (!confirmation) throw new Error('参照の確認ができなかったため取り消しを中止しました');
      const [result] = await _deleteOutlinerTargetsSequentially([{ ...current, kind }], { confirmation });
      if (result?.status !== 'fulfilled') throw new Error(String(result?.reason?.message || result?.reason || '作ったものをゴミ箱へ移せませんでした'));
      trashRef = _outlinerTrashRefFromResponse(result.value);
      if (!trashRef) throw new Error('作ったものをゴミ箱へ移せませんでした');
      if (typeof options.onUndo === 'function') { try { await options.onUndo(current); } catch {} }
      await refresh('undo');
    },
    async () => {
      if (!trashRef) throw new Error('ゴミ箱の項目が見つかりません');
      if (typeof options.beforeRedo === 'function') await options.beforeRedo(current);
      const restored = await apiPost('/outliner/restore', {
        trash_name: trashRef.trash_name,
        ...(trashRef.trash_root ? { trash_root: trashRef.trash_root } : {}),
      });
      current.path = restored?.restored_to || restored?.restored_path || current.path;
      if (typeof historyMarkFileEffects === 'function') historyMarkFileEffects(entry, { undoDeletes: [current.path] });
      trashRef = null;
      if (typeof options.onRedo === 'function') { try { await options.onRedo(current); } catch {} }
      await refresh('redo');
    },
    options.scope ?? (typeof _historyActiveScope !== 'undefined' ? _historyActiveScope : ''));
  // 取り消すと作ったファイルを消す。別の画面からの Ctrl+Z で消さないための印（共通履歴の守りが使う）。
  if (typeof historyMarkFileEffects === 'function') historyMarkFileEffects(entry, { undoDeletes: [current.path] });
  return entry;
}

// 多数の項目の削除は、この件数ずつに分けて送る（参照の確認 → /outliner/delete-batch を塊ごとに行う）。
// 1回の要求に数千件を載せると、応答までの間に進み具合が分からず、時間切れになると全体の結果が分からなくなる。
const OUTLINER_DELETE_BATCH_CHUNK = 100;

function _outlinerDeleteNeedsChunks(targets, options) {
  return !options?.confirmation && targets.length > OUTLINER_DELETE_BATCH_CHUNK
    && typeof MeldexDeleteImpactWarning !== 'undefined' && !window.MeldexRuntimeAdapter?.isDropboxMode?.();
}

async function _deleteOutlinerTargetsInChunks(targets, options = {}) {
  const progress = window.MeldexImportProgress;
  const token = progress?.beginOperation?.('ファイルを削除中', targets.length, { delayMs: 0, kind: 'file-delete' });
  const results = [];
  let stopped = null;
  try {
    for (let start = 0; start < targets.length; start += OUTLINER_DELETE_BATCH_CHUNK) {
      const chunk = targets.slice(start, start + OUTLINER_DELETE_BATCH_CHUNK);
      if (stopped) {
        chunk.forEach(item => { try { options.onFailure?.(item, stopped); } catch {} results.push({ status: 'rejected', reason: stopped }); });
        continue;
      }
      // 参照の確認は塊ごとに取る（確認の控えは、その塊の項目にだけ有効）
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

// 参照確認ではまだ削除しない。再描画された別の行には触れず、元の状態を戻す。
function _showOutlinerDeleteCheck(targets) {
  const marked = [];
  const base = _normalizeOutlinerPathForCompare(typeof state !== 'undefined' ? state.vaultPath : '');
  for (const target of targets) {
    const path = _normalizeOutlinerPathForCompare(target.path);
    if (!path || typeof _pruneTreeNodeCache !== 'function') continue;
    const keys = [path];
    if (base && !/^(?:[a-z]:\/|\/)/i.test(path)) keys.push(base + '/' + path);
    for (const key of keys) {
      for (const node of _pruneTreeNodeCache(key)) {
        if (node.inert || node.getAttribute('aria-busy') === 'true') continue;
        marked.push({ node, busy: node.getAttribute('aria-busy'), opacity: node.style.opacity });
        node.setAttribute('aria-busy', 'true');
        node.style.opacity = '0.62';
        node.inert = true;
      }
    }
  }
  return () => {
    for (const { node, busy, opacity } of marked) {
      node.inert = false;
      node.style.opacity = opacity;
      if (busy == null) node.removeAttribute('aria-busy');
      else node.setAttribute('aria-busy', busy);
    }
  };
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
  // 1件も削除できなかった時は、直前の取り消しで残っていた「やり直し」の候補も元へ戻す
  // （失敗した削除がやり直しの履歴だけを消していた: 2026-12-22 M-014 フォーム網羅テスト）。
  const historyReservation = typeof historyReserve === 'function'
    ? historyReserve(options.label || (targets.length + ' 件を削除'), options.scope || '', options.detail || targetPaths.join(', '), { preserveRedoOnCancel: true })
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
        // 確認待ちの間も元の行を残し、受け付け済みと分かるようにする。
        const clearChecking = _showOutlinerDeleteCheck(redoTargets);
        let confirmed;
        try {
          confirmed = typeof MeldexDeleteImpactWarning !== 'undefined'
            ? await MeldexDeleteImpactWarning.authorizeReversibleDelete(redoTargets)
            : { confirmed: true, operation: 'trash' };
        } finally {
          clearChecking();
        }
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
  let resolvedFolderPath = folderPath;
  let parentNode = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(resolvedFolderPath) : null;
  if (!parentNode && typeof _findTreeNodeByPath === 'function' && typeof state !== 'undefined' && state?.vaultPath && folderPath) {
    const candidate = String(state.vaultPath).replace(/[\\/]+$/, '') + '/' + String(folderPath).replace(/^[\\/]+/, '');
    parentNode = _findTreeNodeByPath(candidate);
    if (parentNode) resolvedFolderPath = parentNode._nodeData?.path || candidate;
  }
  if (!parentNode) return true;
  const container = parentNode.querySelector(':scope > .tree-children');
  if (!container || container.dataset.loaded !== 'true') return true;
  if (container.dataset.virtual === 'true') return false;
  // シートの子はSQLiteのエントリ。通常のファイル一覧で照合すると既存トピックを消してしまう。
  const sheet = parentNode._nodeData?.type === 'database';
  if (!sheet && typeof _outlinerConsumeFolderSyncedInMemory === 'function'
      && _outlinerConsumeFolderSyncedInMemory(resolvedFolderPath)) {
    return true;
  }
  const sortCfg = getSortForFolder(resolvedFolderPath);
  let items;
  if (sheet) {
    const pivot = await apiFetch('/pivot?path=' + encodeURIComponent(resolvedFolderPath) + '&tree_only=true', { skipBrowseCache: true });
    if (!pivot?.entities || typeof pivot.entities !== 'object' || Array.isArray(pivot.entities)) return false;
    items = _outlinerSheetTreeItems(parentNode._nodeData, pivot);
  } else {
    items = await _outlinerFetchFolderListingForConfirm(resolvedFolderPath, parentNode, {
      detail: !['manual', 'name'].includes(sortCfg.sort),
    });
  }
  if (!Array.isArray(items) || !container.isConnected) return false;
  const ordered = sortCfg.sort === 'manual' ? _sortItemsByManualOrder(items, resolvedFolderPath)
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

// アプリ自身が作ったファイル・フォルダを、通信なしでフォルダツリーへ足す（Cloud）。
// ボードへ画像をドロップすると共有の置き場（Meldexファイル）へ保存されるが、開いているソースフォルダの一覧は
// 読み込み済みのままなので、新しいフォルダが読み直すまでツリーに出なかった。
// 足すのは「読み込み済みで開いている親」の直下に無い最初の1段だけ（その下は開いた時に読む）。
// 仮想化した大きなフォルダ・複数のソースフォルダが出ている時（どのソースか決められない）は何もしない。
function _outlinerNoteAppCreatedPath(path, type, label) {
  const relative = String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!relative || typeof _findTreeNodeByPath !== 'function' || typeof createTreeNodeFromBrowse !== 'function') return false;
  let rootPath = '';
  let parts = relative.split('/');
  const rooted = /^(__dropbox_root__\/[^/]+)\/(.+)$/.exec(relative);
  if (rooted) {
    rootPath = rooted[1];
    parts = rooted[2].split('/');
  } else {
    const roots = Array.from(document.querySelectorAll('#outliner-tree .tree-node'))
      .map(node => node._nodeData).filter(data => data?._isRoot && /^__dropbox_root__\/[^/]+$/.test(String(data.path || '')));
    if (roots.length !== 1) return false;
    rootPath = String(roots[0].path);
  }
  let parentNode = _findTreeNodeByPath(rootPath);
  let parentPath = rootPath;
  for (let index = 0; parentNode && index < parts.length; index += 1) {
    const itemPath = parentPath + '/' + parts[index];
    const existing = _findTreeNodeByPath(itemPath);
    if (existing) { parentNode = existing; parentPath = itemPath; continue; }
    const container = parentNode.querySelector(':scope > .tree-children');
    if (!container || container.dataset.loaded !== 'true' || container.dataset.virtual === 'true') return false;
    const last = index === parts.length - 1;
    const fileType = type || window.MeldexDocumentPackage?.browseTypeForPath?.(itemPath)
      || (/\.md$/i.test(itemPath) ? 'page' : 'unknown');
    const item = { path: itemPath, name: (last && label) || parts[index], type: last ? fileType : 'folder' };
    if (typeof registerFileTypes === 'function') registerFileTypes([item]);
    const node = createTreeNodeFromBrowse(item);
    const siblings = Array.from(container.children).filter(child => child._nodeData);
    const nodesByItem = new Map(siblings.map(child => [child._nodeData, child]));
    const rows = [...nodesByItem.keys(), item];
    const cfg = getSortForFolder(parentPath);
    const ordered = cfg.sort === 'manual' ? _sortItemsByManualOrder(rows, parentPath)
      : rows.sort((a, b) => compareItemsForFolderSort(a, b, cfg.sort, cfg.order));
    container.insertBefore(node, nodesByItem.get(ordered[ordered.indexOf(item) + 1]) || null);
    return true;
  }
  return false;
}
// Cloud の操作が終わった時の通知（通信はしない。応答が持つ情報だけ）。取り込みと、ツリー以外の画面からの新規作成
// （ボードのリンク付きトピック、シートのリンクなど）を足す。ツリー自身の新規作成は自分で行を入れるので何もしない。
if (typeof window !== 'undefined') {
  const hooks = window.__MeldexPwaRequestCompletedHooks = window.__MeldexPwaRequestCompletedHooks || [];
  hooks.push(({ pathname, result }) => {
    try {
      if (!result?.ok || document.querySelector('#outliner-tree .tree-node-pending-create')) return;
      if (pathname === '/upload-file' && result.path) {
        _outlinerNoteAppCreatedPath(result.path, /\.(?:apng|jpe?g|png|webp|gif|bmp|svg)$/i.test(result.path) ? 'image' : '');
      } else if (pathname === '/outliner/add' && result.node?.path) {
        _outlinerNoteAppCreatedPath(result.node.path, result.node.type, result.node.name || result.node.label);
      }
    } catch (error) { console.warn('[outliner] 作成した項目の反映に失敗しました', error); }
  });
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
      window.MeldexTopicPlacementUI.menuItems(topicSource).forEach(item => {
        addMenuItem(item.label, () => {
          closeTreeContextMenu();
          item.action();
        }, null, item.icon);
      });
      addSep();
    }
  }

  if (isMulti) {
    addMenuItem(`プロパティ（${selectedCount}件）`, () => {
      closeTreeContextMenu();
      return showFolderSelectionProperties(treeSelection.getNodeData(), nodeEl);
    }, null, 'info');
    if (window.isAutoTagRuntimeAvailable?.() === true && contextOperationItems.length) {
      addMenuItem(`自動タグ付け（${selectedCount}件）`, () => {
        closeTreeContextMenu();
        fvBulkAutoTag(contextOperationItems);
      }, null, 'tags');
    }
    addSep();
  }

  // --- 新規作成サブメニュー ---（作成先が押した1項目で決まるため、複数選択時は出さない）
  if (!isMulti && !(addParent && isItemLocked(addParent))) {
    const createPanel = _outlinerCreateSubmenu('フォルダツリー新規作成');
    _outlinerAppendSubmenu(menu, '新規作成', 'plus', createPanel);
    _cloudPhase1CreateItems([['フォルダ','folder','folder'],['ノート','page','page'],['シナリオ','scriptnote','bookOpenText'],['シート','database','db'],['ボード','board','presentation'],['フォーム','form-app','clipboardList'],['マップ','map','map']]).forEach(([label,type,icon]) => {
      _outlinerAppendMenuItem(createPanel, {
        label,
        icon,
        action: async () => { closeTreeContextMenu(); await addItemAt(addParent, type); },
      });
    });
  }
  addSep();

  // --- 開く系は利用頻度が高いため、上部の1つのサブメニューへ集約する ---
  if (!isMulti && nodeData.path && !nodeData._isRoot) {
    _outlinerAppendOpenSubmenu(menu, nodeData, nodeEl, () => window.GBOutlinerActivation?.activateNode(nodeEl));
    addSep();
  }

  if (!isMulti && nodeData.path && !nodeData._isRoot
      && typeof canShowContainedFiles === 'function' && canShowContainedFiles(nodeData)) {
    addMenuItem('ファイル内のファイルを表示', () => {
      closeTreeContextMenu();
      showContainedFiles(nodeData);
    }, null, 'files');
    addSep();
  }

  // --- 編集ロック ---
  if (!isMulti && window.MeldexFileIcons?.canEdit(nodeData) && !isItemLocked(nodeData.path)) {
    addMenuItem('アイコンを変更', () => {
      closeTreeContextMenu();
      window.MeldexFileIcons.openPicker(nodeData, nodeEl.querySelector('.tree-icon') || nodeEl);
    }, null, 'smile');
    addSep();
  }
  if (!isMulti && nodeData.path && !isEntity) {
    const locked = !!_fileLockEntryForPath(nodeData.path);
    const systemLocked = typeof isSystemLockedItem === 'function' && isSystemLockedItem(nodeData.path);
    const canEditLock = typeof isFileLockOwner === 'function' && isFileLockOwner();
    if (systemLocked) {
      const lockedItem = addMenuItem('システム保護', () => {}, null, 'lock');
      lockedItem.style.opacity = '0.65';
      lockedItem.style.cursor = 'default';
      lockedItem.title = 'システム保護中です';
      lockedItem.dataset.gbTooltip = lockedItem.title;
    } else if (!canEditLock) {
      const lockedItem = addMenuItem(locked ? '編集ロック中' : '編集ロック（管理者のみ）', () => {}, null, 'lock');
      lockedItem.style.opacity = '0.65';
      lockedItem.style.cursor = 'default';
      lockedItem.title = '編集ロックの設定は管理者のみ可能です';
      lockedItem.dataset.gbTooltip = lockedItem.title;
    } else {
      const lockPanel = _outlinerCreateSubmenu('編集ロック');
      _outlinerAppendSubmenu(menu, '編集ロック', 'lock', lockPanel);
      [['編集ロックする', true, 'lock'], ['編集ロック解除', false, 'unlock']].forEach(([label, val, icon]) => {
        _outlinerAppendMenuItem(lockPanel, {
          html: radioMark(locked === val) + _outlinerMenuIconHtml(icon, 12) + '<span>' + _outlinerEscHtml(label) + '</span>',
          checked: locked === val,
          action: async () => {
          closeTreeContextMenu();
          const changed = locked !== val ? await toggleItemLock(nodeData.path) : true;
          if (!changed) return;
          const lbl = nodeEl.querySelector('.tree-label');
          if (lbl) lbl.style.fontStyle = isItemLocked(nodeData.path) ? 'italic' : '';
          showStatus(val ? '編集ロックしました' : '編集ロックを解除しました');
          },
        });
      });
    }
  }

  const _locked = nodeData.path ? isItemLocked(nodeData.path) : false;

  // --- メインカレンダーに設定（calendarタイプのみ） ---
  if (!isMulti && nodeData.type === 'calendar' && nodeData.path) {
    const mainCalId = localStorage.getItem('main-calendar-id');
    const mainCalPath = localStorage.getItem('main-calendar-path');
    const nodeFid = _pathToFileId(nodeData.path);
    const isMain = (mainCalId && nodeFid && mainCalId === nodeFid) || mainCalPath === nodeData.path;
    const calPanel = _outlinerCreateSubmenu('メインカレンダー');
    _outlinerAppendSubmenu(menu, 'メインカレンダー', 'calendar', calPanel);
    [['設定する', true], ['解除する', false]].forEach(([label, val]) => {
      _outlinerAppendMenuItem(calPanel, {
        html: radioMark(isMain === val) + '<span>' + _outlinerEscHtml(label) + '</span>',
        checked: isMain === val,
        action: () => {
        closeTreeContextMenu();
        const before = _captureMainCalendarSettingsHistory();
        if (val) {
          localStorage.setItem('main-calendar-path', nodeData.path);
          const mcFid = _pathToFileId(nodeData.path);
          if (mcFid) localStorage.setItem('main-calendar-id', mcFid);
          showStatus(`「${nodeData.name}」をメインカレンダーに設定しました`);
          _pushMainCalendarSettingsHistory('カレンダー: メインカレンダー設定', before, nodeData.path);
        } else {
          localStorage.removeItem('main-calendar-path');
          localStorage.removeItem('main-calendar-id');
          showStatus('メインカレンダー設定を解除しました');
          _pushMainCalendarSettingsHistory('カレンダー: メインカレンダー解除', before, nodeData.path);
        }
        },
      });
    });
  }

  // --- バージョン管理（フォルダのみ） ---
  if (!isMulti && (isFolder || isDB) && nodeData.path) {
    addSep();
    addMenuItem('バージョンを保存', async () => {
      closeTreeContextMenu();
      if (typeof saveFolderVersion !== 'function') {
        showStatus('バージョンを保存できませんでした：この画面ではバージョン管理を使えません', true);
        return;
      }
      await saveFolderVersion(nodeData.path);
    }, null, 'save');
    addMenuItem('バージョン管理', () => {
      closeTreeContextMenu();
      if (typeof openFolderVersionTab === 'function') openFolderVersionTab(nodeData.path);
      else if (typeof openVersionTab === 'function') openVersionTab(nodeData.path, 'folder');
    }, null, 'gitBranch');
  }

  // --- 画像ツール（フォルダのみ） ---
  if (!isMulti && (nodeData.type === 'folder' || nodeData._isRoot) && nodeData.path) {
    addMenuItem('重複ファイルを検出', () => {
      closeTreeContextMenu();
      showDuplicateScanModal(nodeData.path);
    }, null, 'search');
    addMenuItem('画像インデックスを作成', () => {
      closeTreeContextMenu();
      clipIndexFolder(nodeData.path);
    }, null, 'image');
  }

  // --- 自動タグ付け（フォルダは深い階層まで再帰処理） ---
  if (!isMulti && nodeData.path && !isEntity && window.isAutoTagRuntimeAvailable?.() === true) {
    const recursiveAutoTag = isFolder || !!nodeData._isRoot;
    addMenuItem(
      recursiveAutoTag ? 'フォルダ内すべてを自動タグ付け' : '自動タグ付け',
      () => {
        closeTreeContextMenu();
        if (typeof autoTagFolderTarget === 'function') {
          autoTagFolderTarget(nodeData, { recursive: recursiveAutoTag });
        } else {
          showStatus('自動タグ付けを初期化できませんでした', true);
        }
      },
      null,
      'tags'
    );
  }

  // --- ファイルのチャット（ファイル/DB/エントリのみ） ---
  if (!isMulti && nodeData.path && nodeData.type !== 'folder' && !nodeData._isRoot) {
    addMenuItem('チャットを開く', () => {
      closeTreeContextMenu();
      openFileChat(nodeData.path);
    }, null, 'messageSquare');
  }

  // --- 比較（ファイル全般） ---
  if (!isMulti && nodeData.path && nodeData.type !== 'folder' && !nodeData._isRoot && typeof showCompareModal === 'function') {
    addMenuItem('比較...', () => {
      closeTreeContextMenu();
      showCompareModal(nodeData.path);
    }, null, 'columns');
  }

  // --- この階層を閉じる（大量項目向けUI補助導線。§2.3） ---
  // メニュー構築中に例外が起きても、以降の項目や末尾の_outlinerPlaceContextMenu(menu)を
  // 必ず実行させる（例外1つでメニュー全体が出なくなる事態を避ける）。
  try {
    if (!isMulti && (isFolder || isDB)) {
      const toggleEl = nodeEl.querySelector(':scope > .tree-node-row .tree-toggle');
      if (toggleEl && toggleEl.dataset.expanded === 'true') {
        addMenuItem('この階層を閉じる', () => {
          closeTreeContextMenu();
          window.GBOutlinerVirtualPin?.closeBranch(nodeEl);
        }, null, 'chevronsUp');
      }
    }
  } catch (err) {
    console.error('[showTreeContextMenu] この階層を閉じるメニューの構築に失敗', err);
  }

  // --- 移動・リンクファイル・独立コピー（M-024 段階1。フォルダパネルと同じ項目・同じ処理） ---
  const linkActions = window.MeldexFolderLinkActions;
  if (linkActions?.moveItemsToPickedFolder && !isEntity && !nodeData._isRoot) {
    const selected = (isMulti ? treeSelection.getNodeData() : [nodeData])
      .filter(target => target?.path && !target._isRoot && target.type !== 'entity' && !target.contained_reference);
    if (selected.length) {
      addSep();
      const lockedTarget = target => typeof isItemLocked === 'function' && isItemLocked(target.path);
      const movable = selected.filter(target => !target.linked && !lockedTarget(target));
      if (movable.length === selected.length) addMenuItem('移動…', () => { closeTreeContextMenu(); return linkActions.moveItemsToPickedFolder(movable, { revealTreeDestination: true }); }, null, 'folderInput');
      const files = selected.filter(target => target.type !== 'folder');
      if (files.length) addMenuItem('リンクファイルを作成…', () => { closeTreeContextMenu(); return linkActions.createLinkFilesInPickedFolder(files, { revealTreeDestination: true }); }, null, 'link');
      addMenuItem('独立コピーを作成…', () => { closeTreeContextMenu(); return linkActions.createIndependentCopiesInPickedFolder(selected, { revealTreeDestination: true }); }, null, 'copyPlus');
      const linkedItems = selected.filter(target => target.linked);
      if (linkedItems.length && linkedItems.length === selected.length) {
        if (!isMulti) addMenuItem('元ファイルを表示', () => { closeTreeContextMenu(); return linkActions.revealLinkOriginal(nodeData); }, null, 'fileSearch');
        const linkFolder = linkedItems[0].link_folder_path || nodeEl.parentElement?.closest?.('.tree-node')?._nodeData?.path || '';
        addMenuItem('このリンクファイルを外す', () => { closeTreeContextMenu(); return linkActions.removeLinkFiles(linkedItems, linkFolder); }, null, 'unlink');
      }
    }
    const copiedClip = typeof folderToolbarClipboardSnapshot === 'function' ? folderToolbarClipboardSnapshot() : null;
    const pasteTarget = isFolder ? nodeData.path : (nodeEl.parentElement?.closest?.('.tree-node')?._nodeData?.path || '');
    if (!isMulti && pasteTarget && copiedClip?.mode === 'copy' && copiedClip.items?.some(entry => entry?.type !== 'folder')
        && !(typeof isItemLocked === 'function' && isItemLocked(pasteTarget))) {
      addMenuItem('リンクファイルとして貼り付け', () => { closeTreeContextMenu(); return linkActions.pasteClipboardAsLinkFiles(copiedClip, pasteTarget, { revealTreeDestination: true }); }, null, 'clipboardPaste');
    }
  }

  // --- URLをコピー ---
  if (!isMulti && nodeData.path) {
    addMenuItem('URLをコピー', () => {
      closeTreeContextMenu();
      return _outlinerCopyLink(nodeData);
    }, null, 'link');
  }

  // --- リネーム（F2と同じ共通ヘルパー。単一選択時のみ、エントリ以外、ロック中は無効） ---
  if (!isMulti && !isEntity && !_locked && !nodeData._isRoot) {
    addMenuItem('リネーム', () => {
      closeTreeContextMenu();
      window.GBOutlinerActivation?.startRenameForNode(nodeEl, labelEl, nodeData);
    }, null, 'pencil');
  } else if (isMulti) {
    const targets = treeSelection.getNodeData();
    const batchRename = window.MeldexCloudBatchRename;
    if (batchRename?.canRenameSelection?.(targets, item => isItemLocked(item.path))) {
      addMenuItem('リネーム…', () => {
        closeTreeContextMenu();
        return batchRename.openSelectionDialog(targets);
      }, null, 'pencil');
    }
  }

  // --- パスをコピー ---
  {
    const pathTargets = isMulti
      ? [...treeSelection.items]
          .map(node => ({ node, data: node._nodeData }))
          .filter(item => item.data?.path)
      : (nodeData.path ? [{ node: nodeEl, data: nodeData }] : []);
    if (pathTargets.length > 0) {
      const pathLabel = isMulti ? `パスをコピー（${pathTargets.length}件）` : 'パスをコピー';
      addMenuItem(pathLabel, () => {
        closeTreeContextMenu();
        const copyPaths = pathTargets.map(item => _outlinerLocalCopyPath(item.node, item.data)).filter(Boolean);
        const paths = copyPaths.join('\n');
        const msg = pathTargets.length === 1
          ? 'パスをコピーしました: ' + copyPaths[0]
          : `パスをコピーしました（${pathTargets.length}件）`;
        navigator.clipboard.writeText(paths).then(() => {
          showStatus(msg);
        }).catch(() => {
          const ta = document.createElement('textarea');
          ta.value = paths; document.body.appendChild(ta);
          ta.select(); document.execCommand('copy'); ta.remove();
          showStatus(msg);
        });
      }, null, 'clipboardList');
    }
  }

  // --- お気に入り（1項目だけが対象のため単独選択時のみ） ---
  if (!isMulti && !isEntity && nodeData.path) {
    const isFav = getFavorites().some(f => f.path === nodeData.path);
    addMenuItem(isFav ? 'お気に入りを外す' : 'お気に入りに追加', () => {
      closeTreeContextMenu();
      if (isFav) removeFromFavorites(nodeData.path);
      else addToFavorites(nodeData.name, nodeData.path, nodeData.type);
    }, null, isFav ? 'starOff' : 'star');
  }

  // --- エクスポート ---
  if (!isMulti && nodeData.path) {
    const _expItems = [];
    const pushExportItem = (label, url, extension, filetypes) => {
      const baseName = (typeof MeldexExportSave !== 'undefined' && typeof MeldexExportSave.guessNameFromPath === 'function')
        ? MeldexExportSave.guessNameFromPath(nodeData.path, nodeData.name || '無題')
        : (nodeData.name || '無題');
      const stem = String(baseName || '無題').replace(/\.[^.]+$/, '') || '無題';
      _expItems.push({
        label,
        url,
        filename: stem + extension,
        extension,
        filetypes,
      });
    };
    if (nodeData.type === 'database') {
      pushExportItem('CSV', '/export/db?path=' + encodeURIComponent(nodeData.path) + '&format=csv', '.csv', [['CSVファイル', '*.csv'], ['すべてのファイル', '*.*']]);
      pushExportItem('HTML', '/export/db?path=' + encodeURIComponent(nodeData.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
      pushExportItem('Excel', '/export/db?path=' + encodeURIComponent(nodeData.path) + '&format=xlsx', '.xlsx', [['Excelファイル', '*.xlsx'], ['すべてのファイル', '*.*']]);
    } else if (nodeData.type === 'board') {
      pushExportItem('HTML', '/export/canvas?path=' + encodeURIComponent(nodeData.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
      pushExportItem('SVG画像', '/export/canvas?path=' + encodeURIComponent(nodeData.path) + '&format=svg', '.svg', [['SVGファイル', '*.svg'], ['すべてのファイル', '*.*']]);
      pushExportItem('Markdown', '/export/canvas?path=' + encodeURIComponent(nodeData.path) + '&format=md', '.md', [['Markdownファイル', '*.md'], ['すべてのファイル', '*.*']]);
    } else if (nodeData.type === 'page') {
      pushExportItem('テキスト', '/export/note?path=' + encodeURIComponent(nodeData.path) + '&format=txt', '.txt', [['テキストファイル', '*.txt'], ['すべてのファイル', '*.*']]);
      pushExportItem('Markdown', '/export/note?path=' + encodeURIComponent(nodeData.path) + '&format=md', '.md', [['Markdownファイル', '*.md'], ['すべてのファイル', '*.*']]);
      pushExportItem('HTML', '/export/note?path=' + encodeURIComponent(nodeData.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
      pushExportItem('Word', '/export/note?path=' + encodeURIComponent(nodeData.path) + '&format=docx', '.docx', [['Wordファイル', '*.docx'], ['すべてのファイル', '*.*']]);
    }
    if (_expItems.length > 0) {
      // エクスポートサブメニュー
      const exportIconName = typeof uiTransferIconName === 'function' ? uiTransferIconName('export') : 'upload';
      const expPanel = _outlinerCreateSubmenu('エクスポート');
      _outlinerAppendSubmenu(menu, 'エクスポート', exportIconName, expPanel);
      _expItems.forEach(ei => {
        _outlinerAppendMenuItem(expPanel, {
          label: ei.label,
          action: async () => {
          closeTreeContextMenu();
          if (typeof MeldexExportSave === 'undefined' || typeof MeldexExportSave.saveUrl !== 'function') {
            showStatus('保存ダイアログを初期化できませんでした', true);
            return;
          }
          await MeldexExportSave.saveUrl(ei.url, {
            filename: ei.filename,
            extension: ei.extension,
            dialogTitle: `${ei.label}として保存`,
            filetypes: ei.filetypes,
            okMessage: `${ei.label} として保存しました`,
            errorMessage: `${ei.label} の保存に失敗しました`,
            path: nodeData.path,
            title: nodeData.name || '無題',
          });
          },
        });
      });
      addSep();
    }
  }

  // --- 所属フォルダ（リンク登録。1項目だけが対象のため単独選択時のみ） ---
  if (!isMulti && !isEntity && nodeData.path) {
    const linkLabel = nodeData.type === 'folder' ? 'このフォルダへのリンクを作成...' : '所属フォルダを設定...';
    addMenuItem(linkLabel, () => {
      closeTreeContextMenu();
      showAddFolderLinkModal(nodeData.path, null, { historyScope: '' });
    }, null, 'link2');
  }

  // --- 色設定 ---
  addSep();
  {
    const colorTargets = [...treeSelection.items];
    const currentColor = getNodeColor(nodeData.path);
    const colorItem = _outlinerAppendMenuItem(menu, {
      html: '',
      action: () => {
        openColorPalette(swatch, currentColor, (c) => {
          closeTreeContextMenu();
          applyColorToSelection(c || null, colorTargets);
        });
      },
    });
    const swatch = document.createElement('span');
    swatch.className = 'gb-color-swatch gb-color-swatch--inline';
    swatch.setAttribute('aria-hidden', 'true');
    setColorSwatchValue(swatch, currentColor || 'var(--fg)');
    colorItem.appendChild(swatch);
    const clbl = document.createElement('span');
    clbl.textContent = isMulti ? `色設定（${selectedCount}件）` : '色設定';
    colorItem.appendChild(clbl);
  }

  // --- ワークスペースルート: ソースフォルダ用メニューは出さない ---
  // （ワークスペースはソースフォルダ設定に保存されないため、出しても無効操作になる）
  if (nodeData._isRoot && !isMulti && (nodeData.rootKind === 'workspace' || nodeData.workspaceId)) {
    addSep();
    addMenuItem('ワークスペースの管理...', () => {
      closeTreeContextMenu();
      if (typeof openWorkspaceSettings === 'function') openWorkspaceSettings();
    }, null, 'usersRound');
  }

  // --- ルートフォルダのパス変更 ---
  if (nodeData._isRoot && !isMulti && !(nodeData.rootKind === 'workspace' || nodeData.workspaceId)) {
    addSep();
    addMenuItem('パスを変更...', async () => {
      closeTreeContextMenu();
      showStatus('フォルダ選択ダイアログを開いています...');
      try {
        const isDropbox = window.MeldexRuntimeAdapter?.isDropboxMode?.();
        const res = isDropbox
          ? await window.MeldexDropboxFolderPicker.pickFolder({ title: 'ソースフォルダの参照先を選択' })
          : await apiFetch('/pick-folder');
        if (!res?.path) { showStatus('キャンセルされました'); return; }
        // outliner_rootsを更新
        const roots = await apiFetch('/outliner-roots');
        const baseRoots = _cloneOutlinerRootsForBase(roots);
        const root = roots.find(r => r.path === nodeData.path);
        if (root) {
          if (isDropbox) {
            const registry = window.MeldexSourceFolderRegistry;
            const sourceId = root.sourceId || root.id || registry.parseSourcePath(root.path)?.sourceId;
            if (!sourceId) throw new Error('ソースフォルダの登録IDを確認できません');
            root.provider = 'dropbox';
            root.id = root.sourceId = sourceId;
            root.dropboxPath = registry.normalizeDropboxPath(res.path);
            root.namespaceKind = registry.normalizeNamespaceKind(res.namespaceKind);
            root.path = registry.sourcePath(sourceId);
            root.name = res.name || res.path.split('/').filter(Boolean).pop();
          } else {
            root.path = res.path;
            root.name = res.path.split(/[/\\]/).pop();
          }
          await _putOutlinerRootsWithBase(roots, baseRoots);
          // The virtual ID remains the same, but cached files/revisions belong
          // to the former physical location and must not follow the new path.
          if (isDropbox) window.MeldexStorageAdapter?.getProvider?.()?._forgetMeta?.(root.path);
          await loadOutliner();
          showStatus('パスを変更しました: ' + res.path);
        }
      } catch (e) { showStatus('パス変更に失敗しました', true); }
    }, null, 'folderPen');
