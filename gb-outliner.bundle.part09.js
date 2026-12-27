  if (parent.split('/').includes('..')) return _homeFolderPath;
  // Cloudのフォルダパネルは同じ場所をルート別名つきの表記で持つ。文字列の比較だけではホーム配下と
  // 判定できず、ホーム配下のフォルダで作ったフォームがホーム直下へ作られていた。保存先の実際の位置で比べる。
  const located = path => {
    try {
      const provider = typeof MeldexRuntimeAdapter !== 'undefined' && MeldexRuntimeAdapter.isBrowserDataMode?.() === true
        && typeof MeldexStorageAdapter !== 'undefined' ? MeldexStorageAdapter.getProvider?.() : null;
      if (typeof provider?._dropboxLocation !== 'function') return null;
      const location = provider._dropboxLocation(path);
      return [String(location.namespaceKind || 'home'), String(location.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()];
    } catch (_) { return null; }
  };
  const homeAt = located(_homeFolderPath), parentAt = located(parentPath);
  if (homeAt && parentAt) {
    return homeAt[0] === parentAt[0] && !parentAt[1].split('/').includes('..')
      && (parentAt[1] === homeAt[1] || parentAt[1].startsWith(homeAt[1] + '/')) ? parentPath : _homeFolderPath;
  }
  return parent === home || parent.startsWith(home + '/') ? parentPath : _homeFolderPath;
}

