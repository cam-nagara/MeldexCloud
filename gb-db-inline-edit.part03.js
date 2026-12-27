
// 列の追加（見出しの＋・左／右に挿入・Ctrl+Shift+Enter）の取り消し履歴。
// 操作の直後に積む（保存の完了後に積むと、続けて始めた列名変更より後ろに入り、取り消しの順が逆になる）。
// 取り消し=確認なしで列を削除、やり直し=同じ位置・同じ列タイプで列を戻す。保存に失敗した追加は何もしない。
function _dbPushColumnAddHistory(dbPath, propName, typeConfig, orderAfter, ctx, savePromise) {
  if (typeof historyPush !== 'function' || !dbPath || !propName || savePromise === false) return;
  const scope = typeof _dbScopeForPath === 'function'
    ? _dbScopeForPath(dbPath)
    : (typeof _dbScope === 'function' ? _dbScope(dbPath) : 'db:' + String(dbPath || '').replace(/\\/g, '/'));
  const config = JSON.parse(JSON.stringify(typeConfig || { type: 'text' }));
  const order = Array.isArray(orderAfter) ? [...orderAfter] : null;
  const saved = Promise.resolve(savePromise).then(result => result !== false, () => false);
  // 取り消し・やり直しの中の列の削除・復元は、表示設定（列レイアウト）の保存で別の履歴を積む。
  // 積むとやり直しの記録が消えるため、この間だけ表示設定の履歴を止める。
  const withoutNestedViewHistory = async (fn) => {
    window.__meldexSuppressLocalStorageSettingsHistory = Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) + 1;
    try { return await fn(); }
    finally {
      window.__meldexSuppressLocalStorageSettingsHistory = Math.max(0, Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) - 1);
    }
  };
  historyPush('列追加: ' + propName,
    () => withoutNestedViewHistory(async () => {
      if (!await saved) return;
      const ok = typeof _deleteColumnNoConfirm === 'function'
        ? await _deleteColumnNoConfirm(dbPath, propName, ctx)
        : false;
      if (ok === false) throw new Error('追加した列「' + propName + '」を取り消せませんでした');
    }),
    () => withoutNestedViewHistory(async () => {
      if (!await saved) return;
      // 列タイプを先に戻す（削除の印もここで外れる）。その後に列順を保存し、削除の印の無い表示設定を保存先へ送る。
      const restored = await Promise.resolve(setPropertyType(dbPath, propName, JSON.parse(JSON.stringify(config)), ctx));
      if (restored === false) throw new Error('列「' + propName + '」を戻せませんでした');
      if (order && typeof setColOrder === 'function') setColOrder(dbPath, order, { skipHistory: true, ctx });
      if (typeof _persistDbViewConfigToBackend === 'function' && typeof getDbViewConfig === 'function') {
        await Promise.resolve(_persistDbViewConfigToBackend(dbPath, getDbViewConfig(dbPath), { immediate: true }));
      }
      if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
      else if (typeof renderPivot === 'function') renderPivot(ctx);
        }),
    scope
  );
}

// 列をインラインで挿入（ダイアログなし）
// typeConfig を渡すとその列タイプで作成する（未指定なら従来どおりテキスト列）
function insertPropertyInline(refProp, direction, ctxOrDbPath, typeConfig) {
  const ctx = (typeof ctxOrDbPath === 'object' && ctxOrDbPath)
    ? ctxOrDbPath
    : (typeof _dbPaneContextFromEvent === 'function'
      ? _dbPaneContextFromEvent(null, { dbPath: typeof ctxOrDbPath === 'string' ? ctxOrDbPath : state.currentDbPath })
      : (typeof _currentPaneState === 'function' ? _currentPaneState() : null));
  const dbPath = (typeof ctxOrDbPath === 'string' ? ctxOrDbPath : '') || (ctx && ctx.dbPath) || state.currentDbPath;
  if (!dbPath) return;
  const renameGate = typeof _dbPendingColumnRenameGate === 'function' ? _dbPendingColumnRenameGate(dbPath) : null;
  if (renameGate) {
    renameGate.then(() => insertPropertyInline(refProp, direction, ctx || ctxOrDbPath, typeConfig));
    return;
  }
  const pivotData = (ctx && ctx.pivotData) || state.pivotData;
  const fallbackOrder = typeof filterDeletedDbProperties === 'function'
    ? filterDeletedDbProperties(dbPath, pivotData?.properties || [])
    : [...(pivotData?.properties || [])];
  const order = [...(getColOrder(dbPath, { ctx }) || fallbackOrder)];
  // 表は列順に無い列（値がまだ無い列・列定義だけの列）も末尾に出す（renderPivot と同じ）。
  // 列順だけで位置を探すと、その列を基準にした挿入が「列が見つかりません」で止まる。
  const shownProps = [...(pivotData?.properties || []),
    ...Object.keys((typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : null) || {})];
  (typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, shownProps) : shownProps)
    .forEach(p => { if (p && p !== '__entity__' && !order.includes(p)) order.push(p); });
  // 新しい列の初期名は typeConfig.initialName があればそれを優先する。
  // 無ければ選んだ列タイプ名にする（型未指定はテキスト）。
  const _hasTypeConfig = !!(typeConfig && typeof typeConfig === 'object');
  const _newColType = (_hasTypeConfig && typeConfig.type) ? typeConfig.type : 'text';
  const _initialName = (_hasTypeConfig && typeof typeConfig.initialName === 'string') ? typeConfig.initialName.trim() : '';
  const base = _initialName || (typeof getPropertyTypeLabel === 'function' ? getPropertyTypeLabel(_newColType) : '') || 'テキスト';
  // 列名変更した旧名は新しい列の仮の名前に使わない（名前で列を指す保存処理と重ならないように）。
  const renamedAway = typeof _dbColumnRenameAliases !== 'undefined'
    ? [...(_dbColumnRenameAliases.get(String(dbPath)) || new Map()).keys()]
    : [];
  // 列順に無い列（定義だけ残っている列）とも重ならないよう、列定義の名前も避ける。
  const definedNames = Object.keys((typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : null) || {});
  const taken = new Set([...order, ...definedNames, ...(pivotData?.properties || []), ...renamedAway]);
  let idx = 1, name = base;
  while (taken.has(name)) { idx++; name = base + idx; }
  // メニューを開いた後に基準列の列名が変わっていても、今の名前で位置を決める。
  const currentRefProp = typeof _dbResolveCurrentColumnName === 'function'
    ? _dbResolveCurrentColumnName(dbPath, refProp, order)
    : refProp;
  if (refProp === '__entity__' && !order.includes('__entity__')) {
    // トピック名列は列順に含まれないことがある（その時は先頭に表示される）。
    // 左にも入れられるよう、表示どおり先頭に置いてから位置を決める。
    order.splice(0, 0, '__entity__');
  }
  const refIdx = order.indexOf(currentRefProp);
  if (refIdx < 0 && refProp) {
    // 基準列が見つからない時に黙って末尾へ入れない（以前は右端へ追加されていた）。
    if (typeof showStatus === 'function') showStatus('挿入する位置の列が見つかりません: ' + refProp, true);
    return;
  } else if (refIdx >= 0) {
    const insertIdx = direction === 'left' ? refIdx : refIdx + 1;
    order.splice(insertIdx, 0, name);
  } else {
    order.push(name);
  }
  setColOrder(dbPath, order, { skipHistory: true, ctx });
  // typeConfig.initialName は列名決定のみに使うヒントであり、列タイプ設定として保存しない。
  const typeConfigToSave = _hasTypeConfig ? { ...typeConfig } : { type: 'text' };
  delete typeConfigToSave.initialName;
  const typeSave = setPropertyType(dbPath, name, typeConfigToSave, ctx);
  _dbPushColumnAddHistory(dbPath, name, typeConfigToSave, order, ctx, typeSave);
  if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
  else renderPivot(ctx);
  // 挿入後にヘッダーをインラインリネームモードに
  setTimeout(() => {
    const _ctx = ctx || _currentPaneState();
    const th = _paneEl(_ctx, '#' + (_ctx.tableId || 'pivot-table') + ` thead th[data-prop="${name}"]`);
    // _ctx を渡さないと startHeaderInlineRename() が _dbPaneContextFromEvent() で再解決し、
    // 埋め込みシート（グローバル _panes レジストリ未登録）の場合はメイン画面側の別ペインへ
    // 誤って解決され得る（showColHeaderMenu 系と同根。2026-07-15 徹底チェックで発見）。
    if (th) startHeaderInlineRename(th, name, dbPath, _ctx);
    else {
      const treeHeader = _ctx?.containerEl?.querySelector?.(`.db-tree-header-cell[data-db-col-token="${MeldexEscape.cssIdent(name)}"]`)
        || document.querySelector(`.tree-view .db-tree-header-cell[data-db-col-token="${MeldexEscape.cssIdent(name)}"]`);
      if (treeHeader && typeof showColHeaderMenu === 'function') {
        const rect = treeHeader.getBoundingClientRect();
        showColHeaderMenu({
          target: treeHeader,
          currentTarget: treeHeader,
          clientX: rect.right,
          clientY: rect.bottom,
        }, name, 0, _ctx, dbPath, {
          omitGroupBy: true,
          includeManualSort: true,
        });
        setTimeout(() => document.querySelector('.gb-context-menu input')?.focus(), 0);
      }
    }
  }, 30);
}

// エントリのメインステータスを判定（最も優先度の高いステータス）
function getEntityMainStatus(entityData) {
  const order = ['掲載済み', '採用', '案', 'ボツ'];
  let best = 'ボツ';
  for (const propVals of Object.values(entityData)) {
    if (!Array.isArray(propVals)) continue;
    for (const v of propVals) {
      const idx = order.indexOf(v.status);
      if (idx >= 0 && idx < order.indexOf(best)) best = v.status;
    }
  }
  return best;
}

// 複数条件フィルタ適用
function applyAdvancedFilters(values, propName, filters) {
  const propFilters = filters.filter(f => f.property === propName || f.property === '*');
  if (propFilters.length === 0) return values;
  return values.filter(v => {
    return propFilters.every(f => {
      const target = f.field === 'status' ? v.status : v.value;
      switch (f.operator) {
        case 'equals': return target === f.value;
        case 'not_equals': return target !== f.value;
        case 'contains': return target && target.includes(f.value);
        case 'not_contains': return !target || !target.includes(f.value);
        case 'empty': return !target || target.trim() === '';
        case 'not_empty': return target && target.trim() !== '';
        default: return true;
      }
    });
  });
}

