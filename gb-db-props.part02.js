  }

  // 制作管理シートでは、必須列を誤って削除できる導線自体を表示しない。
  if (!(typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(dbPath))) {
    items.push({ type: 'sep' });
    items.push({ label: lucide('trash2', 14) + ' 列を削除', danger: true, action: () => _deleteColumn(dbPath, propName, ctx) });
  }

  _renderColMenuItems(menu, items);

  // 列全体を避け、メニューを列の外側へ表示する。
  document.body.appendChild(menu);
  _dbPositionColumnPopup(menu, e);

  _installColHeaderMenuDismissHandlers();
}

function _getEntryNameAutoPropertyColumns(dbPath, ctx) {
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData || {};
  const allProps = Array.isArray(pivotData.properties) ? pivotData.properties : [];
  const hiddenCols = typeof getHiddenCols === 'function' ? (getHiddenCols(dbPath, { ctx }) || []) : [];
  const ordered = [];
  const add = (name) => {
    const prop = String(name || '').trim();
    if (!prop || prop === '__entity__' || ordered.includes(prop)) return;
    if (allProps.length && !allProps.includes(prop)) return;
    ordered.push(prop);
  };
  if (typeof getColOrder === 'function') (getColOrder(dbPath, { ctx }) || []).forEach(add);
  allProps.forEach(add);
  // 非表示の列も候補に出す（2026-11-21 ユーザー決定）。表示中の列の後ろに並べる。
  return [...ordered.filter(prop => !hiddenCols.includes(prop)), ...ordered.filter(prop => hiddenCols.includes(prop))];
}

function _isEntryNameAutoHiddenColumn(dbPath, ctx, prop) {
  const hiddenCols = typeof getHiddenCols === 'function' ? (getHiddenCols(dbPath, { ctx }) || []) : [];
  return hiddenCols.includes(prop);
}

// トピック名の自動生成（一括）を1件の履歴にまとめて、1回の取り消しで全部の名前を戻す（2026-11-21 ユーザー決定）。
function _pushEntryNameAutoHistory(dbPath, ctx, res) {
  if (typeof historyPush !== 'function' || !window.GbDbEntryIdentity?.rename) return;
  const renamed = (Array.isArray(res?.renamed_entries) ? res.renamed_entries : [])
    .map(info => ({
      oldName: String(info?.old_name || (typeof _dbEntityNameFromPath === 'function' ? _dbEntityNameFromPath(info?.old_path || '') : '') || ''),
      newName: String(info?.new_name || (typeof _dbEntityNameFromPath === 'function' ? _dbEntityNameFromPath(info?.new_path || '') : '') || ''),
      entryId: String(info?.entry_id || ''),
    }))
    .filter(item => item.oldName && item.newName && item.oldName !== item.newName);
  if (!renamed.length) return;
  const scope = typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath) : _dbScope(dbPath);
  const apply = async (pairs) => {
    for (const pair of pairs) {
      await window.GbDbEntryIdentity.rename({ dbPath, oldName: pair.from, newName: pair.to, entryId: pair.entryId, ctx });
    }
    if (window.GbDbEntryIdentity.reload) await window.GbDbEntryIdentity.reload(ctx, dbPath);
  };
  historyPush('トピック名を自動生成: ' + renamed.length + '件',
    () => apply(renamed.map(item => ({ from: item.newName, to: item.oldName, entryId: item.entryId }))),
    () => apply(renamed.map(item => ({ from: item.oldName, to: item.newName, entryId: item.entryId }))),
    scope);
}

function _getDefaultEntryNameAutoProperties(props) {
  const preferred = [
    '作品タイトル',
    '作品タイトル_話数',
    'ページ',
    'コマ',
    '作業対象リスト',
    '作業対象',
    '作業内容リスト',
    '作業内容',
    '作業規模リスト',
    '作業規模',
    '対象数',
  ];
  const selected = preferred.filter(name => props.includes(name));
  return selected.length ? selected : props.slice(0, Math.min(3, props.length));
}