// アイテムを指定パス配下に追加（部分更新、チラつき防止）
async function addItemAt(parentPath, type, options = {}) {
  if (_isCloudPhase1BlockedCreateType(type)) {
    _showCloudPhase1BlockedCreate(type);
    return;
  }
  const createParent = _outlinerCreateParentPath(parentPath, type);
  if (createParent !== parentPath) {
    parentPath = createParent;
    options = { ...options, anchorNode: null, preferHome: true };
  }
  // 改名で空いた旧名を次の作成が再利用する前に、改名の画面と保存先参照の更新まで終える。
  // 順序が逆になると、遅れて届いた改名が新しく同じ旧名で作った行・タブまで変更してしまう。
  const originVault = typeof state !== 'undefined' ? state.vaultPath : '';
  if (typeof _outlinerPendingRenames !== 'undefined' && _outlinerPendingRenames.size) {
    await Promise.all([..._outlinerPendingRenames.values()].map(pending => pending.promise));
    if (originVault !== (typeof state !== 'undefined' ? state.vaultPath : '')) return;
  }
  const label = '無題';
  // メニューを開いた行を固定し、API待機中の選択変更にも影響されないようにする。
  const anchorNode = options.anchorNode;
  // 閉じた作成先は、保存と並行して読み込む。行の＋は並び順を先に確かめる従来の経路を保つ。
  const target = _resolveOutlinerCreateInsertTarget(parentPath, { expandUnloaded: !anchorNode, preferHome: options.preferHome });
  const virtualTarget = !!window.GBOutlinerVirtualRender?.isVirtualContainer(target.container);
  const needsReload = !!anchorNode && (target.deferTreeInsert || virtualTarget);
  let pendingNode = null;
  let existingNames = null;
  let siblingNames = null;
  if (!target.deferTreeInsert && target.container && !needsReload) {
    existingNames = _outlinerSnapshotChildNames(target.container);
    siblingNames = [...target.container.querySelectorAll(':scope > .tree-node')]
      .map(node => node._nodeData?.path).filter(Boolean);
    pendingNode = _createOutlinerPendingCreateNode(type, label);
    _insertOutlinerCreateNode(target.container, pendingNode, anchorNode);
  }
  const saveCreateOrder = async (node) => {
    if (!anchorNode || !siblingNames) return;
    const names = siblingNames.slice();
    const anchorIndex = anchorNode._nodeData?.path === parentPath
      ? -1 : names.indexOf(anchorNode._nodeData?.path);
    names.splice(anchorIndex + 1, 0, node.path);
    setManualOrder(parentPath || '_root', names);
    setSortSetting(parentPath || '_root', 'manual', 'asc');
    if (needsReload) {
      if (virtualTarget) {
        const vr = window.GBOutlinerVirtualRender;
        const inside = anchorNode._nodeData?.path === parentPath;
        const referencePath = inside ? siblingNames[0] : anchorNode._nodeData?.path;
        vr.dropInto(target.container, [node]);
        if (referencePath) vr.reorderAround(target.container, [node.path], referencePath, inside ? 'above' : 'below');
      }
      _resolveOutlinerCreateInsertTarget(parentPath, { expandUnloaded: true });
    }
  };
  try {
    if (needsReload) {
      const sortCfg = getSortForFolder(parentPath);
      const virtualItems = window.GBOutlinerVirtualRender?.stateChildItemsFor(target.container, parentPath);
      const items = virtualItems || await _outlinerFetchFolderListingForConfirm(parentPath, anchorNode, {
        detail: !['manual', 'name'].includes(sortCfg.sort),
      });
      if (!Array.isArray(items)) throw new Error('追加先の並び順を取得できませんでした。もう一度お試しください');
      existingNames = new Set(items.map(item => _outlinerCreateItemIdentity(item.type, item.name)).filter(Boolean));
      const ordered = virtualItems || (sortCfg.sort === 'manual' ? _sortItemsByManualOrder(items, parentPath)
        : [...items].sort((a, b) => compareItemsForFolderSort(a, b, sortCfg.sort, sortCfg.order)));
      siblingNames = ordered.map(item => item.path).filter(Boolean);
    }
    // 取り消しの記録は、操作を始めた画面の履歴に積む（2026-11-21 ユーザー決定。取り消しは作ったものをゴミ箱へ移す）。
    // フォルダツリー・フォルダパネル・コマンドパレットからの新規作成は、操作を始めた画面が「共通」の画面なので
    // 共通の履歴へ積む。以前は、たまたま開いていたエディタ（前に作ったシナリオ等）の履歴に積んでいたため、
    // 作ったファイルが新しいタブで開いた後は Ctrl+Z が届かず、元のエディタからの Ctrl+Z が別のファイルを
    // ゴミ箱へ移していた（2026-11-22 M-014 フォルダツリー網羅テスト）。別の画面からの共通履歴への落ち込みは
    // 履歴の守り（作ったファイル以外を消す記録へは落ちない）が止める。
    const createHistoryScope = '';
    const res = await apiPost('/outliner/add', { type, label, parent: parentPath, ...(type === 'form-app' ? { include_form_content: true } : {}) });
    const formOpenOptions = type === 'form-app' && res.form_content?.path === res.node?.path
      ? { formCopyOpen: { file: res.form_content } } : undefined;
    // サーバーはlabelを返すが、createTreeNodeFromBrowseはnameを使う
    if (!res.node.name) res.node.name = res.node.label;
    const companions = Array.isArray(res.node.companion_paths) ? res.node.companion_paths.filter(Boolean) : [];
    if (res.node.path && companions.length && typeof _pushCreatedOutlinerItemsHistory === 'function') {
      // フォームは入力先のシートも一緒に作る。取り消しで両方をゴミ箱へ移す（以前はフォームだけが消え、
      // シートが残っていた: 2026-11-22 M-014 フォルダツリー網羅テスト）。
      _pushCreatedOutlinerItemsHistory([
        { path: res.node.path, type: res.node.type || type, kind: 'file' },
        ...companions.map(path => ({ path, type: 'database', kind: 'folder' })),
      ], '新規作成: ' + (res.node.name || label), createHistoryScope,
      type === 'form-app' ? { companionOwner: res.node.path } : {});
    } else if (res.node.path && typeof pushCreatedOutlinerItemHistory === 'function') {
      pushCreatedOutlinerItemHistory({ path: res.node.path, type: res.node.type || type }, '新規作成: ' + (res.node.name || label), {
        scope: createHistoryScope,
      });
    }
    await saveCreateOrder(res.node);
    if (needsReload) {
      // 遅延読込または仮想化モデルで反映し、DOMだけの挿入を避ける。
      const createdNode = _findTreeNodeByPath(res.node.path);
      _selectOutlinerCreateNode(createdNode);
      _openOutlinerCreatedNode(res.node, res.node.name, formOpenOptions);
      return;
    }

    let insertTarget = target.deferTreeInsert
      ? _resolveOutlinerCreateInsertTarget(parentPath, { expandUnloaded: true, preferHome: options.preferHome })
      : target;
    // API待機中にワークスペースセクション等が再描画され、挿入先コンテナが
    // DOMから切断されていた場合は挿入先を再解決する
    if (!insertTarget.deferTreeInsert && !insertTarget.container?.isConnected) {
      insertTarget = _resolveOutlinerCreateInsertTarget(parentPath, { expandUnloaded: true, preferHome: options.preferHome });
    }
    const nd = res.node;
    const name = nd.name || nd.label || label;
    // 挿入先が最後まで解決できない場合はルート等へ誤挿入せず全体再読込に委ねる
    if (!insertTarget.deferTreeInsert && !insertTarget.container) {
      await _outlinerCreateFallbackToReload(pendingNode, nd, name, formOpenOptions);
      return;
    }
    const virtualInsert = !insertTarget.deferTreeInsert
      && window.GBOutlinerVirtualRender?.isVirtualContainer(insertTarget.container);
    if (virtualInsert) {
      if (pendingNode?.parentNode) pendingNode.remove();
      window.GBOutlinerVirtualRender.dropInto(insertTarget.container, [res.node]);
    }
    const newNode = insertTarget.deferTreeInsert ? null
      : virtualInsert ? _findTreeNodeByPath(res.node.path) : createTreeNodeFromBrowse(res.node);

    if (!insertTarget.deferTreeInsert && newNode && !virtualInsert) {
      if (pendingNode && pendingNode.parentNode) pendingNode.replaceWith(newNode);
      else _insertOutlinerCreateNode(insertTarget.container, newNode, anchorNode);
      // 挿入直後に切断されている場合の軽い保険
      if (!newNode.isConnected) loadOutliner();
    }

    // 選択状態にする
    if (!insertTarget.deferTreeInsert) _selectOutlinerCreateNode(newNode);
    if (typeof _folderApplySavedDropResults === 'function') {
      _folderApplySavedDropResults(parentPath, [{ item: { ...res.node, name } }], []);
    }
    // 作成が確定した行を先に描画する。ボード等の初期表示で行の反映まで待たせない。
    const createVault = typeof state !== 'undefined' ? state.vaultPath : '';
    if (type !== 'form-app') await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))));
    if (createVault !== (typeof state !== 'undefined' ? state.vaultPath : '')) return;
    // コンテンツを開く
    const opened = _openOutlinerCreatedNode(nd, name, formOpenOptions);
    if (type === 'form-app') {
      await opened;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    // フォルダパネルが同じフォルダを開いていれば、作ったものをすぐ出す
    if (typeof _outlinerRefreshFolderPanelFor === 'function') _outlinerRefreshFolderPanelFor([parentPath]);
    // 一緒に作ったもの（フォームのシート）も、作った場所のフォルダを差分で反映して出す。
    // ホームフォルダの直下は、ホームの節の読み込みと重なると作ったものが消えることがあった（節の一覧を
    // 作成の前の内容で描き直す: 2026-11-22 M-014）ので、作成の後にホームの節を読み直す。
    const createdInHome = typeof _homeFolderPath !== 'undefined' && _homeFolderPath && parentPath === _homeFolderPath;
    if ((companions.length || createdInHome) && typeof _outlinerSyncFoldersOrReload === 'function') {
      await _outlinerSyncFoldersOrReload([parentPath]);
    }
  } catch (e) {
    if (e && e.isTimeout) {
      await _outlinerHandleCreateTimeout(pendingNode, parentPath, type, existingNames, saveCreateOrder);
    } else {
      if (pendingNode && pendingNode.parentNode) pendingNode.remove();
      showStatus((e && e.message) || '追加に失敗しました', true);
    }
  }
}