// フッター集計行
function _closePivotAggregationDropdowns(scope) {
  const paneId = scope?.paneId
    || scope?.dataset?.dbPaneId
    || scope?.closest?.('[data-pane-id]')?.dataset?.paneId
    || '';
  const paneRoot = scope?.containerEl
    || scope?.closest?.('[data-pane-id]')
    || document;
  paneRoot.querySelectorAll('.count-type-select[aria-expanded="true"]').forEach(el => {
    el.setAttribute('aria-expanded', 'false');
  });
  document.querySelectorAll('.count-type-dropdown').forEach(el => {
    if (paneId && el.dataset.dbPaneId !== paneId) return;
    el.remove();
  });
}

function _pivotAggregationLabel(aggTypes, key) {
  return (aggTypes || []).find(opt => opt.key === key)?.label || '-';
}

function _openPivotAggregationDropdown(anchor, aggTypes, currentKey, onSelect, ctx) {
  if (!anchor || !Array.isArray(aggTypes)) return;
  closeAllDropdowns(ctx || anchor);
  _closePivotAggregationDropdowns(ctx || anchor);
  const dd = document.createElement('div');
  dd.className = 'status-dropdown count-type-dropdown';
  if (ctx?.paneId) dd.dataset.dbPaneId = ctx.paneId;
  dd.setAttribute('role', 'listbox');
  dd.setAttribute('aria-label', '集計タイプ');

  aggTypes.forEach(opt => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'status-dropdown-item count-type-dropdown-item';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', opt.key === currentKey ? 'true' : 'false');
    item.textContent = opt.label;
    if (opt.key === currentKey) item.classList.add('selected');
    item.addEventListener('click', () => {
      _closePivotAggregationDropdowns(ctx || anchor);
      if (typeof onSelect === 'function') onSelect(opt.key);
      anchor.focus?.();
    });
    dd.appendChild(item);
  });

  document.body.appendChild(dd);
  if (typeof positionPopup === 'function') {
    positionPopup(dd, anchor.getBoundingClientRect(), { prefer: 'above', gap: 2 });
  } else {
    const rect = anchor.getBoundingClientRect();
    const z = typeof _getZoom === 'function' ? _getZoom() : 1;
    dd.style.position = 'fixed';
    dd.style.left = (rect.left / z) + 'px';
    dd.style.top = (rect.top / z - dd.offsetHeight - 2) + 'px';
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(dd);
  }
  if (typeof _enableDropdownKeyNav === 'function') _enableDropdownKeyNav(dd, '.count-type-dropdown-item');

  setTimeout(() => {
    const closer = (e) => {
      if (dd.contains(e.target) || anchor.contains?.(e.target)) return;
      _closePivotAggregationDropdowns(ctx || anchor);
      document.removeEventListener('pointerdown', closer);
    };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

function renderPivotFooter(visibleProps, entitiesMap, entityNames, pinnedCols, savedWidths, propTypes, ctx, footerOptions) {
  ctx = ctx || _currentPaneState();
  const _ftblId = ctx.tableId || 'pivot-table';
  const tfoot = _paneEl(ctx, '#' + _ftblId + ' tfoot');
  if (!tfoot) return;
  tfoot.innerHTML = '';
  const dbPath = ctx.dbPath || state.currentDbPath;
  const filterMode = ctx.filter ?? state.filter ?? 'disabled';
  const countTypes = getCountTypes(dbPath, { ctx });

  // フッター表示トグル（localStorageで管理）
  const showFooter = typeof getShowFooter === 'function' ? getShowFooter(dbPath, { ctx }) : (getDbViewConfig(dbPath).showFooter || false);
  if (!showFooter) return;

  const { renderedCols, entityColumnPinned, pinnedOffsets, entityWidth } = footerOptions || {};
  // 幅はヘッダー・データ行と同じ CSS 変数から取る（ズレると固定列だけ横にずれる）
  const rowControlsWidth = typeof _dbRowControlsWidth === 'function'
    ? _dbRowControlsWidth(_paneEl(ctx, '#' + _ftblId))
    : 56;

  const tr = document.createElement('tr');
  tr.setAttribute('role', 'row');

  // 行先頭コントロール列に対応する空セル（列数を揃えるため）
  const tdControls = document.createElement('td');
  tdControls.className = 'col-row-controls';
  tdControls.setAttribute('role', 'cell');
  tdControls.setAttribute('aria-hidden', 'true');
  tr.appendChild(tdControls);

  const tdLabel = document.createElement('td');
  tdLabel.className = 'col-entity';
  tdLabel.dataset.dbColToken = '__entity__';
  tdLabel.setAttribute('role', 'rowheader');
  tdLabel.setAttribute('aria-label', '集計');
  tdLabel.textContent = '集計';
  tdLabel.style.fontStyle = 'italic';
  const _footerEntW = entityWidth || (savedWidths && savedWidths['__entity__']) || 150;
  tdLabel.style.width = _footerEntW + 'px';
  tdLabel.style.minWidth = _footerEntW + 'px';
  tdLabel.style.maxWidth = _footerEntW + 'px';

  // フェーズ2: エントリ名列（集計ラベル）も他の列と同じ並べ替え順序（renderedCols）で配置する
  const cols = Array.isArray(renderedCols) && renderedCols.length ? renderedCols : ['__entity__', ...visibleProps];
  const pinnedColSet = new Set(Array.isArray(pinnedCols) ? pinnedCols : []);
  const effectivePinnedOffsets = pinnedOffsets || (typeof _dbPinnedColumnOffsets === 'function'
    ? _dbPinnedColumnOffsets(cols, pinnedCols, entityColumnPinned, savedWidths, _footerEntW, rowControlsWidth)
    : {});
  cols.forEach(token => {
    if (token === '__entity__') {
      const entityLeft = effectivePinnedOffsets.__entity__;
      const entityShouldStick = entityColumnPinned && Number.isFinite(entityLeft);
      tdLabel.style.position = entityShouldStick ? 'sticky' : '';
      tdLabel.style.left = entityShouldStick ? entityLeft + 'px' : '';
      tr.appendChild(tdLabel);
      return;
    }
    const propName = token;
    const td = document.createElement('td');
    td.dataset.dbColToken = propName;
    td.setAttribute('role', 'cell');
    td.setAttribute('aria-label', `集計 / ${propName}`);
    if (pinnedColSet.has(propName)) {
      td.classList.add('col-pinned');
      const pinnedLeft = effectivePinnedOffsets[propName];
      if (Number.isFinite(pinnedLeft)) td.style.left = pinnedLeft + 'px';
    }

    const countType = countTypes[propName] || 'none';
    const fPtc = propTypes?.[propName];
    const resolveAggTypes = () => {
      const resolvedType = fPtc?.type || (typeof inferPropertyType === 'function' ? inferPropertyType(propName, entitiesMap, entityNames, filterMode) : 'text');
      return typeof getAggregationTypesForProperty === 'function'
        ? getAggregationTypesForProperty(resolvedType)
        : [{key:'none',label:'-'},{key:'count',label:'件数'},{key:'unique',label:'ユニーク'},{key:'empty',label:'空'},{key:'not_empty',label:'非空'}];
    };
    const needsAsyncAggregation = countType !== 'none' && fPtc?.type === 'rollup' && typeof calcAggregationAsync === 'function';
    const result = countType === 'none'
      ? ''
      : (needsAsyncAggregation ? '計算中...' : (typeof calcAggregation === 'function'
          ? calcAggregation(propName, entitiesMap, entityNames, countType, fPtc, propTypes, filterMode)
          : calcColumnCount(propName, entitiesMap, entityNames, countType, fPtc, propTypes, filterMode)));

    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'display:flex;align-items:center;gap:4px;';
    let cachedAggTypes = countType === 'none' ? null : resolveAggTypes();
    const sel = document.createElement('button');
    sel.type = 'button';
    sel.className = 'count-type-select';
    if (typeof _dbE2eId === 'function') sel.dataset.e2eId = _dbE2eId(ctx, 'footer-count-type', propName);
    sel.setAttribute('aria-haspopup', 'listbox');
    sel.setAttribute('aria-expanded', 'false');
    sel.setAttribute('aria-label', `集計タイプ / ${propName}`);
    sel.textContent = countType === 'none' ? '-' : _pivotAggregationLabel(cachedAggTypes, countType);
    sel.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!cachedAggTypes) cachedAggTypes = resolveAggTypes();
      sel.setAttribute('aria-expanded', 'true');
      _openPivotAggregationDropdown(sel, cachedAggTypes, countType, (nextType) => {
        sel.setAttribute('aria-expanded', 'false');
        setCountType(dbPath, propName, nextType, { ctx });
        renderPivot(ctx);
      }, ctx);
    });
    wrapper.appendChild(sel);

    if (countType !== 'none') {
      const span = document.createElement('span');
      span.textContent = result;
      wrapper.appendChild(span);
      if (needsAsyncAggregation) {
        calcAggregationAsync(propName, entitiesMap, entityNames, countType, fPtc, propTypes, filterMode, { dbPath, sourceDbPath: dbPath })
          .then(value => { if (span.isConnected) span.textContent = value; })
          .catch(() => { if (span.isConnected) span.textContent = '-'; });
      }
    }
    td.appendChild(wrapper);
    tr.appendChild(td);
  });
  // ＋プロパティ列の空セル
  const tdAddFoot = document.createElement('td');
  tdAddFoot.className = 'col-add-prop-cell';
  tdAddFoot.setAttribute('role', 'cell');
  tr.appendChild(tdAddFoot);
  tfoot.appendChild(tr);
}

function calcColumnCount(propName, entitiesMap, entityNames, type, ptc, propTypes, filterMode) {
  if (type === 'none') return '';
  let count = 0, uniqueSet = new Set(), empty = 0, notEmpty = 0;
  entityNames.forEach(en => {
    // 数式プロパティの場合、計算結果で集計
    if (ptc && ptc.type === 'formula' && ptc.formula) {
      const result = formulaEvalForEntity(ptc.formula, entitiesMap[en], { propTypes });
      const v = result.error ? '' : String(result.value);
      if (!v || v === '') empty++;
      else { notEmpty++; count++; uniqueSet.add(v); }
    } else {
      const vals = filterValues(entitiesMap[en][propName] || [], undefined, filterMode);
      if (vals.length === 0) empty++;
      else { notEmpty++; vals.forEach(v => { count++; uniqueSet.add(v.value); }); }
    }
  });
  switch (type) {
    case 'count': return count;
    case 'unique': return uniqueSet.size;
    case 'empty': return empty;
    case 'not_empty': return notEmpty;
    default: return '';
  }
}