function _showEntryNameAutoGeneratePopup({ dbPath, ctx, entityName = '', entryPath = '' } = {}) {
  const targetDbPath = dbPath || ctx?.dbPath || state.currentDbPath;
  if (!targetDbPath) return;
  if (typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(targetDbPath)) {
    showStatus('制作管理シートではトピック名の自動生成を使用できません', true);
    return;
  }
  const props = _getEntryNameAutoPropertyColumns(targetDbPath, ctx);
  if (!props.length) {
    showStatus('名前に使える列がありません', true);
    return;
  }
  document.querySelectorAll('.modal-overlay[data-e2e-id="db-entry-name-autogen-dialog"]').forEach(el => el.remove());
  const defaults = new Set(_getDefaultEntryNameAutoProperties(props));
  const scopeLabel = entryPath ? (entityName || '選択トピック') : '列全体';
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="gbm-section">
      <div class="gbm-section-label">対象</div>
      <div class="muted" data-e2e-id="db-entry-name-autogen-scope">${esc(scopeLabel)}</div>
    </div>
    <div class="gbm-section">
      <div class="gbm-section-label">名前に使う列</div>
      <div class="gb-entry-name-autogen-list" data-e2e-id="db-entry-name-autogen-columns"></div>
    </div>`;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'キャンセル';
  cancelBtn.setAttribute('aria-label', 'トピック名の自動生成をキャンセル');
  cancelBtn.dataset.e2eId = 'db-entry-name-autogen-cancel';
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'primary';
  runBtn.textContent = '生成';
  runBtn.dataset.e2eId = 'db-entry-name-autogen-run';
  const modalApi = window.GBUI.createModal({
    id: 'db-entry-name-autogen-dialog',
    title: 'トピック名を自動生成',
    body,
    footer: [cancelBtn, runBtn],
    variant: 'standard',
    extraClass: 'gbm-modal',
    geometryKey: 'db-entry-name-autogen',
    initialFocus: '[data-e2e-id="db-entry-name-autogen-run"]',
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay');
  overlay.dataset.e2eId = 'db-entry-name-autogen-dialog';
  overlay._dbEntryNameAutoModalApi = modalApi;
  modalApi.modal.classList.add('modal');
  modalApi.modal.style.maxWidth = '520px';
  modalApi.footer.classList.add('btn-row');
  const list = overlay.querySelector('.gb-entry-name-autogen-list');
  // 列ごとのチェックは列名から作る安定IDを付ける（全部同じIDだと部品を区別できない）。
  const usedPropSuffixes = new Set();
  const propE2eSuffix = (prop) => {
    const token = typeof _dbE2eToken === 'function'
      ? _dbE2eToken(prop)
      : (String(prop || '').trim().replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'item');
    let suffix = token;
    for (let n = 2; usedPropSuffixes.has(suffix); n += 1) suffix = token + '-' + n;
    usedPropSuffixes.add(suffix);
    return suffix;
  };
  props.forEach(prop => {
    const label = document.createElement('label');
    label.className = 'gbm-check-row';
    label.style.display = 'flex';
    label.style.alignItems = 'center';
    label.style.gap = '8px';
    label.style.margin = '6px 0';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = prop;
    cb.checked = defaults.has(prop);
    cb.dataset.e2eId = `db-entry-name-autogen-prop-${propE2eSuffix(prop)}`;
    const span = document.createElement('span');
    span.textContent = prop + (_isEntryNameAutoHiddenColumn(targetDbPath, ctx, prop) ? '（非表示の列）' : '');
    label.appendChild(cb);
    label.appendChild(span);
    list.appendChild(label);
  });
  cancelBtn.addEventListener('click', () => modalApi.close('cancel'));
  runBtn.addEventListener('click', async (ev) => {
    const actionButton = ev.currentTarget;
    const propertyNames = [...overlay.querySelectorAll('input[type="checkbox"]:checked')].map(el => el.value);
    if (!propertyNames.length) {
      showStatus('名前に使う列を選択してください', true);
      return;
    }
    actionButton.disabled = true;
    const oldText = actionButton.textContent;
    actionButton.textContent = '生成中...';
    try {
      const payload = { db_path: targetDbPath, property_names: propertyNames };
      if (entryPath) payload.entry_path = entryPath;
      const res = await apiPost('/entity/auto-name', payload);
      if (typeof applyDbAutoEntityRenameResponse === 'function') applyDbAutoEntityRenameResponse(res);
      _pushEntryNameAutoHistory(targetDbPath, ctx, res);
      modalApi.close('generated');
      const count = Number(res?.renamed_count || 0);
      showStatus(count ? `トピック名を自動生成しました: ${count}件` : '生成できるトピック名がありませんでした');
      if (typeof selectDatabase === 'function') {
        await selectDatabase(targetDbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true });
      } else if (typeof renderPivot === 'function') {
        renderPivot(ctx);
      }
    } catch (err) {
      showStatus('トピック名の自動生成に失敗: ' + (err?.message || err), true);
      actionButton.disabled = false;
      actionButton.textContent = oldText;
    }
  });
  modalApi.open();
}

// エントリ列の右クリックメニュー
// ギャラリー/カンバンカード右クリックメニュー
function showDbCardContextMenu(e, dbPath, entityName, propName, menuOptions = {}) {
  closeColHeaderMenu();
  const tableCtx = menuOptions?.paneContext || e?.target?.closest?.('tbody')?._meldexCtx;
  const ctx = tableCtx && !tableCtx.destroyed ? tableCtx : typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(e?.target || e?.currentTarget, { dbPath })
    : null;
  const targetDbPath = ctx?.dbPath || dbPath || state.currentDbPath;
  const productionSchemaLocked = typeof isProductionManagementSheetPath === 'function'
    && isProductionManagementSheetPath(targetDbPath);
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData;
  const entityData = pivotData?.entities?.[entityName] || null;
  const topicPlacementSource = window.MeldexTopicPlacementUI?.sheetSource?.(
    targetDbPath, entityName, entityData
  ) || null;
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  const sourceRow = e?.target?.closest?.('tr[data-entity-name], .db-tree-row[data-entity-name]');
  const rowPath = sourceRow?.dataset?.entityName === entityName ? sourceRow.dataset.meldexEntityPath : '';
  const ep = rowPath || _entityPath(targetDbPath, entityName, pivotData);
  // サブパネル内では、サブパネルで開く・チャットを開く等の
  // 右サイドバー補助操作のUIを表示しない（計画書「右サイドバー操作の制限」節）。
  const canUseRightSidebar = typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.canUseRightSidebarTools !== 'function'
    || typeof GBPaneBridge.surfaceOf !== 'function'
    || GBPaneBridge.canUseRightSidebarTools(GBPaneBridge.surfaceOf(e?.target || null));
  // 表の行ハンドル・「…」から開いた時だけ一括判定を行う（UI共通ルール §6「行の選択と一括実行」）。
  // 押した行が選択中で選択が2行以上なら、選択中のすべての行が対象。選択外なら押した1行だけ（選択は変えない）。
  // 右クリック（カード・ギャラリー・ツリー等）からは従来どおり単独のメニュー。
  const rowMenu = window.MeldexRowHandleMenu;
  const targets = (menuOptions?.anchorRect || menuOptions?.rowBatch) && ctx && typeof rowMenu?.resolveTargets === 'function'
    ? _dbRowHandleMenuTargets(ctx, sourceRow, entityName)
    : { batch: false, ids: [entityName], runs: [[entityName]], count: 1, rowId: entityName };
  const batch = !!targets.batch;
  // 押した行が選択中なら、1行だけの選択でも「一括編集」「選択を解除」を出す（旧一括操作バーと同じく1件から使える）。
  const rowSelected = batch || (!!(menuOptions?.anchorRect || menuOptions?.rowBatch) && !!ctx
    && (typeof _getSelectedEntities === 'function' ? _getSelectedEntities(ctx) : [...(ctx?._selectedEntities || [])]).includes(entityName));
  // 上部にリネーム入力欄: エントリ名変更（一括時は出さない）
  if (!batch) _addMenuRenameInput(menu, entityName, (newName) => {
    window.GbDbEntryIdentity.rename({
      dbPath: targetDbPath,
      oldName: entityName,
      newName,
      path: ep,
      ctx,
      entryId: pivotData?.entities?.[entityName]?._id || '',
    }).then(() => {
      if (typeof _dbUndoRename === 'function') _dbUndoRename(targetDbPath, entityName, newName, ctx);
      if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, targetDbPath);
      showStatus('名前を変更: ' + newName);
      if (typeof _dbRefreshEntityRenameInBackground === 'function') {
        _dbRefreshEntityRenameInBackground(ctx, targetDbPath, newName);
      } else if (typeof selectDatabase === 'function') {
        selectDatabase(targetDbPath, ctx, { silent: true });
      }
    }).catch(() => showStatus('名前の変更に失敗', true));
  }, { placeholder: 'トピック名を変更...' });
  // 依存関係プロパティの有無を確認
  const pts = getPropertyTypes(targetDbPath);
  const hasDeps = _hasDependencyPairProps(pts);
  const isXBookmarkEntry = !!pts?.['ポストID'];
  const rowTable = e?.target?.closest?.('table');
  const showManualMove = rowTable && ctx && menuOptions?.rowBatch && !productionSchemaLocked
    && typeof _dbTableUsesManualSort === 'function' && _dbTableUsesManualSort(ctx)
    && typeof _dbMoveRowsByKeyboard === 'function';
  const items = [
    ...(ctx && !productionSchemaLocked && typeof _handleInsertRowRelative === 'function' ? [
      { icon: 'arrowUp', label: '上にトピックを追加', e2eId: 'db-entry-row-add-above',
        batch: true, batchLabel: count => `上に${count}件のトピックを追加`,
        action: () => (batch ? _dbInsertRowsForTargets(ctx, targets, 'above') : _handleInsertRowRelative(ctx, entityName, 'above')) },
      { icon: 'arrowDown', label: '下にトピックを追加', e2eId: 'db-entry-row-add-below',
        batch: true, batchLabel: count => `下に${count}件のトピックを追加`,
        action: () => (batch ? _dbInsertRowsForTargets(ctx, targets, 'below') : _handleInsertRowRelative(ctx, entityName, 'below')) },
    ] : []),
    ...(showManualMove ? [-1, 1].map(direction => ({
      icon: direction < 0 ? 'arrowUp' : 'arrowDown',
      label: direction < 0 ? '上へ移動' : '下へ移動',
      e2eId: direction < 0 ? 'db-entry-row-move-up' : 'db-entry-row-move-down',
      batch: true,
      action: () => {
        if (rowTable.isConnected && !ctx.destroyed && _dbTableUsesManualSort(ctx)) {
          _dbMoveRowsByKeyboard(rowTable, sourceRow || rowTable, direction, targets.ids);
        }
      },
    })) : []),
    ...(ctx && rowSelected && typeof _showBulkEditModal === 'function' ? [
      { icon: 'pencil', label: '一括編集...', e2eId: 'db-entry-row-bulk-edit', batch: true,
        // 対象は旧一括操作バーと同じく選択した順（逆リレーションの値の並びが選択順で決まるため）。
        action: () => _showBulkEditModal((() => {
          const picked = typeof _getSelectedEntities === 'function' ? _getSelectedEntities(ctx) : [...(ctx?._selectedEntities || [])];
          const inTargets = new Set(targets.ids);
          const ordered = picked.filter(name => inTargets.has(name));
          return ordered.length === targets.ids.length ? ordered : targets.ids.slice();
        })(), ctx, {
          returnFocus: e?.target?.closest?.('.row-drag-handle') || sourceRow?.querySelector?.('.row-drag-handle') || null,
        }) },
    ] : []),
    ...(!productionSchemaLocked ? [{ icon: 'sparkles', label: 'トピック名を自動生成...', e2eId: 'db-entry-row-autoname', action: () => {
      _showEntryNameAutoGeneratePopup({ dbPath: targetDbPath, ctx, entityName, entryPath: ep });
    } }] : []),
    { type: 'sep' },
    { icon: 'panelLeft', label: 'メインパネルで開く', action: () => {
      return _dbOpenConfiguredTarget(ep, entityName, {
        ctx, dbPath: targetDbPath, sourceEl: e?.target, linkType: 'entity', targetPanel: 'main',
      });
    } },
    ...(canUseRightSidebar ? [{ icon: 'panelRight', label: 'サブパネルで開く', action: () => {
      return _dbOpenConfiguredTarget(ep, entityName, {
        ctx, dbPath: targetDbPath, sourceEl: e?.target, linkType: 'entity', targetPanel: 'right-sidebar',
      });
    } }] : []),
    ...(canUseRightSidebar ? [{ icon: 'messagesSquare', label: 'チャットを開く', action: () => {
      if (typeof openEntityChatForPath === 'function') return openEntityChatForPath(ep);
      if (typeof openFileChat === 'function') return openFileChat(ep);
    } }] : []),
    ...(isXBookmarkEntry ? [{ icon: 'refreshCw', label: 'Xからこのポストを再インポート', action: async () => {
      try {
        if (typeof window.reimportXBookmarkEntry !== 'function') throw new Error('X再インポート機能を読み込めません');
        await window.reimportXBookmarkEntry(ep);
        await selectDatabase(targetDbPath, ctx, { silent: true, skipNavPush: true });
      } catch (error) {
        showStatus('再インポートに失敗: ' + (error?.userMessage || error?.message || error), true);
      }
    } }] : []),
    { type: 'sep' },
    ...(hasDeps ? [{ icon: 'gitBranch', label: '依存トピックを作成', action: () => _createDependentEntry(targetDbPath, entityName, undefined, ctx) }] : []),
    // 1セル1値で運用するシート（制作管理）では候補値を追加できないため項目を出さない
    // （シート表・エントリ詳細パネルの＋ボタンと同じ扱い）。
    ...(propName && typeof startCellInlineAdd === 'function'
      && !(typeof hidesCandidateStatusUi === 'function' && hidesCandidateStatusUi(targetDbPath))
      ? [{ icon: 'plus', label: '候補値を追加', action: () => {
      const paneRoot = e?.target?.closest?.('.gb-pane') || document.body;
      const row = paneRoot.querySelector('tr[data-entity-name="' + MeldexEscape.cssIdent(entityName) + '"]');
      const td = row?.querySelector('td[data-prop-name="' + MeldexEscape.cssIdent(propName) + '"]');
      if (td) startCellInlineAdd(td, ep, entityName, propName);
    } }] : []),
    { icon: 'link2', label: 'パスをコピー', action: () => {
      const base = typeof state !== 'undefined' ? (state.vaultPath || '') : '';
      const copyPath = window.GBPathUtils?.resolveForClipboard?.(ep, base) ?? ep;
      return navigator.clipboard.writeText(copyPath).then(
        () => showStatus('パスをコピーしました'),
        () => showStatus('パスをコピーできませんでした', true),
      );
    }},
    ...(topicPlacementSource ? [
      { type: 'sep' },
      ...window.MeldexTopicPlacementUI.menuItems(topicPlacementSource),
    ] : []),
    { type: 'sep' },
    ...(ctx && rowSelected && typeof _clearPaneRowSelection === 'function' ? [
      { icon: 'x', label: '選択を解除', e2eId: 'db-entry-row-clear-selection', batch: true,
        action: () => _clearPaneRowSelection(ctx) },
      { type: 'sep' },
    ] : []),
    { icon: 'trash2', label: topicPlacementSource ? '元のシート行を削除' : 'トピックを削除', danger: true,
      e2eId: 'db-entry-row-delete',
      batch: typeof _bulkDeleteEntities === 'function', batchLabel: count => `${count}件のトピックを削除`,
      action: async () => {
      if (batch) return _bulkDeleteEntities(targets.ids.slice(), ctx);
      const assetId = String(entityData?.asset_id || entityData?.assetId || '');
      const authorize = async latestPath => typeof MeldexDeleteImpactWarning !== 'undefined'
        ? await MeldexDeleteImpactWarning.authorizeReversibleDelete([
            { path: latestPath || ep, kind: 'file', ...(assetId ? { assetId } : {}) },
          ])
        : { confirmed: true, operation: 'trash' };
      const entryId = String(
        entityData?._id
        || (state.currentDbPath === targetDbPath ? state.pivotData?.entities?.[entityName]?._id : '')
        || ''
      );
      try {
        const result = await window.GbDbEntryIdentity.deleteEntries({
          dbPath: targetDbPath,
          ctx,
          entries: [{ name: entityName, path: ep, entryId }],
          source: 'context-menu',
          authorize,
        });
        const response = result.responses[0];
        const calendarWarning = typeof _dbDeleteCalendarSyncWarningMessage === 'function'
          ? _dbDeleteCalendarSyncWarningMessage(response)
          : '';
        if (result.failures.length) {
          const error = result.failures[0]?.error;
          // 失敗の原因も添える（M-014 不具合29。原因の無い失敗表示では、利用者が対処を決められない）。
          const reason = error?.userMessage || error?.message || '';
          showStatus(
            (error?.resultUnknown ? '削除結果を確認できませんでした。行を元に戻しました' : '削除に失敗したため、行を元に戻しました')
              + (reason ? '（原因: ' + reason + '）' : ''),
            true
          );
        } else {
          if (typeof _dbUndoBulkDeleteEntities === 'function') {
            _dbUndoBulkDeleteEntities(targetDbPath, result.trashRefs || [], ctx);
          }
          showStatus(calendarWarning || '削除しました', !!calendarWarning);
        }
      } catch (error) {
        showStatus('削除に失敗: ' + (error?.userMessage || error?.message || error), true);
      }
    }},
  ];
  // 一括時は一括実行できる項目だけにし、先頭へ「N件を選択中」の見出しを置く。単独時は一括専用の項目を外す。
  const menuItems = typeof rowMenu?.buildItems === 'function'
    ? rowMenu.buildItems(items, targets, { unit: '件', labelE2eId: 'db-row-handle-menu-batch-label' })
    : items.filter(item => !item.batchOnly);
  menuItems.forEach(item => {
    if (item.type === 'sep' || item.type === 'separator') { const s = document.createElement('div'); s.className = 'gb-context-menu-sep'; menu.appendChild(s); return; }
    if (item.type === 'label') {
      const labelEl = document.createElement('div');
      labelEl.className = 'gb-context-menu-label';
      labelEl.setAttribute('role', 'presentation');
      if (item.e2eId) labelEl.dataset.e2eId = item.e2eId;
      labelEl.textContent = item.label;
      menu.appendChild(labelEl);
      return;
    }
    const el = document.createElement('div');
    el.className = 'gb-context-menu-item';
    if (item.e2eId) el.dataset.e2eId = item.e2eId;
    if (item.icon && typeof lucide === 'function') {
      el.innerHTML = lucide(item.icon, 14) + ' ' + item.label;
    } else {
      el.textContent = item.label;
    }
    if (item.danger) el.classList.add('danger');
    el.addEventListener('click', () => { closeColHeaderMenu(); return _dbRunMenuItemAction(item.action); });
    menu.appendChild(el);
  });
  if (batch) menu.dataset.rowBatchCount = String(targets.count);
  // positionPopup() でマウス位置基準の配置 + ビューポートクランプを一括処理
  // (既知バグ #3「手動 zoom 計算残存」の修正)
  document.body.appendChild(menu);
  // 行ハンドルのクリック（MeldexRowHandleMenu）は対象行の直下へ開く。
  const anchorRect = menuOptions?.anchorRect || { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY };
  if (menuOptions?.anchorRect) menu.dataset.e2eId = 'db-row-handle-menu';
  positionPopup(menu, anchorRect, { prefer: 'below' });
  _installColHeaderMenuDismissHandlers();
  if (menuOptions?.focusFirst) {
    const first = menu.querySelector('.gb-context-menu-item');
    if (first) { first.tabIndex = -1; first.focus({ preventScroll: true }); }
  }
  return menu;
}

// 行ハンドルメニューの対象（表示順は表の tbody の行順、選択は ctx._selectedEntities）。
function _dbRowHandleMenuTargets(ctx, sourceRow, entityName) {
  // 表示順は描画中の行ではなく、表の全行の並びから取る。仮想スクロール（大きなシート）や
  // 折りたたんだグループでは描画外の選択行があり、tbody だけだと一括の対象から漏れるため。
  const table = sourceRow?.closest?.('table');
  const fullOrder = (Array.isArray(table?._dbVirtualRows?.entityNames) && table._dbVirtualRows.entityNames)
    || (Array.isArray(ctx?._lastEntityNames) && ctx._lastEntityNames.length ? ctx._lastEntityNames : null);
  const tbody = sourceRow?.closest?.('tbody')
    || (typeof _paneEl === 'function' ? _paneEl(ctx, '#' + (ctx?.tableId || 'pivot-table'))?.querySelector?.('tbody') : null);
  const orderedIds = fullOrder
    ? fullOrder.filter(Boolean)
    : tbody
      ? [...tbody.querySelectorAll('tr[data-entity-name]')]
        .filter(row => !row.classList.contains('new-entity-row') && !row.classList.contains('group-header-row'))
        .map(row => row.dataset.entityName)
        .filter(Boolean)
      : [entityName];
  const selected = typeof _getSelectedEntities === 'function' ? _getSelectedEntities(ctx) : [...(ctx?._selectedEntities || [])];
  return window.MeldexRowHandleMenu.resolveTargets(entityName, orderedIds, selected);
}

// 連続して選択された行のまとまりごとに、まとまりの行数ぶんの新規行をまとまりの上／下へ入れる。
// 例: ①②③4⑤6⑦8 で「下に追加」→ ①②③ 新 新 新 4 ⑤ 新 6 ⑦ 新 8。
// 挿入計画は下のまとまりから順。各まとまりの仮の行を先に全部表示してから保存の完了を待つ。
async function _dbInsertRowsForTargets(ctx, targets, position) {
  const plans = window.MeldexRowHandleMenu?.planInsertions?.(targets, position) || [];
  if (!plans.length) return;
  // 並べ替え・描画・取り消し履歴を1回にまとめる（まとまりの数だけ表全体を描き直さない）。
  if (typeof _handleInsertRowsAtPlans === 'function') return _handleInsertRowsAtPlans(ctx, plans);
  for (const plan of plans) await _handleInsertRowRelative(ctx, plan.anchorId, plan.position, plan.count);
}

function _hasDependencyPairProps(pts) {
  if (!pts || typeof pts !== 'object') return false;
  return Object.values(pts).some(cfg => cfg && cfg.pairWith && cfg.relationDb === '');
}

/* 枠線設定モーダル（横線/縦線を個別にDB単位で設定） */
function showGridBorderModal(ctxOrDbPath) {
  const ctx = ctxOrDbPath && typeof ctxOrDbPath === 'object'
    ? ctxOrDbPath
    : (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const dbPath = typeof ctxOrDbPath === 'string' ? ctxOrDbPath : (ctx?.dbPath || state.currentDbPath);
  if (!dbPath) return;
  const cfg = getDbViewConfig(dbPath);
  const gridH = cfg.gridH || { width: '1px', color: '' };
  const gridV = cfg.gridV || { width: '1px', color: '' };

  const widthOptions = [
    { value: 'none', label: '非表示' },
    { value: '1px',  label: '細' },
    { value: '2px',  label: '中' },
    { value: '3px',  label: '太い' },
  ];
  const makeSelect = (id, current) => widthOptions.map(o =>
    `<option value="${o.value}"${o.value === current ? ' selected' : ''}>${o.label}</option>`
  ).join('');

  const body = document.createElement('div');
  body.innerHTML = `<div class="gbm-sections">
      <div>
        <label class="gbm-section-label">横線</label>
        <div class="gbm-section-row">
          <select id="grid-h-width" class="gb-select">
            ${makeSelect('grid-h-width', gridH.width)}
          </select>
          <label class="gbm-small-label">色:</label>
          <button type="button" id="grid-h-color" class="gb-color-swatch gb-color-swatch--field" data-color="${esc(gridH.color || '#333333')}" title="横線の色"></button>
          <button id="grid-h-color-reset" class="gbm-reset-btn">リセット</button>
        </div>
      </div>
      <div>
        <label class="gbm-section-label">縦線</label>
        <div class="gbm-section-row">
          <select id="grid-v-width" class="gb-select">
            ${makeSelect('grid-v-width', gridV.width)}
          </select>
          <label class="gbm-small-label">色:</label>
          <button type="button" id="grid-v-color" class="gb-color-swatch gb-color-swatch--field" data-color="${esc(gridV.color || '#333333')}" title="縦線の色"></button>
          <button id="grid-v-color-reset" class="gbm-reset-btn">リセット</button>
        </div>
      </div>
      <div class="gbm-preview-wrap">
        <div class="gbm-preview-label">プレビュー</div>
        <table id="grid-preview-table" class="gbm-preview-table">
          <tr><td class="gbm-preview-cell">A1</td><td class="gbm-preview-cell">B1</td><td class="gbm-preview-cell">C1</td></tr>
          <tr><td class="gbm-preview-cell">A2</td><td class="gbm-preview-cell">B2</td><td class="gbm-preview-cell">C2</td></tr>
        </table>
      </div>
    </div>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'grid-border-cancel';
  closeBtn.textContent = '閉じる';
  closeBtn.setAttribute('aria-label', '枠線設定を閉じる');
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'primary';
  applyBtn.id = 'grid-border-apply';
  applyBtn.textContent = '適用';
  const modalApi = window.GBUI.createModal({
    id: 'grid-border-dialog',
    title: '枠線設定',
    body,
    footer: [closeBtn, applyBtn],
    variant: 'standard',
    extraClass: 'gbm-modal',
    geometryKey: 'db-grid-border',
    initialFocus: '#grid-h-width',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.dataset.e2eId = 'grid-border-dialog';
  o._gridBorderModalApi = modalApi;
  modalApi.modal.classList.add('modal');
  modalApi.footer.classList.add('btn-row');
  modalApi.open();

  const hWidthSel = o.querySelector('#grid-h-width');
  const hColorInp = o.querySelector('#grid-h-color');
  const vWidthSel = o.querySelector('#grid-v-width');
  const vColorInp = o.querySelector('#grid-v-color');
  const preview = o.querySelector('#grid-preview-table');
  bindColorSwatch(hColorInp, () => getColorSwatchValue(hColorInp, gridH.color || '#333333'), (nextColor) => {
    setColorSwatchValue(hColorInp, nextColor || '#333333');
    updatePreview();
  });
  bindColorSwatch(vColorInp, () => getColorSwatchValue(vColorInp, gridV.color || '#333333'), (nextColor) => {
    setColorSwatchValue(vColorInp, nextColor || '#333333');
    updatePreview();
  });

  const updatePreview = () => {
    const hW = hWidthSel.value === 'none' ? '0' : hWidthSel.value;
    const vW = vWidthSel.value === 'none' ? '0' : vWidthSel.value;
    const hC = getColorSwatchValue(hColorInp, '#333333');
    const vC = getColorSwatchValue(vColorInp, '#333333');
    // CSS 変数で 4 辺に一括適用。td ごとの罫線はユーザー入力値由来なので
    // インライン style 属性は避けつつ setProperty で動的に渡す。
    preview.querySelectorAll('td').forEach(td => {
      td.style.setProperty('--gbm-border-h', hW + ' solid ' + hC);
      td.style.setProperty('--gbm-border-v', vW + ' solid ' + vC);
    });
  };
  updatePreview();
  hWidthSel.addEventListener('change', updatePreview);
  vWidthSel.addEventListener('change', updatePreview);

  o.querySelector('#grid-h-color-reset').addEventListener('click', () => { setColorSwatchValue(hColorInp, '#333333'); updatePreview(); });
  o.querySelector('#grid-v-color-reset').addEventListener('click', () => { setColorSwatchValue(vColorInp, '#333333'); updatePreview(); });

  closeBtn.addEventListener('click', () => modalApi.close('close-button'));
  applyBtn.addEventListener('click', () => {
    const c = getDbViewConfig(dbPath);
    const hColor = getColorSwatchValue(hColorInp, '#333333');
    const vColor = getColorSwatchValue(vColorInp, '#333333');
    c.gridH = { width: hWidthSel.value, color: hColor === '#333333' ? '' : hColor };
    c.gridV = { width: vWidthSel.value, color: vColor === '#333333' ? '' : vColor };
    saveDbViewConfig(dbPath, c, { historyLabel: 'シート表示: 枠線設定' });
    modalApi.close('apply');
    renderPivot(ctx);
  });
}

function showEntityColMenu(e, ctxOverride, dbPathOverride, menuOptions = {}) {
  closeColHeaderMenu();
  const ctx = ctxOverride || (typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(e?.target || e?.currentTarget, { dbPath: dbPathOverride || state.currentDbPath })
    : null);
  const dbPath = dbPathOverride || ctx?.dbPath || state.currentDbPath;
  const productionSchemaLocked = window.MeldexChatManagementSheet?.isPath?.(dbPath) || (typeof isProductionManagementSheetPath === 'function'
    && isProductionManagementSheetPath(dbPath));
  const productionWriteBlocked = typeof isProductionManagementWriteBlocked === 'function'
    && isProductionManagementWriteBlocked(dbPath, ctx);

  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  // 上部にリネーム入力欄: エントリ名列の列名変更（シート名の変更はフォルダツリー/タブから行う）
  if (dbPath && !productionSchemaLocked) {
    const currentLabel = typeof _dbEntityColumnDisplayLabel === 'function'
      ? _dbEntityColumnDisplayLabel(dbPath, { ctx })
      : 'トピック名';
    _addMenuRenameInput(menu, currentLabel, async (newName) => {
      const clean = String(newName || '').trim();
      if (!clean) return;
      if (typeof setEntityColumnLabel === 'function') {
        setEntityColumnLabel(dbPath, clean, { ctx });
        showStatus('列名を変更しました');
        _refreshDbColumnMenuView(ctx, dbPath);
      }
    }, { placeholder: 'トピック名列の名前を変更...' });
  }

  const pinnedRange = _dbPinnedRangeForMenu(ctx, dbPath, e?.target || e?.currentTarget);
  const pinnedTokens = pinnedRange.pinnedTokens;
  const entityPinned = pinnedRange.entityColumnPinned;
  const entityFilterActive = typeof isDbColumnFilterActive === 'function'
    && isDbColumnFilterActive(dbPath, '__entity__', ctx);
  const items = [
    // トピック名列の「並び替え」は列の一覧を並べた行ソートで、列の操作と紛らわしいため外した
    // （2026-11-18 ユーザー指示）。行の並び替えはツールバーの並び替えと各列のメニューから行う。
    {
      label: lucide('filter', 14) + ' この列をフィルター...' + (entityFilterActive ? '（適用中）' : ''),
      action: () => {
        if (typeof showDbColumnFilterPopup === 'function') showDbColumnFilterPopup(e, '__entity__', ctx, dbPath);
      },
    },
    // 互換テスト用: showUnifiedFilterModal()
    { label: 'すべての条件フィルター...', action: () => showUnifiedFilterModal({ ctx }) },
    { label: lucide('settings', 14) + ' 列設定を開く', action: () => showDbPropertySettingsForColumn(dbPath, '__entity__', { switchTab: true, ctx, source: e?.target || e?.currentTarget }) },
    { type: 'sep' },
    // 左/右に列を挿入（2026-11-21）。通常の列の見出しメニューと同じ処理・同じ取り消し（列タイプを選んで挿入）。
    ...(!productionWriteBlocked && typeof _makeInsertColumnTypeChildren === 'function' ? [
      // 階層表示で階層の列になっている時は、通常の列と同じく左側へは入れない。
      ...(!menuOptions.protectLeftEdge
        ? [{ type: 'submenu', label: '← 左に列を挿入', children: _makeInsertColumnTypeChildren('__entity__', 'left', ctx || dbPath) }]
        : []),
      { type: 'submenu', label: '→ 右に列を挿入', children: _makeInsertColumnTypeChildren('__entity__', 'right', ctx || dbPath) },
      { type: 'sep' },
    ] : []),
    ...(!productionSchemaLocked ? [{ label: lucide('sparkles', 14) + ' トピック名を自動生成...', e2eId: 'db-entry-column-autoname', action: () => {
      _showEntryNameAutoGeneratePopup({ dbPath, ctx });
    } }, { type: 'sep' }] : []),
    { type: 'submenu', label: lucide('columns', 14) + ' 列操作', children: [
      { label: lucide('ruler', 14) + ' 列幅を数値指定...', action: () => _showBulkColumnWidthModal('__entity__', ctx || dbPath) },
      // 「列の表示と順序...」はツールバーへ移設（2026-07-19 ユーザー指示）
      { type: 'submenu', label: '列を固定', children: [
        { label: (entityPinned ? radioMark(true) : '　') + '固定する', action: () => {
          if (!entityPinned) {
            _dbSetPinnedRangeFromMenu(ctx, dbPath, pinnedRange.renderedCols, '__entity__', true);
          }
        }},
        { label: (!entityPinned ? radioMark(true) : '　') + '固定しない', action: () => {
          if (entityPinned) {
            _dbSetPinnedRangeFromMenu(ctx, dbPath, pinnedRange.renderedCols, '__entity__', false);
          }
        }},
      ]},
      {
        type: 'submenu',
        label: lucide('eye', 14) + ' 非表示列を表示',
        children: _makeHiddenColumnMenuItems(dbPath, ctx),
      },
    ] },
    // エントリ名列の折り返し設定（通常列と同じサブメニュー。キーは __entity__）
    { type: 'submenu', label: lucide('wrapText', 14) + ' 折り返し設定',
      children: typeof _makeColumnWrapSubmenuItems === 'function'
        ? _makeColumnWrapSubmenuItems(dbPath, '__entity__', ctx)
        : [] },
    ...(!productionSchemaLocked && !productionWriteBlocked
      ? [{ label: '+ 依存関係の列', action: () => _addDependencyPairProps(dbPath, ctx) }]
      : []),
    ...(pinnedTokens.length > 0 ? [{
      type: 'sep'
    }, {
      type: 'submenu',
      label: lucide('pinOff', 14) + ' 固定中の列を解除 (' + pinnedTokens.length + ')',
      children: [
        ...pinnedTokens.map(token => ({
          label: 'ここから解除: ' + esc(token === '__entity__'
            ? (_dbEntityColumnDisplayLabel(dbPath, { ctx }) || 'トピック名')
            : token),
          action: () => {
            _dbSetPinnedRangeFromMenu(ctx, dbPath, pinnedRange.renderedCols, token, false);
          }
        })),
        { type: 'sep' },
        { label: 'すべて解除', action: () => {
            _dbSetPinnedRangeFromMenu(ctx, dbPath, pinnedRange.renderedCols, pinnedRange.renderedCols[0], false);
          }
        },
      ]
    }] : []),
  ];

  _renderColMenuItems(menu, items);

  // トピック名列も通常列と同じく、列全体を避ける。
  document.body.appendChild(menu);
  _dbPositionColumnPopup(menu, e);

  _installColHeaderMenuDismissHandlers();
}

// エントリを追加（無題N を生成して新規作成 → リネーム可能状態にする）
async function _addEntityBelow(dbPath, afterEntity) {
  if (!dbPath) return;
  const entitiesMap = state.pivotData?.entities || {};
  const existing = Object.keys(entitiesMap);
  try {
    const created = typeof _apiCreateEntityWithUniqueName === 'function'
      ? await _apiCreateEntityWithUniqueName(dbPath, existing)
      : null;
    const r = created?.response || await apiPost('/entity/create', { parent_path: dbPath, name: '無題' });
    const name = created?.name || '無題';
    const createdPath = created?.path || (r && (r.path || r.entry_path)) || `${dbPath}/${name}.md`;
    if (typeof _autoFillOnCreate === 'function') {
      if (typeof _shouldRunFrontendAutoFillOnCreate !== 'function' || _shouldRunFrontendAutoFillOnCreate(r)) {
        try { await _autoFillOnCreate(dbPath, createdPath, {}); } catch {}
      }
    }
    await selectDatabase(dbPath, undefined, { silent: true });
    showStatus('トピックを追加しました: ' + name);
    // 行が DOM に出現したらインラインリネームを起動
    const ctx = (typeof _currentPaneState === 'function') ? _currentPaneState() : null;
    if (ctx && typeof _waitForEntityRow === 'function') {
      _waitForEntityRow(ctx, name, (tr) => {
        const label = tr.querySelector('.entity-name-label');
        const td = label?.closest('td');
        if (td && label && typeof startEntityInlineRename === 'function') {
          startEntityInlineRename(td, label, name, dbPath);
        }
      });
    }
  } catch (err) { showStatus('トピック追加失敗: ' + (err?.message || err), true); }
}

// 取り消し・やり直しの中で列を削除・復元すると、表示設定（列レイアウト等）の保存が別の履歴を積み、
// やり直しの記録が消える。この間だけ表示設定の履歴を止める（既存の抑止の仕組みを使う）。
async function _dbPropsWithoutNestedViewHistory(fn) {
  window.__meldexSuppressLocalStorageSettingsHistory = Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) + 1;
  try { return await fn(); }
  finally {
    window.__meldexSuppressLocalStorageSettingsHistory = Math.max(0, Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) - 1);
  }
}