// シートの中へエントリを追加する（シートに作れるのはエントリだけ）
async function addSheetEntryAt(sheetPath) {
  const path = String(sheetPath || '').trim();
  if (!path) return;
  const reservation = typeof historyReserve === 'function' ? historyReserve('トピック追加', '') : null;
  try {
    // 子一覧は保存と並行して読み込む。確定したエントリは応答から差分で足す。
    if (typeof _resolveOutlinerCreateInsertTarget === 'function') _resolveOutlinerCreateInsertTarget(path, { expandUnloaded: true });
    const result = await apiPost('/entity/create', { parent_path: path, name: '無題' });
    const entryPath = result?.path || result?.entry_path;
    if (entryPath && typeof pushCreatedOutlinerItemHistory === 'function') {
      const register = () => pushCreatedOutlinerItemHistory({
        path: entryPath, type: 'entity', name: result.name || '無題',
        entry_id: result.entry_id || result.id || '',
      }, 'トピック追加', { scope: '' });
      if (reservation) reservation.capture(register); else register();
    }
    showStatus('トピックを追加しました');
    let target = typeof _resolveOutlinerCreateInsertTarget === 'function'
      ? _resolveOutlinerCreateInsertTarget(path, { expandUnloaded: true }) : null;
    const directInsert = entryPath && target?.container && !target.deferTreeInsert && typeof _folderInsertDroppedItemsIntoOutliner === 'function';
    if (directInsert) {
      _folderInsertDroppedItemsIntoOutliner(path, [{
        path: entryPath, name: result.name || '無題', type: 'entity', _dbPath: path,
        entityData: { _entry_path: entryPath, _id: result.entry_id || result.id || '' },
      }]);
    } else {
      // 保存前に始めた読込がまだ続いている場合は、完了後の最新pivotで照合する。
      for (let wait = 0; target?.deferTreeInsert && wait < 40; wait += 1) {
        await new Promise(resolve => setTimeout(resolve, 25));
        target = _resolveOutlinerCreateInsertTarget(path, { expandUnloaded: true });
      }
      if (typeof _outlinerSyncFoldersOrReload === 'function') await _outlinerSyncFoldersOrReload([path]);
      else if (typeof loadOutliner === 'function') await loadOutliner();
    }
    // 行を描く前に、開いたシートの追加の読込で画面を混ませない。
    if (typeof requestAnimationFrame === 'function') await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // 確定した行を先に描いてから、並びと他のエントリを最新の保存内容へ照合する。
    if (directInsert && typeof _outlinerSyncFoldersOrReload === 'function') await _outlinerSyncFoldersOrReload([path]);
    if (typeof navOpen === 'function') navOpen({ type: 'pivot', label: path.split('/').pop() || 'シート', path });
  } catch (e) {
    showStatus((e && e.message) || 'トピックの追加に失敗しました', true);
  } finally {
    reservation?.cancel();
  }
}

// ヘッダーボタンからの追加（選択中アイテムのコンテキストを考慮）
async function showAddOutlinerItem(type) {
  // 選択中のアイテムから追加先を決定
  let parentPath = '';
  if (treeSelection.lastClicked && treeSelection.lastClicked._nodeData) {
    // ホーム内のノードが選択されている場合
    if (treeSelection.lastClicked.closest('#body-home') && _homeFolderPath) {
      const nd = treeSelection.lastClicked._nodeData;
      if (nd.type === 'folder' || (nd.type === 'database' && _outlinerContainerAcceptsItemType(nd, type))) {
        const toggle = treeSelection.lastClicked.querySelector('.tree-toggle');
        parentPath = (toggle && toggle.dataset.expanded === 'true') ? nd.path : _homeFolderPath;
      } else {
        const pn = treeSelection.lastClicked.parentElement?.closest('.tree-node');
        parentPath = pn?._nodeData?.path || _homeFolderPath;
      }
    } else {
      parentPath = getAddParentPath(treeSelection.lastClicked, treeSelection.lastClicked._nodeData, { itemType: type });
    }
  }
  // 何も選択されていない場合、ホームフォルダにフォールバック
  if (!parentPath && _homeFolderPath) {
    parentPath = _homeFolderPath;
  }
  await addItemAt(parentPath, type);
}

