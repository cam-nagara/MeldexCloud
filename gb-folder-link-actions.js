/**
 * Meldex Folder Paste Link Choice & Conversion Actions
 *
 * 設計方針: app/docs/folder-paste-link-choice-and-conversion-plan-2026-08-14.md
 * 責務:
 * - 貼り付け方法の選択ダイアログ（コピー／リンクファイルを作成／キャンセル）
 * - 「今後表示しない」設定と設定画面でのトグル復帰
 * - 貼り付け時の単一ヒストリー（Undo/Redo）接続
 */
(function (global) {
  'use strict';

  const STORAGE_KEY_SUPPRESS_FOLDER_PASTE_LINK_CHOICE = 'meldex_suppress_folder_paste_link_choice';

  async function refreshHistoryView(options) {
    try {
      if (typeof options.refresh === 'function') await options.refresh();
      else if (typeof _folderToolbarRefresh === 'function') await _folderToolbarRefresh();
    } catch (error) {
      return { historyWarning: '操作は反映済みですが一覧を更新できません。再読込してください' };
    }
    return true;
  }

  function _parentPath(path) {
    const normalized = _normalizePath(path);
    const slash = normalized.lastIndexOf('/');
    return slash >= 0 ? normalized.slice(0, slash) : '';
  }

  function movePayload(item, destination) {
    return {
      path: item.path,
      ...(item.provider_id ? { expected_provider_id: item.provider_id } : {}),
      dest_folder: destination,
      conflict_policy: 'error',
    };
  }

  // 表示中のフォルダパネルが、今の件数に合わない描き方のままか。分割表示は件数がしきい値を超えるフォルダだけで使う
  // （gb-folder-large.js の open）。分割表示中は表示件数が分からないので、開き直して件数で決め直す。
  function folderViewModeStaleAfterMoves() {
    const large = global.MeldexFolderLarge;
    if (!large) return false;
    if (large.active?.()) return true;
    const limit = Number(large.threshold?.());
    return Number.isFinite(limit) && limit > 0 && typeof _folderItems !== 'undefined'
      && Array.isArray(_folderItems) && _folderItems.length > limit;
  }

  function _moveOriginalStem(leaf, type) {
    const safe = String(leaf || '');
    if (['folder', 'database', 'calendar'].includes(String(type || '').toLowerCase())) return safe;
    const lower = safe.toLowerCase();
    for (const suffix of ['.mel-scenario', '.mel-board', '.mel-sheet', '.mel-form', '.mel-map']) {
      if (lower.endsWith(suffix) && safe.length > suffix.length) return safe.slice(0, -suffix.length);
    }
    const dot = safe.lastIndexOf('.');
    return dot > 0 ? safe.slice(0, dot) : safe;
  }

  function registerFileMoveHistory(records, options = {}) {
    const moves = (records || []).filter(item => item?.oldPath && item?.newPath && item.oldPath !== item.newPath)
      .map(item => {
        const oldLeaf = _normalizePath(item.oldPath).split('/').pop() || '';
        const newLeaf = _normalizePath(item.newPath).split('/').pop() || '';
        return {
          ...item,
          oldLeaf,
          renamedOnConflict: Boolean(oldLeaf && newLeaf && oldLeaf !== newLeaf),
          originalStem: _moveOriginalStem(oldLeaf, item.type || item.item?.type),
          oldParent: item.oldParent != null ? _normalizePath(item.oldParent) : _parentPath(item.oldPath),
          newParent: item.newParent != null ? _normalizePath(item.newParent) : _parentPath(item.newPath),
          currentPath: item.currentPath || item.newPath,
          providerId: item.providerId || item.item?.provider_id,
          applied: item.applied !== false,
        };
      });
    if (!moves.length || typeof historyPush !== 'function') return false;
    // 元に戻す／やり直しの間は、動かす行を処理中の表示にする（通信の前に出す）。
    // 以前は移動の往復が終わってツリーが書き換わるまで何も変わらなかった
    // （2026-12-22 実測: Cloudで初動 41〜109ms＝完了と同時）。
    const replay = async undo => {
      const clearPending = typeof _showOutlinerPathsPending === 'function'
        ? _showOutlinerPathsPending(moves.filter(move => move.applied === undo).map(move => move.currentPath)) : null;
      try { return await replayMoves(undo); }
      finally { clearPending?.(); }
    };
    const replayMoves = async undo => {
      const ordered = undo ? [...moves].reverse() : moves;
      const progress = global.MeldexImportProgress?.beginOperation?.(
        undo ? 'ファイル移動を取り消しています' : 'ファイル移動をやり直しています',
        ordered.length,
        { delayMs: 0, kind: 'file-move-history' },
      );
      const failures = [];
      const touchedFolders = new Set();
      let panelRefreshRequired = false;
      let processed = 0;
      // 件数が多い時は、戻し先のフォルダごとに、まとめての移動（/outliner/move-batch）へ分けて送る
      // （結果は1件ずつ受け取る。成功した分だけ状態を進めるのは従来と同じ）。
      const destinationOf = move => (undo ? move.oldParent : move.newParent);
      const pendingByDestination = new Map();
      ordered.forEach(move => {
        if (move.applied !== undo) return;
        const destination = destinationOf(move);
        const source = { path: move.currentPath };
        if (move.providerId) source.provider_id = move.providerId;
        move._historySource = source;
        if (!undo && move.renamedOnConflict) return;
        if (!pendingByDestination.has(destination)) pendingByDestination.set(destination, []);
        pendingByDestination.get(destination).push(source);
      });
      const movers = new Map();
      pendingByDestination.forEach((sources, destination) => {
        if (typeof _folderCreateMover === 'function') movers.set(destination, _folderCreateMover(sources, destination, { minimum: options.batchMinimum }));
      });
      let unappliedMoves = [];
      const applyMovesToView = (mover, source) => {
        if (!unappliedMoves.length || (mover?.batched && !mover.isChunkEnd(source))) return;
        const batch = unappliedMoves;
        unappliedMoves = [];
        if (typeof _folderApplyCommittedMoves === 'function') _folderApplyCommittedMoves(batch);
        if (typeof _outlinerApplyCommittedMove === 'function') {
          batch.forEach(moved => {
            if (!moved.batched) return;
            _outlinerApplyCommittedMove(moved.oldPath, moved.newPath, moved.name, moved.fileId, moved.item);
          });
        }
      };
      for (const move of ordered) {
        const expectedApplied = undo;
        if (move.applied !== expectedApplied) {
          processed += 1;
          global.MeldexImportProgress?.updateOperation?.(processed, null, progress);
          continue;
        }
        const from = move.currentPath;
        const destination = destinationOf(move);
        touchedFolders.add(_parentPath(from));
        touchedFolders.add(destination);
        const useAutoRenameRedo = !undo && move.renamedOnConflict;
        const mover = useAutoRenameRedo ? null : (movers.get(destination) || null);
        const historySource = move._historySource;
        delete move._historySource;
        try {
          let response = useAutoRenameRedo
            ? await apiPost('/outliner/move', { ...movePayload(historySource, destination), conflict_policy: 'rename' })
            : (mover && historySource
              ? await mover.post(historySource, destination)
              : await apiPost('/outliner/move', movePayload(historySource, destination)));
          let landedPath = response?.new_path || ((destination ? destination + '/' : '') + from.split('/').pop());
          if (undo && move.renamedOnConflict && move.originalStem
              && landedPath.split(/[\\/]/).pop() !== move.oldLeaf) {
            const rawKind = String(move.type || move.item?.type || '').toLowerCase();
            const renameType = ['folder', 'database', 'calendar'].includes(rawKind) ? 'folder' : 'unknown';
            const renamedBack = await apiPost('/outliner/rename', {
              old_path: landedPath,
              new_name: move.originalStem,
              type: renameType,
            }, { silentError: true }).catch(() => null);
            if (renamedBack?.ok && renamedBack.new_path) {
              if (typeof handleRelocateResponse === 'function') handleRelocateResponse(response);
              response = renamedBack;
              landedPath = renamedBack.new_path;
            }
          }
          move.currentPath = landedPath;
          touchedFolders.add(_parentPath(move.currentPath));
          if (response?.provider_id) move.providerId = response.provider_id;
          move.applied = !undo;
          try {
            if (typeof renameAppPathReferences === 'function') {
              renameAppPathReferences(from, move.currentPath, {
                preserveMountedViews: true, label: response?.new_name || move.name || move.item?.name || '',
                fileId: response?.file_id || move.fileId || move.item?.file_id,
                type: move.type || move.item?.type || 'file',
              });
            }
            if (typeof handleRelocateResponse === 'function') handleRelocateResponse(response);
            // 1件戻すごとに、開いているパネルとツリーへすぐ反映する（全部の後の読み直しまで待たせない。
            // 待たせると、取り消しの途中ではファイルが消えたままに見えていた: 2026-11-24 利用者の報告）。
            const sameFilename = from.split(/[\\/]/).pop() === move.currentPath.split(/[\\/]/).pop();
            // 「両方残す」で別名になった移動を戻した時は、元の名前で表示する。以前はツリーからの移動だと、
            // ファイルは元の名前へ戻るのに、行の表示は別名（○○_0001）のままだった。
            const backToOriginalName = undo && move.currentPath.split(/[\\/]/).pop() === move.oldLeaf;
            const label = ((sameFilename || backToOriginalName) && move.item?.name)
              || (backToOriginalName && move.renamedOnConflict && move.originalName)
              || response?.new_name || move.name || '';
            const resolvedFileId = response?.file_id || move.fileId || move.item?.file_id;
            // まとめて送った分は、塊ごとに1回だけ表示へ反映する（ツリーは最後に戻し先・戻し元のフォルダを読み直す）
            unappliedMoves.push({ oldPath: from, newPath: move.currentPath, name: label, fileId: resolvedFileId,
              batched: !!mover?.batched,
              item: { ...(move.item || {}), name: label, type: move.type || move.item?.type || 'file',
                path: move.currentPath, provider_id: move.providerId } });
            applyMovesToView(mover, historySource);
            if (!mover?.batched && typeof _outlinerApplyCommittedMove === 'function') {
              _outlinerApplyCommittedMove(from, move.currentPath, label, resolvedFileId,
                { ...(move.item || {}), type: move.type || move.item?.type || 'file', provider_id: move.providerId });
            }
          } catch (error) {
            panelRefreshRequired = true;
            console.warn('[Meldex] 履歴操作後のパス更新に失敗しました', error);
          }
        } catch (error) {
          failures.push({ path: from, error });
          if (mover?.batched && mover.isChunkEnd(historySource)) applyMovesToView(null, null);
        }
        processed += 1;
        global.MeldexImportProgress?.updateOperation?.(processed, null, progress);
      }
      applyMovesToView(null, null);
      // 移動はここで終わっている。一覧の照合を待たずに結果を出す。
      global.MeldexImportProgress?.finishOperation?.(progress, {
        failed: failures.length,
        label: undo ? 'ファイル移動の取り消し' : 'ファイル移動のやり直し',
        summary: undo ? `${processed - failures.length}件を元の場所へ戻しました` + (failures.length ? `・${failures.length}件は戻せませんでした` : '')
          : `${processed - failures.length}件をもう一度移動しました` + (failures.length ? `・${failures.length}件は移動できませんでした` : ''),
        details: failures,
      });
      const uncertain = [...movers.values()].some(mover => mover.uncertain)
        || failures.some(item => !Number(item.error?.status || item.error?.httpStatus));
      // 表示中のフォルダの描き方（大きなフォルダの分割表示／従来の描き方）が、移動の後の件数と合わなくなった時は、
      // 差分の反映で済ませずフォルダを開き直す（件数で描き方を決め直す）。貼り付け・ドロップと同じ扱い。
      // 以前は数百件の取り消しで移動先が1件になっても分割表示のまま残り、やり直しでしきい値を超えても
      // 従来の描き方のままだった（M-032 段階1）。
      const panelModeStale = folderViewModeStaleAfterMoves();
      const panelUpdated = !panelRefreshRequired && failures.length === 0 && typeof _folderApplyCommittedMoves === 'function'
        && (typeof _folderBrowseIncomplete === 'undefined' || !_folderBrowseIncomplete)
        && !global._archiveBrowseContext
        && !panelModeStale
        && (typeof isFolderSubfolderContentsEnabled !== 'function' || !isFolderSubfolderContentsEnabled());
      const reconcile = async () => {
        let refreshed = false;
        if (options.refreshMoveFolders && !uncertain && typeof _outlinerTrySyncMoveFolders === 'function') {
          try { refreshed = await _outlinerTrySyncMoveFolders([...touchedFolders], { panelUpdated }); }
          catch (error) { console.warn('[Meldex] 履歴後の一覧差分を反映できませんでした', error); }
        }
        return refreshed || await refreshHistoryView(options);
      };
      // The panel already shows every committed move. Confirming the listings
      // reads each touched folder again (a Dropbox round trip each in Cloud,
      // once its short listing cache has expired), so it follows the result
      // instead of holding the Undo/Redo and the history buttons.
      if (panelUpdated && !uncertain) {
        void reconcile().then(outcome => {
          if (outcome?.historyWarning && typeof showStatus === 'function') showStatus(outcome.historyWarning, true);
        }, error => console.warn('[Meldex] 履歴後の一覧の照合に失敗しました', error));
        return true;
      }
      const refreshOutcome = await reconcile();
      if (refreshOutcome?.historyWarning && typeof showStatus === 'function') showStatus(refreshOutcome.historyWarning, true);
      if (failures.length) throw new Error(`${failures.length}件の移動に失敗しました。成功分は保持し、残りを再試行できます`);
      // 共通履歴は戻り値の historyWarning を最後の表示に使う。返さないと「↩ 操作名」で
      // 上書きされ、一覧を更新できなかったことが利用者に伝わらない。
      return refreshOutcome;
    };
    historyPush(
      options.label || `ファイル移動: ${moves.length} 件`,
      () => replay(true),
      () => replay(false),
      options.scope || '',
      options.detail || `${moves.length} 件`,
    );
    return true;
  }

  function isFolderPasteLinkChoiceSuppressed() {
    try {
      return localStorage.getItem(STORAGE_KEY_SUPPRESS_FOLDER_PASTE_LINK_CHOICE) === 'true';
    } catch (_) {
      return false;
    }
  }

  function setFolderPasteLinkChoiceSuppressed(suppressed) {
    try {
      if (suppressed) {
        localStorage.setItem(STORAGE_KEY_SUPPRESS_FOLDER_PASTE_LINK_CHOICE, 'true');
      } else {
        localStorage.removeItem(STORAGE_KEY_SUPPRESS_FOLDER_PASTE_LINK_CHOICE);
      }
    } catch (_) {}
  }

  function _normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function shouldPromptFolderPasteChoice(items, destFolder, clipMode) {
    if (clipMode === 'cut') return false;
    if (isFolderPasteLinkChoiceSuppressed()) return false;
    if (!items || !items.length || !destFolder) return false;
    const folderKey = path => {
      let key = _normalizePath(path);
      const vault = _normalizePath(typeof state !== 'undefined' ? state.vaultPath : '');
      // Windowsの保存先に限って相対表記を解決する。Cloudの仮想ルート・別の共有領域を末尾だけで同一視しない。
      if (/^(?:[a-z]:\/|\/\/)/i.test(vault)) {
        if (key && !/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(key)) key = vault + '/' + key;
        if (/^(?:[a-z]:\/|\/\/)/i.test(key)) key = key.toLowerCase();
      }
      return key;
    };
    const normDest = folderKey(destFolder);
    // 同一フォルダ内への貼り付け（複製）はダイアログを出さず通常コピー
    const allSameFolder = items.every(item => {
      const parent = _normalizePath(item.parent || (item.path ? item.path.split(/[\\/]/).slice(0, -1).join('/') : ''));
      return folderKey(parent) === normDest;
    });
    if (allSameFolder) return false;
    return true;
  }

  async function showFolderPasteChoiceModal(options = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (choice, suppress = false) => {
        if (settled) return;
        settled = true;
        resolve({ choice, suppress });
      };

      const title = '貼り付け方法を選択';
      const body = document.createElement('div');
      body.className = 'folder-paste-choice-body';

      const p1 = document.createElement('p');
      p1.textContent = 'リンクなら容量を増やさず、同じファイルを複数のフォルダに置けます。';
      p1.style.margin = '0';

      const p2 = document.createElement('p');
      p2.textContent = 'どこから開いても同じ元ファイルを編集します。別々に編集する場合はコピーしてください。';
      p2.style.margin = '0';

      const p3 = document.createElement('p');
      p3.textContent = 'Alt＋ドラッグでもリンクファイルを作れます。';
      p3.style.cssText = 'margin:0;font-size:12px;color:var(--fg2);';

      const checkLabel = document.createElement('label');
      checkLabel.className = 'gb-check folder-paste-choice-check';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.id = 'folder-paste-link-suppress-check';
      const checkSpan = document.createElement('span');
      checkSpan.textContent = '今後表示しない（以後はコピー）';
      checkLabel.append(checkbox, checkSpan);

      body.append(p1, p2, p3, checkLabel);

      const footer = document.createElement('div');
      footer.className = 'folder-paste-choice-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'gb-btn gb-btn-secondary';
      cancelBtn.dataset.choice = 'cancel';
      cancelBtn.dataset.e2eId = 'folder-paste-choice-cancel';
      cancelBtn.textContent = 'キャンセル';

      const linkBtn = document.createElement('button');
      linkBtn.type = 'button';
      linkBtn.className = 'gb-btn gb-btn-secondary';
      linkBtn.dataset.choice = 'link';
      linkBtn.dataset.e2eId = 'folder-paste-choice-link';
      linkBtn.textContent = 'リンクファイルを作成';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'gb-btn gb-btn-primary';
      copyBtn.dataset.choice = 'copy';
      copyBtn.dataset.e2eId = 'folder-paste-choice-copy';
      copyBtn.textContent = 'コピー';

      footer.append(cancelBtn, linkBtn, copyBtn);

      let modalController = null;

      const handleChoice = (choice) => {
        const suppress = checkbox.checked;
        if (choice !== 'cancel' && suppress) {
          setFolderPasteLinkChoiceSuppressed(true);
        }
        // 先に選んだ結果で確定してから閉じる。閉じる処理は onClose を同期で呼び、未確定なら「キャンセル」で
        // 確定してしまうため、コピー・リンクを押しても何も貼り付けられなかった（2026-11-22 M-014 フォルダツリー網羅テスト）。
        finish(choice, suppress);
        if (modalController?.close) {
          modalController.close(choice);
        }
      };

      cancelBtn.addEventListener('click', () => handleChoice('cancel'));
      linkBtn.addEventListener('click', () => handleChoice('link'));
      copyBtn.addEventListener('click', () => handleChoice('copy'));

      if (global.GBUI?.createModal) {
        modalController = global.GBUI.createModal({
          title,
          body,
          footer,
          variant: 'standard',
          geometryKey: 'folder-paste-link-choice',
          closeOnEsc: true,
          closeOnOverlay: true,
          initialFocus: copyBtn,
          onClose: () => {
            if (!settled) {
              finish('cancel', false);
            }
          },
        });
        if (modalController?.open) modalController.open();
      } else {
        const confirmed = confirm(`${title}\n\nリンクなら容量を増やさず、同じファイルを複数のフォルダに置けます。\nリンクファイルを作成しますか？\n[OK] リンクファイルを作成 / [キャンセル] コピー`);
        finish(confirmed ? 'link' : 'copy', false);
      }
    });
  }

  async function executeFolderPasteWithChoice(clip, destFolder, options = {}) {
    if (!clip?.items?.length || !destFolder) return;
    // フォルダツールバーの判定は gb-folder-toolbar.js の内側にあり、ここからは見えない。メニューの
    // 「移動…」「リンクファイルを作成…」「独立コピーを作成…」「リンクファイルとして貼り付け」でも
    // 共通の編集ロックの判定で止める（M-024。止めないと本体に拒否され、理由が画面に出なかった）。
    const destLocked = typeof _folderToolbarIsLockedPath === 'function'
      ? _folderToolbarIsLockedPath(destFolder)
      : (typeof isItemLocked === 'function' && isItemLocked(destFolder));
    if (destLocked) {
      if (typeof showStatus === 'function') showStatus('編集ロック中のフォルダには貼り付けできません', true);
      return;
    }

    const mode = clip.mode || 'copy';
    const items = clip.items;
    const surface = Object.hasOwn(options, 'folderSurface') ? options.folderSurface
      : (typeof _folderResolveRenderOverride === 'function' ? _folderResolveRenderOverride() : null);
    const onSurface = callback => typeof _folderOnSurface === 'function' ? _folderOnSurface(surface, callback) : callback();

    // ダイアログ表示判定。メニューで「リンクファイルとして貼り付け」「独立コピーを作成」等を選んだ時は、選んだ方法で
    // そのまま実行する（options.choice。M-024 段階1）。
    const forcedChoice = options.choice === 'link' || options.choice === 'copy' ? options.choice : '';
    if (forcedChoice === 'link' || (!forcedChoice && shouldPromptFolderPasteChoice(items, destFolder, mode))) {
      const { choice } = forcedChoice ? { choice: forcedChoice } : await showFolderPasteChoiceModal({ items, destFolder });
      if (choice === 'cancel') return;
      if (choice === 'link') {
        if (typeof addFolderLinksBatchWithHistory === 'function') {
          const refresh = typeof options.refresh === 'function' ? options.refresh : (typeof _folderToolbarRefresh === 'function' ? _folderToolbarRefresh : null);
          // This caller reconciles the changed folder after the save. Avoid an
          // earlier full-tree rebuild for every link in the batch.
          const result = await addFolderLinksBatchWithHistory(items, destFolder, { ...options, deferViewRefresh: !!refresh });
          // Read the destination only after commit, so a slow pre-save listing
          // cannot replace the newly saved link with an older snapshot.
          if (options.revealTreeDestination && typeof _outlinerRevealCopyDestination === 'function') _outlinerRevealCopyDestination(destFolder);
          if (refresh) await refresh([]);
          const created = result?.created_count || 0;
          const unchanged = result?.unchanged_count || 0;
          const failed = result?.failed_count || 0;
          let msg = '';
          if (created) msg += `${created} 件のリンクを作成しました`;
          if (unchanged) msg += (msg ? '、' : '') + `${unchanged} 件は既にリンク済みです`;
          if (failed) msg += (msg ? '、' : '') + `${failed} 件は失敗しました`;
          if (typeof showStatus === 'function') showStatus(msg || 'リンクを作成しました', failed > 0);
          return;
        }
      }
      // choice === 'copy' の場合は通常コピー処理へ進む
    }

    const reservation = typeof historyReserve === 'function'
      ? historyReserve(mode === 'cut' ? 'フォルダ: 切り取り貼り付け' : 'フォルダ: コピー貼り付け', '') : null;
    const pendingPreviews = new Map();
    let registerHistory = null;
    try {
    // cut または copy の実行
    const pastedPaths = [];
    const failed = [];
    let skipped = 0;
    const executedMoves = [];
    const executedCopies = [];
    const progress = global.MeldexImportProgress?.beginOperation?.(
      mode === 'cut' ? 'ファイルを移動中' : 'ファイルを貼り付け中',
      items.length,
      { delayMs: 0, kind: mode === 'cut' ? 'file-move' : 'file-copy' },
    );
    let processed = 0;

    // 2件以上の切り取り貼り付けは、まとめての移動（/outliner/move-batch）へ分けて送る（結果は1件ずつ受け取る）。
    // フォルダパネルへのドロップと同じ。以前は20件未満を1件ずつ送り、移動ごとに保管庫全体の後追い走査が
    // 1本ずつ走っていた（M-029 方針9）。まとめて送らない項目（同じフォルダ・自分の中・編集ロック中）は、
    // 下の1件ずつの処理が従来どおり断る。
    const cutSkip = item => {
      const parent = item.parent || (typeof _folderToolbarParentPath === 'function' ? _folderToolbarParentPath(item.path) : '');
      const destination = typeof _folderToolbarNormalizePath === 'function' ? _folderToolbarNormalizePath(destFolder) : destFolder;
      return parent === destination || (typeof _folderToolbarPathWithin === 'function' && _folderToolbarPathWithin(destFolder, item.path));
    };
    const mover = mode === 'cut' && typeof _folderCreateMover === 'function'
      ? _folderCreateMover(items, destFolder, { skip: cutSkip, minimum: 2 })
      : { batched: false, uncertain: false, post: item => apiPost('/outliner/move', movePayload(item, destFolder)), isChunkEnd: () => true, unclaimed: () => [] };
    // 表示への反映は、まとめて送った分は塊ごとに1回
    let unappliedMoves = [];
    const applyMovesToView = item => {
      if (!unappliedMoves.length || (mover.batched && !mover.isChunkEnd(item))) return;
      const moves = unappliedMoves;
      unappliedMoves = [];
      onSurface(() => {
        if (typeof _folderApplyCommittedMoves === 'function') _folderApplyCommittedMoves(moves);
      });
      if (mover.batched && typeof _outlinerApplyCommittedMove === 'function') {
        moves.forEach(move => {
          _outlinerApplyCommittedMove(move.oldPath, move.newPath, move.name, move.fileId,
            { ...(move.item || {}), type: move.type || move.item?.type || 'file', provider_id: move.providerId });
        });
      }
    };

    // 複数移動でも、最初の保存を待つ前に全対象を操作中の表示へ移す
    // （まとめて送る件数の時は行わない: 1件ごとに一覧を描き直すので、件数の2乗で遅くなる）。
    if (mode === 'cut' && !mover.batched) for (const item of items) {
      const parent = item.parent || (typeof _folderToolbarParentPath === 'function' ? _folderToolbarParentPath(item.path) : '');
      const destination = typeof _folderToolbarNormalizePath === 'function' ? _folderToolbarNormalizePath(destFolder) : destFolder;
      if (parent === destination || (typeof _folderToolbarPathWithin === 'function' && _folderToolbarPathWithin(destFolder, item.path))) continue;
      if (typeof isItemLocked === 'function' && isItemLocked(item.path)) continue;
      if (typeof _outlinerAwaitPendingRename === 'function') await _outlinerAwaitPendingRename(item);
      const finishPanel = onSurface(() => typeof _folderStagePasteMove === 'function' ? _folderStagePasteMove(item, destFolder) : null);
      const node = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(item.path) : null;
      const parentNode = typeof _folderVisibleOutlinerChildren === 'function' ? _folderVisibleOutlinerChildren(destFolder) : null;
      const finishTree = node && typeof _stageOutlinerMovePreview === 'function'
        ? _stageOutlinerMovePreview(node, parentNode || document.createDocumentFragment(), destFolder) : () => {};
      pendingPreviews.set(item, () => {
        if (!pendingPreviews.has(item)) return;
        pendingPreviews.delete(item); finishTree(true); onSurface(() => finishPanel?.());
      });
    }

    // 2件以上のコピー貼り付けは、まとめてのコピー（/outliner/copy-batch）1回で送る（M-029 方針9。以前は1件ずつ
    // /outliner/save-as を送り、1件ごとに編集ロックの取得・解除と表示の更新が走っていた）。結果は下で1件ずつ受け取り、
    // 表示へは最後に1回で反映する。自分の中へのフォルダのコピーは下の処理が従来どおり断る。
    const copyBatch = mode === 'copy' && typeof _outlinerPostCopyBatch === 'function'
      ? await _outlinerPostCopyBatch('save-as', items.filter(item => !(item.type === 'folder'
        && typeof _folderToolbarPathWithin === 'function' && _folderToolbarPathWithin(destFolder, item.path))), destFolder, { onSurface })
      : null;
    const copyOutcomes = new Map((copyBatch || []).map(outcome => [outcome.target, outcome]));
    const batchedCopyRows = [];
    for (const item of items) {
      try {
        if (item.type === 'folder' && typeof _folderToolbarPathWithin === 'function' && _folderToolbarPathWithin(destFolder, item.path)) {
          failed.push(item);
          continue;
        }
        if (mode === 'cut') {
          const itemParent = item.parent || (typeof _folderToolbarParentPath === 'function' ? _folderToolbarParentPath(item.path) : '');
          const normDest = typeof _folderToolbarNormalizePath === 'function' ? _folderToolbarNormalizePath(destFolder) : destFolder;
          if (itemParent === normDest) {
            skipped++;
            continue;
          }
          if (typeof _folderToolbarPathWithin === 'function' && _folderToolbarPathWithin(destFolder, item.path)) {
            failed.push(item);
            continue;
          }
          const oldPath = item.path;
          const finishPending = pendingPreviews.get(item) || (() => {});
          let res;
          try {
            res = await mover.post(item, destFolder);
          } finally { finishPending(); }
          try {
            if (res?.new_path && typeof renameAppPathReferences === 'function') renameAppPathReferences(oldPath, res.new_path, { preserveMountedViews: true, label: res.new_name || item.name, fileId: res.file_id, type: item.type || 'page' });
          } catch (error) { console.warn('[Meldex] 移動後のパス更新に失敗しました', error); }
          try { if (typeof handleRelocateResponse === 'function') handleRelocateResponse(res); }
          catch (error) { console.warn('[Meldex] 移動後の表示更新に失敗しました', error); }
          const newPath = res?.new_path || item.path;
          pastedPaths.push(newPath);
          executedMoves.push({ oldPath, newPath, currentPath: newPath, applied: true, item, oldParent: itemParent,
            name: res?.new_name || item.name, type: item.type, fileId: res?.file_id || item.file_id,
            providerId: res?.provider_id || item.provider_id });
          unappliedMoves.push(executedMoves[executedMoves.length - 1]);
          applyMovesToView(item);
          // ツリーは、まとめて送った時は applyMovesToView で反映し、1件ずつの時はここで即座に反映する
          if (!mover.batched && typeof _outlinerApplyCommittedMove === 'function') {
            _outlinerApplyCommittedMove(oldPath, newPath, res?.new_name || item.name, res?.file_id,
              { ...item, type: item.type || 'file', provider_id: res?.provider_id || item.provider_id });
          }
        } else {
          const outcome = copyOutcomes.get(item);
          if (outcome?.error) throw outcome.error;
          const res = outcome ? outcome.res : typeof _outlinerPostCopyWithPreview === 'function'
            ? await _outlinerPostCopyWithPreview('/outliner/save-as', { path: item.path, dest_folder: destFolder }, item, options)
            : await apiPost('/outliner/save-as', { path: item.path, dest_folder: destFolder });
          const newPath = res?.new_path || '';
          if (newPath && outcome) {
            pastedPaths.push(newPath);
            executedCopies.push({ origPath: item.path, newPath, applied: true, item });
            batchedCopyRows.push({ copy: executedCopies[executedCopies.length - 1], item: {
              path: newPath, name: res?.new_name || item.name, type: item.type } });
          } else if (newPath) {
            pastedPaths.push(newPath);
            executedCopies.push({ origPath: item.path, newPath, applied: true, item });
            try {
              onSurface(() => {
                if (typeof _folderApplySavedDropResults !== 'function') return;
                const reflected = _folderApplySavedDropResults(destFolder, [{ item: {
                  path: newPath, name: res?.new_name || item.name, type: item.type,
                } }], [], { selectPaths: pastedPaths });
                if (reflected && typeof _folderPath !== 'undefined' && typeof _folderDropPathsEqual === 'function'
                    && _folderDropPathsEqual(_folderPath, destFolder)) executedCopies[executedCopies.length - 1].panelReflected = true;
              });
            } catch (error) { console.warn('[paste] 保存済みの表示反映に失敗', error); }
          }
        }
      } catch (error) {
        if (error?.userSkippedMoveConflict) {
          skipped += 1;
        } else {
          item._pasteError = error;
          failed.push(item);
        }
        if (mover.batched && mover.isChunkEnd(item)) applyMovesToView(item);
      } finally {
        processed += 1;
        global.MeldexImportProgress?.updateOperation?.(processed, null, progress);
      }
    }
    // まとめて送ったコピーは、表示へ1回で反映する
    if (batchedCopyRows.length) {
      try {
        onSurface(() => {
          if (typeof _folderApplySavedDropResults !== 'function') return;
          const reflected = _folderApplySavedDropResults(destFolder, batchedCopyRows.map(row => ({ item: row.item })), [],
            { selectPaths: pastedPaths });
          if (reflected && typeof _folderPath !== 'undefined' && typeof _folderDropPathsEqual === 'function'
              && _folderDropPathsEqual(_folderPath, destFolder)) batchedCopyRows.forEach(row => { row.copy.panelReflected = true; });
        });
      } catch (error) { console.warn('[paste] 保存済みの表示反映に失敗', error); }
    }
    // 送ったのに結果を受け取っていない項目（通常は無い）も、移動済みなら履歴と表示へ入れる
    mover.unclaimed().forEach(({ source, res }) => {
      const newPath = res?.new_path || source.path;
      pastedPaths.push(newPath);
      executedMoves.push({ oldPath: source.path, newPath, currentPath: newPath, applied: true, item: source,
        oldParent: source.parent || '', fileId: res?.file_id || source.file_id, providerId: res?.provider_id || source.provider_id });
      unappliedMoves.push(executedMoves[executedMoves.length - 1]);
    });
    if (unappliedMoves.length) onSurface(() => {
      if (typeof _folderApplyCommittedMoves === 'function') _folderApplyCommittedMoves(unappliedMoves);
    });
    global.MeldexImportProgress?.finishOperation?.(progress, {
      failed: failed.length,
      summary: `${pastedPaths.length}件完了・${failed.length}件失敗`,
      details: failed.map(item => ({ path: item.path || item.name || '',
        message: String(item._pasteError?.userMessage || item._pasteError?.message || '処理できませんでした') })),
    });
    failed.forEach(item => { delete item._pasteError; });

    if (mode === 'cut') {
      if (typeof options.onCutResult === 'function') {
        options.onCutResult(failed);
      } else if (typeof _folderToolbarClipboard !== 'undefined') {
        _folderToolbarClipboard = failed.length ? { mode: 'cut', items: failed } : null;
      }
      const registerMoves = () => registerFileMoveHistory(executedMoves, {
        ...options,
        // 取り消し・やり直しも、貼り付けと同じく2件以上はまとめての移動で送る（フォルダパネルへのドロップと同じ。
        // 以前は1件ずつ順に送り、取り消し・やり直しだけ件数に比例して遅かった: M-029 方針9）
        batchMinimum: Number.isInteger(options.batchMinimum) ? options.batchMinimum : 2,
        label: 'フォルダ: 切り取り貼り付け',
        detail: `${executedMoves.length} 件 → ${destFolder}`,
      });
      if (reservation) registerHistory = registerMoves; else registerMoves();
    } else {
      if (executedCopies.length && typeof historyPush === 'function') {
        const registerCopies = () => _pushCreatedOutlinerItemsHistory(
          executedCopies.map(copy => ({ path: copy.newPath, type: copy.item?.type,
            kind: copy.item?.type === 'folder' ? 'folder' : 'file' })),
          'フォルダ: コピー貼り付け', '', options);
        if (reservation) registerHistory = registerCopies; else registerCopies();
      }
    }

    const refresh = typeof options.refresh === 'function' ? options.refresh : (typeof _folderToolbarRefresh === 'function' ? _folderToolbarRefresh : null);
    const panelReflected = mode === 'copy' && executedCopies.length > 0 && executedCopies.every(copy => copy.panelReflected)
      && onSurface(() => typeof _folderPath !== 'undefined' && typeof _folderDropPathsEqual === 'function' && _folderDropPathsEqual(_folderPath, destFolder)
        && executedCopies.every(copy => _folderItems.some(item => _folderDropPathsEqual(item.path, copy.newPath))));
    let moveSynced = false;
    if (mode === 'cut' && options.refreshMoveFolders && executedMoves.length && !failed.length && !mover.uncertain
        && typeof _outlinerTrySyncMoveFolders === 'function') {
      // 貼り付けで件数が大きなフォルダのしきい値を超えた時は、手元の一覧の描き直しで済ませず、開き直して
      // 見えている範囲だけ描く描き方へ切り替える（全件のカードを描いたままにしない）。
      const largeFolder = global.MeldexFolderLarge;
      const outgrewClassicView = () => !!largeFolder?.threshold && _folderItems.length > largeFolder.threshold()
        && !global.MeldexRuntimeAdapter?.isBrowserDataMode?.() && !global.MeldexRuntimeAdapter?.isDropboxMode?.();
      const movePanelReflected = onSurface(() => typeof _folderPath !== 'undefined'
        && typeof _folderDropPathsEqual === 'function' && _folderDropPathsEqual(_folderPath, destFolder)
        && !outgrewClassicView()
        && (typeof _folderBrowseIncomplete === 'undefined' || !_folderBrowseIncomplete)
        && !global._archiveBrowseContext && !global.MeldexFolderLarge?.active?.()
        && (typeof isFolderSubfolderContentsEnabled !== 'function' || !isFolderSubfolderContentsEnabled())
        && executedMoves.every(move => _folderItems.some(item => _folderDropPathsEqual(item.path, move.newPath)
          && (!move.providerId || move.providerId === item.provider_id))));
      if (movePanelReflected) {
        const touched = new Set([destFolder, ...executedMoves.map(move => _parentPath(move.oldPath))]);
        try {
          moveSynced = await _outlinerTrySyncMoveFolders([...touched], { panelUpdated: true });
          if (moveSynced) onSurface(() => {
            if (typeof renderFolderGrid === 'function' && _folderDropPathsEqual(_folderPath, destFolder)) {
              renderFolderGrid({ preserveSelectedPaths: pastedPaths.filter(Boolean) });
            }
          });
        } catch (error) {
          moveSynced = false;
          console.warn('[Meldex] 移動後の一覧差分を反映できませんでした', error);
        }
      }
    }
    // 確定したコピーは追加時に選択まで描く。選択だけのために全カードを作り直さない。
    // 履歴のrefreshは従来通り。保存直後だけ、確定したカードを保持したままツリーを照合する。
    if (refresh && !moveSynced) await refresh(pastedPaths.filter(Boolean), panelReflected ? { refreshFolder: false, treeFolders: [destFolder] } : undefined);

    if (failed.length) {
      if (typeof showStatus === 'function') showStatus((pastedPaths.length || 0) + ' 件を貼り付け、' + failed.length + ' 件は失敗しました', true);
    } else if (pastedPaths.length) {
      if (typeof showStatus === 'function') showStatus(pastedPaths.length + ' 件を貼り付けました');
    } else if (skipped) {
      if (typeof showStatus === 'function') showStatus('同じフォルダへの移動のため、変更はありません');
    }
    if (typeof updateFolderToolbarActions === 'function') updateFolderToolbarActions();
    } finally {
      try {
        [...pendingPreviews.values()].reverse().forEach(finish => finish());
      } finally {
        // Keep the reservation pending through reconciliation and its final
        // notice. A failed cut has no history entry, but still has aftercare.
        try { if (registerHistory) reservation.capture(registerHistory); }
        finally { reservation?.cancel(); }
      }
    }
  }

  async function materializeFolderLinkWithHistory(filePath, folderPath, options = {}) {
    if (!filePath || !folderPath) return null;
    const confirmed = typeof global.cfConfirm === 'function'
      ? await global.cfConfirm(`「${folderPath}」のリンクを実体化しますか？\n独立したコピーを作成し、以後は別々に編集できるようになります。`)
      : confirm('リンクを実体化しますか？');
    if (!confirmed) return null;

    const fileId = options.fileId || '';
    const ownerToken = options.ownerToken || `mat-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const payload = {
      file_path: filePath,
      folder_path: folderPath,
      file_id: fileId,
      owner_token: ownerToken,
    };

    let res = null;
    try {
      res = await apiPost('/folder-links/materialize', payload);
    } catch (err) {
      if (typeof showStatus === 'function') showStatus('実体化に失敗しました: ' + (err?.message || err || ''), true);
      return null;
    }

    const matPath = res?.materialized_path || '';
    const oldFileId = res?.old_file_id || fileId;

    if (matPath && typeof historyPush === 'function') {
      let currentMatPath = matPath;
      let removed = false;
      const undoFn = async () => {
        if (!removed) {
          await apiPost('/outliner/delete', { path: currentMatPath });
          removed = true;
        }
        const result = await apiPost('/folder-links/batch/add', {
          items: [{ file_path: filePath, file_id: oldFileId }],
          folder_path: folderPath,
          owner_token: ownerToken,
        });
        if (result?.failed_count || result?.results?.some(row => row.status === 'failed')) {
          await refreshHistoryView(options);
          throw new Error('リンクを復元できませんでした。実体の削除は完了済みで、リンク復元を再試行できます');
        }
        return refreshHistoryView(options);
      };
      const redoFn = async () => {
        const result = await apiPost('/folder-links/materialize', payload);
        currentMatPath = result?.materialized_path || currentMatPath;
        removed = false;
        return refreshHistoryView(options);
      };
      historyPush('フォルダリンク: 実体化', undoFn, redoFn, '', `${filePath} → ${matPath}`);
    }

    const refresh = typeof options.refresh === 'function' ? options.refresh : (typeof _folderToolbarRefresh === 'function' ? _folderToolbarRefresh : null);
    if (refresh) await refresh([matPath].filter(Boolean));
    if (typeof showStatus === 'function') showStatus('実体化しました（以後は別々に編集できます）');
    return res;
  }

  async function promoteFolderLinkToSourceWithHistory(filePath, folderPath, options = {}) {
    if (!filePath || !folderPath) return null;
    const confirmed = typeof global.cfConfirm === 'function'
      ? await global.cfConfirm(`物理ファイルを「${folderPath}」へ移し、元の場所にはリンクを残します。\nよろしいですか？（内容は1つのままです）`)
      : confirm('この場所をリンク元にしますか？');
    if (!confirmed) return null;

    const fileId = options.fileId || '';
    const ownerToken = options.ownerToken || `prm-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const payload = {
      file_path: filePath,
      folder_path: folderPath,
      file_id: fileId,
      owner_token: ownerToken,
    };

    let res = null;
    try {
      res = await apiPost('/folder-links/promote-to-source', payload);
    } catch (err) {
      if (typeof showStatus === 'function') showStatus('リンク元化に失敗しました: ' + (err?.message || err || ''), true);
      return null;
    }

    const newSourcePath = res?.new_source_path || '';
    const oldSourcePath = res?.old_source_path || filePath;
    const newLinkFolder = res?.new_link_folder || '';

    if (newSourcePath && typeof historyPush === 'function') {
      let currentSourcePath = newSourcePath;
      let undoFolder = newLinkFolder;
      const promote = async folder => {
        const result = await apiPost('/folder-links/promote-to-source', {
          ...payload, file_path: currentSourcePath, folder_path: folder,
          file_id: res?.file_id || fileId,
        });
        currentSourcePath = result?.new_source_path || currentSourcePath;
        if (folder === folderPath) undoFolder = result?.new_link_folder || undoFolder;
        return refreshHistoryView(options);
      };
      const undoFn = () => promote(undoFolder);
      const redoFn = () => promote(folderPath);
      historyPush('フォルダリンク: リンク元ファイル化', undoFn, redoFn, '', `${oldSourcePath} ⇄ ${newSourcePath}`);
    }

    const refresh = typeof options.refresh === 'function' ? options.refresh : (typeof _folderToolbarRefresh === 'function' ? _folderToolbarRefresh : null);
    if (refresh) await refresh([newSourcePath].filter(Boolean));
    if (typeof showStatus === 'function') showStatus('この場所をリンク元ファイルに設定しました');
    return res;
  }

  // ---- M-024 段階1: リンクファイルの印と、メニューから使う操作 --------------------------------------
  // 印の種類: リンクファイル（元ファイルを指すフォルダ内の項目）／添付ファイル（参照）（文書が参照するファイル）／
  // Meldex連携（取り込み先・自動集計先など）。アイコン・ツールチップ・読み上げ名を同じ文言にそろえる。
  function linkMarkFor(item) {
    if (!item) return null;
    if (item.contained_reference) {
      const owner = item.contained_by_name || '文書';
      return { kind: 'attachment-reference', icon: 'paperclip', label: `添付ファイル（参照）: ${owner} が参照しているファイル` };
    }
    if (item.linked) {
      return { kind: 'link-file', icon: 'link', label: 'リンクファイル: 元ファイルを指しています。開いて編集すると元ファイルが変わります' };
    }
    return null;
  }
  function integrationMarkFor(item) {
    const labels = Array.isArray(item?.feature_labels) ? item.feature_labels.filter(Boolean) : [];
    return labels.length ? { kind: 'integration', icon: 'plug', label: 'Meldex連携: ' + labels.join('、') } : null;
  }
  function createMarkElement(mark, options = {}) {
    if (!mark) return null;
    const el = document.createElement('span');
    el.className = (options.className || 'meldex-link-mark') + ' meldex-link-mark-' + mark.kind;
    el.dataset.linkMark = mark.kind;
    el.innerHTML = typeof lucide === 'function' ? lucide(mark.icon, options.size || 12) : '';
    el.title = mark.label;
    el.dataset.gbTooltip = mark.label;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', mark.label);
    return el;
  }

  function _linkActionParent(path) {
    const normalized = _normalizePath(path);
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? normalized.slice(0, index) : '';
  }
  function _linkActionClipItems(items) {
    return (Array.isArray(items) ? items : []).filter(item => item?.path).map(item => ({
      path: item.path,
      name: item.name || String(item.path).split(/[\\/]/).pop() || '',
      type: item.type || 'file',
      parent: _linkActionParent(item.path),
      linked: !!item.linked,
      file_id: item.file_id || '',
      ...(item.provider_id ? { provider_id: item.provider_id } : {}),
    }));
  }
  async function _pickDestinationFolder(title, items) {
    if (!global.GBFolderPicker?.pickFolder) {
      if (typeof showStatus === 'function') showStatus('フォルダを選べませんでした', true);
      return '';
    }
    const initial = _linkActionParent(items?.[0]?.path || '');
    let selection = null;
    try {
      selection = await global.GBFolderPicker.pickFolder({
        title, includeHome: true, includeSources: true, initialPath: initial, revealPath: initial,
      });
    } catch (error) {
      if (typeof showStatus === 'function') showStatus('フォルダを選べませんでした: ' + (error?.message || error), true);
      return '';
    }
    return selection?.path || '';
  }
  // 「移動…」: 移動先を選んで実ファイルを移動する（切り取り・貼り付けと同じ処理と履歴）
  async function moveItemsToPickedFolder(items, options = {}) {
    const targets = _linkActionClipItems(items);
    if (!targets.length) return null;
    if (targets.some(item => item.linked)) {
      if (typeof showStatus === 'function') showStatus('リンクファイルは移動できません。「このリンクファイルを外す」か「元ファイルを表示」を使ってください', true);
      return null;
    }
    const dest = options.destination || await _pickDestinationFolder('移動先のフォルダを選択', targets);
    if (!dest) return null;
    return executeFolderPasteWithChoice({ mode: 'cut', items: targets }, dest, { ...options, choice: 'copy' });
  }
  // メニューから実行したリンクファイルの作成は、権限なし・編集ロック・保存失敗の時に理由を出して止める
  // （何も作らない。同じ操作で再試行できる）。executeFolderPasteWithChoice 自体は失敗を呼出元へ返す。
  async function _linkActionReportingFailure(run) {
    try {
      return await run();
    } catch (error) {
      if (typeof showStatus === 'function') {
        showStatus('リンクファイルを作成できませんでした: ' + (error?.userMessage || error?.message || error || ''), true);
      }
      return null;
    }
  }
  // 「リンクファイルを作成…」: 作成先を選んで、元ファイルを指すリンクファイルを置く（元ファイルは動かさない）
  async function createLinkFilesInPickedFolder(items, options = {}) {
    const targets = _linkActionClipItems(items).filter(item => item.type !== 'folder');
    if (!targets.length) {
      if (typeof showStatus === 'function') showStatus('リンクファイルはファイルにだけ作成できます', true);
      return null;
    }
    const dest = options.destination || await _pickDestinationFolder('リンクファイルの作成先を選択', targets);
    if (!dest) return null;
    return _linkActionReportingFailure(() => executeFolderPasteWithChoice({ mode: 'copy', items: targets }, dest, { ...options, choice: 'link' }));
  }
  // 「独立コピーを作成…」: 作成先を選んで、元とは別々に編集できるコピーを作る
  async function createIndependentCopiesInPickedFolder(items, options = {}) {
    const targets = _linkActionClipItems(items);
    if (!targets.length) return null;
    const dest = options.destination || await _pickDestinationFolder('独立コピーの作成先を選択', targets);
    if (!dest) return null;
    return executeFolderPasteWithChoice({ mode: 'copy', items: targets }, dest, { ...options, choice: 'copy' });
  }
  // 「リンクファイルとして貼り付け」: コピーした項目を、貼り付け先にリンクファイルとして置く
  async function pasteClipboardAsLinkFiles(clip, destFolder, options = {}) {
    const targets = (clip?.mode === 'copy' ? clip.items || [] : []).filter(item => item?.path && item.type !== 'folder');
    if (!targets.length) {
      if (typeof showStatus === 'function') showStatus('リンクファイルとして貼り付けられるファイルがありません（コピーしたファイルだけが対象です）', true);
      return null;
    }
    return _linkActionReportingFailure(() => executeFolderPasteWithChoice({ mode: 'copy', items: targets }, destFolder, { ...options, choice: 'link' }));
  }
  // 「元ファイルを表示」: リンクファイルが指す元ファイルを、その場所のフォルダで選んで見せる
  async function revealLinkOriginal(item) {
    if (!item?.path || typeof openFolder !== 'function') return false;
    const parent = _linkActionParent(item.path);
    const label = parent.split('/').pop() || parent;
    return openFolder(label, parent, { selectedPath: item.path, revealInTree: true });
  }
  // 「このリンクファイルを外す」: リンクだけを外す（元ファイルは残る）
  async function removeLinkFiles(items, fallbackFolderPath, options = {}) {
    const linked = (Array.isArray(items) ? items : []).filter(item => item?.linked && !item.contained_reference);
    if (!linked.length || typeof handleDisplayedFolderLinkDelete !== 'function') return null;
    return handleDisplayedFolderLinkDelete(linked, fallbackFolderPath, options);
  }

  global.MeldexLinkMarks = Object.freeze({ linkMarkFor, integrationMarkFor, createMarkElement });

  global.MeldexFolderLinkActions = {
    moveItemsToPickedFolder,
    createLinkFilesInPickedFolder,
    createIndependentCopiesInPickedFolder,
    pasteClipboardAsLinkFiles,
    revealLinkOriginal,
    removeLinkFiles,
    isFolderPasteLinkChoiceSuppressed,
    setFolderPasteLinkChoiceSuppressed,
    shouldPromptFolderPasteChoice,
    showFolderPasteChoiceModal,
    executeFolderPasteWithChoice,
    registerFileMoveHistory,
    materializeFolderLinkWithHistory,
    promoteFolderLinkToSourceWithHistory,
    STORAGE_KEY_SUPPRESS_FOLDER_PASTE_LINK_CHOICE,
  };
  global.showFolderPasteChoiceModal = showFolderPasteChoiceModal;
  global.shouldPromptFolderPasteChoice = shouldPromptFolderPasteChoice;
  global.executeFolderPasteWithChoice = executeFolderPasteWithChoice;
  global.MeldexFileMoveHistory = Object.freeze({ register: registerFileMoveHistory });
  global.materializeFolderLinkWithHistory = materializeFolderLinkWithHistory;
  global.promoteFolderLinkToSourceWithHistory = promoteFolderLinkToSourceWithHistory;
})(typeof window !== 'undefined' ? window : globalThis);