// 依存関係ペアプロパティを一括作成
function _addDependencyPairProps(dbPath, ctx) {
  const pts = getPropertyTypes(dbPath);
  // 既に存在する場合はスキップ
  if (pts['先行'] || pts['後続']) {
    showStatus('依存関係の列は既に存在します');
    return;
  }
  const pairs = [
    ['先行', { type: 'multi-relation', relationDb: '', pairWith: '後続', dependencyDirection: 'target-to-entry' }],
    ['後続', { type: 'multi-relation', relationDb: '', pairWith: '先行', dependencyDirection: 'entry-to-target' }],
  ];
  const addPairs = async () => {
    // 2列は順に保存する（同時に送ると列タイプの保存が互いを上書きし得る）。
    for (const [name, config] of pairs) {
      if (await Promise.resolve(setPropertyType(dbPath, name, JSON.parse(JSON.stringify(config)), ctx)) === false) return false;
    }
    return true;
  };
  return (async () => {
    if (!await addPairs()) {
      showStatus('依存関係の列を追加できませんでした。列の保護設定や編集権限を確認してください', true);
      _refreshDbColumnMenuView(ctx, dbPath);
      return false;
    }
    if (typeof historyPush === 'function' && typeof _deleteColumnNoConfirm === 'function') {
      const scope = typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath)
        : (typeof _dbScope === 'function' ? _dbScope(dbPath) : undefined);
      historyPush('依存関係の列の追加',
        () => _dbPropsWithoutNestedViewHistory(async () => {
          for (const [name] of pairs.slice().reverse()) {
            if (await _deleteColumnNoConfirm(dbPath, name, ctx) === false) throw new Error(`列「${name}」を取り消せませんでした`);
          }
        }),
        () => _dbPropsWithoutNestedViewHistory(async () => {
          if (!await addPairs()) throw new Error('依存関係の列を戻せませんでした');
          // 列タイプの保存で外れた削除の印を、表示設定の保存先にも反映する。
          if (typeof _persistDbViewConfigToBackend === 'function' && typeof getDbViewConfig === 'function') {
            await Promise.resolve(_persistDbViewConfigToBackend(dbPath, getDbViewConfig(dbPath), { immediate: true }));
          }
          _refreshDbColumnMenuView(ctx, dbPath);
        }),
        scope);
    }
    showStatus('依存関係の列を追加しました（先行 / 後続）');
    _refreshDbColumnMenuView(ctx, dbPath);
    return true;
  })();
}