// アクティブセル管理
let activeCell = null;
let rangeAnchorCell = null;
let dbCellClipboard = null;
let dbCellClipboardAt = 0;
// コピーしたセルの情報（ステータス・メモ・複数セルの並び）を貼り付けに使ってよいのは、OSのクリップボードの中身が
// 「そのセルをコピーした時に書いた文字」と同じままの間だけ（2026-12-23 利用者決定: ほかのアプリやシート以外の場所で
// 新しくコピーしたら、そちらを優先する）。時間だけで前のセルを優先する判定はしない。
// OSのクリップボードを読めない環境（権限なし・読み取りを断られる）では新しいコピーを見分けられないので、
// 従来どおりコピーしたセルを使う。その時だけ、古いコピーをいつまでも貼らないための上限として30分を残す。
const DB_CELL_UNVERIFIED_CLIPBOARD_LIMIT_MS = 30 * 60 * 1000;
let dbCellClipboardSystemWritten = false;
let dbCellSystemClipboardReadable = null;
let dbCellBulkBarRaf = 0;
let dbActiveCellSeq = 0;

function _scrollDbActiveCellIntoView(td) {
  if (!td) return;
  const table = td.closest?.('table');
  const scroller = td.closest?.('.pivot-view, #pivot-view') || table?.closest?.('.pivot-view, #pivot-view')
    || (typeof _getDbViewScrollContainer === 'function' ? _getDbViewScrollContainer(null, 'pivot') : null);
  if (!scroller) {
    td.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return;
  }
  const cellRect = td.getBoundingClientRect?.();
  const scrollRect = scroller.getBoundingClientRect?.();

  if (!cellRect || !scrollRect || cellRect.width <= 0 || cellRect.height <= 0) return;
  const headerRect = table?.querySelector?.('thead')?.getBoundingClientRect?.();
  const headerHeight = headerRect && headerRect.bottom > scrollRect.top && headerRect.top < scrollRect.bottom
    ? Math.max(0, headerRect.height)
    : 0;
  const cellIndex = td.parentElement ? Array.from(td.parentElement.children).indexOf(td) : -1;
  const isEntityCell = td.classList.contains('col-entity');
  // 行先頭コントロール列（＋/ハンドル/チェックボックス）は常に固定表示。
  const controlsRect = table.querySelector('tbody tr:not(.group-header-row):not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row) td.col-row-controls')?.getBoundingClientRect?.();
  // エントリ名列は「先頭にある間」だけ固定表示（entity-col-unpinned クラスで判定）。
  // 対象セル自身がエントリ名列の場合は、自分自身の幅を左端リミットに含めない。
  const entityPinned = !!table && !table.classList.contains('entity-col-unpinned');
  const entityRect = entityPinned && !isEntityCell && cellIndex > 0
    ? table.querySelector('tbody tr:not(.group-header-row):not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row) td.col-entity')?.getBoundingClientRect?.()
    : null;
  const pad = 4;
  const fixedLeftWidth = (controlsRect?.width || 0) + (entityRect?.width || 0);
  const cellLeftInScroller = cellRect.left - scrollRect.left + scroller.scrollLeft;
  const cellRightInScroller = cellRect.right - scrollRect.left + scroller.scrollLeft;
  const minVisibleLeft = scroller.scrollLeft + fixedLeftWidth + pad;
  const maxVisibleRight = scroller.scrollLeft + scrollRect.width - pad;

  let targetScrollLeft = scroller.scrollLeft;
  if (cellRightInScroller > maxVisibleRight) {
    targetScrollLeft = cellRightInScroller - scrollRect.width + pad;
    // セル幅が表示領域より広い場合は左端を固定列右端に合わせる
    if (cellLeftInScroller < targetScrollLeft + fixedLeftWidth + pad) {
      targetScrollLeft = cellLeftInScroller - fixedLeftWidth - pad;
    }
  } else if (cellLeftInScroller < minVisibleLeft) {
    targetScrollLeft = cellLeftInScroller - fixedLeftWidth - pad;
  }

  const cellTopInScroller = cellRect.top - scrollRect.top + scroller.scrollTop;
  const cellBottomInScroller = cellRect.bottom - scrollRect.top + scroller.scrollTop;
  const minVisibleTop = scroller.scrollTop + headerHeight + pad;
  const maxVisibleBottom = scroller.scrollTop + scrollRect.height - pad;

  let targetScrollTop = scroller.scrollTop;
  if (cellBottomInScroller > maxVisibleBottom) {
    targetScrollTop = cellBottomInScroller - scrollRect.height + pad;
    // セル高さが表示領域より高い場合は上端をヘッダー下端に合わせる
    if (cellTopInScroller < targetScrollTop + headerHeight + pad) {
      targetScrollTop = cellTopInScroller - headerHeight - pad;
    }
  } else if (cellTopInScroller < minVisibleTop) {
    targetScrollTop = cellTopInScroller - headerHeight - pad;
  }

  targetScrollLeft = Math.max(0, Math.round(targetScrollLeft));
  targetScrollTop = Math.max(0, Math.round(targetScrollTop));
  if (scroller.scrollLeft !== targetScrollLeft) scroller.scrollLeft = targetScrollLeft;
  if (scroller.scrollTop !== targetScrollTop) scroller.scrollTop = targetScrollTop;
}

function _scheduleDbActiveCellScroll(td) {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => _scrollDbActiveCellIntoView(td));
  } else {
    setTimeout(() => _scrollDbActiveCellIntoView(td), 0);
  }
}

function _clearDbCellRangeSelection(table) {
  (table || document).querySelectorAll('.db-range-selected').forEach(cell => {
    cell.classList.remove('db-range-selected');
    cell.removeAttribute('aria-selected');
  });
}

function _dbCellCoords(table, td) {
  if (!table || !td) return null;
  const tr = td.parentElement;
  let rows = Array.from(table.querySelectorAll('tbody tr:not(.group-header-row):not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row)'));
  const virtualRows = typeof _dbVirtualStateForTable === 'function' ? _dbVirtualStateForTable(table) : null;
  if (virtualRows) {
    const rowByName = new Map(rows.map(rowEl => [rowEl.dataset.entityName || '', rowEl]));
    rows = (virtualRows.entityNames || []).map(name => rowByName.get(name) || null);
  }
  const row = virtualRows && tr?.dataset?.entityName
    ? virtualRows.entityNames.indexOf(tr.dataset.entityName)
    : rows.indexOf(tr);
  const col = tr ? Array.from(tr.children).indexOf(td) : -1;
  if (row < 0 || col < 0) return null;
  return { row, col, rows };
}

function _dbCellAt(table, rowIdx, colIdx) {
  const rows = Array.from(table.querySelectorAll('tbody tr:not(.group-header-row):not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row)'));
  const virtualRows = typeof _dbVirtualStateForTable === 'function' ? _dbVirtualStateForTable(table) : null;
  if (virtualRows) {
    const entityName = virtualRows.entityNames?.[rowIdx];
    if (!entityName) return null;
    const cssName = MeldexEscape.cssIdent(entityName);
    const row = table.querySelector(`tbody tr[data-entity-name="${cssName}"]`);
    if (!row) {
      if (typeof _dbRequestVirtualCellReveal === 'function') _dbRequestVirtualCellReveal(table, rowIdx, colIdx);
      return null;
    }
    const maxCol = row.children.length - 2;
    if (colIdx < 0 || colIdx > maxCol) return null;
    return row.children[colIdx] || null;
  }
  if (rowIdx < 0 || rowIdx >= rows.length) return null;
  const row = rows[rowIdx];
  if (!row) return null;
  const maxCol = row.children.length - 2;
  if (colIdx < 0 || colIdx > maxCol) return null;
  return row.children[colIdx] || null;
}

function _markDbCellRange(table, anchor, target) {
  if (!table || !anchor || !target) return;
  const a = _dbCellCoords(table, anchor);
  const b = _dbCellCoords(table, target);
  if (!a || !b) return;
  _clearDbCellRangeSelection(table);
  const [rowStart, rowEnd] = a.row < b.row ? [a.row, b.row] : [b.row, a.row];
  const [colStart, colEnd] = a.col < b.col ? [a.col, b.col] : [b.col, a.col];
  for (let r = rowStart; r <= rowEnd; r += 1) {
    const tr = a.rows[r];
    if (!tr) continue;
    const maxCol = tr.children.length - 2;
    for (let c = Math.max(colStart, DB_ROW_CONTROLS_COL_COUNT); c <= Math.min(colEnd, maxCol); c += 1) {
      const cell = tr.children[c];
      if (!cell || cell.classList.contains('col-add-prop-cell') || cell.classList.contains('col-row-controls')) continue;
      cell.classList.add('db-range-selected');
      cell.setAttribute('aria-selected', 'true');
    }
  }
  _scheduleDbCellBulkBarUpdate(table);
}

function _setDbCellRangeSelected(cell, selected) {
  if (!cell || cell.classList.contains('col-add-prop-cell') || cell.classList.contains('col-row-controls')) return;
  cell.classList.toggle('db-range-selected', !!selected);
  if (selected) cell.setAttribute('aria-selected', 'true');
  else cell.removeAttribute('aria-selected');
  _scheduleDbCellBulkBarUpdate(cell.closest('table'));
}

function _dbSelectedDataCells(table, includeActive = true) {
  const cells = Array.from((table || document).querySelectorAll('tbody td.db-range-selected[data-prop-name]'));
  if (includeActive && activeCell?.dataset?.propName && activeCell.closest('table') === table && !cells.includes(activeCell)) {
    cells.push(activeCell);
  }
  cells.sort((a, b) => {
    const ca = _dbCellCoords(table, a);
    const cb = _dbCellCoords(table, b);
    if (!ca || !cb) return 0;
    return ca.row === cb.row ? ca.col - cb.col : ca.row - cb.row;
  });
  return cells;
}

function _dbCellBulkPaneId(table) {
  const ctx = _dbContextForCell(activeCell || table);
  return (ctx && ctx.paneId) || table?.closest?.('[data-pane-id]')?.dataset?.paneId || 'main';
}