// フォルダツリーのラベルをインライン編集
function startTreeLabelEdit(labelEl, nodeData, onFinish) {
  const pending = typeof _outlinerPendingRenames !== 'undefined'
    ? _outlinerPendingRenames.get(_outlinerPendingRenameKey(nodeData?.path)) : null;
  if (pending) {
    // 最初の失敗の表示とラベルの復帰の間にF2が来ても、仮の名前を次の変更前の値にしない。
    pending.retryLabels ||= new WeakSet();
    if (!pending.retryLabels.has(labelEl)) {
      pending.retryLabels.add(labelEl);
      pending.promise.then(() => {
        if (labelEl.isConnected && !labelEl.querySelector('input')) startTreeLabelEdit(labelEl, nodeData, onFinish);
      }).catch(error => showStatus('名前の入力を再開できませんでした: ' + (error?.message || error), true));
    }
    return;
  }
  const old = labelEl.textContent;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = old === '無題' ? '' : old;
  input.placeholder = '名前を入力';

/* === gb-outliner.part03.js === */
  input.style.cssText = 'width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--accent);border-radius:2px;padding:1px 4px;font-size:13px;outline:none;';
  labelEl.textContent = '';
  labelEl.appendChild(input);
  input.focus();
  // クリックがrowのclickイベントにバブルしてファイルを開くのを防止
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());

  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    const nv = input.value.trim() || '無題';
    labelEl.textContent = nv;

    // ファイル/フォルダの実体をリネーム
    if (nodeData.path && nv !== old) {
      const oldPath = nodeData.path;
      // 通信を待たずに、開いているタブやツールバーの名前も先に変える
      applyOptimisticRenameLabel(oldPath, nv, nodeData.type || 'page');
      // 履歴の枠は確定の時点で取る。画面の名前は先に変わるので、保存の往復の前に Ctrl+Z を押すと、
      // 名前の変更ではなくその前の操作が取り消されていた（2026-11-22 M-014 フォルダツリー網羅テスト。v0.7.529 と同じ型）。
      const renameReservation = typeof historyReserve === 'function' ? historyReserve(`リネーム: ${old} → ${nv}`, '') : null;
      let resolvePendingRename;
      const pendingRename = { promise: new Promise(resolve => { resolvePendingRename = resolve; }) };
      const pendingKey = _outlinerPendingRenameKey(oldPath);
      _outlinerPendingRenames.set(pendingKey, pendingRename);
      let renameOutcome = { ok: false };
      try {
        const res = await _outlinerRenameRequest({
          old_path: oldPath,
          new_name: nv,
          type: nodeData.type || 'page',
          title_only: false
        });
        if (!res || !res.new_path) throw new Error('rename failed');
        const applySuccess = () => _outlinerApplyRenameSuccess(oldPath, res.new_path, nv, res.file_id, nodeData, old, {etag:res.etag,titleOnly:res.title_only});
        if (renameReservation) renameReservation.capture(applySuccess); else applySuccess();
        renameOutcome = { ok: true, newPath: _outlinerTreeFormPath(oldPath, res.new_path), newName: nv, fileId: res.file_id };
        if (typeof handleRelocateResponse === 'function') handleRelocateResponse(res);
      } catch (e) {
        renameReservation?.cancel();
        if (e && e.isTimeout) {
          await _outlinerHandleTreeRenameTimeout(labelEl, nodeData, old, nv, oldPath);
          if (nodeData.path && nodeData.path !== oldPath) renameOutcome = {
            ok: true, newPath: nodeData.path, newName: nodeData.name || nv, fileId: nodeData.file_id,
          };
        } else {
          // API失敗時はラベルを元に戻す（無言で戻すとユーザーが失敗に気づけないため理由も表示）
          applyOptimisticRenameLabel(oldPath, old, nodeData.type || 'page');
          labelEl.textContent = old;
          const reason = (e && (e.userMessage || e.message)) ? String(e.userMessage || e.message) : '';
          showStatus(`「${old}」のリネームに失敗` + (reason ? `（${reason}）` : ''), true);
        }
      } finally {
        if (_outlinerPendingRenames.get(pendingKey) === pendingRename) _outlinerPendingRenames.delete(pendingKey);
        resolvePendingRename(renameOutcome);
      }
    }
    if (onFinish) onFinish();
  };

  input.addEventListener('blur', finish);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { e.preventDefault(); input.value = old; input.blur(); }
  });
}

// リネーム成功時の反映（通常成功時とタイムアウト事後確認成功時で共通）
// 名前の変更の結果（保存先の相対パス）を、ツリーの行と同じ形（ソースフォルダの絶対パスから始まる形）にそろえる。
// 名前の変更は同じフォルダの中の変更なので、元のパスの親に新しい名前を付ける。形がずれると、取り消し・やり直しの
// 後にツリーの行のパスが更新されず、その行をクリックしても開かなくなっていた（2026-11-22 M-014 パネル担当の報告）。
function _outlinerTreeFormPath(fromPath, responsePath) {
  const from = String(fromPath || '');
  const next = String(responsePath || '');
  if (!next) return from;
  const isAbs = value => /^(?:[a-z]:[\\/]|\/)/i.test(value);
  if (!isAbs(from) || isAbs(next)) return next;
  const cut = Math.max(from.lastIndexOf('/'), from.lastIndexOf('\\'));
  const baseName = next.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return (cut >= 0 ? from.slice(0, cut + 1) : '') + baseName;
}

async function _outlinerRenameRequest(body) {
  if (!['page', 'scriptnote'].includes(body?.type) || body?.title_only === true || typeof runBackgroundJob !== 'function') {
    return apiPost('/outliner/rename', body);
  }
  const requestOptions = { method: 'POST', body: JSON.stringify(body) };
  try {
    const result = await runBackgroundJob('/outliner/rename', { ...body, background: true }, {
      operationLabel: '名前の変更', operationKind: 'file-rename', operationDelayMs: 0,
      cancellable: false, pollIntervalMs: 50,
    });
    window.MeldexSaveSafety?.reportApiSuccess?.('/outliner/rename', requestOptions, result);
    if (typeof _scheduleLinkDictionaryRefreshForMutation === 'function') _scheduleLinkDictionaryRefreshForMutation('/outliner/rename');
    return result;
  } catch (error) {
    if (error?.errorStatus) {
      if (window.MeldexSaveSafety?.enrichError) {
        window.MeldexSaveSafety.enrichError(error, { detail: error.errorDetail || error.message }, Number(error.errorStatus));
      } else {
        error.status = Number(error.errorStatus);
        error.meldexDetail = error.errorDetail;
      }
    }
    // 完了を確認できない場合は既存の事後確認へ回し、未確認の保存を失敗として再送しない。
    if (error?.jobId && !error?.jobStatus && !error?.jobError) error.isTimeout = true;
    window.MeldexSaveSafety?.reportApiError?.('/outliner/rename', requestOptions, error);
    throw error;
  }
}