// 依存エントリを作成
async function _createDependentEntry(dbPath, sourceEntityName, overrideCopyProps, ctx, options = {}) {
  const pts = getPropertyTypes(dbPath);
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData;
  const entities = pivotData?.entities || {};
  const sourceData = entities[sourceEntityName];
  if (!sourceData) { showStatus('元のトピックが見つかりません', true); return; }

  // 新しいエントリ名生成（元名_R1, _R2, ...）
  const existingNames = Object.keys(entities);
  let suffix = 1;
  let newName;
  do {
    newName = sourceEntityName + '_R' + suffix;
    suffix++;
  } while (existingNames.includes(newName));

  // 依存トピックの作成は取り消し・やり直しの対象。枠は保存の前に取り、作成に失敗したら取り除く。
  const historyScope = typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath) : (typeof _dbScope === 'function' ? _dbScope(dbPath) : '');
  const reservation = !options.skipHistory && historyScope && typeof historyReserve === 'function'
    ? historyReserve('依存トピックを作成: ' + newName, historyScope, null, { preserveRedoOnCancel: true }) : null;
  let dependentNewId = '';
  let dependentBlockingProp = '';
  // エントリ作成
  let created = null;
  try {
    created = await apiPost('/entity/create', { parent_path: dbPath, name: newName });
  } catch (e) { reservation?.cancel(); showStatus('トピック作成に失敗: ' + e, true); return; }

  const newPath = _entityPath(dbPath, newName, pivotData);

  // コピー対象プロパティを決定
  const copyProps = Array.isArray(overrideCopyProps) ? overrideCopyProps : _getDependentCopyProps(dbPath, pts, ctx);
  const dependencyErrors = [];
  // §12.1 Phase 0: autoFillOnCreate 適用（R8: 依存コピー対象プロパティはスキップ）
  if (typeof _autoFillOnCreate === 'function'
      && (typeof _shouldRunFrontendAutoFillOnCreate !== 'function' || _shouldRunFrontendAutoFillOnCreate(created))) {
    const overrides = {};
    for (const p of copyProps) overrides[p] = true;
    try {
      await _autoFillOnCreate(dbPath, newPath, overrides);
    } catch (e) {
      dependencyErrors.push('初期値: ' + (e?.message || e));
    }
  }

  // プロパティ値をコピー
  for (const propName of copyProps) {
    const vals = sourceData[propName];
    if (!vals || !Array.isArray(vals) || vals.length === 0) continue;
    for (const v of vals) {
      if (v?.value) {
        try {
          await _apiPostValue(newPath, propName, v.value, v.status || '採用', v.note || '');
        } catch (e) {
          dependencyErrors.push(propName + ': ' + (e?.message || e));
        }
      }
    }
  }

  // 依存関係設定: 先行/後続のペアを特定
  let blockingProp = null, blockedByProp = null;
  for (const [p, cfg] of Object.entries(pts)) {
    if (cfg.pairWith && cfg.relationDb === '') {
      if (!blockingProp && (!cfg.dependencyDirection || cfg.dependencyDirection === 'target-to-entry')) {
        blockingProp = p;
        blockedByProp = cfg.pairWith;
      }
    }
  }

  if (blockingProp && blockedByProp) {
    try {
      // ソースエントリのIDを取得
      const map = await _getRelationMap(dbPath);
      const sourceId = map.nameToId[sourceEntityName] || sourceEntityName;

      // 新エントリの「後続」にソースのIDを設定
      try {
        await _apiPostValue(newPath, blockedByProp, sourceId, '採用', '');
      } catch (e) {
        dependencyErrors.push(blockedByProp + ': ' + (e?.message || e));
      }

      // ソースの「先行」に新エントリのIDを追加
      _relationCache[dbPath] = null; // キャッシュ無効化して再取得
      const freshMap = await _getRelationMap(dbPath);
      const newId = freshMap.nameToId[newName] || newName;
      dependentNewId = newId;
      dependentBlockingProp = blockingProp;
      const sourceBlockingVals = sourceData[blockingProp] || [];
      const sourceBlockingVal = typeof getAdoptedValueForWrite === 'function'
        ? getAdoptedValueForWrite(sourceBlockingVals)
        : sourceBlockingVals[0];
      try {
        if (sourceBlockingVal) {
          const currentIds = (sourceBlockingVal.value || '').split(',').map(s => s.trim()).filter(Boolean);
          if (!currentIds.includes(newId)) currentIds.push(newId);
          await _apiPutValue(sourceBlockingVal, { new_value: currentIds.join(', ') });
        } else {
          const sourcePath = _entityPath(dbPath, sourceEntityName, pivotData);
          await _apiPostValue(sourcePath, blockingProp, newId, '採用', '');
        }
      } catch (e) {
        dependencyErrors.push(blockingProp + ': ' + (e?.message || e));
      }
    } catch (e) {
      dependencyErrors.push('依存関係: ' + (e?.message || e));
    }
  }

  if (dependencyErrors.length) {
    showStatus('依存トピックを作成しましたが、一部の値保存に失敗: ' + dependencyErrors.slice(0, 3).join(' / '), true);
  } else {
    showStatus('依存トピックを作成: ' + newName);
  }
  if (reservation) {
    const liveCtx = () => (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null) || ctx;
    reservation.fill(async () => {
      // 元のトピックの先行関係から作ったトピックを外してから、作ったトピックを削除する（削除は復元できる経路）。
      await selectDatabase(dbPath, liveCtx());
      const livePivot = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(liveCtx()) : null) || state.pivotData;
      if (dependentBlockingProp && dependentNewId) {
        for (const value of (livePivot?.entities?.[sourceEntityName]?.[dependentBlockingProp] || [])) {
          const ids = String(value?.value || '').split(',').map(item => item.trim()).filter(Boolean);
          if (!ids.includes(dependentNewId)) continue;
          await _apiPutValue(value, { new_value: ids.filter(id => id !== dependentNewId).join(', ') });
        }
      }
      const result = await window.GbDbEntryIdentity.deleteEntries({
        dbPath, ctx: liveCtx(),
        entries: [{ name: newName, path: created?.path || created?.entry_path || newPath, entryId: String(created?.entry_id || created?.id || '') }],
        source: 'entry-create-undo',
      });
      if (result.failures.length) throw result.failures[0].error;
      await selectDatabase(dbPath, liveCtx());
    }, async () => {
      await selectDatabase(dbPath, liveCtx());
      await _createDependentEntry(dbPath, sourceEntityName, overrideCopyProps, liveCtx(), { skipHistory: true });
      await selectDatabase(dbPath, liveCtx());
    }, '依存トピックを作成: ' + newName);
  }
  selectDatabase(dbPath, ctx);
}