function _dbCellBulkBarsFor(table) {
  const paneId = _dbCellBulkPaneId(table);
  return Array.from(document.querySelectorAll(`.db-cell-bulk-bar[data-pane-id="${paneId}"]`));
}

function _hideDbCellBulkBar(table) {
  _dbCellBulkBarsFor(table).forEach(bar => bar.remove());
}

function _clearDbCellSelection(table) {
  _clearDbCellRangeSelection(table);
  rangeAnchorCell = null;
  table?.querySelectorAll?.('thead th.active-cell').forEach(th => th.classList.remove('active-cell'));
  if (activeCell) {
    activeCell.classList.remove('active-cell');
    activeCell.tabIndex = -1;
  }
  // 描き直しの戻しなどで残った枠も外す（強調は常に1か所）。
  (table || document).querySelectorAll?.('td.active-cell').forEach(cell => _dbDeactivateActiveCell(cell));
  activeCell = null;
  _dbActiveCellIdentity = null;
  _hideDbCellBulkBar(table);
}

function _dbHasInternalCellClipboard() {
  // キー入力の時点（同期）の入口判定。実際にコピーしたセルを使うかどうかは、貼り付けの中でOSのクリップボードと
  // 照らして決める（_dbResolvePasteClipboard）。読めないと分かっている環境だけ、上限の30分をここでも見る。
  return !!(dbCellClipboard && Array.isArray(dbCellClipboard.cells)
    && dbCellClipboard.cells.length
    && (dbCellSystemClipboardReadable !== false || _dbCellClipboardWithinUnverifiedLimit()));
}

function _dbCellClipboardWithinUnverifiedLimit() {
  return Date.now() - dbCellClipboardAt < DB_CELL_UNVERIFIED_CLIPBOARD_LIMIT_MS;
}

function _dbClipboardSameText(a, b) {
  const plain = value => String(value ?? '').replace(/\r\n?/g, '\n');
  return plain(a) === plain(b);
}

// 貼り付けに使う中身を決める。OSのクリップボードの読み取りは1回だけ（一致の比較は文字列1本）。
async function _dbResolvePasteClipboard(propName) {
  let systemText = '';
  let systemRead = false;
  try {
    if (typeof navigator.clipboard?.readText === 'function') {
      systemText = await navigator.clipboard.readText() || '';
      systemRead = true;
    }
  } catch {}
  dbCellSystemClipboardReadable = systemRead;
  let clipboard = dbCellClipboard && Array.isArray(dbCellClipboard.cells) && dbCellClipboard.cells.length ? dbCellClipboard : null;
  if (clipboard) {
    if (systemRead && dbCellClipboardSystemWritten) {
      // 読めて、コピーの時に書けていた: 中身が変わっていたら、ほかで新しくコピーされている。
      if (!_dbClipboardSameText(systemText, clipboard.text)) {
        if (dbCellClipboard === clipboard) dbCellClipboard = null;
        clipboard = null;
      }
    } else if (!_dbCellClipboardWithinUnverifiedLimit()) {
      // 照らせない（読めない／コピーの時に書けなかった）: コピーしたセルを使うが、30分を過ぎたものは使わない。
      if (dbCellClipboard === clipboard) dbCellClipboard = null;
      clipboard = null;
    }
  }
  if (!clipboard && systemText) clipboard = _dbClipboardFromText(systemText, propName);
  return clipboard;
}

function _dbCellBulkPaneHostFrom(el) {
  const host = el?.closest?.('.gb-pane-content,.pane-content,[data-pane-id]');
  if (!host) return null;
  if (!host.matches?.('#pivot-view,.pivot-view')) return host;
  return host.parentElement?.closest?.('.gb-pane-content,.pane-content,[data-pane-id]') || null;
}

function _dbCellBulkHost(table) {
  const ctx = _dbContextForCell(table) || _dbContextForCell(activeCell);
  const ctxHost = _dbCellBulkPaneHostFrom(ctx?.containerEl);
  if (ctxHost) return ctxHost;
  const paneHost = _dbCellBulkPaneHostFrom(table);
  if (paneHost) return paneHost;
  const pivotHost = table?.closest?.('#pivot-view,.pivot-view');
  const pivotPaneHost = _dbCellBulkPaneHostFrom(pivotHost?.parentElement);
  if (pivotPaneHost) return pivotPaneHost;
  return table?.closest?.('#main-views')
    || document.getElementById('main-views')
    || document.body;
}

function _dbBulkPasteStartCell(table) {
  const selected = _dbSelectedDataCells(table, false);
  if (selected.length > 0) return selected[0];
  const visual = _dbCurrentVisualActiveCell();
  if (visual?.dataset?.propName && table?.contains?.(visual)) return visual;
  return activeCell?.dataset?.propName && table?.contains?.(activeCell) ? activeCell : null;
}

// 複数選択セルの候補値ステータスを一括変更する（選択中の全セルが候補値ちょうど1個・編集可能・
// ステータス機能ONのときだけ対象。1つでも 0個/2個以上/編集不可のセルがあれば null を返しボタンを出さない）。
function _dbBulkStatusTargets(table, ctx) {
  if (!ctx) return null;
  const dbPath = ctx.dbPath || state.currentDbPath || '';
  if (!dbPath || typeof getStatusEnabled !== 'function' || !getStatusEnabled(dbPath)) return null;
  const data = ctx.pivotData || state.pivotData;
  if (!data || !data.entities) return null;
  const cells = _dbSelectedDataCells(table, true);
  if (cells.length <= 1) return null;
  const targets = [];
  for (const td of cells) {
    if (typeof _dbCellAllowsPaste === 'function' && !_dbCellAllowsPaste(td, ctx)) return null;
    const { entityName, propName } = _dbCellEntityAndProp(td);
    const values = data.entities?.[entityName]?.[propName];
    if (!Array.isArray(values) || values.length !== 1) return null;
    targets.push({ td, entityName, propName, val: values[0] });
  }
  return targets.length ? targets : null;
}

// 同一エントリファイル内の複数値へ順にステータスを書き込む。1件書き込むとエントリのリビジョンが
// 上がるため、同ファイルの後続書き込みへ最新リビジョンを引き継がないと 409 競合で弾かれる
// （複数セルが同じ行＝同じエントリに属する一括変更で必ず発生する）。取り消し/やり直し時は各値の
// entry_revision が直前バッチの書き込み順でズレているため、先に同一ファイルの最新リビジョンを
// 集約し、最初の書き込みから正しい baseRevision を使う。
async function _dbWriteStatusesThreaded(items, statusFor) {
  const revByFile = {};
  for (const it of items) {
    const val = it && (it.val || it);
    if (!val || !val.file) continue;
    const r = Number(val.entry_revision ?? val.revision);
    if (Number.isInteger(r) && (revByFile[val.file] == null || r > revByFile[val.file])) revByFile[val.file] = r;
  }
  for (const it of items) {
    const val = it && (it.val || it);
    if (!val) continue;
    const f = val.file;
    if (f && revByFile[f] != null) val.entry_revision = revByFile[f];
    const st = statusFor(it);
    await _apiPutValue(val, { new_status: st });
    val.status = st;
    if (f && val.entry_revision != null) revByFile[f] = val.entry_revision;
  }
}

async function _dbApplyBulkCellStatus(table, ctx, targets, newStatus) {
  if (!Array.isArray(targets) || !targets.length) return;
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const snapshots = targets.map(t => ({ val: t.val, oldStatus: t.val?.status ?? '' }));
  try {
    await _dbWriteStatusesThreaded(targets, () => newStatus);
  } catch (e) {
    if (typeof showStatus === 'function') showStatus('ステータスの一括変更に失敗しました', true);
    if (dbPath) await selectDatabase(dbPath, ctx || undefined, { silent: true });
    return;
  }
  // 取り消し（1操作で全セルを元に戻す）。同一エントリ内の複数値もリビジョンを引き継いで書き込む。
  if (typeof historyPush === 'function') {
    const scope = typeof _dbScope === 'function' ? _dbScope(dbPath) : ('db:' + String(dbPath || '').split('/').pop());
    const applyAll = async (statusFor) => {
      await _dbWriteStatusesThreaded(snapshots, statusFor);
      if (dbPath) await selectDatabase(dbPath, ctx || undefined, { silent: true });
    };
    historyPush(
      'ステータス一括変更: ' + newStatus + ' (' + snapshots.length + ' 件)',
      () => applyAll(s => s.oldStatus),
      () => applyAll(() => newStatus),
      scope
    );
  }
  if (typeof showStatus === 'function') showStatus('ステータスを一括変更: ' + newStatus + ' (' + targets.length + ' 件)');
  if (dbPath) await selectDatabase(dbPath, ctx || undefined, { silent: true });
}

function _dbShowBulkCellStatusMenu(anchorEl, table) {
  const ctx = _dbContextForCell(table) || _dbContextForCell(activeCell);
  const targets = _dbBulkStatusTargets(table, ctx);
  if (!targets) {
    if (typeof showStatus === 'function') showStatus('候補値が1つのセルだけを選択してください');
    return;
  }
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  if (typeof closeAllDropdowns === 'function') closeAllDropdowns(ctx || anchorEl);
  const dd = document.createElement('div');
  dd.className = 'status-dropdown';
  if (ctx?.paneId) dd.dataset.dbPaneId = ctx.paneId;
  const statuses = typeof getStatusList === 'function' ? getStatusList(dbPath) : [];
  statuses.forEach(stObj => {
    const st = stObj.name;
    const item = document.createElement('div');
    item.className = 'status-dropdown-item';
    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;display:inline-block;';
    dot.style.background = stObj.color;
    item.appendChild(dot);
    item.appendChild(document.createTextNode(' ' + st));
    item.addEventListener('click', () => {
      if (typeof closeAllDropdowns === 'function') closeAllDropdowns(ctx || anchorEl);
      _dbApplyBulkCellStatus(table, ctx, targets, st).catch(() => {
        if (typeof showStatus === 'function') showStatus('ステータスの一括変更に失敗しました', true);
      });
    });
    dd.appendChild(item);
  });
  document.body.appendChild(dd);
  if (typeof positionPopup === 'function' && anchorEl) {
    positionPopup(dd, anchorEl.getBoundingClientRect());
  } else if (anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    dd.style.position = 'fixed';
    dd.style.left = rect.left + 'px';
    dd.style.top = (rect.bottom + 2) + 'px';
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(dd);
  }
}

