        _outlinerMarkDropRow(row, 'inside');
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    // 印は今付けている行だけを付け替える。同じ行・同じ位置なら何も書かない（M-027。文書全体を探して外さない）
    if (!draggedNode) {
      const externalItems = _outlinerExternalDragItemsForOver(e);
      const bridgeCandidate = typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(e, 'node');
      const position = _outlinerRowDropPosition(e, row, item);
      const target = _outlinerRowDropTarget(div, item, position, rootPath);
      const hint = (externalItems.length || bridgeCandidate) && target ? showRowDropHint(e, position, externalItems, false) : null;
      if ((!externalItems.length && !bridgeCandidate) || !target || (e.altKey && position !== 'inside') || isItemLocked(target.path)
          || hint?.blocked
          || externalItems.some(source => (source.type === 'entity' && !(position === 'inside' && isDB)) || (source.linked && !e.altKey) || source.path === item.path
            || _treeNodeIsAncestor({ _nodeData: source }, { _nodeData: target }))) {
        e.dataTransfer.dropEffect = 'none';
        _outlinerMarkDropRow(row, '');
        if (!hint?.blocked && target && (externalItems.length || bridgeCandidate)) {
          (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.showDropHint?.(e, { operation: 'blocked', blocked: true,
            reason: isItemLocked(target.path) ? '編集ロック中のため、ここには置けません'
              : externalItems.some(source => source.linked) ? 'リンクファイルは移動できません（Alt＋ドラッグで別のフォルダにもリンクファイルを作れます）'
                : externalItems.some(source => source.type === 'entity') ? 'シートのトピックはフォルダへ移動できません（シート・ボードへドロップすると配置できます）'
                  : 'ここには置けません' });
        }
        _cancelOutlinerDragExpand(row);
        return;
      }
      e.dataTransfer.dropEffect = e.altKey ? 'link' : 'move';
      _outlinerMarkDropRow(row, position);
      _scheduleOutlinerDragExpand(row, toggle, position);
      return;
    }
    if ((draggedNodes || [draggedNode]).some(node => node?._nodeData?.type === 'entity')) {
      e.dataTransfer.dropEffect = 'none';
      _outlinerMarkDropRow(row, '');
      (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.showDropHint?.(e, { operation: 'blocked', blocked: true, reason: 'シートのトピックはフォルダツリー内へ移動できません' });
      return;
    }
    // Ctrl+ドラッグ中はツリー内移動を行わない（ペインで開く操作に委ねる）
    if (e.ctrlKey) { e.dataTransfer.dropEffect = 'copy'; (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.hideDropHint?.(); return; }
    // ドラッグ中のノード自体（複数選択含む）へのドロップを防止
    if (draggedNodes && draggedNodes.includes(div) || draggedNode === div) { (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.hideDropHint?.(); return; }
    e.dataTransfer.dropEffect = e.altKey && !e.shiftKey ? 'link' : 'move';
    // ドラッグ中の項目は開始時と同じ配列を使い回す（判定の使い回しが効くように）
    const internalSources = _outlinerInternalSourcesForOver();

    if (item._form_parent_path) {
      _outlinerMarkDropRow(row, 'inside');
      showRowDropHint(e, 'inside', internalSources, true);
      _cancelOutlinerDragExpand(row);
      return;
    }

    const position = _outlinerRowDropPosition(e, row, item);
    const rowHint = showRowDropHint(e, position, internalSources, true);
    if (rowHint?.blocked) { e.dataTransfer.dropEffect = 'none'; _outlinerMarkDropRow(row, ''); _cancelOutlinerDragExpand(row); return; }
    _outlinerMarkDropRow(row, position);
    _scheduleOutlinerDragExpand(row, toggle, position);
  });

  row.addEventListener('dragleave', (e) => {
    if (e.relatedTarget && row.contains(e.relatedTarget)) return;
    if (!e.relatedTarget?.closest?.('.tree-row')) (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.hideDropHint?.();
    _outlinerClearDropRow(row);
    _cancelOutlinerDragExpand(row);
  });

  row.addEventListener('drop', async (e) => {
    _cancelOutlinerDragExpand();
    (typeof MeldexDnD !== 'undefined' ? MeldexDnD : null)?.hideDropHint?.();
    if (typeof _folderCanAcceptOsDrop === 'function' && _folderCanAcceptOsDrop(e, item)) {
      e.preventDefault(); e.stopPropagation(); clearDragIndicators();
      await _outlinerImportOsDropSafely(e, item);
      return;
    }
    const topicMime = window.MeldexTopicPlacementUI?.MIME;
    if (topicMime && e.dataTransfer?.types?.includes(topicMime)) {
      e.preventDefault();
      e.stopPropagation();
      clearDragIndicators();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!draggedNode) {
      const dropTransfer = typeof MeldexDnD !== 'undefined' && MeldexDnD.snapshotDataTransfer
        ? MeldexDnD.snapshotDataTransfer(e.dataTransfer)
        : e.dataTransfer;
      // Capture the indicated position before asynchronous payload resolution or
      // dragend clears the marker. The same geometry drives dragover and drop.
      const position = _outlinerRowDropPosition(e, row, item);
      const target = _outlinerRowDropTarget(div, item, position, rootPath);
      clearDragIndicators();
      if (!target || isItemLocked(target.path)) return;
      if (position === 'inside' && isDB && typeof MeldexSheetEntryAttachments !== 'undefined') {
        clearDragIndicators();
        const handled = await MeldexSheetEntryAttachments.intakeDropToSheet(item.path, e);
        if (handled > 0) return;
      }
      const resolved = typeof MeldexDnD !== 'undefined' ? await MeldexDnD.resolveDropData(dropTransfer, 'node') : null;
      const externalItems = _outlinerExternalDragItems({ dataTransfer: dropTransfer }, resolved?.payload).filter(source => {
        const sourcePath = String(source.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const targetPath = String(target.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return source.type !== 'entity' && (!source.linked || (e.altKey && !e.shiftKey)) && sourcePath !== String(item.path || '').replace(/\\/g, '/').toLowerCase()
          && sourcePath !== targetPath && !targetPath.startsWith(sourcePath + '/');
      });
      clearDragIndicators();
      if (externalItems.length === 0) {
        if (resolved) MeldexDnD.failDrop(resolved);
        return;
      }
      const completed = e.altKey
        ? (position === 'inside' ? await _linkExternalItemsIntoOutlinerFolder(externalItems, item) : 0)
        : await _moveExternalItemsIntoOutlinerFolder(externalItems, target);
      if (resolved && completed > 0) MeldexDnD.completeDrop(resolved);
      else if (resolved) MeldexDnD.failDrop(resolved);
      return;
    }
    if ((draggedNodes || [draggedNode]).some(node => node?._nodeData?.type === 'entity')) {
      clearDragIndicators();
      showStatus('シートのトピックはフォルダツリー内へ移動できません');
      return;
    }
    // Ctrl+ドロップ: ツリー内移動を行わない（ペインで開く操作に委ねる）
    if (e.ctrlKey) { clearDragIndicators(); return; }
    if (!draggedNode || draggedNode === div) return;
    const nodes = (draggedNodes || [draggedNode])
      .filter(n => n !== div && !_treeNodeIsAncestor(n, div) && !n._nodeData?._isRoot && !(n._nodeData?.path && isItemLocked(n._nodeData.path)));
    if (nodes.length === 0) {
      // 断った理由を出す（マニュアル: ドロップできない時は理由がステータス表示される。以前は何も出なかった: 2026-11-22 M-014）
      clearDragIndicators();
      const all = draggedNodes || [draggedNode];
      const reason = all.some(n => n === div || _treeNodeIsAncestor(n, div)) ? 'フォルダをそれ自身の中へは移動できません'
        : all.some(n => n._nodeData?._isRoot) ? 'ソースフォルダそのものは移動できません'
          : all.some(n => n._nodeData?.path && isItemLocked(n._nodeData.path)) ? '編集ロック中の項目は移動できません'
            : '移動できる項目がありません';
      showStatus(reason, true);
      return;
    }
    const orderBefore = captureOutlinerSettingsHistory([SORT_SETTINGS_KEY, MANUAL_ORDER_KEY]);
    // 移動元コンテナが仮想化されていた場合、DOM移動だけでは配列側に残留するため
    // 事前に元の親コンテナを記録しておき、移動完了後に配列からも取り除く。
    const _dragSourceParents = new Map(nodes.map(n => [n, n.parentElement]));

    // Alt+D&D: フォルダリンク登録（移動ではなくリンク）
    if (e.altKey && !e.shiftKey && (isFolder || isDB)) {
      const linkItems = nodes.map(n => n._nodeData).filter(d => d?.path);
      try {
        const result = typeof addFolderLinksBatchWithHistory === 'function'
          ? await addFolderLinksBatchWithHistory(linkItems, item.path)
          : await apiPost('/folder-links/batch/add', { items: linkItems.map(d => ({ file_path: d.path })), folder_path: item.path });
        const failed = result?.failed_count || 0;
        const changed = result?.created_count || 0;
        showStatus(`${changed} 件を「${item.name}」にも表示しました${failed ? `（${failed} 件失敗）` : ''}`, failed > 0 && changed === 0);
      } catch (error) {
        showStatus('リンク登録に失敗しました' + (error?.userMessage || error?.message ? '：' + (error.userMessage || error.message) : ''), true);
      }
      clearDragIndicators();
      // リンクを置いたフォルダだけを差分で反映する（全体の読み直しをしない）
      await _outlinerSyncFoldersOrReload([item.path]);
      return;
    }

    const position = row.classList.contains('drag-over-above') ? 'above'
      : row.classList.contains('drag-over-inside') ? 'inside'
      : 'below';
    clearDragIndicators();

    if (item._form_parent_path && position !== 'inside') {
      showStatus('このシートの中、または移動先のフォルダへドロップしてください');
      return;
    }

    // ワークスペースセクションのルート行への上下ドロップは、並び替えではなく
    // ルートフォルダ外（vaultルート）への実移動になってしまうため受け付けない
    if (position !== 'inside' && item._isRoot && div.closest('#body-workspaces')) {
      showStatus('ワークスペースの中に移動する場合は、ワークスペース名の上にドロップしてください');
      return;
    }

    const targetParent = div.parentElement;

    // リンクファイルチェック
    const hasLinked = nodes.some(n => n._nodeData && n._nodeData.linked);
    if (hasLinked) {
      showStatus('リンクファイルは移動できません（Alt+D&Dでリンク先を変更）');
      return;
    }

    // 移動先フォルダを決定
    let destFolder = '';
    if (position === 'inside' && (isFolder || isDB)) {
      destFolder = item.path;
    } else {
      const virtualParentPath = window.GBOutlinerVirtualRender?.parentPathForItem(div.parentElement, item.path);
      const parentNode = div.parentElement?.closest('.tree-node');
      if (virtualParentPath !== undefined) {
        destFolder = virtualParentPath || parentNode?._nodeData?.path || '';
      } else if (parentNode) {
        destFolder = parentNode._nodeData?.path || '';
      } else if (div.closest('#body-home') && _homeFolderPath) {
        destFolder = _homeFolderPath;
      } else {
        destFolder = '';
      }
    }
    // 移動先のフォルダの名前の変更が保存中なら、終わるのを待って新しい場所へ移動する（2026-11-24 利用者の報告）。
    if (destFolder && typeof _outlinerAwaitPendingRenameForTarget === 'function') {
      try { destFolder = await _outlinerAwaitPendingRenameForTarget(destFolder); }
      catch (error) { showStatus(String(error?.message || '移動先の名前の変更を確認できません'), true); return; }
    }
    if (destFolder && isItemLocked(destFolder)) {
      showStatus('編集ロック中のフォルダには移動できません', true);
      return;
    }

    // シートの中に置けるのはエントリだけ。ボード・シナリオ・画像などを
    // 落とすと「シートの中にボードがある」状態になるため、通常移動ではなく
    // シート全ファイル取込（MeldexSheetEntryAttachments）へルーティングしてエントリ化する。
    if (position === 'inside' && isDB) {
      const nonEntries = nodes.filter(n => !_outlinerItemFitsInSheet(n._nodeData));
      const reference = !e.shiftKey && !(typeof _folderDropHasStructuralSource === 'function'
        && _folderDropHasStructuralSource(nodes.map(n => n._nodeData)));
      if (e.altKey || reference || nonEntries.length > 0) {
        if (typeof MeldexSheetEntryAttachments !== 'undefined') {
          await MeldexSheetEntryAttachments.intakeDropToSheet(item.path, e);
          return;
        }
      }
    }


    // API移動を先に実行し、成功したノードのみDOMを更新（失敗時にDOMが先行するのを防ぐ）
    // フォルダをまたぐ移動の履歴の枠はドロップの時点で取る（移動の往復とツリーの読み直しの前に Ctrl+Z を押すと、
    // 移動ではなくその前の操作が取り消されていた: 2026-11-22 M-014 フォルダツリー網羅テスト）。
    const crossesFolders = nodes.some(n => {
      const path = n._nodeData?.path || '';
      return path && path.substring(0, Math.max(0, path.lastIndexOf('/'))) !== destFolder;
    });
    const moveReservation = crossesFolders && typeof historyReserve === 'function'
      ? historyReserve(`フォルダツリー: ${nodes.length} 件を移動`, '')
      : null;
    const pendingMoves = new Map();
    const finishPendingMove = (node, failed) => {
      const pending = pendingMoves.get(node);
      if (!pending) return;
      node.dataset.path = pending.path;
      node.inert = pending.inert;
      node.removeAttribute('aria-busy');
      if (failed && pending.parent?.isConnected) {
        pending.parent.insertBefore(node, pending.next?.parentElement === pending.parent ? pending.next : null);
      }
      pendingMoves.delete(node);
    };
    if (crossesFolders) nodes.forEach(node => pendingMoves.set(node, {
      path: node.dataset.path, parent: node.parentElement, next: node.nextSibling, inert: node.inert,
    }));
    // フォルダをまたぐ移動は、保存の往復を待たずに先に移動先へ行を移す（app/AGENTS.md の0.3秒。以前は保存の往復と
    // 読み直しの後に出て0.4秒を超えていた: 2026-11-22 M-014 横断の検査）。移動先が読み込み済みで仮想化していない時だけ。
    // 保存の後の差分の反映（下の _outlinerSyncFoldersOrReload）が、成功・失敗のどちらでも保存先の状態へ揃える。
    if (crossesFolders) {
      // フォルダの中へ落とした時は、そのフォルダを開く（以前の全体の読み直しと同じ見え方。閉じていれば開き、
      // 未読込なら読み込みを始める＝保存の往復と並行して読み込む）
      if (position === 'inside' && (isFolder || isDB) && toggle && childrenDiv) {
        if (childrenDiv.dataset.loaded === 'true') {
          childrenDiv.classList.remove('collapsed');
          toggle.classList.add('expanded');
          toggle.dataset.expanded = 'true';
          saveExpandedState(item.path, true);
        } else if (toggle.dataset.expanded !== 'true') {
          toggle.click();
        }
      }
      const optimisticContainer = position === 'inside' && (isFolder || isDB) ? childrenDiv : div.parentElement;
      const containerReady = () => optimisticContainer && optimisticContainer.isConnected && optimisticContainer.classList.contains('tree-children')
        && optimisticContainer.dataset.loaded === 'true' && optimisticContainer.dataset.virtual !== 'true'
        && !optimisticContainer.classList.contains('collapsed');
      const placeOptimistically = () => {
        nodes.forEach(n => {
          if (!pendingMoves.has(n)) return;
          if (!n.isConnected || !n.parentElement || n.parentElement.dataset.virtual === 'true' || n.contains(optimisticContainer)) return;
          if (n.parentElement === optimisticContainer) return;
          // 開いたフォルダの一覧に同じ名前の行が既に出ていれば（保存の往復が先に終わった）、重ねて置かない
          const name = n._nodeData?.name;
          if (name && Array.from(optimisticContainer.children).some(child => child !== n && child._nodeData?.name === name)) return;
          if (position === 'inside') optimisticContainer.appendChild(n);
          else if (position === 'above') optimisticContainer.insertBefore(n, div);
          else optimisticContainer.insertBefore(n, div.nextSibling);
          // 表示だけを先に移す。保存先や開いたエディタの参照は成功後に更新する。
          // 確定前の行は操作不可にし、失敗時は元の位置とパスへ戻す。
          const oldPath = pendingMoves.get(n).path || '';
          n.dataset.path = destFolder + '/' + oldPath.slice(oldPath.lastIndexOf('/') + 1);
          n.inert = true;
          n.setAttribute('aria-busy', 'true');
          if (!n._outlinerPendingMoveGuard) {
            n._outlinerPendingMoveGuard = true;
            const guard = event => {
              if (!n.inert || n.getAttribute('aria-busy') !== 'true') return;
              if (event.type === 'keydown' && (event.ctrlKey || event.metaKey) && /^[zy]$/i.test(event.key)) return;
              event.preventDefault(); event.stopImmediatePropagation();
            };
            ['click', 'dblclick', 'contextmenu', 'dragstart', 'keydown'].forEach(type => n.addEventListener(type, guard, true));
          }
        });
      };
      if (containerReady()) {
        placeOptimistically();
      } else if (position === 'inside' && optimisticContainer && optimisticContainer.dataset.virtual !== 'true') {
        // 閉じていた・未読込のフォルダの中へ落とした時は、開いて一覧が出た時点で先に置く（保存の往復を待たない。
        // 以前はフォルダの読み込みと保存の往復の両方を待って0.3秒を超えていた: 2026-11-22 M-014）。
        const watcher = new MutationObserver(() => {
          if (!containerReady()) return;
          watcher.disconnect();
          placeOptimistically();
        });
        watcher.observe(optimisticContainer, { attributes: true, attributeFilter: ['data-loaded', 'class', 'data-virtual'] });
        setTimeout(() => watcher.disconnect(), 3000);
      }
    }
    (async () => {
      const placement = { ..._outlinerRowDropTarget(div, item, position, rootPath), path: destFolder };
      let siblings = null;
      if (crossesFolders) {
        try { siblings = await _outlinerDropSiblings(placement); }
        catch (error) { [...pendingMoves.keys()].forEach(n => finishPendingMove(n, true)); showStatus('移動先を確認できませんでした: ' + error.message, true); return; }
      }
      const moved = [];
      const movedItems = [];
      let movedAcrossFolders = false;
      let processed = 0;
      const failures = [];
      const progressToken = window.MeldexImportProgress?.beginOperation?.('ファイルを移動中', nodes.length, { delayMs: 0, kind: 'file-move' });
      for (const n of nodes) {
        const dragData = n._nodeData;
        if (!dragData || !dragData.path) {
          finishPendingMove(n, true);
          moved.push(n);
          processed += 1;
          window.MeldexImportProgress?.updateOperation?.(processed, null, progressToken);
          continue;
        }
        const srcFolder = dragData.path.includes('/') ? dragData.path.substring(0, dragData.path.lastIndexOf('/')) : '';
        if (destFolder === srcFolder) {
          finishPendingMove(n, false);
          moved.push(n);
          movedItems.push({ ...dragData, oldPath: dragData.path });
          processed += 1;
          window.MeldexImportProgress?.updateOperation?.(processed, null, progressToken);
          continue;
        }
        movedAcrossFolders = true;
        let moveCommitted = false;
        try {
          await _outlinerAwaitPendingRename(dragData);
          const oldPath = dragData.path;
          const res = await apiPost('/outliner/move', {
            path: dragData.path,
            dest_folder: destFolder,
            conflict_policy: 'error',
            ...(dragData.provider_id ? { expected_provider_id: dragData.provider_id } : {}),
          });
          moveCommitted = true;
          finishPendingMove(n, false);
          moved.push(n);
          movedItems.push({ ...dragData, oldPath, path: res.new_path || oldPath,
            name: res.new_name || dragData.name, provider_id: res.provider_id || dragData.provider_id });
          if (res.new_path) {
            // Rebind save targets before any fallible DOM/view callbacks.
            if (typeof renameAppPathReferences === 'function') {
              renameAppPathReferences(oldPath, res.new_path, { preserveMountedViews: true, label: res.new_name || dragData.name, fileId: res.file_id, type: dragData.type || 'page' });
            }
            if (typeof _renameTreeNode === 'function') {
              _renameTreeNode(oldPath, res.new_path, res.new_name || dragData.name, res.file_id);
            } else {
              dragData.path = res.new_path;
              dragData.name = res.new_name || dragData.name;
              const lbl = n.querySelector('.tree-label');
              if (lbl && res.new_name) lbl.textContent = res.new_name;
            }
            window.GBOutlinerVirtualRender?.renamePath?.(oldPath, res.new_path, res.new_name || dragData.name, res.file_id);
          }
          if (typeof handleRelocateResponse === 'function') handleRelocateResponse(res);
        } catch (err) {
          if (moveCommitted) {
            // The filesystem is already committed. Do not report a failed move
            // or skip the authoritative refresh because a view callback failed.
            console.warn('[Meldex] 移動後の表示を再読み込みします', err);
            continue;
          }
          // 失敗理由（移動先が無い・使用中・ロック中等）を握りつぶさず表示する
          const reason = (err && (err.userMessage || err.message)) ? String(err.userMessage || err.message) : '';
          failures.push({ path: dragData.path, message: reason || '移動に失敗しました' });
          showStatus(`${dragData.name} の移動に失敗` + (reason ? `（${reason}）` : ''), true);
        } finally {
          finishPendingMove(n, !moveCommitted);
          processed += 1;
          window.MeldexImportProgress?.updateOperation?.(processed, null, progressToken);
        }
      }
      window.MeldexImportProgress?.finishOperation?.(progressToken, { failed: failures.length, summary: `${moved.length}件移動・${failures.length}件失敗`, details: failures });
      // フォルダをまたぐ複数移動では、各API成功後のDOMを古い親要素へ順次
      // 付け替えると、途中の再描画や親フォルダ自身の移動で表示が欠落する。
      // サーバー上の確定状態を一度だけ読み直し、部分成功も含めてツリー全体を
      // 同じスナップショットへ揃える。同一フォルダ内の並べ替えは下の局所更新を維持する。
      if (movedAcrossFolders) {
        try { _saveOutlinerDropPlacement(placement, siblings || [], movedItems); }
        catch (error) { showStatus('移動後の挿入位置を保存できませんでした: ' + error.message, true); }
        if (position === 'inside' && (isFolder || isDB)) saveExpandedState(item.path, true);
        // 移動先と移動元のフォルダだけを保存先の一覧に合わせる（全体の読み直しは差分で反映できない時だけ）。
        // 以前は毎回ツリー全体を読み直し、2件の移動で0.6秒を超えていた（2026-11-22 M-014）。
        await _outlinerSyncFoldersOrReload([destFolder, ...movedItems.map(movedItem => _outlinerParentPath(movedItem.oldPath))]);
        // ドロップで読み込みを始めた移動先は、読み込みが移動の前の一覧のことがあるので、読み終えてからもう一度合わせる
        const destChildren = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(destFolder)?.querySelector(':scope > .tree-children') : null;
        if (destChildren && destChildren.dataset.loaded !== 'true') {
          for (let waited = 0; waited < 3000 && destChildren.dataset.loaded !== 'true'; waited += 50) await new Promise(r => setTimeout(r, 50));
          if (destChildren.dataset.loaded === 'true') await _outlinerSyncFolderChildren(destFolder);
        }
        const registerMove = () => window.MeldexFileMoveHistory?.register?.(
          movedItems.map(movedItem => ({
            oldPath: movedItem.oldPath,
            newPath: movedItem.path,
            currentPath: movedItem.path,
            name: movedItem.name,
            type: movedItem.type,
            fileId: movedItem.file_id || movedItem.fileId,
            providerId: movedItem.provider_id,
          })),
          {
            label: `フォルダツリー: ${movedItems.length} 件を移動`,
            detail: `→ ${destFolder}`,
            refreshMoveFolders: true,
            refresh: () => refreshOutliner({ force: true, reason: 'outliner-tree-move-history' }),
          },
        );
        if (moveReservation) moveReservation.capture(registerMove); else registerMove();
        return;
      }
      if (moved.length === 0) return;
      const vr = window.GBOutlinerVirtualRender;
      const ensureManualSaved = saved => {
        if (saved === false) throw Object.assign(new Error('並び順を保存できませんでした。この端末の保存領域を確認してください'), { manualOrderFailure: true });
      };
      // 移動元が仮想化コンテナだった項目のDOM要素は、直接の再利用をやめて配列側から
      // 適切に後始末する（refresh()側の再マウントに新しい行要素の生成を任せる）。
      // 戻り値: 非仮想な移動先で使い回せる場合は元のDOM要素、それ以外はnull
      //         （nullの場合は呼び出し側が createTreeNodeFromBrowse で作り直す）。
      function disposeOrReuse(n) {
        const srcParent = _dragSourceParents.get(n);
        if (srcParent === targetParent) return n; // 同一コンテナ内の並べ替え: refresh()が丸ごと作り直す
        if (srcParent && vr && vr.isVirtualContainer(srcParent)) {
          const path = n._nodeData?.path;
          if (path) vr.removeFromContainer(srcParent, path);
          else { if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(n); n.remove(); }
          return null;
        }
        if (typeof _unregisterTreeSubtree === 'function') _unregisterTreeSubtree(n);
        n.remove();
        return n;
      }
      // DOM上の移動（ドロップ位置に順番通り挿入）
      if (position === 'inside' && (isFolder || isDB)) {
        if (childrenDiv.dataset.loaded === 'false') {
          moved.forEach(n => { disposeOrReuse(n); });
          if (toggle.dataset.expanded !== 'true') toggle.click();
        } else if (vr && vr.isVirtualContainer(childrenDiv)) {
          const movedData = moved.map(n => n._nodeData).filter(Boolean);
          moved.forEach(n => { disposeOrReuse(n); });
          vr.dropInto(childrenDiv, movedData);
          if (toggle.dataset.expanded !== 'true') toggle.click();
          setSortSetting(item.path, 'manual', 'asc');
          ensureManualSaved(vr.saveManualOrderFromVirtualModel(childrenDiv, item.path));
          if (!movedAcrossFolders) {
            pushOutlinerSettingsHistory('フォルダツリー: 並び順', orderBefore, item.path, [SORT_SETTINGS_KEY, MANUAL_ORDER_KEY]);
          }
        } else {
          moved.forEach(n => {
            const data = n._nodeData;
            const reusable = disposeOrReuse(n);
            childrenDiv.appendChild(reusable || createTreeNodeFromBrowse(data, rootPath));
          });
          if (toggle.dataset.expanded !== 'true') toggle.click();
          setSortSetting(item.path, 'manual', 'asc');
          ensureManualSaved(saveManualOrderFromDOM(childrenDiv, item.path));
          if (!movedAcrossFolders) {
            pushOutlinerSettingsHistory('フォルダツリー: 並び順', orderBefore, item.path, [SORT_SETTINGS_KEY, MANUAL_ORDER_KEY]);
          }
        }
      } else if (vr && vr.isVirtualContainer(targetParent)) {
        const movedPaths = moved.map(n => n._nodeData?.path).filter(Boolean);
        moved.forEach(n => { disposeOrReuse(n); });
        vr.reorderAround(targetParent, movedPaths, item.path, position);
      } else if (position === 'above') {
        moved.forEach(n => {
          const data = n._nodeData;
          const reusable = disposeOrReuse(n);
          targetParent.insertBefore(reusable || createTreeNodeFromBrowse(data, rootPath), div);
        });
      } else {
        let ref = div.nextSibling;
        moved.forEach(n => {
          const data = n._nodeData;
          const reusable = disposeOrReuse(n);
          targetParent.insertBefore(reusable || createTreeNodeFromBrowse(data, rootPath), ref);
        });
      }
      if (position !== 'inside') {
        const logicalParentPath = vr?.parentPathForItem(targetParent, item.path);
        const parentNode = targetParent.closest('.tree-node');
        const parentPath = logicalParentPath !== undefined
          ? (logicalParentPath || parentNode?._nodeData?.path || '_root')
          : (parentNode?._nodeData?.path || '_root');
        setSortSetting(parentPath, 'manual', 'asc');
        if (vr && vr.isVirtualContainer(targetParent)) {
          ensureManualSaved(vr.saveManualOrderFromVirtualModel(targetParent, parentPath));
        } else {
          ensureManualSaved(saveManualOrderFromDOM(targetParent, parentPath));
        }
        if (!movedAcrossFolders) {
          pushOutlinerSettingsHistory('フォルダツリー: 並び順', orderBefore, parentPath, [SORT_SETTINGS_KEY, MANUAL_ORDER_KEY]);
        }
      }
      if (nodes.some(node => node._nodeData?._form_parent_path)) await loadOutliner();
    })().catch(async error => {
      if (error?.manualOrderFailure && !crossesFolders) {
        for (const key of orderBefore.keys || []) {
          const value = orderBefore.storage?.[key];
          if (localStorage.getItem(key) === value) continue;
          try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch {}
        }
        await refreshOutliner({ force: true, reason: 'manual-sort-save-failed' });
      }
      // 移動の後始末（表示の読み直し・並び順の保存）の失敗も、黙らせずに原因つきで表示する
      if (typeof console !== 'undefined') {
        if (error?.manualOrderFailure) console.warn('[outliner] 並び順の保存に失敗', error);
        else console.error('[outliner] ドロップの処理に失敗', error);
      }
      if (typeof showStatus === 'function') showStatus('移動の処理に失敗しました: ' + (error?.userMessage || error?.message || error), true);
    }).finally(() => { moveReservation?.cancel(); });
  });

  _registerTreeNode(div);
  return div;
}

function clearDragIndicators() {
  _outlinerDropRowMark?.clear();
  const home = document.getElementById('body-home');
  if (home) home.style.outline = '';
  document.querySelectorAll('.drag-over-above,.drag-over-below,.drag-over-inside').forEach(el => {
    el.classList.remove('drag-over-above', 'drag-over-below', 'drag-over-inside');
  });
}

function _outlinerSheetTreeItems(item, pivotData) {
  const items = Object.keys(pivotData?.entities || {}).sort().map(name => ({
    name, type: 'entity',
    display_icon: pivotData.entities[name]?._display_icon || '',
    path: pivotData.entities[name]?._entry_path || (typeof _entityPath === 'function'
      ? _entityPath(item.path, name, pivotData) : item.path + '/' + name + (pivotData.new_format ? '.md' : '')),
    _dbPath: item.path,
    entityData: pivotData.entities[name],
  }));
  const attachmentFolder = String(pivotData?.attachment_folder || '').trim();
  if (attachmentFolder) items.unshift({ name: attachmentFolder, type: 'folder', path: item.path + '/' + attachmentFolder });
  return items;
}

/// ---- 子が多いフォルダの分割読み込み（2026-11-24） ----
// 展開した時に全件を /browse で取らず、/browse-page でページごとに取る。読み込み済みの範囲は連続した1区間で、
// 見えている範囲がその端へ近づいたら前後のページを継ぎ足す。スクロールバーなどで遠くへ飛んだ時は、
// 間を順に読まず、飛んだ先のページを位置（at）で直接取って、読み込み済みの範囲を入れ替える（末尾へ飛んでも要求は1回）。
// 読み込んでいない前後の行は高さだけ確保する。並びはサーバーの順（名前・更新日時・作成日時。手動の並びは使えない）。
const OUTLINER_PAGED_CHILDREN_PAGE = 500;
const OUTLINER_PAGED_CHILDREN_AHEAD_PX = 1500;
// 見えている範囲が読み込み済みの範囲からこの行数より離れたら、継ぎ足しではなく飛んだ先を直接取る
const OUTLINER_PAGED_CHILDREN_JUMP_ROWS = 1000;
let _outlinerPagedChildrenThreshold = 2000;
const _outlinerPagedFolders = new Set();
let _outlinerPagedCheckQueued = false;
let _outlinerPagedScrollBound = false;
const _outlinerPagedStats = { requests: 0 };

function _outlinerPagedWait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function _outlinerFetchChildrenPage(url, isCurrent) {
  // 読み取り待ちの知らせの後は、最初は短い間隔で聞き直す（読み取りは 0.2〜0.3 秒で終わることが多い）
  for (let tries = 0; ; tries += 1) {
    _outlinerPagedStats.requests += 1;
    const result = await apiFetch(url, { silentError: true });
    if (!result || result.pending !== true) return result;
    await _outlinerPagedWait(tries === 0 ? 100 : tries === 1 ? 200 : 300);
    if (isCurrent && !isCurrent()) return null;
  }
}

function _outlinerPreparePagedChildren(record, items) {
  const list = (Array.isArray(items) ? items : [])
    .filter(child => child && !(typeof isOutlinerDeletePendingPath === 'function' && isOutlinerDeletePendingPath(child.path)));
  registerFileTypes(list);
  _registerOutlinerConflictPaths(list);
  if (typeof _registerFileIds === 'function') _registerFileIds(list);
  list.forEach(child => { if (record.item.sourceId && !child.sourceId) child.sourceId = record.item.sourceId; });
  return list;
}

async function _outlinerLoadPagedFolderChildren(childrenDiv, item, folderNode, rootPath, apiSort, order, options = {}) {
  if (window.MeldexRuntimeAdapter?.isDropboxMode?.() || !item?.path) return false;
  if (globalThis.localStorage?.getItem?.('tree-layout') === 'grid') return false;
  const base = '/browse-page?path=' + encodeURIComponent(item.path) + '&sort=' + apiSort + '&order=' + order
    + (rootPath ? '&root=' + encodeURIComponent(rootPath) : '') + '&all_files=true';
  const isCurrent = () => childrenDiv.isConnected;
  let probe;
  try { probe = await _outlinerFetchChildrenPage(base + '&limit=1&at=0&form_hierarchy=true' + (options.detail ? '&detail=true' : ''), isCurrent); } catch { return false; }
  // 最後まで受信済みなら、リンク・フォームを含む同じ一覧を読み直さず通常の描画へ渡す。
  if (probe?.pending === false && probe.at_end === true && Array.isArray(probe.items)) return { items: probe.items };
  if (!probe || !(Number(probe.total) > _outlinerPagedChildrenThreshold)) return false;
  const first = await _outlinerFetchChildrenPage(base + '&limit=' + OUTLINER_PAGED_CHILDREN_PAGE + '&at=0', isCurrent);
  if (!first) return false;
  // start = 読み込み済みの範囲の先頭の位置（サーバーの並びでの番号）、fetched = サーバーから受け取った行数
  // （削除待ちで外した行も数える。次のページの位置の計算に使う）、loaded = ツリーへ足した行数。
  const record = {
    childrenDiv, item, rootPath, base, total: Number(first.total) || 0, start: 0, fetched: 0, loaded: 0,
    lastPath: '', loading: false, failedAt: 0, atEnd: false, signature: String(first.signature || ''),
  };
  const items = _outlinerPreparePagedChildren(record, first.items);
  await _appendOrVirtualizeOutlinerChildren(childrenDiv, items, rootPath, { folderItem: item, folderNode, kind: 'folder' });
  record.fetched = Array.isArray(first.items) ? first.items.length : 0;
  record.loaded = items.length;
  record.lastPath = items.length ? items[items.length - 1].path : '';
  _outlinerPagedUpdateRecord(record, first);
  childrenDiv._outlinerPagedRecord = record;
  _outlinerPagedFolders.forEach(other => { if (other.childrenDiv === childrenDiv) _outlinerPagedFolders.delete(other); });
  if (!record.atEnd) {
    _outlinerPagedFolders.add(record);
    _outlinerBindPagedScroll();
    _outlinerQueuePagedCheck();
  }
  return true;
}

// 読み込み済みの範囲の後ろに残っている行数
function _outlinerPagedTailRows(record) {
  return Math.max(0, record.total - (record.start + record.fetched));
}

function _outlinerPagedUpdateRecord(record, result) {
  if (result && Number.isFinite(Number(result.total))) record.total = Number(result.total);
  record.atEnd = record.start === 0 && _outlinerPagedTailRows(record) === 0;
  record.childrenDiv.dataset.pagedTotal = String(record.total);
  record.childrenDiv.dataset.pagedLoaded = String(record.loaded);
  record.childrenDiv.dataset.pagedStart = String(record.start);
  _outlinerReservePagedRows(record);
}

// まだ読み込んでいない続きの分の高さを確保する（スクロールバーが、読み込み済みの分ではなく全体の長さを表す）
function _outlinerReservePagedRows(record) {
  window.GBOutlinerVirtualRender?.setPendingRows?.(record.childrenDiv, _outlinerPagedTailRows(record));
}

function _outlinerBindPagedScroll() {
  if (_outlinerPagedScrollBound) return;
  const scroller = document.getElementById('tree-scroll-container');
  if (!scroller) return;
  _outlinerPagedScrollBound = true;
  scroller.addEventListener('scroll', _outlinerQueuePagedCheck, { passive: true });
  window.addEventListener('resize', _outlinerQueuePagedCheck, { passive: true });
}

function _outlinerQueuePagedCheck() {
  if (_outlinerPagedCheckQueued) return;
  _outlinerPagedCheckQueued = true;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    _outlinerPagedCheckQueued = false;
    _outlinerCheckPagedFolders();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  setTimeout(run, 60);
}

function _outlinerPagedLoadedBottom(record) {
  const vr = window.GBOutlinerVirtualRender;
  if (vr?.isVirtualContainer?.(record.childrenDiv)) {
    const bottom = vr.bottomOfItem?.(record.childrenDiv, record.lastPath);
    if (bottom != null) return bottom;
  }
  return record.childrenDiv.getBoundingClientRect().bottom;
}

// 見えている範囲に対して、次に取るもの。null = 取るものは無い。
//   { kind: 'jump', at }      読み込み済みの範囲から遠い: 飛んだ先を直接取って、範囲を入れ替える
//   { kind: 'append' }        末尾へ近い: 続きを継ぎ足す
//   { kind: 'prepend' }       先頭へ近い（前に読み込んでいない行がある）: 前を継ぎ足す
function _outlinerPagedNextStep(record) {
  const vr = window.GBOutlinerVirtualRender;
  const virtual = !!vr?.isVirtualContainer?.(record.childrenDiv);
  const tail = _outlinerPagedTailRows(record);
  const metrics = virtual ? vr.windowMetrics?.(record.childrenDiv) : null;
  if (!metrics) {
    // 仮想の一覧でない時（絞り込みで件数が少ない等）は、従来どおり末尾へ近づいたら続きを足すだけ
    if (!tail) return null;
    const scroller = document.getElementById('tree-scroll-container');
    if (!scroller || virtual) return null;
    return _outlinerPagedLoadedBottom(record) - scroller.getBoundingClientRect().bottom > OUTLINER_PAGED_CHILDREN_AHEAD_PX
      ? null : { kind: 'append' };
  }
  const row = metrics.rowHeight || 22;
  if (metrics.viewBottom < 0 || metrics.viewTop > metrics.height) return null; // 一覧が画面に掛かっていない
  const viewTop = Math.max(0, metrics.viewTop), viewBottom = Math.min(metrics.height, metrics.viewBottom);
  const jumpPx = OUTLINER_PAGED_CHILDREN_JUMP_ROWS * row;
  const jumpTo = () => {
    // 入れ替えた後は、読み込んでいない行はすべて同じ高さで並ぶ。見えている範囲の少し上から1ページ取る。
    const index = Math.floor(viewTop / row) - Math.floor(OUTLINER_PAGED_CHILDREN_PAGE / 4);
    return { kind: 'jump', at: Math.max(0, Math.min(Math.max(0, record.total - OUTLINER_PAGED_CHILDREN_PAGE), index)) };
  };
  if (tail && viewTop - metrics.loadedBottom > jumpPx) return jumpTo();
  if (record.start > 0 && metrics.loadedTop - viewBottom > jumpPx) return jumpTo();
  if (tail && metrics.loadedBottom - viewBottom <= OUTLINER_PAGED_CHILDREN_AHEAD_PX) return { kind: 'append' };
  if (record.start > 0 && viewTop - metrics.loadedTop <= OUTLINER_PAGED_CHILDREN_AHEAD_PX) return { kind: 'prepend' };
  return null;
}

function _outlinerCheckPagedFolders() {
  const scroller = document.getElementById('tree-scroll-container');
  if (!scroller) return;
  _outlinerPagedFolders.forEach(record => {
    if (!record.childrenDiv.isConnected || record.childrenDiv._outlinerPagedRecord !== record || record.atEnd) {
      if (!record.childrenDiv.isConnected || record.atEnd) _outlinerPagedFolders.delete(record);
      return;
    }
    if (record.loading || (record.failedAt && Date.now() - record.failedAt < 2000)) return;
    if (record.childrenDiv.closest('.collapsed')) return;
    const step = _outlinerPagedNextStep(record);
    if (step) void _outlinerLoadChildrenStep(record, step);
  });
}

async function _outlinerLoadChildrenStep(record, step) {
  record.loading = true;
  try {
    const isCurrent = () => record.childrenDiv.isConnected && record.childrenDiv._outlinerPagedRecord === record;
    const vr = window.GBOutlinerVirtualRender;
    const page = OUTLINER_PAGED_CHILDREN_PAGE;
    let at, limit;
    if (step.kind === 'jump') { at = step.at; limit = page; }
    else if (step.kind === 'prepend') { at = Math.max(0, record.start - page); limit = record.start - at; }
    else { at = record.start + record.fetched; limit = page; }
    const result = await _outlinerFetchChildrenPage(record.base + '&limit=' + limit + '&at=' + at, isCurrent);
    if (!result || !isCurrent()) return;
    const received = Array.isArray(result.items) ? result.items.length : 0;
    const startAt = Number.isFinite(Number(result.start)) ? Number(result.start) : at;
    const items = _outlinerPreparePagedChildren(record, result.items);
    const virtual = !!vr?.isVirtualContainer?.(record.childrenDiv);
    // 一覧が変わっていたら（他の操作で項目が増減した）、継ぎ足す位置がずれるので、受け取ったページで範囲を入れ替える
    const signature = String(result.signature || '');
    const changed = !!signature && !!record.signature && signature !== record.signature;
    record.signature = signature || record.signature;
    if (Number.isFinite(Number(result.total))) record.total = Number(result.total);
    if (virtual && (step.kind === 'jump' || changed)) {
      record.start = startAt;
      record.fetched = received;
      record.loaded = items.length;
      vr.replaceWindow(record.childrenDiv, items, record.start, _outlinerPagedTailRows(record));
    } else if (step.kind === 'prepend' && virtual) {
      record.start = startAt;
      record.fetched += received;
      record.loaded += items.length;
      vr.prependItems(record.childrenDiv, items, record.start);
    } else if (step.kind !== 'jump' && step.kind !== 'prepend') {
      if (virtual) vr.appendItems(record.childrenDiv, items);
      else await _appendOutlinerChildrenChunked(record.childrenDiv, items, record.rootPath);
      record.fetched += received;
      record.loaded += items.length;
    }
    if (items.length && step.kind !== 'prepend') record.lastPath = items[items.length - 1].path;
    _outlinerPagedUpdateRecord(record, result);
    record.failedAt = 0;
  } catch (error) {
    record.failedAt = Date.now();
    console.warn('[フォルダツリー] 続きの読み込みに失敗:', record.item.path, error);
  } finally {
    record.loading = false;
    if (!record.atEnd) _outlinerQueuePagedCheck();
  }
}

if (typeof window !== 'undefined') {
  window.MeldexOutlinerPagedChildren = {
    threshold: () => _outlinerPagedChildrenThreshold,
    setThreshold(value) { _outlinerPagedChildrenThreshold = Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 2000; },
    check: _outlinerCheckPagedFolders,
    records: () => Array.from(_outlinerPagedFolders, record => ({ path: record.item.path, total: record.total, start: record.start,
      loaded: record.loaded, atEnd: record.atEnd, loading: record.loading })),
    requests: () => _outlinerPagedStats.requests,
  };
}

const _outlinerWarmQueue = [];
const _outlinerWarmKeys = new Set();
let _outlinerWarmRunning = false;

function _scheduleOutlinerChildWarmup(container, items, rootPath) {
  // Warm one level, at most four visible branches, one local read at a time.
  // Never initiate Dropbox API downloads/migrations while merely listing rows.
  if (window.MeldexRuntimeAdapter?.isDropboxMode?.()) return;
  const nodes = new Map(Array.from(container.querySelectorAll(':scope > .tree-node'), node => [node._nodeData?.path, node]));
  let added = 0;
  for (const item of items) {
    if (added >= 4 || _outlinerWarmQueue.length >= 12) break;
    const node = nodes.get(item.path);
    if (!node || node.style.display === 'none' || item.needsMapping === true || !['folder', 'database'].includes(item.type)) continue;
    let path;
    if (item.type === 'database') path = '/pivot?path=' + encodeURIComponent(item.path) + '&tree_only=true';
    else {
      const sortCfg = getSortForFolder(item.path);
      const serverSorts = new Set(['name', 'modified', 'created']);
      const apiSort = serverSorts.has(sortCfg.sort) ? sortCfg.sort : 'name';
      const detail = !serverSorts.has(sortCfg.sort) && sortCfg.sort !== 'manual' ? '&detail=true' : '';
      path = '/browse?path=' + encodeURIComponent(item.path) + '&sort=' + apiSort + '&order=' + sortCfg.order
        + (rootPath ? '&root=' + encodeURIComponent(rootPath) : '')
        + (item.sourceId ? '&sourceId=' + encodeURIComponent(item.sourceId) : '') + detail + '&all_files=true&form_hierarchy=true';
    }
    if (_outlinerWarmKeys.has(path)) continue;
    _outlinerWarmKeys.add(path);
    _outlinerWarmQueue.push({ path, node });
    added++;
  }
  if (_outlinerWarmRunning) return;
  _outlinerWarmRunning = true;
  setTimeout(async () => {
    try {
      while (_outlinerWarmQueue.length) {
        const next = _outlinerWarmQueue.shift();
        try {
          // 子が多いフォルダは全件の読み取りを裏で始めない（開いた時にページごとに取る）
          if (next.path.startsWith('/browse?') && await _outlinerWarmTargetIsLarge(next.path)) continue;
          if (next.node.isConnected && next.node.style.display !== 'none') await apiFetch(next.path, {
            background: true, silentError: true,
            ...(next.path.startsWith('/pivot?') ? { headers: { 'X-Meldex-Tree-Preload': 'true' } } : {}),
          });
        } catch (_) { /* A foreground click retries through the normal error path. */ }
        finally { _outlinerWarmKeys.delete(next.path); }
      }
    } finally { _outlinerWarmRunning = false; }
  }, 0);
}

async function _outlinerWarmTargetIsLarge(browsePath) {
  try {
    const query = new URLSearchParams(browsePath.slice(browsePath.indexOf('?') + 1));
    const probe = await apiFetch('/browse-page?path=' + encodeURIComponent(query.get('path') || '')
      + (query.get('root') ? '&root=' + encodeURIComponent(query.get('root')) : '')
      + '&sort=' + (query.get('sort') || 'name') + '&order=' + (query.get('order') || 'asc') + '&limit=1&at=0&all_files=true',
    { background: true, silentError: true });
    return probe?.pending === true || Number(probe?.total) > _outlinerPagedChildrenThreshold;
  } catch (_) { return false; }
}

function _scheduleOutlinerSheetProjection(container, item, pivotData, rootPath, loadToken) {
  const signature = items => JSON.stringify(items.map(child => [child.path, child.type,
    child.entityData?._id || child.entityData?.topicRef || null]).sort((a, b) => a[0].localeCompare(b[0])));
  const initialSignature = signature(_outlinerSheetTreeItems(item, pivotData));
  // Navigation must paint before a migration reads/writes the entire Topic store.
  setTimeout(async () => {
    if (!container.isConnected || container._outlinerLoadToken !== loadToken) return;
    try {
      const result = await window.GbTopicLiveBridge?.migrateOpenedSheet?.(item.path, { reason: 'outliner-expand' });
      const refresh = () => {
      if (result?.ok === false || !container.isConnected || container._outlinerLoadToken !== loadToken
          || container.dataset.loaded !== 'true') return;
      if (container.querySelector('input, [contenteditable="true"]')) {
        container.addEventListener('focusout', () => setTimeout(refresh, 0), { once: true });
        return;
      }
      const lastClickedPath = treeSelection.lastClicked?._nodeData?.path;
      const restoreFocus = container.contains(document.activeElement);
      const vr = window.GBOutlinerVirtualRender;
      const currentItems = vr?.stateChildItemsFor?.(container, item.path)
        || Array.from(container.querySelectorAll(':scope > .tree-node'), node => node._nodeData).filter(Boolean);
      // A user rename/add/delete while migration was pending takes precedence.
      if (signature(currentItems) !== initialSignature) return;
      window.MeldexTopicPlacementUI?.projectSheetPivot?.(item.path, pivotData);
      const nextItems = _outlinerSheetTreeItems(item, pivotData);
      const byPath = new Map(currentItems.map(child => [child.path, child]));
      const nextPaths = new Set(nextItems.map(child => child.path));
      const merged = nextItems.map(child => {
        const existing = byPath.get(child.path);
        if (existing) { Object.assign(existing, child); return existing; }
        return child;
      });
      if (vr?.isVirtualContainer?.(container)) {
        currentItems.forEach(child => {
          if (!nextPaths.has(child.path)) vr.removeFromContainer(container, child.path);
        });
        vr.dropInto(container, merged);
      } else {