// 依存エントリ作成時のコピー対象プロパティ
function _getDependentCopyProps(dbPath, pts, ctx) {
  const config = (typeof getCurrentDbViewConfigEntry === 'function' ? getCurrentDbViewConfigEntry(dbPath, { ctx }) : null)
    || getDbViewConfig(dbPath);
  if (Array.isArray(config.dependentCopyProps)) {
    return config.dependentCopyProps;
  }
  // デフォルト: リレーション型 + セレクト型（ペアプロパティ・日付・テキストを除外）
  const props = [];
  for (const [p, cfg] of Object.entries(pts)) {
    if (cfg.pairWith) continue;
    if (['relation', 'multi-relation', 'select', 'multi-select'].includes(cfg.type)) {
      props.push(p);
    }
  }
  return props;
}

function _dbColumnDisplayOrderList(dbPath, ctx) {
  if (typeof _dbOrderedPropertyNamesForMenu === 'function') {
    const names = _dbOrderedPropertyNamesForMenu(dbPath, ctx);
    return typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, names) : names;
  }
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null)
    || ctx?.pivotData
    || state.pivotData
    || {};
  const ordered = [];
  const add = (name) => {
    const prop = String(name || '').trim();
    if (prop && !(typeof isDbPropertyDeleted === 'function' && isDbPropertyDeleted(dbPath, prop)) && !ordered.includes(prop)) ordered.push(prop);
  };
  (typeof getColOrder === 'function' ? (getColOrder(dbPath, { ctx }) || []) : []).forEach(add);
  (Array.isArray(pivotData.properties) ? pivotData.properties : []).forEach(add);
  Object.keys(typeof getPropertyTypes === 'function' ? (getPropertyTypes(dbPath) || {}) : {}).forEach(add);
  (typeof getHiddenCols === 'function' ? (getHiddenCols(dbPath, { ctx }) || []) : []).forEach(add);
  return ordered;
}