function _updateDbCellBulkBar(table) {
  const targetTable = table || activeCell?.closest?.('table') || (typeof _currentPivotTable === 'function' ? _currentPivotTable() : null);
  if (!targetTable || !targetTable.isConnected) {
    _hideDbCellBulkBar(targetTable);
    return;
  }
  const selected = _dbSelectedDataCells(targetTable, true);
  if (selected.length <= 1) {
    _hideDbCellBulkBar(targetTable);
    return;
  }

  const paneId = _dbCellBulkPaneId(targetTable);
  const host = _dbCellBulkHost(targetTable);
  let bar = document.querySelector(`.db-cell-bulk-bar[data-pane-id="${paneId}"]`);
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'db-cell-bulk-bar gb-selection-float-bar';
    bar.dataset.paneId = paneId;
    bar.dataset.selectionFloatPaneId = paneId;
    bar.dataset.e2eId = 'db-cell-bulk-bar-' + paneId;
    bar.addEventListener('pointerdown', event => event.stopPropagation());
    (host || document.body).appendChild(bar);
  }
  if (window.GBSelectionFloatMenu) {
    window.GBSelectionFloatMenu.bindDrag(bar, { host });
    window.GBSelectionFloatMenu.resetPosition(bar, { host, anchor: targetTable, zIndex: '510' });
  }
  bar.innerHTML = '';
  if (window.GBSelectionFloatMenu) {
    bar.appendChild(window.GBSelectionFloatMenu.createDragHandle());
  }

  const label = document.createElement('span');
  label.className = 'db-cell-bulk-count gb-selection-float-count';
  label.textContent = selected.length + ' セル選択中';
  bar.appendChild(label);

  const makeButton = (labelText, e2eId, onClick, options = {}) => {
    const btn = window.GBSelectionFloatMenu
      ? window.GBSelectionFloatMenu.button(labelText, {
          e2eId: e2eId + '-' + paneId,
          danger: options.danger,
          muted: options.muted,
          onClick,
        })
      : document.createElement('button');
    if (!window.GBSelectionFloatMenu) {
      btn.type = 'button';
      btn.textContent = labelText;
      btn.dataset.e2eId = e2eId + '-' + paneId;
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      });
    }
    bar.appendChild(btn);
    return btn;
  };

  makeButton('コピー', 'db-cell-bulk-copy', () => {
    _dbCopySelectedCells(targetTable).catch(() => {
      if (typeof showStatus === 'function') showStatus('セルのコピーに失敗しました', true);
    });
  });
  makeButton('貼り付け', 'db-cell-bulk-paste', () => {
    _dbPasteClipboardCells(targetTable, _dbBulkPasteStartCell(targetTable)).catch(() => {
      if (typeof showStatus === 'function') showStatus('セルの貼り付けに失敗しました', true);
    });
  });
  // ステータス一括変更（選択中の全セルが候補値ちょうど1個・ステータス機能ONのときだけ表示）
  const _bulkStatusCtx = _dbContextForCell(targetTable) || _dbContextForCell(activeCell);
  if (_dbBulkStatusTargets(targetTable, _bulkStatusCtx)) {
    const statusBtn = makeButton('ステータス変更', 'db-cell-bulk-status', () => {
      _dbShowBulkCellStatusMenu(statusBtn, targetTable);
    });
  }
  makeButton('削除', 'db-cell-bulk-delete', () => {
    _dbClearSelectedCells(targetTable).catch(() => {
      if (typeof showStatus === 'function') showStatus('セルの削除に失敗しました', true);
    });
  }, { danger: true });
  makeButton('選択解除', 'db-cell-bulk-clear', () => _clearDbCellSelection(targetTable), { muted: true });
}

function _scheduleDbCellBulkBarUpdate(table) {
  if (table && table.isConnected) _updateDbCellBulkBar(table);
  if (dbCellBulkBarRaf) cancelAnimationFrame(dbCellBulkBarRaf);
  dbCellBulkBarRaf = requestAnimationFrame(() => {
    dbCellBulkBarRaf = 0;
    _updateDbCellBulkBar(table);
  });
}

function selectDbCellFromPointer(td, event) {
  const table = td?.closest?.('table');
  if (!table || !td?.dataset?.propName) return;
  if (event?.shiftKey || event?.ctrlKey || event?.metaKey) {
    _dbCloseTransientUiForCellRangeSelection();
  }
  if (event?.shiftKey) {
    const anchor = rangeAnchorCell || activeCell || td;
    rangeAnchorCell = anchor;
    setActiveCell(td, { preserveRange: true });
    _markDbCellRange(table, anchor, td);
    return;
  }
  if (event?.ctrlKey || event?.metaKey) {
    const previousActive = activeCell && activeCell.closest?.('table') === table ? activeCell : null;
    const wasSelected = td.classList.contains('db-range-selected');
    if (previousActive && previousActive !== td && previousActive.dataset?.propName) {
      _setDbCellRangeSelected(previousActive, true);
    }
    if (!rangeAnchorCell) rangeAnchorCell = activeCell || td;
    setActiveCell(td, { preserveRange: true });
    _setDbCellRangeSelected(td, previousActive === td ? !wasSelected : true);
    return;
  }
  setActiveCell(td);
}

function _dbPointerDataCell(event) {
  const target = event?.target;
  if (!target || typeof target.closest !== 'function') return null;
  const td = target.closest('td[data-prop-name]');
  if (!td || !td.isConnected) return null;
  if (td.closest('tr.new-entity-row, tr.new-entity-spacer-row, tr.group-header-row')) return null;
  // .cell-add-btn は各セルの pointerdown ハンドラ（gb-db-table.part02.js:540）も除外している。
  // document capture の当リスナが先に発火して選択へ横取りすると、＋ボタン本来のクリックが潰れるため、
  // ここでも同じ除外を掛ける。（.cell-select-val は pointerdown では除外しない＝チップ上からの押下でも
  // セル選択/範囲ドラッグを開始できるようにする。値の編集はチップ自身の click ハンドラで開く）
  if (target.closest('.cell-add-btn,.status-dot,.cell-checkbox,.chat-prop-cell,.db-action-btn,.cell-inline-input,.cell-inline-select,.cell-inline-dd,.cell-date-editor')) return null;
  return td;
}

document.addEventListener('pointerdown', (event) => {
  if (event.defaultPrevented || event._dbCellPointerHandled) return;
  const td = _dbPointerDataCell(event);
  if (!td) return;
  event._dbCellPointerHandled = true;
  if (event.shiftKey || event.ctrlKey || event.metaKey) {
    td._dbModifierPointerSelectionHandledUntil = Date.now() + 300;
    selectDbCellFromPointer(td, event);
  } else {
    setActiveCell(td, { scroll: false });
    // 押したまま別のセルへ動かすと範囲選択（ショートカット一覧「ドラッグ: セルの範囲選択」）
    if (event.button === 0 && event.pointerType !== 'touch') {
      _dbCellDragRange = { anchor: td, table: td.closest('table'), moved: false };
    }
  }
}, true);

// セルのドラッグ範囲選択。押した位置のセルを起点に、押したまま入ったセルまでを選ぶ。
// 値の行（.cell-value）は値のドラッグ（他画面へ）に使うため、ブラウザがドラッグを始めたら範囲選択はやめる。
let _dbCellDragRange = null;
document.addEventListener('pointermove', (event) => {
  const drag = _dbCellDragRange;
  if (!drag) return;
  if (!(event.buttons & 1) || !drag.table?.isConnected || !drag.anchor?.isConnected) { _dbCellDragRange = null; return; }
  const under = (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(event.clientX, event.clientY) : null) || event.target;
  const td = under?.closest?.('td[data-prop-name]');
  if (!td || td.closest('table') !== drag.table || td.closest('tr.new-entity-row, tr.new-entity-spacer-row, tr.group-header-row')) return;
  if (td === drag.anchor && !drag.moved) return;
  if (td === drag.lastCell) return;
  drag.lastCell = td;
  if (!drag.moved) {
    drag.moved = true;
    _dbCloseTransientUiForCellRangeSelection();
  }
  rangeAnchorCell = drag.anchor;
  setActiveCell(td, { preserveRange: true, scroll: false });
  _markDbCellRange(drag.table, drag.anchor, td);
  window.getSelection?.()?.removeAllRanges?.();
}, true);
for (const type of ['pointerup', 'pointercancel', 'dragstart']) {
  document.addEventListener(type, () => {
    const drag = _dbCellDragRange;
    _dbCellDragRange = null;
    // 範囲を選んだ直後の click で、離した位置のセルの入力が始まらないようにする
    if (drag?.moved && type === 'pointerup') {
      const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, true), 0);
    }
  }, true);
}

try {
  window.__meldexSetActiveCell = setActiveCell;
  window.__meldexSelectDbCellFromPointer = selectDbCellFromPointer;
} catch {}

function _dbRestoreCellAddButtonsIfIdle(td) {
  if (!td || !td.querySelectorAll) return;
  if (td.querySelector('.cell-inline-input,.cell-inline-select,.cell-inline-dd,.cell-date-editor')) return;
  td.querySelectorAll('.cell-add-btn[data-editing-hidden]').forEach(btn => {
    btn.style.display = '';
    delete btn.dataset.editingHidden;
  });
}

function _dbRemoveNodeIfAttached(el) {
  try {
    if (el?.parentNode) el.remove();
  } catch {}
}

function _dbCloseTransientUiForCellRangeSelection() {
  document.querySelectorAll('.status-dropdown,.cell-inline-dd,.user-dropdown,.gb-context-menu').forEach(_dbRemoveNodeIfAttached);
  document.querySelectorAll('.cell-add-btn[data-editing-hidden]').forEach(btn => {
    btn.style.display = '';
    delete btn.dataset.editingHidden;
  });
}

function _dbCancelCellInlineEditors(td) {
  if (!td || !td.querySelectorAll) return;
  td.querySelectorAll('.cell-inline-input,.cell-inline-select,.cell-inline-dd,.cell-date-toggle,.cell-date-editor').forEach(_dbRemoveNodeIfAttached);
  td.querySelectorAll('.entity-rename-input').forEach(inp => {
    const host = inp.closest?.('td.col-entity') || td;
    const label = host?.querySelector?.('.entity-name-label');
    const moreBtn = host?.querySelector?.('.entity-row-more-btn');
    const relDiv = host?.querySelector?.('.relation-links');
    if (label) label.style.display = '';
    if (moreBtn) moreBtn.style.display = '';
    if (relDiv) relDiv.style.display = '';
    _dbRemoveNodeIfAttached(inp);
  });
  td.querySelectorAll('.cell-add-btn[data-editing-hidden]').forEach(btn => {
    btn.style.display = '';
    delete btn.dataset.editingHidden;
  });
}