function _outlinerApplyRenameSuccess(oldPath, newPath, newName, fileId, nodeData, oldName, options) {
  newPath = _outlinerTreeFormPath(oldPath, newPath);
  const aliases = new Set(Array.isArray(nodeData?.pathAliases) ? nodeData.pathAliases : []);
  // Native folder listings use vault-relative paths; an already open Form may use
  // the absolute path returned by creation. Only derive this alias from the actual
  // local vault root, never from a filename suffix or a Cloud namespace.
  const root = String(typeof state !== 'undefined' ? state.vaultPath || '' : '').replace(/\\/g, '/').replace(/\/+$/, '');
  const from = String(oldPath).replace(/\\/g, '/');
  if (nodeData?.type === 'form-app' && /^(?:[a-z]:\/|\/\/)/i.test(root)
      && !(typeof window !== 'undefined' && window.MeldexRuntimeAdapter?.isBrowserDataMode?.())) {
    if (from.startsWith(root + '/')) aliases.add(from.slice(root.length + 1));
    else if (!/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(from)) aliases.add(root + '/' + from);
  }
  if (nodeData?.type === 'form-app' && typeof window !== 'undefined'
      && window.MeldexRuntimeAdapter?.isBrowserDataMode?.() && typeof forEachComponent === 'function') {
    const provider = window.MeldexStorageAdapter?.getProvider?.();
    if (typeof provider?._dropboxLocation === 'function') {
      const locationKey = path => {
        const value = provider._dropboxLocation(path);
        return typeof value?.path === 'string' && value.namespaceKind
          ? JSON.stringify([value.namespaceKind, value.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()]) : null;
      };
      try {
        const target = locationKey(oldPath);
        if (target) forEachComponent(component => {
          if (component?.store?.doc?.fileType === 'meldex-form' && component.path && locationKey(component.path) === target) aliases.add(component.path);
        });
      } catch (error) { console.warn('[Meldex] フォームの改名先の別名を確認できませんでした', error); }
    }
  }
  const targetBase = String(newPath).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
  const aliasPairs = [...aliases]
    .filter(alias => alias && alias !== oldPath)
    .map(alias => {
      const normalized = String(alias).replace(/[\\/]+$/, '');
      const cut = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
      return { oldPath: alias, newPath: (cut >= 0 ? normalized.slice(0, cut + 1) : '') + targetBase };
    });
  const applyPathReferences = (fromPath, toPath, label, response) => {
    if (typeof renameAppPathReferences !== 'function') return;
    renameAppPathReferences(fromPath, toPath, {
      preserveMountedViews: true,
      label,
      fileId: response?.file_id,
      etag: response?.etag,
      titleOnly: response?.title_only,
      type: nodeData.type || 'page',
    });
  };
  if (!options?.historyOnly) {
    _renameTreeNode(oldPath, newPath, newName, fileId);
    aliasPairs.forEach(pair => _renameTreeNode(pair.oldPath, pair.newPath, newName, fileId));
  }
  // フォルダパネルが同じフォルダを開いていれば、新しい名前をすぐ出す
  // （フォルダパネルでの名前の変更はパネル自身が表示を直すので、ツリーの行の名前の変更の時だけ）
  const fromTree = Array.from(document.querySelectorAll('#sidebar .tree-node')).some(node => node._nodeData === nodeData);
  if (!options?.historyOnly && fromTree && typeof _outlinerRefreshFolderPanelFor === 'function') _outlinerRefreshFolderPanelFor([_outlinerParentPath(newPath), _outlinerParentPath(oldPath)]);
  nodeData.path = newPath;
  nodeData.name = newName;
  nodeData.pathAliases = aliasPairs.map(pair => pair.newPath);
  // 取り消し・やり直し: 以前は表示名（oldName）をそのまま新しいファイル名として送り、
  // 戻った先を oldPath と決め打ちしていた。「タイトル＝ファイル名」では、表示タイトルと
  // ファイル名が違う項目（無題/ を「キャラ」と表示する等）が キャラ/ へ改名される一方、
  // ツリーと参照は存在しない 無題/ を指してしまう。元のファイル名へ戻してから表示タイトルを
  // 戻し、ツリーと参照はサーバーが実際に返したパスへ合わせる。
  const titleOnlyRename = options?.titleOnly === true || oldPath === newPath;
  const itemType = nodeData.type || 'page';
  const baseNameOf = (path) => String(path || '').replace(/[\/]+$/, '').split(/[\/]/).pop() || '';
  const storedStemOf = (fromPath, toPath) => {
    const fromBase = baseNameOf(fromPath);
    const toBase = baseNameOf(toPath);
    for (let index = fromBase.indexOf('.'); index > 0; index = fromBase.indexOf('.', index + 1)) {
      const ext = fromBase.slice(index);
      if (toBase.toLowerCase().endsWith(ext.toLowerCase())) return fromBase.slice(0, index);
    }
    return fromBase;
  };
  const originalStem = storedStemOf(oldPath, newPath);
  let currentPath = newPath;
  const renameTo = async (fromPath, fileStem, displayTitle) => {
    if (titleOnlyRename) {
      const res = await _outlinerRenameRequest({ old_path: fromPath, new_name: displayTitle, type: itemType, title_only: true });
      return { response: res, path: _outlinerTreeFormPath(fromPath, res?.new_path || fromPath) };
    }
    let res = await _outlinerRenameRequest({ old_path: fromPath, new_name: fileStem, type: itemType, title_only: false });
    let path = _outlinerTreeFormPath(fromPath, res?.new_path || fromPath);
    if (displayTitle && displayTitle !== fileStem) {
      const titled = await _outlinerRenameRequest({ old_path: path, new_name: displayTitle, type: itemType, title_only: true });
      res = { ...res, ...titled, new_path: path, file_id: titled?.file_id || res?.file_id };
    }
    return { response: res, path };
  };
  const moveTreeTo = (fromPath, toPath, label, response, aliasFrom, aliasTo) => {
    _renameTreeNode(fromPath, toPath, label, response?.file_id);
    aliasPairs.forEach(pair => _renameTreeNode(pair[aliasFrom], pair[aliasTo], label, response?.file_id));
    applyPathReferences(fromPath, toPath, label, response);
    aliasPairs.forEach(pair => applyPathReferences(pair[aliasFrom], pair[aliasTo], label, response));
    nodeData.path = toPath;
    nodeData.pathAliases = aliasPairs.map(pair => pair[aliasTo]);
  };
  const undoRename = async () => {
      const { response, path } = await renameTo(currentPath, originalStem, oldName);
      moveTreeTo(currentPath, path, oldName, response, 'newPath', 'oldPath');
      nodeData.name = oldName;
      currentPath = path;
      options?.onHistoryApplied?.(oldName);
      if (path !== oldPath) showStatus(`元のファイル名に戻せなかったため「${baseNameOf(path)}」になりました`, true);
    };
  const redoRename = async () => {
      const { response, path } = await renameTo(currentPath, storedStemOf(newPath, oldPath), newName);
      moveTreeTo(currentPath, path, newName, response, 'oldPath', 'newPath');
      nodeData.name = newName;
      currentPath = path;
      options?.onHistoryApplied?.(newName);
    };
  if (options?.historyReservation) options.historyReservation.fill(undoRename, redoRename);
  else historyPush(`リネーム: ${oldName} → ${newName}`, undoRename, redoRename, options?.historyScope);
  const initialResponse = { file_id: fileId, etag: options?.etag, title_only: options?.titleOnly };
  if (!options?.historyOnly) {
    applyPathReferences(oldPath, newPath, newName, initialResponse);
    aliasPairs.forEach(pair => applyPathReferences(pair.oldPath, pair.newPath, newName, initialResponse));
  }
  if (!options?.skipStatus) showStatus(`「${oldName}」→「${newName}」にリネームしました`);
}