function _updateColumnDisplayOrderModalState(root) {
  const listEl = root?.querySelector?.('#col-vis-list');
  if (!listEl) return;
  const items = [...listEl.querySelectorAll('.col-vis-item[data-prop]')];
  let visibleCount = 0;
  items.forEach(item => {
    const checked = !!item.querySelector('input[type=checkbox]')?.checked;
    if (checked) visibleCount++;
    item.classList.toggle('is-hidden', !checked);
  });
  const summary = root.querySelector('#col-vis-summary');
  if (summary) summary.textContent = `${visibleCount} / ${items.length} 列を表示`;
}

function _dbColumnModalContext(root) {
  const ctx = root?._dbCtx || (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const dbPath = root?._dbPath || ctx?.dbPath || state.currentDbPath;
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || ctx?.pivotData || state.pivotData;
  return { dbPath, ctx, pivotData };
}

function _dbColumnModalNames(root, dbPath, ctx) {
  const names = new Set(_dbColumnDisplayOrderList(dbPath, ctx));
  root?.querySelectorAll?.('.col-vis-item[data-prop]').forEach(item => {
    if (item.dataset.prop) names.add(item.dataset.prop);
  });
  return names;
}

function _dbUniqueColumnName(baseName, existing) {
  const base = String(baseName || '').trim() || '新しい列';
  let name = base;
  let idx = 2;
  while (existing.has(name)) name = `${base} ${idx++}`;
  return name;
}

function _dbColumnActionButton(icon, title, className, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'col-vis-action-btn' + (className ? ' ' + className : '');
  btn.title = title;
  btn.setAttribute('aria-label', title);
  const iconHtml = typeof lucide === 'function' ? lucide(icon, 14) : '';
  const text = document.createElement('span');
  text.className = 'col-vis-action-label';
  text.textContent = label || title;
  btn.innerHTML = iconHtml;
  btn.appendChild(text);
  return btn;
}

function _addColumnDisplayOrderItem(root, propName, checked, afterItem) {
  const listEl = root?.querySelector?.('#col-vis-list');
  if (!listEl || !propName) return null;
  const item = document.createElement('div');
  // 並べ替えは pointer events 実装（showColumnDisplayOrderModal 側）。
  // draggable=true にすると HTML5 ドラッグが先に始まり pointer events が止まるため付けない
  item.dataset.prop = propName;
  item.className = 'col-vis-item';
  const handle = document.createElement('span');
  handle.className = 'col-vis-handle';
  handle.innerHTML = typeof lucide === 'function' ? lucide('gripVertical', 14) : '';
  handle.title = '並べ替え';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = checked !== false;
  cb.setAttribute('aria-label', '表示: ' + propName);
  cb.addEventListener('change', () => _updateColumnDisplayOrderModalState(root));
  const label = document.createElement('span');
  label.textContent = propName;
  label.className = 'col-vis-label';
  const actions = document.createElement('span');
  actions.className = 'col-vis-actions';
  if (!root?._productionWriteBlocked) {
    const copyBtn = _dbColumnActionButton('copy', '列を複製: ' + propName, '', '複製');
    copyBtn.addEventListener('click', () => _dbRunMenuItemAction(_duplicateColumnFromDisplayOrderModal, root, propName, item));
    actions.appendChild(copyBtn);
  }
  if (!root?._productionWriteBlocked
      && !(typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(root?._dbPath || ''))) {
    const delBtn = _dbColumnActionButton('trash2', '列を削除: ' + propName, 'danger', '削除');
    delBtn.addEventListener('click', () => _deleteColumnFromDisplayOrderModal(root, propName, item));
    actions.appendChild(delBtn);
  }
  item.appendChild(handle);
  item.appendChild(cb);
  item.appendChild(label);
  item.appendChild(actions);
  if (afterItem?.parentNode === listEl) afterItem.after(item);
  else listEl.appendChild(item);
  _updateColumnDisplayOrderModalState(root);
  return item;
}

function _saveColumnDisplayOrderState(root, label) {
  const listEl = root?.querySelector?.('#col-vis-list');
  const dbPath = root?._dbPath || state.currentDbPath;
  if (!listEl || !dbPath) return null;
  const ctx = root?._dbCtx || (typeof _dbFindPaneContextForPath === 'function' ? _dbFindPaneContextForPath(dbPath) : null);
  const before = label && typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  const hidden = [], newOrder = [], seen = new Set();
  listEl.querySelectorAll('.col-vis-item[data-prop]').forEach(item => {
    const p = item.dataset.prop;
    if (!p || seen.has(p)) return;
    seen.add(p);
    newOrder.push(p);
    if (!item.querySelector('input[type=checkbox]')?.checked) hidden.push(p);
  });
  const c = getDbViewConfig(dbPath);
  const view = typeof _getCurrentDbViewConfigEntryFromConfig === 'function' ? _getCurrentDbViewConfigEntryFromConfig(c, { ctx }) : null;
  const target = view || c;
  target.hiddenCols = hidden;
  target.colOrder = newOrder;
  saveDbViewConfig(dbPath, c, { skipHistory: true, ctx });
  if (label && typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, label, before, captureDbViewConfigHistory(dbPath), '', () => {
      if (typeof selectDatabase === 'function') return selectDatabase(dbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true, skipSaveLastView: true });
      if (typeof renderPivot === 'function') renderPivot(ctx);
    });
  }
  return { dbPath, ctx };
}

async function _addColumnFromDisplayOrderModal(root) {
  const { dbPath, ctx } = _dbColumnModalContext(root);
  if (!dbPath) return;
  const input = root.querySelector('#col-vis-new-name');
  const name = _dbUniqueColumnName(input?.value || '新しい列', _dbColumnModalNames(root, dbPath, ctx));
  // 保存を断られた時は列を足さない（一覧にも表示設定にも残さない）。入力した列名は残して、やり直せるようにする。
  let saved;
  try { saved = await Promise.resolve(setPropertyType(dbPath, name, { type: 'text' })); }
  catch (error) { saved = false; if (typeof showStatus === 'function') showStatus('列を追加できません: ' + (error?.message || error), true); }
  if (saved === false) return;
  _addColumnDisplayOrderItem(root, name, true);
  if (input) input.value = '';
  _saveColumnDisplayOrderState(root);
  if (typeof _dbPushColumnAddHistory === 'function') {
    const orderAfter = Array.from(root.querySelectorAll('#col-vis-list .col-vis-item[data-prop]')).map(item => item.dataset.prop).filter(Boolean);
    _dbPushColumnAddHistory(dbPath, name, { type: 'text' }, orderAfter, ctx, true);
  }
  if (typeof renderPivot === 'function') renderPivot(ctx);
  if (typeof showStatus === 'function') showStatus('列を追加しました: ' + name);
}

function _copyColumnViewConfig(dbPath, fromProp, toProp) {
  const c = getDbViewConfig(dbPath);
  const copy = (target) => {
    if (!target || typeof target !== 'object') return;
    ['colWidths', 'countTypes', 'conditionalColors'].forEach(key => {
      if (target[key]?.[fromProp] !== undefined) {
        if (!target[key] || typeof target[key] !== 'object') target[key] = {};
        target[key][toProp] = JSON.parse(JSON.stringify(target[key][fromProp]));
      }
    });
  };
  copy(c);
  (c.savedViews || []).forEach(copy);
  if (c.columnLocks?.[fromProp]) {
    if (!c.columnLocks) c.columnLocks = {};
    c.columnLocks[toProp] = c.columnLocks[fromProp];
  }
  saveDbViewConfig(dbPath, c, { skipHistory: true });
}

// 写す値（空でない候補値）。表へすぐ出す時と保存する時で同じものを使う。
function _dbDuplicateColumnValues(ent, fromProp) {
  return (Array.isArray(ent?.[fromProp]) ? ent[fromProp] : [])
    .filter(v => v?.value != null && String(v.value) !== '');
}

// 列の複製で写す値を、保存の完了を待たずに開いている表へ出す（2026-11-22 利用者役の探索: 開き直すまで空列のままだった）。
// 戻り値は表へ出したトピック名の一覧。
function _dbShowDuplicatedColumnValuesNow(pivotData, fromProp, toProp) {
  const shown = [];
  if (!pivotData?.entities) return shown;
  if (Array.isArray(pivotData.properties) && !pivotData.properties.includes(toProp)) {
    const at = pivotData.properties.indexOf(fromProp);
    pivotData.properties.splice(at >= 0 ? at + 1 : pivotData.properties.length, 0, toProp);
  }
  for (const [entityName, ent] of Object.entries(pivotData.entities)) {
    const vals = _dbDuplicateColumnValues(ent, fromProp);
    if (!vals.length || !ent || typeof ent !== 'object') continue;
    ent[toProp] = vals.map(v => {
      const copy = JSON.parse(JSON.stringify(v));
      // 元の値の保存先の記録は写さない（写した値の保存先は新しい列）。
      ['file', 'entry_path', 'property', 'candidate_index', 'candidate_id', '_topicCandidateOriginal'].forEach(k => delete copy[k]);
      copy.property = toProp;
      return copy;
    });
    shown.push(entityName);
  }
  return shown;
}

// createdRefs（任意の配列）には、写した値の保存先（トピックのパスと候補の番号）を入れる。複製の取り消しで消すため。
// skipEntities（任意の Set）のトピックには写さない。
async function _copyColumnValuesForDuplicate(dbPath, pivotData, fromProp, toProp, createdRefs, skipEntities) {
  if (typeof _apiPostValue !== 'function') return { copied: 0, failed: 0, failedEntities: [] };
  let copied = 0, failed = 0;
  const failedEntities = [];
  // トピックごとの保存は順番に（同じトピックへの続けての保存は版がずれるため）、トピック同士は並べて保存する。
  const jobs = Object.entries(pivotData?.entities || {})
    .filter(([entityName]) => !(skipEntities instanceof Set && skipEntities.has(entityName)))
    .map(([entityName, ent]) => ({ entityName, vals: _dbDuplicateColumnValues(ent, fromProp) }))
    .filter(job => job.vals.length);
  const runJob = async ({ entityName, vals }) => {
    const entityPath = typeof _entityPath === 'function' ? _entityPath(dbPath, entityName, pivotData) : `${dbPath}/${entityName}.md`;
    for (const v of vals) {
      const extra = {};
      if (Array.isArray(v.relations)) extra.relations = v.relations;
      if (Array.isArray(v.published_in)) extra.published_in = v.published_in;
      try {
        const res = await _apiPostValue(entityPath, toProp, v.value, v.status || '採用', v.note || '', v.rich_html || '', extra);
        copied++;
        if (Array.isArray(createdRefs)) {
          createdRefs.push({
            entityName,
            path: res?.new_path || res?.path || entityPath,
            candidate_index: res?.candidate_index,
            candidate_id: res?.candidate_id || '',
          });
        }
      }
      catch (e) {
        console.warn('列複製の値コピーに失敗:', e);
        failed++;
        if (!failedEntities.includes(entityName)) failedEntities.push(entityName);
      }
    }
  };
  let next = 0;
  const workers = Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (next < jobs.length) await runJob(jobs[next++]);
  });
  await Promise.all(workers);
  return { copied, failed, failedEntities };
}