function _dbDeactivateActiveCell(cell) {
  if (!cell) return;
  _dbRestoreCellAddButtonsIfIdle(cell);
  cell.classList?.remove('active-cell');
  delete cell.dataset.dbActiveSeq;
  if (cell.tabIndex === 0) cell.tabIndex = -1;
}

function _dbCurrentVisualActiveCell() {
  const focused = document.activeElement?.closest?.('td.col-row-controls,td.col-entity,td[data-prop-name]');
  if (focused?.isConnected && focused.classList.contains('active-cell')) return focused;
  const visual = Array.from(document.querySelectorAll('td.active-cell'))
    .filter(cell => cell?.isConnected)
    .sort((a, b) => Number(b.dataset.dbActiveSeq || 0) - Number(a.dataset.dbActiveSeq || 0))[0];
  if (visual?.isConnected) return visual;
  if (activeCell?.isConnected && activeCell.classList?.contains('active-cell')) return activeCell;
  return visual?.isConnected ? visual : null;
}

// 表全体の描き直しで選択中のセルの要素が入れ替わっても、同じ位置へ戻れるように
// 行（トピック名）と列で覚えておく。
let _dbActiveCellIdentity = null;

function _dbCellIdentityOf(td, table) {
  const tr = td?.closest?.('tr');
  const entityName = tr?.dataset?.entityName || '';
  if (!td || !entityName) return null;
  const kind = td.classList?.contains('col-row-controls') ? 'row-controls'
    : td.classList?.contains('col-entity') ? 'entity' : 'prop';
  const propName = td.dataset?.propName || '';
  if (kind === 'prop' && !propName) return null;
  return { tableId: table?.id || '', entityName, propName, kind };
}

function _dbResolveActiveCellIdentity(table) {
  const identity = _dbActiveCellIdentity;
  if (!identity || !table?.isConnected) return null;
  if (identity.tableId && table.id !== identity.tableId) return null;
  const escape = (value) => (typeof MeldexEscape !== 'undefined' && MeldexEscape.cssIdent)
    ? MeldexEscape.cssIdent(value) : String(value).replace(/["\\]/g, '\\$&');
  const tr = table.querySelector(`tbody tr[data-entity-name="${escape(identity.entityName)}"]`);
  if (!tr) return null;
  if (identity.kind === 'row-controls') return tr.querySelector('td.col-row-controls');
  if (identity.kind === 'entity') return tr.querySelector('td.col-entity');
  return tr.querySelector(`td[data-prop-name="${escape(identity.propName)}"]`);
}

// 選択中のセルの行が、行の仮想表示で画面の外へ出て取り外された後の扱い。
// 以前は、離れた位置へスクロールすると選択の印とキー入力の受け手が失われ、元の位置へ戻っても
// 選択が戻らなかった（300行でも3万行でも。選択を要素だけで持っていたため）。
// 選択は行（トピック名）と列で覚えてあるので（_dbActiveCellIdentity）、行が描き直された時に同じセルへ印を戻す。
// 1回の描画あたりの仕事は、選択中のセルが外れている間の1行の検索だけ（全行は見ない）。
let _dbActiveCellTableEl = null;

// 描画の前に呼ぶ: 選択中のセル自身（または外れている間の代わりの受け手＝表）がキー入力を受けているか。
function _dbActiveCellHoldsFocus(table) {
  if (!activeCell || !table || _dbActiveCellTableEl !== table) return false;
  const focused = document.activeElement;
  if (!activeCell.isConnected) return focused === table && !!_dbActiveCellIdentity;
  return focused === activeCell;
}

// 描画の後に呼ぶ: 外れていた選択の行が戻っていれば印を戻し、まだ画面の外なら表をキー入力の受け手にする。
// 利用者が表の外の入力欄などへ移っている時は、印だけ戻してフォーカスは奪わない。
function _dbKeepActiveCellAcrossVirtualRender(table, heldFocus) {
  try {
    if (!activeCell || activeCell.isConnected || !_dbActiveCellIdentity) return;
    if (!table?.isConnected || _dbActiveCellTableEl !== table) return;
    const focused = document.activeElement;
    const focusFree = !focused || focused === document.body || focused === document.documentElement;
    const cell = _dbResolveActiveCellIdentity(table);
    if (cell?.isConnected) {
      const seq = Number(activeCell.dataset?.dbActiveSeq || 0);
      if (heldFocus || focused === table) {
        setActiveCell(cell, { scroll: false, preserveRange: true, preserveSeq: seq });
        return;
      }
      activeCell = cell;
      cell.classList.add('active-cell');
      if (typeof _dbEnsureCellValueMoresIn === 'function') _dbEnsureCellValueMoresIn(cell);
      cell.dataset.dbActiveSeq = String(seq > 0 ? seq : ++dbActiveCellSeq);
      cell.tabIndex = 0;
      _scheduleDbCellBulkBarUpdate(table);
      return;
    }
    if (heldFocus && focusFree) {
      if (!table.hasAttribute('tabindex')) table.tabIndex = -1;
      table.focus?.({ preventScroll: true });
    }
  } catch {}
}

// 画面の外にある選択へキーが来た時: 選択中の行を見える所へ出して印を戻し、そのセルを返す（続きは通常のキー処理）。
function _dbRevealOffscreenActiveCellForKey(table, e) {
  try {
    if (!table || !activeCell || activeCell.isConnected || !_dbActiveCellIdentity) return null;
    if (_dbActiveCellTableEl !== table) return null;
    const key = String(e?.key || '');
    if (!key || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'ContextMenu', 'Dead', 'Process', 'Unidentified'].includes(key)) return null;
    // コピーや元に戻すなどの組み合わせでは表示位置を動かさない。移動のキーは修飾つきでも選択から続ける。
    const moves = key.startsWith('Arrow') || key === 'Home' || key === 'End';
    if ((e.ctrlKey || e.metaKey || e.altKey) && !moves) return null;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== document.documentElement && focused !== table && !table.contains(focused)) return null;
    const virtual = table._dbVirtualRows;
    if (!virtual?.ctx || typeof _dbRevealVirtualEntityRow !== 'function') return null;
    const seq = Number(activeCell.dataset?.dbActiveSeq || 0);
    if (!_dbRevealVirtualEntityRow(virtual.ctx, _dbActiveCellIdentity.entityName)) return null;
    const cell = _dbResolveActiveCellIdentity(table);
    if (!cell?.isConnected) return null;
    if (cell !== activeCell || !cell.classList.contains('active-cell') || document.activeElement !== cell) {
      setActiveCell(cell, { scroll: false, preserveRange: true, preserveSeq: seq });
    }
    return cell;
  } catch { return null; }
}

function setActiveCell(td, options = {}) {
  const table = td?.closest?.('table') || activeCell?.closest?.('table') || null;
  if (!options.preserveRange) {
    _clearDbCellRangeSelection(table);
    rangeAnchorCell = null;
  }
  const previous = activeCell;
  // 既に選択中のセルをもう一度選び直すだけ（編集欄を閉じた後・保存の完了後の戻し）は新しい選択ではない。
  // 番号を進めると、確定時の移動（Tab・Enter）の待ちが「利用者が別のセルを選んだ」と見なして止まり、
  // 選択が確定したセルに残る（保存が速いと、移動より先に保存の完了の戻しが来る）。
  // 編集の開始などは、同じセルでも新しい選択として番号を進める（options.newSelection）。
  const reselectedSeq = (!options.newSelection && previous === td && td?.isConnected && td.classList?.contains('active-cell'))
    ? Number(td.dataset?.dbActiveSeq || 0) : 0;
  if (previous && previous !== td) _dbDeactivateActiveCell(previous);
  // 選択中の要素だけを先に控える。解除すると一覧自体が変わるため、走査中に直接変更しない。
  const highlighted = document.getElementsByClassName
    ? Array.from(document.getElementsByClassName('active-cell'))
    : [...document.querySelectorAll('td.active-cell'), ...document.querySelectorAll('thead th.active-cell')];
  highlighted.forEach(cell => {
    if (cell === td) return;
    if (cell.tagName === 'TH' && cell.closest('thead')) cell.classList.remove('active-cell');
    else if (cell.tagName === 'TD') _dbDeactivateActiveCell(cell);
  });
  activeCell = td;
  _dbActiveCellIdentity = _dbCellIdentityOf(td, table);
  _dbActiveCellTableEl = td ? (td.closest?.('table') || null) : null;
  if (td) {
    _dbRestoreCellAddButtonsIfIdle(td);
    td.classList.add('active-cell');
    // 選んだセルでは「…」が見える決まりなので、まだ作っていなければここで作る（そのセルの分だけ）。
    if (typeof _dbEnsureCellValueMoresIn === 'function') _dbEnsureCellValueMoresIn(td);
    // 描き直しで入れ替わった同じセルへ選択を戻す時は、元の選択の通し番号を引き継ぐ。
    // 新しい番号にすると、保存の完了待ちの移動（Tab・Enter）が「利用者が別のセルを選んだ」と見なして止まる。
    const preservedSeq = Number(options.preserveSeq || reselectedSeq || 0);
    td.dataset.dbActiveSeq = String(preservedSeq > 0 ? preservedSeq : ++dbActiveCellSeq);
    td.tabIndex = 0;
    if (document.activeElement !== td) td.focus?.({ preventScroll: true });
    try {
      window.__meldexLastSetActiveCell = {
        propName: td.dataset?.propName || '',
        entityName: td.closest?.('tr')?.dataset?.entityName || '',
        seq: td.dataset.dbActiveSeq || '',
        stack: (new Error()).stack || '',
      };
    } catch {}
    if (options.scroll !== false) {
      _scrollDbActiveCellIntoView(td);
      _scheduleDbActiveCellScroll(td);
    }
  }
  _scheduleDbCellBulkBarUpdate(table);
}

function _dbContextForCell(cell) {
  if (typeof _dbPaneContextFromEvent === 'function') {
    return _dbPaneContextFromEvent(cell, { dbPath: state.currentDbPath });
  }
  return typeof _currentPaneState === 'function' ? _currentPaneState() : null;
}