/**
 * 複数項目を1回の要求（POST /api/outliner/rename-batch）でまとめてリネームする（M-042）。
 * Desktop版ではバックエンドの1回トランザクションを使い、Cloud版など未対応環境では既存の単発APIへ安全にフォールバックする。
 */
async function outlinerRenameBatch(items, options = {}) {
  const list = Array.isArray(items) ? items.filter(it => it && it.old_path && it.new_name) : [];
  if (!list.length) return { ok: true, total: 0, succeeded: 0, failed: 0, results: [] };
  const payloadItems = list.map(it => ({
    old_path: String(it.old_path),
    new_name: String(it.new_name),
    type: String(it.type || it.nodeData?.type || 'page'),
    ...(Object.prototype.hasOwnProperty.call(it, 'title_only') ? { title_only: !!it.title_only } : {}),
  }));
  let response = null;
  if (!(typeof window !== 'undefined' && window.MeldexRuntimeAdapter?.isBrowserDataMode?.())) {
    response = await apiPost('/outliner/rename-batch', { items: payloadItems });
  } else {
    const results = [];
    for (let i = 0; i < payloadItems.length; i += 1) {
      const req = payloadItems[i];
      try {
        const value = await _outlinerRenameRequest(req);
        results.push({
          ok: true,
          status: 200,
          old_path: req.old_path,
          new_path: value?.new_path || req.old_path,
          new_name: value?.new_name || req.new_name,
          file_id: value?.file_id,
          title_only: !!value?.title_only,
          value,
        });
      } catch (err) {
        results.push({
          ok: false,
          status: Number(err?.status || 500),
          old_path: req.old_path,
          detail: err?.meldexDetail || err?.message || String(err),
        });
      }
    }
    const succeeded = results.filter(r => r.ok).length;
    response = { ok: succeeded === results.length, total: results.length, succeeded, failed: results.length - succeeded, results };
  }
  const touchedParents = new Set();
  const rows = Array.isArray(response?.results) ? response.results : [];
  for (let i = 0; i < rows.length; i += 1) {
    const entry = rows[i];
    const source = list[i] || {};
    if (!entry?.ok) continue;
    const oldPath = entry.old_path || source.old_path;
    const newPath = _outlinerTreeFormPath(oldPath, entry.new_path || oldPath);
    const newName = entry.new_name || source.new_name;
    const nodeData = source.nodeData || { path: oldPath, name: source.oldName || oldPath.split(/[\\/]/).pop(), type: source.type || 'page' };
    const oldName = source.oldName || nodeData.name || oldPath.split(/[\\/]/).pop();
    _outlinerApplyRenameSuccess(oldPath, newPath, newName, entry.file_id, nodeData, oldName, {
      ...options,
      etag: entry.value?.etag,
      titleOnly: entry.title_only,
      skipStatus: true,
    });
    if (typeof _outlinerParentPath === 'function') {
      touchedParents.add(_outlinerParentPath(newPath));
      touchedParents.add(_outlinerParentPath(oldPath));
    }
  }
  if (touchedParents.size && typeof _outlinerRefreshFolderPanelFor === 'function') {
    _outlinerRefreshFolderPanelFor([...touchedParents]);
  }
  if (typeof _scheduleLinkDictionaryRefreshForMutation === 'function') {
    _scheduleLinkDictionaryRefreshForMutation('/outliner/rename-batch');
  }
  if (!options?.skipStatus && typeof showStatus === 'function') {
    if (response.failed > 0) {
      showStatus(`${response.succeeded}件をリネーム、${response.failed}件は失敗しました`, true);
    } else {
      showStatus(`${response.succeeded}件をまとめてリネームしました`);
    }
  }
  return response;
}
if (typeof window !== 'undefined') {
  window.outlinerRenameBatch = outlinerRenameBatch;
}

// リネームAPIタイムアウト時の事後確認: 親フォルダを再取得し、旧名消滅・新名出現を確認する
async function _outlinerHandleTreeRenameTimeout(labelEl, nodeData, oldName, newName, oldPath) {
  const confirmKey = 'rename:' + oldPath;
  if (_outlinerPostTimeoutConfirmInFlight.has(confirmKey)) return;
  _outlinerPostTimeoutConfirmInFlight.add(confirmKey);
  const progress = window.MeldexOperationProgress?.begin?.({
    kind: 'rename-confirmation',
    label: 'リネーム結果を確認しています',
    mode: 'indeterminate',
    origin: labelEl,
    showImmediately: true,
    showInTray: true,
    priority: 60,
  });
  try {
    if (!progress) showStatus('リネームに時間がかかっています。結果を確認中…');
    const parentPath = oldPath.includes('/') ? oldPath.substring(0, oldPath.lastIndexOf('/')) : '';
    const contextNodeEl = labelEl.closest('.tree-node');
    const delays = typeof _outlinerPostTimeoutConfirmDelays === 'function'
      ? _outlinerPostTimeoutConfirmDelays() : OUTLINER_POST_TIMEOUT_CONFIRM_DELAYS_MS;
    for (const delay of delays) {
      await new Promise(r => setTimeout(r, delay));
      const items = await _outlinerFetchFolderListingForConfirm(parentPath, contextNodeEl);
      const found = _outlinerFindRenamedItem(items, oldName, newName, oldPath);
      if (found) {
        _outlinerApplyRenameSuccess(oldPath, found.path, newName, found.file_id, nodeData, oldName, { skipStatus: !!progress });
        progress?.succeed?.({ summary: `「${oldName}」→「${newName}」にリネームしました` });
        return;
      }
    }
    // 確認中に全体再読込等でノードが再生成されている場合に備え、旧パスの
    // 現在のノードを探してラベルを戻す（元の labelEl は切断されている可能性がある）
    const liveNode = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(oldPath) : null;
    const liveLabel = liveNode ? liveNode.querySelector(':scope > .tree-node-row .tree-label') : null;
    (liveLabel || labelEl).textContent = oldName;
    const message = `「${oldName}」のリネームに失敗（結果を確認できませんでした）`;
    if (progress) progress.fail({ error: message });
    else showStatus(message, true);
  } finally {
    if (progress && !window.MeldexOperationProgress?.isTerminalStatus?.(progress.getState()?.status)) {
      progress.fail({ error: 'リネーム結果の確認を完了できませんでした' });
    }
    _outlinerPostTimeoutConfirmInFlight.delete(confirmKey);
  }
}