// 列の複製（2026-11-21 共通化）。列見出しの「…」メニュー・列管理の行メニュー・列の表示と順序のダイアログが
// 同じ処理・同じ取り消しを使う。列タイプと表示設定（列幅・集計・条件付きカラー・編集制限）と値を写し、
// 元の列のすぐ後ろへ入れる。作った列名を返す（保存できなかった時は false）。
//   opts.existingNames  名前の重複を避ける列名の集合（未指定ならシートの全列名）
//   opts.onCreated(name) 列ができた直後（並び順を呼び出し側で決める時。指定すると現在のビューの列順は変えない）
async function duplicateDbColumn(dbPath, propName, ctx, opts = {}) {
  if (!dbPath || !propName || propName === '__entity__') return false;
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || ctx?.pivotData || state.pivotData;
  const existing = opts.existingNames instanceof Set ? new Set(opts.existingNames) : new Set(_dbColumnDisplayOrderList(dbPath, ctx));
  Object.keys(getPropertyTypes(dbPath, ctx) || {}).forEach(name => existing.add(name));
  (pivotData?.properties || []).forEach(name => existing.add(name));
  // 列名変更した旧名は新しい列名に使わない（名前で列を指す保存処理と重ならないように。列の挿入と同じ）。
  if (typeof _dbColumnRenameAliases !== 'undefined') {
    (_dbColumnRenameAliases.get(String(dbPath)) || new Map()).forEach((_v, oldName) => existing.add(oldName));
  }
  const newName = _dbUniqueColumnName(propName + ' コピー', existing);
  const pt = JSON.parse(JSON.stringify((getPropertyTypes(dbPath, ctx) || {})[propName] || { type: 'text' }));
  // 列の安定IDは写さない（新しい列には新しいIDを振る）。2026-11-22 利用者役の探索: リレーション列の複製が
  // 元の列と同じIDになり、改名・削除・同期で元の列と取り違える恐れがあった。
  delete pt.property_id;
  // 取り消しの枠は操作した時点で取る（値の写しが終わってから記録すると、その前に押した「元に戻す」が
  // 黙って捨てられていた。2026-11-22）。早めに押された「元に戻す」は、枠が埋まるのを待ってから取り消す。
  const historyScope = typeof _dbScopeForPath === 'function' ? _dbScopeForPath(dbPath)
    : (typeof _dbScope === 'function' ? _dbScope(dbPath) : undefined);
  const reservation = typeof historyReserve === 'function' && typeof historyPush === 'function'
    ? historyReserve('列の複製: ' + newName, historyScope, null, { preserveRedoOnCancel: true }) : null;
  try {
    const created = await _dbDuplicateColumnNow(dbPath, propName, ctx, opts, { newName, pt, pivotData, reservation, historyScope });
    if (!created) reservation?.cancel();
    return created;
  } catch (error) {
    reservation?.cancel();
    throw error;
  }
}

async function _dbDuplicateColumnNow(dbPath, propName, ctx, opts, job) {
  const { newName, pt, pivotData, reservation, historyScope } = job;
  // 保存の往復を待たずに、新しい列を元の列の右へすぐ出す（列の挿入と同じ。2026-11-21 反応の速さの検査で
  // 0.33〜0.7秒かかっていた）。保存に失敗したら列順を戻して描き直す。
  const canPlace = typeof opts.onCreated !== 'function' && typeof getColOrder === 'function' && typeof setColOrder === 'function';
  const previousOrder = canPlace ? [...(getColOrder(dbPath, { ctx }) || [])] : null;
  let saving;
  try {
    saving = Promise.resolve(setPropertyType(dbPath, newName, pt, ctx));
  } catch (error) {
    saving = Promise.reject(error);
  }
  if (canPlace) {
    const order = _dbColumnDisplayOrderList(dbPath, ctx).filter(name => name !== newName);
    const at = order.indexOf(propName);
    order.splice(at >= 0 ? at + 1 : order.length, 0, newName);
    setColOrder(dbPath, order, { skipHistory: true, ctx });
    if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
    else if (typeof renderPivot === 'function') renderPivot(ctx);
  }
  const undoPlacement = () => {
    if (!canPlace) return;
    setColOrder(dbPath, previousOrder.filter(name => name !== newName), { skipHistory: true, ctx });
    if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
    else if (typeof renderPivot === 'function') renderPivot(ctx);
  };
  let saved;
  try {
    saved = await saving;
  } catch (error) {
    undoPlacement();
    console.warn('[Meldex] 列の複製に失敗しました', error);
    if (typeof showStatus === 'function') showStatus(`列「${propName}」を複製できませんでした: ${error?.message || error}`, true);
    return false;
  }
  if (saved === false) {
    undoPlacement();
    // 保護された列などで保存できなかった。値のコピーや表示順の更新へ進まない。
    if (typeof showStatus === 'function') showStatus(`列「${propName}」を複製できませんでした。列の保護設定や編集権限を確認してください`, true);
    return false;
  }
  _copyColumnViewConfig(dbPath, propName, newName);
  if (typeof opts.onCreated === 'function') opts.onCreated(newName);
  // 開いている列管理には、値の写しを待たずに新しい列を出す。
  try { window.MeldexColumnManager?.refresh?.(); } catch (_) { /* 列管理が開いていない */ }
  // 値は保存を待たずに表へ出す。保存できなかった分は表から外して知らせる。
  // 列の保存中に表が読み直されていれば、今表示している方へ出す。
  const livePivot = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || ctx?.pivotData || pivotData;
  const shownEntities = _dbShowDuplicatedColumnValuesNow(livePivot, propName, newName);
  const redraw = () => {
    if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
    else if (typeof renderPivot === 'function') renderPivot(ctx);
  };
  if (shownEntities.length) redraw();
  let result;
  const createdRefs = [];
  try {
    result = await _copyColumnValuesForDuplicate(dbPath, pivotData, propName, newName, createdRefs);
  } catch (error) {
    result = { copied: 0, failed: shownEntities.length, failedEntities: shownEntities, error };
  }
  if (result.failed) {
    (result.failedEntities || []).forEach(name => { if (livePivot?.entities?.[name]) delete livePivot.entities[name][newName]; });
    redraw();
  }
  _dbRecordColumnDuplicateHistory('列の複製: ' + newName, dbPath, ctx, { newName, pt, propName, createdRefs, reservation, historyScope });
  if (result.failed) {
    if (typeof showStatus === 'function') {
      showStatus(`列「${newName}」は作りましたが、値を${result.failed}件写せませんでした。保存先に接続できるか確認して、もう一度複製してください`, true);
    }
  } else if (typeof showStatus === 'function') {
    showStatus(`列を複製しました: ${newName} / 値 ${result.copied}件`);
  }
  // 保存先の版（取り消しの基準）を取り直す。失敗しても表示中の値と知らせはそのまま。
  try {
    if (typeof selectDatabase === 'function') await selectDatabase(dbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true });
  } catch (error) {
    console.warn('[Meldex] 列の複製後の読み直しに失敗しました', error);
  }
  return newName;
}

async function _duplicateColumnFromDisplayOrderModal(root, propName, item) {
  const { dbPath, ctx } = _dbColumnModalContext(root);
  if (!dbPath || !propName) return;
  const created = await duplicateDbColumn(dbPath, propName, ctx, {
    existingNames: _dbColumnModalNames(root, dbPath, ctx),
    onCreated: (newName) => {
      _addColumnDisplayOrderItem(root, newName, true, item);
      _saveColumnDisplayOrderState(root);
    },
  });
  return !!created;
}

// 写した値を消す（複製の取り消し）。消せなかったトピック名の Set を返す。
async function _dbDeleteDuplicatedColumnValues(newName, createdRefs) {
  const leftover = new Set();
  if (typeof _apiPutValue !== 'function') {
    (createdRefs || []).forEach(ref => leftover.add(ref.entityName));
    return leftover;
  }
  // 同じトピックの値は後ろの番号から消す（前を消すと後ろの番号がずれるため）。トピック同士は並べて消す。
  const byEntity = new Map();
  (createdRefs || []).forEach(ref => {
    if (!byEntity.has(ref.entityName)) byEntity.set(ref.entityName, []);
    byEntity.get(ref.entityName).push(ref);
  });
  await Promise.all([...byEntity.entries()].map(async ([entityName, refs]) => {
    refs.sort((a, b) => Number(b.candidate_index ?? -1) - Number(a.candidate_index ?? -1));
    for (const ref of refs) {
      if (ref.candidate_index == null) { leftover.add(entityName); continue; }
      try {
        await _apiPutValue({
          file: ref.path, entry_path: ref.path, property: newName,
          candidate_index: ref.candidate_index, candidate_id: ref.candidate_id || undefined,
        }, { _delete: true });
      } catch (error) {
        console.warn('[Meldex] 列の複製の取り消しで値を消せませんでした', error);
        leftover.add(entityName);
      }
    }
  }));
  return leftover;
}