function _dbCellEntityAndProp(td) {
  const entityName = td?.closest?.('tr')?.dataset?.entityName || '';
  const propName = td?.dataset?.propName || '';
  return { entityName, propName };
}

function _dbCellPrimaryValue(td, ctx) {
  const { entityName, propName } = _dbCellEntityAndProp(td);
  const data = (ctx && ctx.pivotData) || state.pivotData;
  const values = data?.entities?.[entityName]?.[propName] || [];
  const filtered = typeof filterValues === 'function' ? filterValues(values) : values;
  return filtered?.[0] || null;
}

function _dbCellPropertyType(td, ctx) {
  const propName = td?.dataset?.propName || '';
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  if (!propName || !dbPath || typeof getPropertyTypes !== 'function') return null;
  const ptc = getPropertyTypes(dbPath)?.[propName] || null;
  return ptc?.type ? { ...ptc, type: String(ptc.type).replace(/_/g, '-') } : ptc;
}

function _dbCellUsesPickerEditor(ptc) {
  const type = String(ptc?.type || '').replace(/_/g, '-');
  return !!ptc && ['select', 'multi-select', 'common-tags', 'relation', 'multi-relation', 'user', 'multi-user', 'link', 'multi-link'].includes(type);
}

function _dbCellHasAnyValue(td, ctx) {
  const value = _dbCellPrimaryValue(td, ctx);
  if (value && String(value.value ?? '').trim() !== '') return true;
  const container = td?.querySelector?.('.cell-values');
  if (!container) return false;
  return !!container.querySelector('.cell-value,.value-text,.value-url,.cell-select-val,.multi-select-tag,.relation-link,.multi-select-tags,.cell-checkbox,.gb-image-thumb');
}

function _dbOpenExistingCellValueEditor(td, ctx) {
  const target = td?.querySelector?.('.cell-select-val,.relation-link,.multi-select-tags,.user-chip,.value-text,.value-url,.msr-tags');
  if (!target) return false;
  // URLの値はリンクなので、クリックすると外部のページが開く。編集を始める合図を送る（gb-db-cell-ui.js）。
  if (target.matches('.value-url')) target.dispatchEvent(new CustomEvent('meldex:edit-value', { bubbles: false }));
  else target.click();
  return true;
}

function _dbOpenExistingCellValueEditorFromData(td, ctx) {
  const ptc = _dbCellPropertyType(td, ctx);
  const value = _dbCellPrimaryValue(td, ctx);
  if (!ptc || !value) return _dbOpenExistingCellValueEditor(td, ctx);
  const { entityName, propName } = _dbCellEntityAndProp(td);
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const entityPath = typeof _entityPath === 'function'
    ? _entityPath(dbPath, entityName, (ctx && ctx.pivotData) || state.pivotData)
    : `${dbPath}/${entityName}.md`;
  const type = String(ptc.type || '').replace(/_/g, '-');
  if ((type === 'select' || type === 'multi-select' || type === 'link' || type === 'multi-link') && typeof startCellInlineAdd === 'function') {
    startCellInlineAdd(td, entityPath, entityName, propName);
    return true;
  }
  if ((type === 'relation' || type === 'multi-relation') && typeof _showRelationDropdown === 'function') {
    _showRelationDropdown(td, value, entityPath, propName, { ...ptc, type, __sourceDbPath: dbPath }, type === 'multi-relation');
    return true;
  }
  return _dbOpenExistingCellValueEditor(td, ctx);
}

function _dbCellEditBlockedMessage(td, ctx) {
  const propName = td?.dataset?.propName || '';
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  if (!propName || !dbPath || typeof checkColumnEditable !== 'function') return '';
  try { return checkColumnEditable(dbPath, propName, ctx) || ''; } catch { return ''; }
}