function backToPivot() {
  state.currentEntityPath = null;
  if (state.currentDbPath) {
    selectDatabase(state.currentDbPath);
  } else {
    showView('pivot');
  }
  document.querySelectorAll('.tree-node-row.active').forEach(el => el.classList.remove('active'));
}

// 名前の変更を確定した瞬間に、ツリー・タブ・ツールバーの表示名だけを先に変える。
// 保存先（パス）の差し替えはサーバーの応答後に renameAppPathReferences が行う。
// 改名の通信は環境によって数秒かかるため、待たずに名前が変わったことを見せる。
// 失敗時は同じ関数を元の名前で呼び直して戻す。
function applyOptimisticRenameLabel(path, label, type) {
  if (!path || label == null || label === '') return;
  const text = String(label);
  document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node').forEach(node => {
    if (node._nodeData?.path !== path) return;
    const labelEl = node.querySelector(':scope > .tree-node-row .tree-label');
    if (labelEl && !labelEl.querySelector('input')) labelEl.textContent = text;
  });
  try {
    if (typeof renameAppPathReferences === 'function') {
      renameAppPathReferences(path, path, { label: text, type: type || 'page', preserveMountedViews: true, skipDbReload: true });
    }
  } catch (error) {
    console.warn('[Meldex] 名前の先行表示に失敗しました', error);
  }
}
if (typeof window !== 'undefined') window.applyOptimisticRenameLabel = applyOptimisticRenameLabel;

// ツリーノードのパス・名前をDOM上で直接更新（リネーム後の即時反映用）
function _renameTreeNode(oldPath, newPath, newName, fileId) {
  const resolvedOldPath = window.GBOutlinerVirtualRender?.resolveUniquePath?.(oldPath) || '';
  if (resolvedOldPath) {
    const normalizedNewPath = String(newPath || '').replace(/\\/g, '/');
    const isAbsoluteNewPath = /^(?:[a-z]:\/|\/)/i.test(normalizedNewPath);
    const cut = Math.max(resolvedOldPath.lastIndexOf('/'), resolvedOldPath.lastIndexOf('\\'));
    oldPath = resolvedOldPath;
    newPath = isAbsoluteNewPath
      ? normalizedNewPath
      : (cut >= 0 ? resolvedOldPath.slice(0, cut + 1) : '') + (newName || normalizedNewPath);
  }
  if (typeof _noteTreeSelectionRename === 'function') _noteTreeSelectionRename(oldPath, newPath);
  window.GBOutlinerVirtualRender?.renamePath?.(oldPath, newPath, newName, fileId);
  const nodes = document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node');
  const oldPrefix = oldPath + '/';
  const expanded = getExpandedPaths();
  const colors = getNodeColors();
  let expandedChanged = false;
  let colorsChanged = false;

  // file_id キャッシュを更新
  if (fileId) {
    _registerFileId(newPath, fileId);
  }

  for (const node of nodes) {
    const d = node._nodeData;
    if (!d || !d.path) continue;

    if (d.path === oldPath) {
      // リネーム対象ノード自体
      if (typeof _unregisterTreeNode === 'function') _unregisterTreeNode(node, d.path);
      d.path = newPath;
      d.name = newName;
      if (fileId) d.file_id = fileId;
      node.dataset.path = newPath;
      const label = node.querySelector('.tree-label');
      if (label) label.textContent = newName;
      if (typeof _registerTreeNode === 'function') _registerTreeNode(node);
    } else if (d.path.startsWith(oldPrefix)) {
      // 子ノード: パスの接頭辞を書き換え
      const childOldPath = d.path;
      const childNewPath = newPath + d.path.substring(oldPath.length);
      if (typeof _unregisterTreeNode === 'function') _unregisterTreeNode(node, childOldPath);
      // 旧パスキーの色を新パスキーに移行（file_id キーがあればそちらは不変）
      if (colors[d.path]) { colors[childNewPath] = colors[d.path]; delete colors[d.path]; colorsChanged = true; }
      // 子ノードの file_id キャッシュも更新
      if (d.file_id) _registerFileId(childNewPath, d.file_id);
      d.path = childNewPath;
      node.dataset.path = childNewPath;
      if (typeof _registerTreeNode === 'function') _registerTreeNode(node);
    } else {
      continue;
    }
  }

  if (typeof _folderApplyRename === 'function') _folderApplyRename(oldPath, newPath, newName, fileId);

  // localStorage展開状態: 旧パスキーを新パスキーに変換（file_idキーは不変なのでスキップ）
  let expChanged = false;
  for (let i = 0; i < expanded.length; i++) {
    if (expanded[i] === oldPath) { expanded[i] = newPath; expChanged = true; }
    else if (expanded[i].startsWith(oldPrefix)) { expanded[i] = newPath + expanded[i].substring(oldPath.length); expChanged = true; }
  }
  if (expChanged) localStorage.setItem('outliner-expanded', JSON.stringify(expanded));

  // ノード色: 旧パスキーを新パスキーに変換
  if (colors[oldPath]) { colors[newPath] = colors[oldPath]; delete colors[oldPath]; colorsChanged = true; }
  if (colorsChanged) localStorage.setItem(NODE_COLORS_KEY, JSON.stringify(colors));
  try {
    const manual = JSON.parse(localStorage.getItem(MANUAL_ORDER_KEY) || '{}');
    let manualChanged = false;
    const oldName = oldPath.split('/').pop() || oldPath;
    const oldParent = oldPath.includes('/') ? oldPath.substring(0, oldPath.lastIndexOf('/')) : '_root';
    const newParent = newPath.includes('/') ? newPath.substring(0, newPath.lastIndexOf('/')) : '_root';
    const renameOrderKeys = new Set([oldParent, newParent, _pathToFileId(oldParent), _pathToFileId(newParent)].filter(Boolean));
    Object.keys(manual).forEach(key => {
      const mappedKey = key === oldPath ? newPath : (key.startsWith(oldPrefix) ? newPath + key.substring(oldPath.length) : key);
      if (mappedKey !== key) {
        manual[mappedKey] = manual[key];
        delete manual[key];
        manualChanged = true;
      }
      if (renameOrderKeys.has(mappedKey) && Array.isArray(manual[mappedKey])) {
        const next = manual[mappedKey].map(name => name === oldName ? newName : name);
        if (next.some((name, idx) => name !== manual[mappedKey][idx])) {
          manual[mappedKey] = next;
          manualChanged = true;
        }
      }
    });
    if (manualChanged) localStorage.setItem(MANUAL_ORDER_KEY, JSON.stringify(manual));
  } catch {}
}