// 列の複製を取り消し・やり直しできるようにする（枠は複製を始めた時点で取ってある）。
// 取り消しは「複製しなかった」状態へ戻す: 写した値をトピックから消し、列を外し、列名と列の安定IDの対応も残さない
// （2026-11-22 利用者役の探索: 取り消した列の値と名前が残り、次の複製が「コピー 2」になり、同じIDの列名が並んでいた）。
// 写した値を消せなかった時だけ、削除した列として名前を残す（残った値が別の列として表に出ないように）。
// やり直しは列タイプと表示設定を戻し、元の列の値を写し直す。
function _dbRecordColumnDuplicateHistory(label, dbPath, ctx, job) {
  const { newName, pt, propName, reservation, historyScope } = job;
  if (typeof historyPush !== 'function' || typeof _deleteColumnNoConfirm !== 'function') { reservation?.cancel(); return; }
  let createdRefs = job.createdRefs || [];
  let leftover = new Set();
  const cfgAfter = typeof getDbViewConfig === 'function' ? JSON.parse(JSON.stringify(getDbViewConfig(dbPath) || {})) : null;
  const livePivot = () => (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || ctx?.pivotData || state.pivotData;
  const undo = () => _dbPropsWithoutNestedViewHistory(async () => {
    leftover = await _dbDeleteDuplicatedColumnValues(newName, createdRefs);
    if (typeof _ptForgetPropertyIdName === 'function') _ptForgetPropertyIdName(dbPath, newName, ctx);
    const pivot = livePivot();
    Object.entries(pivot?.entities || {}).forEach(([entityName, ent]) => {
      if (ent && typeof ent === 'object' && !leftover.has(entityName)) delete ent[newName];
    });
    if (await _deleteColumnNoConfirm(dbPath, newName, ctx) === false) throw new Error(`列「${newName}」を取り消せませんでした`);
    if (!leftover.size && typeof _unmarkDbPropertyDeletedInConfig === 'function') {
      const cfg = getDbViewConfig(dbPath);
      if (_unmarkDbPropertyDeletedInConfig(cfg, newName)) {
        saveDbViewConfig(dbPath, cfg, { skipHistory: true, skipBackend: true });
        if (typeof _persistDbViewConfigToBackend === 'function') await _persistDbViewConfigToBackend(dbPath, cfg, { immediate: true });
      }
      if (Array.isArray(pivot?.properties)) pivot.properties = pivot.properties.filter(name => name !== newName);
    }
    if (typeof selectDatabase === 'function') await selectDatabase(dbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true });
    if (leftover.size && typeof showStatus === 'function') {
      showStatus(`列「${newName}」の複製を取り消しましたが、写した値を${leftover.size}件のトピックから消せませんでした`, true);
    }
  });
  const redo = () => _dbPropsWithoutNestedViewHistory(async () => {
    if (cfgAfter && typeof saveDbViewConfig === 'function') saveDbViewConfig(dbPath, JSON.parse(JSON.stringify(cfgAfter)), { skipHistory: true });
    const saved = await Promise.resolve(setPropertyType(dbPath, newName, JSON.parse(JSON.stringify(pt)), ctx));
    if (saved === false) throw new Error(`列「${newName}」を戻せませんでした`);
    if (typeof flushPendingDbViewConfigBackendSave === 'function') await flushPendingDbViewConfigBackendSave(dbPath);
    // 値は元の列から写し直す（消せずに残っているトピックには写さない）。
    const refs = [];
    const result = await _copyColumnValuesForDuplicate(dbPath, livePivot(), propName, newName, refs, leftover);
    createdRefs = refs.concat((job.createdRefs || []).filter(ref => leftover.has(ref.entityName)));
    if (typeof selectDatabase === 'function') await selectDatabase(dbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true });
    if (result.failed && typeof showStatus === 'function') {
      showStatus(`列「${newName}」を戻しましたが、値を${result.failed}件写せませんでした`, true);
    }
  });
  if (reservation) reservation.fill(undo, redo, label);
  else historyPush(label, undo, redo, historyScope);
}

async function _deleteColumnFromDisplayOrderModal(root, propName, item) {
  const { dbPath, ctx } = _dbColumnModalContext(root);
  if (!dbPath || !propName || typeof _deleteColumn !== 'function') return;
  const deleted = await _deleteColumn(dbPath, propName, ctx);
  if (!deleted) return;
  item?.remove();
  _saveColumnDisplayOrderState(root);
  _updateColumnDisplayOrderModalState(root);
}

function showColumnDisplayOrderModal(ctxOrDbPath) {
  const ctx = ctxOrDbPath && typeof ctxOrDbPath === 'object'
    ? ctxOrDbPath
    : (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const dbPath = typeof ctxOrDbPath === 'string' ? ctxOrDbPath : (ctx?.dbPath || state.currentDbPath);
  const pivotData = (typeof _dbPivotDataForContext === 'function' ? _dbPivotDataForContext(ctx) : null) || state.pivotData;
  if (!dbPath || !pivotData) return;
  const hiddenCols = getHiddenCols(dbPath, { ctx });
  const colOrder = _dbColumnDisplayOrderList(dbPath, ctx);
  const productionWriteBlocked = typeof isProductionManagementWriteBlocked === 'function'
    && isProductionManagementWriteBlocked(dbPath, ctx);

  const body = document.createElement('div');
  body.innerHTML = `<div class="col-vis-toolbar" ${productionWriteBlocked ? 'hidden' : ''}>
      <label class="col-vis-new-label" for="col-vis-new-name">列名</label>
      <input id="col-vis-new-name" type="text" placeholder="新しい列名">
      <button type="button" id="col-vis-add">${typeof lucide === 'function' ? lucide('plus', 14) : ''} 追加</button>
    </div>
    <div class="col-vis-save-error" role="alert" hidden></div>
    <div class="col-vis-summary" id="col-vis-summary"></div>
    <div class="col-vis-list" id="col-vis-list"></div>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'col-vis-close';
  closeBtn.textContent = '閉じる';
  closeBtn.setAttribute('aria-label', '列の表示と順序を閉じる');
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'primary';
  applyBtn.id = 'col-vis-apply';
  applyBtn.textContent = '適用';
  const modalApi = window.GBUI.createModal({
    id: 'column-display-order-dialog',
    title: '列の表示と順序',
    body,
    footer: [closeBtn, applyBtn],
    variant: 'standard',
    extraClass: 'col-vis-modal',
    geometryKey: 'db-column-display-order',
    initialFocus: '#col-vis-new-name',
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay');
  o.dataset.e2eId = 'column-display-order-dialog';
  o._columnDisplayOrderModalApi = modalApi;
  modalApi.modal.classList.add('modal');
  modalApi.footer.classList.add('btn-row');
  modalApi.open();
  o._dbPath = dbPath;
  o._dbCtx = ctx || null;
  o._productionWriteBlocked = productionWriteBlocked;
  closeBtn.addEventListener('click', () => modalApi.close('close-button'));
  o.querySelector('#col-vis-apply')?.addEventListener('click', () => applyColVisibility(o));
  o.querySelector('#col-vis-add')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try { await _addColumnFromDisplayOrderModal(o); }
    finally { if (btn.isConnected) btn.disabled = false; }
  });
  o.querySelector('#col-vis-new-name')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    o.querySelector('#col-vis-add')?.click();
  });

  // D&D対応のリスト生成
  const listEl = o.querySelector('#col-vis-list');
  colOrder.forEach(p => {
    _addColumnDisplayOrderItem(o, p, !hiddenCols.includes(p));
  });
  // 並べ替え: pointer events 版。
  // HTML5 DnD はドラッグ中に wheel イベントが届かない仕様のため、
  // 「端超えでもスクロール継続 + ドラッグ中ホイールスクロール」を満たす pointer 実装にする
  // （自動スクロールは MeldexDragAutoScroll 共通基盤）
  let pdrag = null; // { item, pointerId, startX, startY, started }
  const PDRAG_THRESHOLD = 4;
  listEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button,input')) return;
    // タッチはリストのスクロール操作と競合するため、ハンドルからのみ並べ替え開始
    if (e.pointerType === 'touch' && !e.target.closest('.col-vis-handle')) return;
    const item = e.target.closest('.col-vis-item[data-prop]');
    if (!item) return;
    pdrag = { item, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, started: false };
    // preventDefault はしない（クリック・チェックボックス操作を殺さない）
  });
  listEl.addEventListener('pointermove', (e) => {
    if (!pdrag || e.pointerId !== pdrag.pointerId) return;
    if (!pdrag.started) {
      if (Math.abs(e.clientX - pdrag.startX) + Math.abs(e.clientY - pdrag.startY) < PDRAG_THRESHOLD) return;
      pdrag.started = true;
      pdrag.item.classList.add('is-dragging');
      try { listEl.setPointerCapture(e.pointerId); } catch {}
      window.MeldexDragAutoScroll?.beginPointerSession?.(e.clientX, e.clientY);
    }
    window.MeldexDragAutoScroll?.updatePointer?.(e.clientX, e.clientY);
    // 挿入位置はポインタのY座標基準（リスト外へはみ出している間は先頭/末尾へ寄せる）
    const items = [...listEl.querySelectorAll('.col-vis-item[data-prop]')].filter(it => it !== pdrag.item);
    if (!items.length) return;
    const y = e.clientY;
    const hit = items.find(it => {
      const r = it.getBoundingClientRect();
      return y >= r.top && y <= r.bottom;
    });
    if (hit) {
      const r = hit.getBoundingClientRect();
      if (y < r.top + r.height / 2) hit.before(pdrag.item);
      else hit.after(pdrag.item);
    } else if (y < items[0].getBoundingClientRect().top) {
      items[0].before(pdrag.item);
    } else if (y > items[items.length - 1].getBoundingClientRect().bottom) {
      items[items.length - 1].after(pdrag.item);
    }
  });
  const pdragEnd = (e) => {
    if (!pdrag || (e && e.pointerId !== pdrag.pointerId)) return;
    if (pdrag.started) {
      pdrag.item.classList.remove('is-dragging');
      try { listEl.releasePointerCapture(pdrag.pointerId); } catch {}
      window.MeldexDragAutoScroll?.endPointerSession?.();
    }
    pdrag = null;
  };
  listEl.addEventListener('pointerup', pdragEnd);
  listEl.addEventListener('pointercancel', pdragEnd);
  _updateColumnDisplayOrderModalState(o);
}

// 旧名互換: 実体は「列の表示と順序」ダイアログ。
function showColVisibilityModal(ctxOrDbPath) {
  return showColumnDisplayOrderModal(ctxOrDbPath);
}

function applyColVisibility(root) {
  let saved;
  try {
    saved = _saveColumnDisplayOrderState(root, 'シート表示: 列の表示と順序');
  } catch (error) {
    if (!['QuotaExceededError', 'SecurityError'].includes(error?.name)) throw error;
    // 保存できない場合は入力を残し、同じダイアログから再試行できるようにする。
    const alert = root.querySelector('.col-vis-save-error');
    alert.textContent = '列の表示設定を保存できませんでした。空き容量と保存の許可を確認し、もう一度適用してください。';
    alert.hidden = false;
    return;
  }
  if (!saved) return;
  const overlay = root?.classList?.contains('modal-overlay') ? root : document.querySelector('.modal-overlay');
  if (overlay?._columnDisplayOrderModalApi) overlay._columnDisplayOrderModalApi.close('apply');
  else overlay?.remove();
  renderPivot(saved.ctx);
}

/* 複数条件フィルタモーダル → gb-db-advanced-filter.js に分離 */

/* ==============================
   プロパティ型システム
   ============================== */
// 型定義: text(default), select, multi-select, number, date, checkbox, link（旧urlは読込互換）
/* プロパティ型・値エディタ → gb-db-property-types.js に分離 */