function _dbStartCellInlineEditor(td, options = {}) {
  if (!td || td.classList?.contains('col-entity')) return false;
  // 編集開始を新しいフォーカス所有権として記録する。直前の非同期保存が遅れて
  // 同じセルを復元しても、この編集や続くTab移動を上書きしないようにする。
  if (typeof setActiveCell === 'function') setActiveCell(td, { scroll: false, newSelection: true });
  const ctx = typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(td, { dbPath: state.currentDbPath })
    : (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const tr = td.closest?.('tr');
  const entityName = tr?.dataset?.entityName || tr?.querySelector?.('.entity-name-label')?.textContent || '';
  const propName = td.dataset?.propName || '';
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  if (!entityName || !propName || !dbPath || typeof startCellInlineAdd !== 'function') return false;
  // 既存の値の編集欄（リレーションの候補一覧など）は列の編集制限を確かめないので、ここで止める。
  const blocked = _dbCellEditBlockedMessage(td, ctx);
  if (blocked) { if (typeof showStatus === 'function') showStatus(blocked); return true; }
  const ptc = _dbCellPropertyType(td, ctx);
  const hasValue = _dbCellHasAnyValue(td, ctx);
  if (options.preferExistingValue && hasValue && _dbOpenExistingCellValueEditorFromData(td, ctx)) return true;
  const entityPath = typeof _entityPath === 'function'
    ? _entityPath(dbPath, entityName, (ctx && ctx.pivotData) || state.pivotData)
    : `${dbPath}/${entityName}.md`;
  startCellInlineAdd(td, entityPath, entityName, propName);
  return true;
}

function _dbIsNativeEditingElement(el) {
  return !!(el && el.isConnected !== false && (
    el.isContentEditable || el.contentEditable === 'true' || el.contentEditable === 'plaintext-only' ||
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT'
  ));
}

function _dbIsInternalRangePasteShortcut(e) {
  return (e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'v'
    && _dbHasInternalCellClipboard()
    && Array.isArray(dbCellClipboard.cells) && dbCellClipboard.cells.length > 1;
}

// 空のセルをクリックすると入力欄が開く（v0.7.509）。何も打っていない入力欄での Ctrl+V は、
// セルを選んで貼り付けたのと同じに扱い、コピーしたセル（値・ステータス）をそのまま貼り付ける。
// 文字を打ち始めた後の Ctrl+V は、これまでどおり入力欄への文字の貼り付けにする。
function _dbIsPristineCellEditorPasteShortcut(e) {
  if (!((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'v')) return false;
  if (!_dbHasInternalCellClipboard()) return false;
  const el = document.activeElement;
  if (!el?.classList?.contains('cell-inline-input')) return false;
  if (!('value' in el) || String(el.value || '') !== '') return false;
  return !!el.closest?.('td[data-prop-name]');
}

function _dbActiveNativeEditingCell() {
  const el = document.activeElement;
  if (!_dbIsNativeEditingElement(el)) return null;
  return el.closest?.('td.col-entity,td[data-prop-name]') || null;
}

function _dbActiveNativeElementInTransientUi() {
  const el = document.activeElement;
  return !!(_dbIsNativeEditingElement(el) && el.closest?.('.status-dropdown,.cell-inline-dd,.user-dropdown,.gb-context-menu,.tool-menu-dropdown'));
}

function _dbShortcutEventCell(e) {
  return e?.target?.closest?.('td.col-entity,td[data-prop-name]') || null;
}

function _dbShouldRouteShortcutFromStaleNativeEditor(e) {
  const activeEl = document.activeElement;
  if (!_dbIsNativeEditingElement(activeEl) || _dbActiveNativeElementInTransientUi()) return false;
  const editingCell = _dbActiveNativeEditingCell();
  const eventCell = _dbShortcutEventCell(e);
  if (!editingCell || !eventCell || editingCell === eventCell || e.target === activeEl) return false;
  const key = String(e.key || '');
  const isNavigationKey = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter', 'F2'].includes(key);
  if (!isNavigationKey) return false;
  if (activeEl.classList?.contains('entity-rename-input')) {
    const currentName = editingCell.closest?.('tr')?.dataset?.entityName || '';
    if (activeEl.value.trim() !== currentName) return false;
  }
  return true;
}

function _dbCancelStaleNativeEditorForSheetShortcut(e) {
  if (!_dbShouldRouteShortcutFromStaleNativeEditor(e)) return false;
  const editingCell = _dbActiveNativeEditingCell();
  const eventCell = _dbShortcutEventCell(e);
  if (editingCell) _dbCancelCellInlineEditors(editingCell);
  if (eventCell) setActiveCell(eventCell, { preserveRange: true, scroll: false });
  return true;
}

function _dbShouldBypassNativeEditorForSheetShortcut(e) {
  const editingCell = _dbActiveNativeEditingCell();
  if (!editingCell) return false;
  if (_dbIsInternalRangePasteShortcut(e)) return true;
  if (_dbIsPristineCellEditorPasteShortcut(e)) return true;
  const key = String(e.key || '').toLowerCase();
  const isCopy = (e.ctrlKey || e.metaKey) && !e.altKey && key === 'c';
  const isDelete = (e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey && !e.altKey;
  if (!isCopy && !isDelete) return false;
  const table = _dbRangeSelectionTable() || editingCell.closest?.('table');
  return !!(table && _dbSelectedDataCells(table, true).length > 1);
}

function _dbCancelNativeEditorForSheetShortcut(e) {
  if (!_dbShouldBypassNativeEditorForSheetShortcut(e)) return false;
  const editingCell = _dbActiveNativeEditingCell();
  if (editingCell) {
    _dbCancelCellInlineEditors(editingCell);
    setActiveCell(editingCell, { preserveRange: true, scroll: false });
  }
  return true;
}

function _dbShortcutShouldCloseTransientUi(e) {
  if (!e) return false;
  // 選択肢のDeleteはポップアップ側へ渡し、背後のセル削除へ流さない。
  if (e.key === 'Delete' && document.querySelector('.status-dropdown .db-option-delete:not(:disabled)')) return false;
  // ドロップダウンの検索・新規値入力欄やメニュー内のリネーム入力にフォーカスがある間は、
  // Delete/Backspace/Ctrl+C/V をネイティブのテキスト編集として扱い、ポップアップを閉じない。
  const _ae = document.activeElement;
  if (_ae && _dbIsNativeEditingElement(_ae) && _dbActiveNativeElementInTransientUi()) return false;
  const isInternalRangePaste = _dbIsInternalRangePasteShortcut(e);
  if (_dbIsNativeEditingElement(document.activeElement) && !_dbActiveNativeElementInTransientUi() && !isInternalRangePaste && !_dbShouldBypassNativeEditorForSheetShortcut(e)) return false;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && ['c', 'v'].includes(String(e.key || '').toLowerCase())) return true;
  return (e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey && !e.altKey;
}

function _dbBlockForTransientUi(e) {
  const transient = Array.from(document.querySelectorAll('.status-dropdown, .cell-inline-dd, .user-dropdown, .gb-context-menu, .tool-menu-dropdown'));
  if (!transient.length) return false;
  if (!_dbShortcutShouldCloseTransientUi(e)) return true;
  transient.forEach(_dbRemoveNodeIfAttached);
  document.querySelectorAll('.cell-add-btn[data-editing-hidden]').forEach(btn => {
    btn.style.display = '';
    delete btn.dataset.editingHidden;
  });
  return false;
}
function _dbRangeSelectionTable() {
  const selectedCell = Array.from(document.querySelectorAll('tbody td.db-range-selected[data-prop-name]'))
    .find(cell => cell?.isConnected);
  return selectedCell?.closest?.('table') || null;
}

// キーが「シートとは別のパネルのアプリ」の中で押されたか。
// シートのキー処理は画面全体で受け、最後に選んだセルを対象にする。押された場所を見ないと、
// メインのシナリオでセルを選んで矢印キーを押した時に、サブパネルのシートの選択セルまで一緒に動く
// （逆の配置でも同じ。2026-12-19）。パネルの外（メニュー・ダイアログ・フォーカスなし）は従来どおり。
function _dbKeyEventOwnedByOtherSurface(e) {
  const surfaceOf = el => el?.closest?.('#gb-subpanel-root, .gb-pane') || null;
  const target = e?.target?.nodeType === 1 ? e.target : document.activeElement;
  if (!target || target === document.body || target === document.documentElement) return false;
  const targetRoot = surfaceOf(target);
  if (!targetRoot) return false;
  const isAppSurface = targetRoot.id === 'gb-subpanel-root'
    || (targetRoot.classList.contains('gb-pane') && !/sidebar/.test(targetRoot.className));
  if (!isAppSurface) return false;
  const cell = (typeof _dbCurrentVisualActiveCell === 'function' ? _dbCurrentVisualActiveCell() : null)
    || (activeCell?.isConnected ? activeCell : null)
    || document.querySelector('tbody td.db-range-selected[data-prop-name]');
  const sheetRoot = surfaceOf(cell || (typeof _currentPivotTable === 'function' ? _currentPivotTable() : null));
  return !!sheetRoot && sheetRoot !== targetRoot;
}

function _dbKeyboardActiveTable(options = {}) {
  const selectedTable = _dbRangeSelectionTable();
  if (options.preferSelection && selectedTable) return selectedTable;
  const visualCell = _dbCurrentVisualActiveCell();
  const focusedTable = document.activeElement?.closest?.('table');
  const selectedCell = document.querySelector('tbody td.db-range-selected[data-prop-name]');
  // 選択中の行がスクロールで画面の外へ出ている間（要素は外れている）も、その表を選択の持ち主として扱う。
  const heldTable = (activeCell && !activeCell.isConnected && _dbActiveCellIdentity && _dbActiveCellTableEl?.isConnected)
    ? _dbActiveCellTableEl : null;
  if (state.view !== 'pivot' && !activeCell?.closest?.('table') && !visualCell?.closest?.('table') && !selectedCell?.closest?.('table') && !heldTable) return null;
  let table = visualCell?.closest?.('table') || focusedTable || activeCell?.closest?.('table') || heldTable || selectedCell?.closest?.('table') || _currentPivotTable();
  if (table && !table.isConnected) table = _currentPivotTable();
  return table || null;
}

function _dbKeyboardActiveCell(table, eventTarget = null) {
  const eventCell = eventTarget?.closest?.('td.col-row-controls,td.col-entity,td[data-prop-name]');
  if (eventCell && table?.contains?.(eventCell)) return eventCell;
  const focused = document.activeElement?.closest?.('td.col-row-controls,td.col-entity,td[data-prop-name]');
  if (focused && table?.contains?.(focused)) return focused;
  const visual = _dbCurrentVisualActiveCell();
  if (visual && (!table || table.contains(visual))) return visual;
  const selected = table?.querySelector?.('tbody td.db-range-selected[data-prop-name]');
  if (selected) return selected;
  if (activeCell && table?.contains?.(activeCell)) return activeCell;
  // 描き直しで選択中のセルが入れ替わった時は、先頭の行へ飛ばずに同じ位置のセルを使う。
  if (!activeCell || !activeCell.isConnected) return _dbResolveActiveCellIdentity(table);
  return null;
}

function _dbVisibleDataRows(table) {
  return Array.from(table?.querySelectorAll?.('tbody tr:not(.new-entity-row):not(.new-entity-spacer-row):not(.db-virtual-spacer-row):not(.group-header-row)') || [])
    .filter(row => {
      if (!row?.isConnected) return false;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(row) : null;
      return !style || (style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse');
    });
}

function _dbHandleCellEditorKey(e, colIdx, targetCell) {
  if (typeof _dbInlineIsComposing === 'function' && _dbInlineIsComposing(e)) return false;
  const cell = targetCell || activeCell;
  // 行先頭コントロール列（常に colIdx 0）は対象外。エントリ名列は位置に関わらずクラスで判定する
  // （フェーズ2でエントリ名列も並べ替え可能になり、colIdx が固定でなくなったため）。
  if (!cell || colIdx < DB_ROW_CONTROLS_COL_COUNT || cell.classList.contains('col-entity')) return false;
  const keyCtx = typeof _dbContextForCell === 'function' ? _dbContextForCell(cell) : null;
  const keyType = String(_dbCellPropertyType(cell, keyCtx)?.type || '').replace(/_/g, '-');
  if ((e.key === 'Enter' || e.key === 'F2') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    // 編集制限でロックした列は、リレーション・ロールアップでも候補の一覧や入力欄を開かない。
    const blocked = _dbCellEditBlockedMessage(cell, keyCtx);
    if (blocked) { if (typeof showStatus === 'function') showStatus(blocked); return true; }
    if (keyType === 'rollup' && typeof startRollupCellEdit === 'function') {
      void startRollupCellEdit(cell);
      return true;
    }
    _dbStartCellInlineEditor(cell, { preferExistingValue: true });
    return true;
  }
  // リレーション・ロールアップは、選んだセルで文字を打つとそのまま入力が始まる（日本語入力も受ける）。
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
      && ['relation', 'multi-relation', 'rollup'].includes(keyType)) {
    // 打った文字を一時入力欄へ通すため既定動作は止めない。キー処理は2か所から呼ばれるので二重に始めない。
    if (e._dbTypedEditHandled) return true;
    // 一時入力欄・検索欄の中で打っている文字は、セルの操作として扱わない
    if (typeof _dbIsNativeEditingElement === 'function' && _dbIsNativeEditingElement(e.target)) return false;
    e._dbTypedEditHandled = true;
    if (keyType === 'rollup') {
      if (typeof startRollupCellEdit !== 'function' || _dbCellEditBlockedMessage(cell, keyCtx)) return false;
      const proxy = _dbBeginTypedProxy(cell);
      if (!proxy) return false;
      void startRollupCellEdit(cell, { input: proxy });
      return true;
    }
    if (checkColumnEditable(keyCtx?.dbPath || state.currentDbPath, cell.dataset.propName, keyCtx)) return false;
    const proxy = _dbBeginTypedProxy(cell);
    if (!proxy) return false;
    _dbStartCellInlineEditor(cell, { preferExistingValue: true });
    // 候補一覧がすぐ開いた時は、検索欄へ引き継ぎ済み（打った文字はそのまま検索欄へ入る）。
    // まだ開いていない時は、編集の開始で選択中のセルへ移ったフォーカスを一時入力欄へ戻す。
    if (proxy.isConnected && proxy.dataset.adopted !== '1') proxy.focus({ preventScroll: true });
    return true;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const ctx = keyCtx;
    const type = keyType;
    if (type === 'select' || type === 'multi-select') {
      e.preventDefault();
      _dbStartCellInlineEditor(cell, { preferExistingValue: true });
      return true;
    }
  }
  return false;
}


// 選んだセルで打ち始めた文字を受ける一時的な入力欄。キー操作の中で同期的にフォーカスを移すので、
// 日本語入力の変換もここで始まる。リレーションの候補一覧が開いたら、その検索欄へ文字を引き継ぐ。
function _dbBeginTypedProxy(td) {
  const container = td?.querySelector?.('.cell-values');
  if (!container) return null;
  if (td._dbTypedProxy?.isConnected) return td._dbTypedProxy;
  const proxy = document.createElement('input');
  proxy.type = 'text';
  proxy.className = 'db-typed-proxy';
  proxy.dataset.e2eId = 'db-typed-proxy';
  proxy.setAttribute('aria-label', '入力');
  proxy.style.cssText = 'width:100%;box-sizing:border-box;padding:2px 4px;background:var(--bg2);color:var(--fg);border:1px solid var(--accent);border-radius:3px;font-size:13px;';
  proxy.addEventListener('compositionstart', () => { proxy.dataset.composing = '1'; });
  proxy.addEventListener('compositionend', () => { delete proxy.dataset.composing; });
  proxy.addEventListener('keydown', (event) => {
    if (proxy.dataset.adopted === '1') return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); proxy.remove(); td._dbTypedProxy = null; }
  });
  container.appendChild(proxy);
  td._dbTypedProxy = proxy;
  proxy.focus({ preventScroll: true });
  // 一覧が開かなかった時（読み込み失敗など）に入力欄だけが残らないようにする。
  setTimeout(() => {
    if (proxy.isConnected && proxy.dataset.adopted !== '1' && !proxy.value && document.activeElement !== proxy) proxy.remove();
  }, 4000);
  return proxy;
}

function _dbAdoptTypedSeed(anchor, search) {
  const td = anchor?.closest?.('td') || null;
  const proxy = td?._dbTypedProxy;
  if (!proxy || !search) return;
  td._dbTypedProxy = null;
  if (!proxy.isConnected) return;
  proxy.dataset.adopted = '1';
  const move = () => {
    const text = proxy.value;
    proxy.remove();
    search.value = text;
    search.focus();
    try { search.setSelectionRange(text.length, text.length); } catch {}
    search.dispatchEvent(new Event('input', { bubbles: true }));
  };
  if (proxy.dataset.composing === '1') proxy.addEventListener('compositionend', () => setTimeout(move, 0), { once: true });
  else move();
}