function _normalizeOutlinerHighlightPath(path) {
  return String(path || '')
    .trim()
    .replace(/^file:\/+/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

function _outlinerHighlightPathMatches(nodePath, targetPath) {
  const nodeKey = _normalizeOutlinerHighlightPath(nodePath);
  const targetKey = _normalizeOutlinerHighlightPath(targetPath);
  if (!nodeKey || !targetKey) return false;
  if (nodeKey === targetKey) return true;
  const nodeName = nodeKey.split('/').pop();
  const targetName = targetKey.split('/').pop();
  if (!nodeName || nodeName !== targetName) return false;
  return nodeKey.endsWith('/' + targetKey) || targetKey.endsWith('/' + nodeKey);
}

function _outlinerHighlightNodeCandidates() {
  const preferred = [...document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node')];
  const fallback = [...document.querySelectorAll('#sidebar .tree-node')]
    .filter(node => !preferred.includes(node));
  return [...preferred, ...fallback];
}

// フォルダツリーで対応ノードをハイライト（auto-link遷移・ページ復元等で使用）
function highlightOutlinerNode(targetPath, opts) {
  const selectedShortcut = document.querySelector('#body-recent .fav-item.selected, #body-favorites .fav-item.selected');
  const shortcutPath = String(window._meldexSidebarShortcutSelectionPath || '').replace(/\\/g, '/');
  if (selectedShortcut && shortcutPath && _outlinerHighlightPathMatches(shortcutPath, targetPath)) {
    // ショートカットから開いた直後の後追い表示更新で、同じ実体のツリー行へ色を移さない。
    document.querySelectorAll('.tree-node-row.active').forEach(r => r.classList.remove('active'));
    return;
  }
  document.querySelectorAll('.tree-node-row.active').forEach(r => r.classList.remove('active'));
  if (!targetPath) return;
  // 通常の「開いた項目の強調」は位置を動かさない。明示的な表示要求だけ移動できる。
  const noScroll = opts?.noScroll !== false;
  // まず既に表示されているノードを探す
  let found = _findAndHighlight(targetPath, noScroll);
  if (found) return;
  // 見つからない場合、パスを分解して親フォルダを順に展開
  if (!noScroll) _autoExpandToPath(targetPath, noScroll);
}

function _findAndHighlight(targetPath, noScroll) {
  for (const node of _outlinerHighlightNodeCandidates()) {
    const data = node._nodeData;
    const nodePath = data?.path || node.dataset?.path || '';
    if (_outlinerHighlightPathMatches(nodePath, targetPath)) {
      const row = node.querySelector('.tree-node-row');
      if (row) {
        row.classList.add('active');
        if (!noScroll) row.scrollIntoView({ block: 'nearest' });
      }
      return true;
    }
  }
  return false;
}

async function _autoExpandToPath(targetPath, noScroll) {
  // パスの各階層を上から順に展開
  const parts = targetPath.replace(/\\/g, '/').split('/');
  for (let i = 1; i <= parts.length; i++) {
    const partial = parts.slice(0, i).join('/');
    let expanded = false;
    for (const node of _outlinerHighlightNodeCandidates()) {
      const data = node._nodeData;
      const nodePath = data?.path || node.dataset?.path || '';
      if (nodePath && _outlinerHighlightPathMatches(nodePath, partial)) {
        const toggle = node.querySelector('.tree-toggle');
        if (toggle && toggle.dataset.expanded !== 'true') {
          const childrenDiv = node.querySelector(':scope > .tree-children');
          toggle.click();
          // lazy load完了を待つ（子要素が追加されるか、最大2秒）
          for (let w = 0; w < 20; w++) {
            await new Promise(r => setTimeout(r, 100));
            if (childrenDiv && childrenDiv.dataset.loaded === 'true') break;
          }
          expanded = true;
        }
        break;
      }
    }
    // 展開したら次の階層でターゲットが見つかるかチェック
    if (expanded && _findAndHighlight(targetPath, noScroll)) return;
  }
  _findAndHighlight(targetPath, noScroll);
}

/* ==============================
   フォルダごとのファイル非表示
   ============================== */
/* フィルタ / 検索 / フォルダごとの非表示は gb-outliner-search.js に分離 */
document.getElementById('outliner-tree')?.addEventListener('dragover', e => e.preventDefault());

let _outlinerKeyboardFocusSeq = 0;

function _outlinerKeyboardRow(nodeEl) {
  return nodeEl?.querySelector?.(':scope > .tree-node-row') || null;
}

function _outlinerKeyboardMarkActive() {
  window._outlinerKeyboardNavigationActiveUntil = Date.now() + 1500;
}

function _outlinerKeyboardRestoreFocus(row, focusSeq) {
  if (focusSeq && focusSeq !== _outlinerKeyboardFocusSeq) return;
  if (!row?.isConnected) return;
  const active = document.activeElement;
  if (active?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  _outlinerKeyboardMarkActive();
  try { row.focus({ preventScroll: true }); } catch {}
}
