      else if (!isFav && typeof addToFavorites === 'function') addToFavorites(item.name, item.path, item.type);
    }, null, isFav ? 'starOff' : 'star');
  }

  const exportItems = isMulti ? [] : _folderExportItems(item);
  if (exportItems.length > 0) {
    const exportSub = addSub('エクスポート', typeof uiTransferIconName === 'function' ? uiTransferIconName('export') : 'upload');
    exportItems.forEach(exportItem => {
      exportSub.item(exportItem.label, async () => {
        if (typeof MeldexExportSave === 'undefined' || typeof MeldexExportSave.saveUrl !== 'function') {
          showStatus('保存ダイアログを初期化できませんでした', true);
          return;
        }
        await MeldexExportSave.saveUrl(exportItem.url, {
          filename: exportItem.filename,
          extension: exportItem.extension,
          dialogTitle: `${exportItem.label}として保存`,
          filetypes: exportItem.filetypes,
          okMessage: `${exportItem.label} として保存しました`,
          errorMessage: `${exportItem.label} の保存に失敗しました`,
          path: item.path,
          title: item.name || '無題',
        });
      });
    });
  }

  if (!blankTarget && !isMulti && item.path) {
    const linkLabel = item.type === 'folder' ? 'このフォルダへのリンクを作成...' : '所属フォルダを設定...';
    addItem(linkLabel, () => {
      if (typeof showAddFolderLinkModal === 'function') showAddFolderLinkModal(item.path, null, { historyScope: '' });
    }, null, 'link2');
  }

  if (!blankTarget && item.path && typeof getNodeColor === 'function' && typeof setNodeColor === 'function' && typeof openColorPalette === 'function') {
    addSep();
    const currentColor = getNodeColor(item.path);
    const colorTargets = isMulti ? multiItems.filter(target => target?.path) : [item];
    const colorItem = document.createElement('div');
    colorItem.className = 'gb-context-menu-item';
    // 色の行と色の見本ボタンに安定した識別子と名前を付ける（画面の部品の検査で欠けていた: 2026-11-22 M-014）
    colorItem.setAttribute('role', 'menuitem');
    colorItem.dataset.e2eId = isMulti ? 'folder-item-context-color-multi' : 'folder-item-context-color';
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'gb-color-swatch gb-color-swatch--inline';
    swatch.dataset.e2eId = isMulti ? 'folder-item-context-color-swatch-multi' : 'folder-item-context-color-swatch';
    swatch.setAttribute('aria-label', isMulti ? `色設定（${colorTargets.length}件）` : '色設定');
    if (typeof setColorSwatchValue === 'function') setColorSwatchValue(swatch, currentColor || 'var(--fg)');
    colorItem.appendChild(swatch);
    const clbl = document.createElement('span');
    clbl.textContent = isMulti ? `色設定（${colorTargets.length}件）` : '色設定';
    colorItem.appendChild(clbl);
    colorItem.addEventListener('click', () => {
      openColorPalette(swatch, currentColor, (color) => {
        if (isMulti && typeof _folderApplyItemsColor === 'function') _folderApplyItemsColor(colorTargets, color || null);
        else _folderApplyItemColor(item, color || null);
        closeMenu();
      });
    });
    menu.appendChild(colorItem);
  }

  if (!blankTarget && !isMulti && item.type === 'folder' && item.path && typeof getWorkFolder === 'function' && typeof setWorkFolder === 'function') {
    const isWork = isWorkFolder(item.path);
    const wfSub = addSub('作品フォルダ', 'folderDot');
    wfSub.item((isWork ? '✓ ' : '') + '設定する', async () => {
      setWorkFolder(item.path);
      showStatus(`「${item.name}」を作品フォルダに設定しました`);
      if (typeof loadLinkDict === 'function') await loadLinkDict();
      if (typeof tooltipCache !== 'undefined') tooltipCache = {};
      if (typeof loadOutliner === 'function') await loadOutliner();
    });
    if (isWork) {
      wfSub.item('解除する', async () => {
        removeWorkFolder(item.path);
        showStatus('作品フォルダの設定を解除しました');
        if (typeof loadLinkDict === 'function') await loadLinkDict();
        if (typeof tooltipCache !== 'undefined') tooltipCache = {};
        if (typeof loadOutliner === 'function') await loadOutliner();
      });
    }
  }

  if (!isMulti && (item.type === 'folder' || item.type === 'database') && item.path && typeof getSortForFolder === 'function') {
    const sortSub = addSub('並び替え', 'arrowUpDown');
    const curSort = getSortForFolder(item.path);
    const sortSettingsKey = typeof SORT_SETTINGS_KEY !== 'undefined' ? SORT_SETTINGS_KEY : 'outliner-sort';
    const sortOptions = typeof getFolderSortOptions === 'function' ? getFolderSortOptions() : [
      { label: 'マニュアル', sort: 'manual', order: 'asc' },
      { label: '名前 ↑', sort: 'name', order: 'asc' },
      { label: '名前 ↓', sort: 'name', order: 'desc' },
    ];
    sortOptions.forEach(option => {
      const active = curSort.sort === option.sort && curSort.order === option.order;
      sortSub.item((active ? '✓ ' : '') + option.label, async () => {
        const before = typeof captureOutlinerSettingsHistory === 'function' ? captureOutlinerSettingsHistory([sortSettingsKey]) : null;
        setSortSetting(item.path, option.sort, option.order);
        if (typeof pushOutlinerSettingsHistory === 'function') {
          pushOutlinerSettingsHistory('フォルダツリー: 並び替え設定', before, item.path + ' / ' + option.label, [sortSettingsKey]);
        }
        if (item.path === _folderPath) await _folderRefreshCurrentFolder();
        if (typeof loadOutliner === 'function') loadOutliner();
      });
    });
  }

  // --- 管理 ---
  addSep();
  if (isMulti) {
    addItem(`パスをコピー（${multiItems.length}件）`, () => fvBulkCopyPath(), null, 'clipboardList');
    addItem('選択解除', () => fvBulkDeselect(), null, 'x');
  } else addItem('パスをコピー', () => {
    const base = typeof state !== 'undefined' ? (state.vaultPath || '') : '';
    const copyPath = window.GBPathUtils?.resolveForClipboard?.(item.path, base) ?? item.path;
    navigator.clipboard.writeText(copyPath);
    showStatus('パスをコピーしました');
  }, null, 'clipboardList');
  const lockedForEdit = _folderMenuItemLocked(item);
  if (!blankTarget && !isMulti && !lockedForEdit) {
    addItem('リネーム', () => _folderStartRename(item), null, 'pencil');
  } else if (isMulti && window.MeldexCloudBatchRename?.canRenameSelection?.(multiItems, _folderMenuItemLocked)) {
    addItem('リネーム…', () => window.MeldexCloudBatchRename.openSelectionDialog(multiItems), null, 'pencil');
  }

  if (!blankTarget && !isMulti && item.type === 'database' && item.path && typeof isSplitActive === 'function' && _isFolderFreeLayoutUiEnabled()) {
    addSep();
    if (isSplitActive()) {
      addItem('別の作業領域で開く', () => {
        if (typeof openDbInOtherPane === 'function') openDbInOtherPane(item.path);
      }, null, 'columns');
    } else {
      addItem('スプリットで開く', () => {
        if (typeof openInNewSplit === 'function') openInNewSplit(item.path);
      }, null, 'columns');
    }
  }
  const menuAnchorRect = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY };
  if (!blankTarget && !isMulti && item.path && window.MeldexRuntimeAdapter?.isDropboxMode?.()
      && window.MeldexDropboxSharingDialog?.open) {
    addSep();
    addItem('Dropboxの共有・権限設定...', () => window.MeldexDropboxSharingDialog.open(item.path), null, 'share2');
  }
  // OS項目は取得済みの時だけ表示前に組み込み、未取得なら表示後に下端へ追記する。
  const shellPath = !isMulti && item.path && typeof appendShellVerbsToMenu === 'function' ? item.path : '';
  const shellReady = !!shellPath && typeof hasCachedShellVerbs === 'function' && hasCachedShellVerbs(shellPath);
  if (shellReady) {
    await appendShellVerbsToMenu(menu, shellPath, { editingLocked: lockedForEdit, beforeDisplay: true });
  }
  if (openSeq !== _folderContextMenuOpenSeq) return;
  const appendShellAfterDisplay = () => {
    if (shellPath && !shellReady) appendShellVerbsToMenu(menu, shellPath, { editingLocked: lockedForEdit }).catch(() => {});
  };
  if (typeof positionPopup === 'function') {
    positionPopup(menu, menuAnchorRect, { prefer: 'below', gap: 4 });
  } else {
    const z = _getZoom();
    menu.style.left = (e.clientX / z) + 'px';
    menu.style.top = (e.clientY / z) + 'px';
    document.body.appendChild(menu);
    if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  }
  appendShellAfterDisplay();
  setTimeout(() => {
    const closer = (ev) => {
      const inAnyMenu = [...document.querySelectorAll('.gb-context-menu')].some(m => m.contains(ev.target));
      if (!inAnyMenu) { closeMenu(); document.removeEventListener('pointerdown', closer); }
    };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

const FOLDER_LIST_SORT_STORAGE_KEY = 'folder-list-sort';
const FOLDER_LIST_COLUMNS_STORAGE_KEY = 'folder-list-columns';
const FOLDER_LIST_COLUMN_WIDTHS_STORAGE_KEY = 'folder-list-column-widths';
const FOLDER_LIST_SORT_COLUMNS = [
  { key: 'name', label: '名前', width: 'minmax(160px, 2fr)', minWidth: 160, defaultOrder: 'asc' },
  { key: 'type', label: '種類', width: 'minmax(56px, 190px)', minWidth: 96, defaultOrder: 'asc' },
  { key: 'created', label: '作成日時', width: 'minmax(56px, 150px)', minWidth: 112, defaultOrder: 'desc' },
  { key: 'modified', label: '更新日時', width: 'minmax(56px, 150px)', minWidth: 112, defaultOrder: 'desc' },
  { key: 'createdBy', label: '作成者', width: 'minmax(56px, 128px)', minWidth: 80, defaultOrder: 'asc' },
  { key: 'modifiedBy', label: '更新者', width: 'minmax(56px, 128px)', minWidth: 80, defaultOrder: 'asc' },
  { key: 'size', label: 'ファイルサイズ', width: 'minmax(56px, 112px)', minWidth: 88, defaultOrder: 'desc' },
];
const FOLDER_LIST_COLLATOR = new Intl.Collator('ja', { numeric: true, sensitivity: 'base', ignorePunctuation: true });
let _folderListSuppressClickUntil = 0;
let _folderListResizeState = null;

function _folderReadListSort() {
  if (typeof getSortForFolder === 'function' && typeof _folderPath !== 'undefined') {
    const shared = getSortForFolder(_folderPath || '');
    const key = shared?.sort || 'name';
    if (key === 'manual' || FOLDER_LIST_SORT_COLUMNS.some(col => col.key === key)) {
      return { key, order: shared?.order === 'desc' ? 'desc' : 'asc' };
    }
  }
  try {
    const parsed = JSON.parse(localStorage.getItem(FOLDER_LIST_SORT_STORAGE_KEY) || '{}');
    const key = FOLDER_LIST_SORT_COLUMNS.some(col => col.key === parsed.key) ? parsed.key : 'name';
    const order = parsed.order === 'desc' ? 'desc' : 'asc';
    return { key, order };
  } catch {
    return { key: 'name', order: 'asc' };
  }
}

function _folderWriteListSort(sort) {
  try { localStorage.setItem(FOLDER_LIST_SORT_STORAGE_KEY, JSON.stringify(sort)); } catch {}
  if (typeof setSortSetting === 'function' && typeof _folderPath !== 'undefined') {
    setSortSetting(_folderPath || '', sort?.key || 'name', sort?.order || 'asc');
  }
}

function _folderToggleListSort(key) {
  const current = _folderReadListSort();
  const column = FOLDER_LIST_SORT_COLUMNS.find(col => col.key === key);
  const order = current.key === key
    ? (current.order === 'asc' ? 'desc' : 'asc')
    : (column?.defaultOrder || 'asc');
  _folderWriteListSort({ key, order });
  const selectedPaths = _folderSelectedItems.map(item => item?.path).filter(Boolean);
  renderFolderGrid({ preserveSelectedPaths: selectedPaths, resetScrollTop: true });
  if (typeof loadOutliner === 'function') void loadOutliner({ force: true, reason: 'folder-panel-sort' });
}

function _folderListDateValue(item, key) {
  const raw = key === 'created'
    ? (item?.created || item?.created_at || item?.modified || item?.mtime || '')
    : (item?.modified || item?.mtime || item?.created || item?.created_at || '');
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? time : 0;
}

function _folderListDateText(item, key) {
  const raw = key === 'created'
    ? (item?.created || item?.created_at || item?.modified || item?.mtime || '')
    : (item?.modified || item?.mtime || item?.created || item?.created_at || '');
  return raw ? String(raw).substring(0, 16).replace('T', ' ') : '';
}

function _folderListTypeText(item) {
  return item?.os_type || item?.osType || item?.type_label || item?.typeLabel || FILE_TYPE_LABELS?.[item?.type] || item?.ext || '';
}

function _folderListNameSortText(item) {
  const raw = String(item?.name || '').toLowerCase();
  const stripped = raw.replace(/^[\s\[\]\(\)【】「」『』"'`_.,;:!！?？#＃*＊+＋\-－=＝~〜・･■□◆◇●○]+/, '');
  return stripped || raw;
}

function _folderListUserText(item, key) {
  const candidates = key === 'createdBy'
    ? [item?.created_by, item?.createdBy, item?.creator, item?.author, item?.owner, item?.user]
    : [item?.modified_by, item?.modifiedBy, item?.updated_by, item?.updatedBy, item?.updater, item?.editor, item?.user];
  return String(candidates.find(value => String(value || '').trim()) || '').trim();
}

function _folderListSortValue(item, key) {
  if (key === 'type') return _folderListTypeText(item).toLowerCase();
  if (key === 'created' || key === 'modified') return _folderListDateValue(item, key);
  if (key === 'createdBy' || key === 'modifiedBy') return _folderListUserText(item, key).toLowerCase();
  if (key === 'size') return Number.isFinite(Number(item?.size)) ? Number(item.size) : -1;
  return _folderListNameSortText(item);
}

function _folderCompareListItems(a, b, key, order) {
  if (typeof compareItemsForFolderSort === 'function') {
    return compareItemsForFolderSort(a, b, key, order);
  }
  const folderRank = item => (item?.type === 'folder' || item?.type === 'database' ? 0 : 1);
  const rankDiff = folderRank(a) - folderRank(b);
  if (rankDiff) return rankDiff;
  const av = _folderListSortValue(a, key);
  const bv = _folderListSortValue(b, key);
  let diff = 0;
  if (typeof av === 'number' || typeof bv === 'number') diff = Number(av || 0) - Number(bv || 0);
  else diff = FOLDER_LIST_COLLATOR.compare(String(av || ''), String(bv || ''));
  if (diff && order === 'desc') diff *= -1;
  return diff
    || FOLDER_LIST_COLLATOR.compare(String(a?.name || ''), String(b?.name || ''))
    || FOLDER_LIST_COLLATOR.compare(String(a?.path || ''), String(b?.path || ''));
}

function _folderSortVisibleItems(items) {
  const sort = _folderReadListSort();
  if (sort.key === 'manual' && typeof _sortItemsByManualOrder === 'function') {
    return _sortItemsByManualOrder([...items], _folderPath || '');
  }
  if (typeof compareItemsForFolderSort === 'function') {
    return [...items].sort((a, b) => compareItemsForFolderSort(a, b, sort.key, sort.order));
  }
  return [...items].sort((a, b) => _folderCompareListItems(a, b, sort.key, sort.order));
}

function _folderMetaSpan(className, text) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text || '';
  return span;
}

function _folderListColumnValue(item, key) {
  if (key === 'name') return item?.name || '';
  if (key === 'type') return _folderListTypeText(item);
  if (key === 'created' || key === 'modified') return _folderListDateText(item, key);
  if (key === 'createdBy' || key === 'modifiedBy') return _folderListUserText(item, key);
  if (key === 'size') return item?.size != null ? formatFileSize(item.size) : '';
  return '';
}

function _bindFolderItemTooltip(element, item, getExtraDetails) {
  element.setAttribute('data-gb-tooltip', item.name || '');
  element._gbTooltipText = () => {
    const fileName = !item._isRoot && String(item.path || '').split(/[\\/]/).filter(Boolean).pop();
    const details = FOLDER_LIST_SORT_COLUMNS.slice(1).flatMap(column => {
      const value = _folderListColumnValue(item, column.key);
      return value ? [`${column.label}：${value}`] : [];
    });
    return [item.name, fileName !== item.name ? fileName : '', ...details,
      item.contained_reference ? `${item.contained_by_name || '文書'} からのリンク` : '',
      ...(item.feature_labels || []), ...(getExtraDetails?.() || [])].filter(Boolean).join('\n');
  };
}

function _folderReadListColumns() {
  const defaults = FOLDER_LIST_SORT_COLUMNS.map(column => column.key);
  try {
    const parsed = JSON.parse(localStorage.getItem(FOLDER_LIST_COLUMNS_STORAGE_KEY) || '[]');
    const keys = Array.isArray(parsed) ? parsed.filter(key => defaults.includes(key)) : [];
    return [...keys, ...defaults.filter(key => !keys.includes(key))];
  } catch {
    return defaults;
  }
}

function _folderListColumns() {
  const defs = new Map(FOLDER_LIST_SORT_COLUMNS.map(column => [column.key, column]));
  return _folderReadListColumns().map(key => defs.get(key)).filter(Boolean);
}

function _folderWriteListColumns(keys) {
  try { localStorage.setItem(FOLDER_LIST_COLUMNS_STORAGE_KEY, JSON.stringify(keys)); } catch {}
}

function _folderReadListColumnWidths() {
  try {
    const parsed = JSON.parse(localStorage.getItem(FOLDER_LIST_COLUMN_WIDTHS_STORAGE_KEY) || '{}');
    const widths = {};
    FOLDER_LIST_SORT_COLUMNS.forEach(column => {
      const value = Number(parsed?.[column.key]);
      if (Number.isFinite(value) && value > 0) widths[column.key] = Math.max(column.minWidth || 48, Math.min(1200, Math.round(value)));
    });
    return widths;
  } catch {
    return {};
  }
}

function _folderWriteListColumnWidths(widths) {
  try { localStorage.setItem(FOLDER_LIST_COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(widths || {})); } catch {}
}

function _folderListColumnTrack(column) {
  const width = _folderReadListColumnWidths()[column.key];
  return Number.isFinite(width) ? Math.max(column.minWidth || 48, width) + 'px' : column.width;
}

function _folderApplyListColumnTemplate(container) {
  // リスト・小のアイコン列はフォルダツリーのアイコンと同じ幅（--tree-icon-size）
  const iconTrack = container?.classList?.contains('list-small-layout') ? 'var(--tree-icon-size, 18px)' : '36px';
  if (container) container.style.setProperty('--fv-list-grid-columns', iconTrack + ' ' + _folderListColumns().map(_folderListColumnTrack).join(' '));
}

function _folderSetListColumnWidth(container, column, width) {
  if (!column) return;
  const widths = _folderReadListColumnWidths();
  widths[column.key] = Math.max(column.minWidth || 48, Math.min(1200, Math.round(Number(width) || 0)));
  _folderWriteListColumnWidths(widths);
  _folderApplyListColumnTemplate(container || _folderGridEl());
}

function _folderMoveListColumn(sourceKey, targetKey) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  const keys = _folderReadListColumns();
  const from = keys.indexOf(sourceKey);
  const to = keys.indexOf(targetKey);
  if (from < 0 || to < 0) return;
  keys.splice(from, 1);
  keys.splice(to, 0, sourceKey);
  _folderWriteListColumns(keys);
  const selectedPaths = _folderSelectedItems.map(item => item?.path).filter(Boolean);
  renderFolderGrid({ preserveSelectedPaths: selectedPaths });
}

function _folderConfigureListLayout(container, isListLayout) {
  if (!container) return;
  if (!isListLayout) {
    container.style.removeProperty('--fv-list-grid-columns');
    container.style.padding = '12px';
    return;
  }
  container.style.padding = '0 12px 12px 12px';
  _folderApplyListColumnTemplate(container);
}

function _folderBeginListColumnResize(event, column, button, container) {
  if (event.button != null && event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget;
  const startWidth = button.getBoundingClientRect().width || column.minWidth || 80;
  _folderListResizeState = { pointerId: event.pointerId, startX: event.clientX, startWidth };
  _folderListSuppressClickUntil = Date.now() + 500;
  button.draggable = false;
  button.classList.add('is-resizing');
  handle.classList.add('is-active');
  try { handle.setPointerCapture(event.pointerId); } catch {}
  const finish = (finishEvent) => {
    if (finishEvent.pointerId !== _folderListResizeState?.pointerId) return;
    finishEvent.preventDefault();
    finishEvent.stopPropagation();
    _folderListResizeState = null;
    _folderListSuppressClickUntil = Date.now() + 500;
    button.draggable = true;
    button.classList.remove('is-resizing');
    handle.classList.remove('is-active');
    handle.removeEventListener('pointermove', move);
    try { handle.releasePointerCapture(finishEvent.pointerId); } catch {}
  };
  const move = (moveEvent) => {
    if (moveEvent.pointerId !== _folderListResizeState?.pointerId) return;
    moveEvent.preventDefault();
    moveEvent.stopPropagation();
    const nextWidth = _folderListResizeState.startWidth + (moveEvent.clientX - _folderListResizeState.startX);
    _folderSetListColumnWidth(container, column, nextWidth);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', finish, { once: true });
  handle.addEventListener('pointercancel', finish, { once: true });
}

function _folderAppendListCells(el, item) {
  let nameCell = null;
  _folderListColumns().forEach((column, index) => {
    const gridColumn = String(index + 2);
    if (column.key === 'name') {
      const name = document.createElement('div');
      name.className = 'fv-name fv-list-cell fv-list-name';
      name.style.gridColumn = gridColumn;
      name.style.gridRow = '1';
      const nameText = document.createElement('span');
      nameText.className = 'fv-list-name-text';
      nameText.textContent = item.name;
      const syncIcon = window.GBOutlinerThumbnails?.createDropboxStatusIcon?.(item);
      if (syncIcon) name.appendChild(syncIcon);
      name.appendChild(nameText);
      el.appendChild(name);
      nameCell = name;
      return;
    }
    const cell = _folderMetaSpan('fv-list-cell fv-list-' + column.key, _folderListColumnValue(item, column.key));
    cell.style.gridColumn = gridColumn;
    cell.style.gridRow = '1';
    el.appendChild(cell);
  });
  return nameCell;
}

// ---- 初めて開く小さなフォルダ（241〜3,000件）: 見える範囲だけ先に描き、残りは届いてから足す ----
// 全項目の中身を読み終えるまで何も描けず、3,000件で約1秒待たせていた（2026-12-25 M-014。利用者が最も気にする
// 「開いてから表示されるまでの間」）。名前だけの一覧（中身を読まない）で並びを先に決め、先頭の項目だけ詳細を取って描く。
// 先に描いたカードは、全項目が届いた後も位置・中身を変えない（並びの先頭が違っていた時だけ通常どおり描き直す）。
// 残りを待つ間、一覧全体を相手にする操作（すべて選択）は残りを待ち、絞り込み・並べ替え等の描き直しは
// 「読み込み中...」に戻して全項目で行う。並びが名前・更新日・作成日以外、絞り込み中、幅揃えの時は使わない。
const FOLDER_HEAD_CARDS = 96;
const FOLDER_HEAD_MARGIN = 32;

function _folderHeadEligible() {
  const cfg = getFolderDisplayConfig();
  const sort = _folderReadListSort();
  // 自由順（既定）は、保存した順 → 残りは一覧の順。名前の一覧から同じ手順で先頭を決められる。
  if (!['manual', 'name', 'modified', 'created'].includes(sort.key)) return null;
  if (_folderLayout === 'vflow' || isFolderSubfolderContentsEnabled()) return null;
  if (_folderHasActiveFilters(cfg) || _folderSearchRowHasTagCondition()
      || (window.MeldexUnifiedSearch?.readTagCondition?.().tagIds || []).length) return null;
  return sort;
}

async function _folderOpenHead(path, probe, ctx) {
  const prefs = window.MeldexFolderListingPrefs?.browseParam?.() || '';
  const base = '/browse-page?path=' + encodeURIComponent(path) + '&all_files=true';
  let head = null;
  try {
    if (ctx.displayReady) await ctx.displayReady;
    if (!ctx.isStale()) head = await _folderRenderHead(path, probe, ctx, base, prefs);
  } catch (error) {
    console.warn('フォルダの先頭の表示に失敗しました', error);
    head = null;
  }
  if (ctx.isStale()) return {};
  // 全項目（従来の、件数の確認と同じ要求で受け取る一覧と同じもの）
  let full = null;
  try {
    full = await apiFetch(base + '&limit=1&at=0&small_folder_limit=3000&small_folder_detail=true' + prefs, { silentError: true });
  } catch { full = null; }
  const complete = full?.complete_small_folder === true && Array.isArray(full.items);
  return { head, items: complete ? full.items : null, probe: complete ? full : null };
}

async function _folderRenderHead(path, probe, ctx, base, prefs) {
  const sort = _folderHeadEligible();
  if (!sort || !Array.isArray(probe?.names) || probe.names.length <= FOLDER_HEAD_CARDS + FOLDER_HEAD_MARGIN) return null;
  let names = probe.names;
  let signature = String(probe.signature || '');
  let serverSort = probe.sort === 'modified' || probe.sort === 'created' ? probe.sort : 'name';
  let preloaded = Array.isArray(probe.items) && probe.items.length
    ? new Map(probe.items.filter(item => item?.path && !item.linked).map(item => [item.path, item])) : null;
  if ((sort.key === 'modified' || sort.key === 'created') && serverSort !== sort.key) {
    // 更新日・作成日の並びは、その値つきの名前の一覧を取り直す（中身は読まない）
    serverSort = sort.key;
    preloaded = null;
    const dated = await apiFetch(base + '&limit=1&at=0&sort=' + serverSort + '&order=asc&names_limit=3000' + prefs, { silentError: true, foreground: true });
    if (ctx.isStale() || !Array.isArray(dated?.names)) return null;
    names = dated.names;
    signature = String(dated.signature || '');
  }
  // 仮の並び: 名前の一覧から、画面と同じ比べ方で先頭を決める（題名が名前と違う項目などは、全項目が届いた時に確かめる）
  const provisional = names.map((row, index) => {
    const folder = row[1] === 0;
    const when = row[2] ? new Date(row[2] * 1000).toISOString() : '';
    return { index, path: String(path || '').replace(/[\\/]+$/, '') + '/' + row[0],
      name: folder ? row[0] : String(row[0]).replace(/\.(?:md|csv|mel-[a-z]+)$/i, ''),
      type: folder || /\.mel-sheet$/i.test(row[0]) ? 'folder' : 'file', modified: when, created: when };
  });
  const ordered = items => (sort.key === 'manual'
    ? (typeof _sortItemsByManualOrder === 'function' ? _sortItemsByManualOrder([...items], path) : [...items])
    : [...items].sort((a, b) => compareItemsForFolderSort(a, b, sort.key, sort.order)));
  const exactManualHead = sort.key === 'manual'
    && !(typeof getManualOrder === 'function' && getManualOrder(path)?.length > 0)
    && !(typeof _outlinerDeletePendingPaths !== 'undefined' && _outlinerDeletePendingPaths?.size > 0);
  const wantedCount = exactManualHead ? FOLDER_HEAD_CARDS : FOLDER_HEAD_CARDS + FOLDER_HEAD_MARGIN;
  const wantedRows = ordered(provisional).slice(0, wantedCount);
  const missing = preloaded ? wantedRows.filter(item => !preloaded.has(item.path)).map(item => item.index)
    : wantedRows.map(item => item.index);
  let rawItems;
  if (!missing.length && preloaded) {
    rawItems = wantedRows.map(item => preloaded.get(item.path));
  } else {
    const detail = await apiFetch(base + '&sort=' + serverSort + '&order=asc&detail=true&form_hierarchy=true&only=' + missing.join(',')
      + '&only_signature=' + encodeURIComponent(signature) + prefs, { silentError: true, foreground: true });
    if (ctx.isStale() || !detail || detail.stale || !Array.isArray(detail.items)) return null;
    if (preloaded && missing.length < wantedRows.length) {
      detail.items.forEach(item => { if (item?.path && !item.linked) preloaded.set(item.path, item); });
      if (!wantedRows.every(item => preloaded.has(item.path))) return null;
      rawItems = wantedRows.map(item => preloaded.get(item.path));
    } else {
      rawItems = detail.items;
    }
  }
  if (!_folderHeadEligible()) return null;
  let items = _folderApplyPathChangesSince(rawItems, ctx.listingStartedAt);
  if (typeof isOutlinerDeletePendingPath === 'function') items = items.filter(item => !isOutlinerDeletePendingPath(item?.path));
  if (items.length !== wantedRows.length) return null;
  items = ordered(items).slice(0, FOLDER_HEAD_CARDS);
  const head = { path, total: names.length, items, shownJson: new Map(items.map(item => [item.path, JSON.stringify(item)])),
    visible: null, cancelled: false, done: false, replaced: false, afterSettle: [] };
  _folderItems = items;
  _folderBrowseIncomplete = { loading: true, head };
  if (typeof _registerFileIds === 'function') _registerFileIds(items);
  registerFileTypes(items);
  await renderFolderGrid({ preserveSelectedPaths: [], resetScrollTop: true, headPreview: head });
  return head.cancelled ? null : head;
}

// 全項目のうち、先に描いた項目と同じ中身のものは、描いた時の項目に差し替える（カード・選択が同じ項目を指し続ける）
function _folderHeadKeepShownItems(head, items) {
  const shown = new Map(head.items.map(item => [item.path, item]));
  return items.map(item => {
    const kept = shown.get(item?.path);
    return kept && head.shownJson.get(item.path) === JSON.stringify(item) ? kept : item;
  });
}

function _folderHeadSettle(head) {
  head.done = true;
  const waiting = head.afterSettle.splice(0);
  for (const run of waiting) { try { run(); } catch (error) { console.warn(error); } }
}

function _folderHeadAbandon(head) {
  head.cancelled = true;
  head.done = true;
  head.afterSettle.length = 0;
  const grid = _folderGridEl();
  if (grid?._folderHead === head) grid._folderHead = null;
}

// 残りの項目の分の高さを一覧の末尾に確保する（shown 件を置いた今の高さから、total 件の高さを見積もる）
function _folderHeadReserve(container, total, shown) {
  let reserve = container.querySelector(':scope > .fv-head-reserve');
  if (!reserve) {
    reserve = document.createElement('div');
    reserve.className = 'fv-head-reserve';
    reserve.setAttribute('role', 'status');
    reserve.style.cssText = 'grid-column:1 / -1;width:100%;box-sizing:border-box;flex:none;padding:8px 12px;color:var(--fg2);pointer-events:none;overflow:hidden;';
    reserve.textContent = '残りの項目を読み込み中…';
    container.appendChild(reserve);
  }
  const cards = container.querySelectorAll(':scope > .fv-item');
  if (!cards.length || shown <= 0 || total <= shown) { reserve.style.height = '0px'; reserve.style.padding = '0'; return; }
  reserve.style.display = 'none';
  const height = container.scrollHeight;
  reserve.style.display = '';
  const top = cards[0].offsetTop;
  let ratio = total / shown;
  if (!_folderIsColumnLayout()) {
    let columns = 1;
    while (columns < cards.length && cards[columns].offsetTop === top) columns += 1;
    ratio = Math.ceil(total / columns) / Math.max(1, Math.ceil(shown / columns));
  }
  const pixels = Math.max(0, Math.round((height - top) * (ratio - 1)));
  reserve.style.height = pixels + 'px';
  reserve._folderHeadReserved = { pixels, remaining: total - shown };
}

// 続きを少しずつ足す間は、確保した高さを残りの件数に合わせて減らす（配置を読み直さない）
function _folderHeadReserveShrink(reserve, remaining) {
  const reserved = reserve?._folderHeadReserved;
  if (!reserved || reserved.remaining <= 0) return;
  reserve.style.height = Math.max(0, Math.round(reserved.pixels * Math.max(0, remaining) / reserved.remaining)) + 'px';
}

function _folderRenderListHeader(container) {
  const sort = _folderReadListSort();
  let draggingKey = '';
  const stopHeaderEvent = (event) => event.stopPropagation();
  const header = document.createElement('div');
  header.className = 'fv-list-header';
  header.setAttribute('role', 'row');
  header.addEventListener('pointerdown', stopHeaderEvent);
  header.addEventListener('mousedown', stopHeaderEvent);
  header.addEventListener('click', stopHeaderEvent);
  header.addEventListener('dblclick', stopHeaderEvent);
  const selectAll = document.createElement('input');
  selectAll.type = 'checkbox';
  selectAll.className = 'fv-list-select-all';
  selectAll.dataset.e2eId = 'folder-list-select-all';
  selectAll.setAttribute('aria-label', '操作可能なフォルダ項目をすべて選択');
  // 位置は行のチェックボックスと同じ左の余白に重ねる（CSS の .fv-list-select-all。グリッドの列には置かない）
  const selectable = () => (_folderVisibleItems.length ? _folderVisibleItems : _getFolderFilteredItems())
    .filter(item => item?.path && !item?.contained_reference
      && !(typeof isItemLocked === 'function' && isItemLocked(item.path)));
  const syncSelectAll = () => {
    const large = globalThis.MeldexFolderLarge?.active?.() ? globalThis.MeldexFolderLarge : null;
    if (large) {
      const state = large.state?.() || {};
      const total = Number(state.count || 0);
      const selectedCount = Number(large.selectionCount?.() || 0);
      selectAll.disabled = total === 0;
      selectAll.checked = total > 0 && selectedCount === total;
      selectAll.indeterminate = selectedCount > 0 && selectedCount < total;
      return;
    }
    const rows = selectable();
    const paths = new Set(_folderSelectedItems.map(item => item?.path).filter(Boolean));
    const selectedCount = rows.filter(item => paths.has(item.path)).length;
    selectAll.disabled = rows.length === 0;
    selectAll.checked = rows.length > 0 && selectedCount === rows.length;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < rows.length;
  };
  selectAll.addEventListener('pointerdown', event => event.stopPropagation());
  selectAll.addEventListener('mousedown', event => event.stopPropagation());
  selectAll.addEventListener('click', event => event.stopPropagation());
  selectAll.addEventListener('change', () => {
    // 残りの項目を待っている間の「すべて選択」は、全項目が届いてから行う（欠けた一覧を選ばない）
    const pendingHead = _folderBrowseIncomplete?.head;
    if (pendingHead && !pendingHead.done) {
      const want = selectAll.checked;
      pendingHead.afterSettle.push(() => {
        const box = _folderGridEl()?.querySelector('.fv-list-select-all');
        if (!box || box.disabled) return;
        box.checked = want;
        box.dispatchEvent(new Event('change'));
      });
      return;
    }
    const large = globalThis.MeldexFolderLarge?.active?.() ? globalThis.MeldexFolderLarge : null;
    if (large) {
      if (selectAll.checked) large.selectAll?.();
      else large.clearSelection?.();
      _syncFolderCheckboxes();
      syncSelectAll();
      return;
    }
    const rows = selectable();
    const paths = new Set(rows.map(item => item.path));
    if (selectAll.checked) {
      const byPath = new Map(_folderSelectedItems.map(item => [item?.path, item]));
      rows.forEach(item => byPath.set(item.path, item));
      _folderSelectedItems = [...byPath.values()].filter(Boolean);
    } else {
      _folderSelectedItems = _folderSelectedItems.filter(item => !paths.has(item?.path));
    }
    _folderSelected = _folderSelectedItems[_folderSelectedItems.length - 1] || null;
    const grid = _folderGridEl();
    grid?.querySelectorAll('.fv-item').forEach(row => {
      const path = row.dataset.path || '';
      if (paths.has(path)) row.classList.toggle('selected', selectAll.checked);
    });
    _syncFolderCheckboxes();
    _updateFolderBulkBar();
    syncSelectAll();
  });
  selectAll._syncFolderSelectAll = syncSelectAll;
  syncSelectAll();
  header.appendChild(selectAll);
  _folderListColumns().forEach((column, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fv-list-header-cell fv-list-header-' + column.key;
    button.style.gridColumn = String(index + 2);
    button.style.gridRow = '1';
    button.draggable = true;
    button.dataset.folderListSort = column.key;
    button.dataset.folderListColumn = column.key;
    button.dataset.e2eId = 'folder-list-header-' + column.key;
    button.setAttribute('role', 'columnheader');
    button.setAttribute('aria-sort', sort.key === column.key ? (sort.order === 'asc' ? 'ascending' : 'descending') : 'none');
    const label = Object.assign(document.createElement('span'), { className: 'fv-list-header-label', textContent: column.label });
    button.appendChild(label);
    if (sort.key === column.key) button.appendChild(Object.assign(document.createElement('span'), { className: 'fv-list-sort-mark', textContent: sort.order === 'asc' ? '▲' : '▼' }));
    const resizer = Object.assign(document.createElement('span'), { className: 'fv-list-col-resizer', title: '列幅を調整' });
    resizer.setAttribute('aria-hidden', 'true');
    resizer.addEventListener('pointerdown', (event) => _folderBeginListColumnResize(event, column, button, container));
    resizer.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
    button.appendChild(resizer);
    button.addEventListener('pointerdown', stopHeaderEvent);
    button.addEventListener('mousedown', stopHeaderEvent);
    button.addEventListener('dragstart', (event) => {
      if (_folderListResizeState || event.target?.closest?.('.fv-list-col-resizer')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.stopPropagation();
      draggingKey = column.key;
      button.classList.add('is-dragging');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', column.key);
    });
    button.addEventListener('dragover', (event) => {
      if (!draggingKey || draggingKey === column.key) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      button.classList.add('is-drop-target');
    });
    button.addEventListener('dragleave', () => button.classList.remove('is-drop-target'));
    button.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      button.classList.remove('is-drop-target');
      const sourceKey = event.dataTransfer.getData('text/plain') || draggingKey;
      _folderListSuppressClickUntil = Date.now() + 350;
      _folderMoveListColumn(sourceKey, column.key);
    });
    button.addEventListener('dragend', (event) => {
      event.stopPropagation();
      draggingKey = '';
      button.classList.remove('is-dragging');
      header.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
    });
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (Date.now() < _folderListSuppressClickUntil) return;
      _folderToggleListSort(column.key);
    });
    header.appendChild(button);
  });
  container.appendChild(header);
}

function _folderBoardPathForName(dir, boardName) {
  return String(dir || '') + '/' + boardName + '.md';
}

async function _findAvailableFolderBoardPath(dir, baseBoardName) {
  const baseName = String(baseBoardName || 'images_canvas').trim() || 'images_canvas';
  for (let i = 0; i <= 100; i++) {
    const boardName = i === 0 ? baseName : baseName + '_' + i;
    const boardPath = _folderBoardPathForName(dir, boardName);
    try {
      // 空いている名前を探すための確認。見つからない（404）のが期待どおりなので画面にエラーを出さない
      // （以前は画像からボードを作るたびに「項目が見つかりません」と出ていた: 2026-11-22 M-014 フォルダパネル網羅テスト）。
      await apiFetch('/file?path=' + encodeURIComponent(boardPath), { silentError: true });
    } catch (e) {
      if (e?.status === 404) return { boardName, boardPath };
      throw e;
    }
  }
  throw new Error('同名のボードが多すぎるため、新しいボードを作成できません');
}

// M-026: 画像カードの番号（Dropboxの番号）の欄。通信しない照会（端末内の写し・Cloudの一覧で覚えた番号）で
// 分かった画像だけ書く。分からない画像はパスだけで作り、ボードを開いて保存した時に補う。
async function _folderBoardImageIdsFrontmatter(imageUrls) {
  const api = window.MeldexReferenceIds;
  if (!api || typeof api.lookupIds !== 'function' || typeof bdRefImagePath !== 'function'
    || typeof bdRefIdFrontmatter !== 'function') return '';
  const paths = imageUrls.map(url => bdRefImagePath(url));
  const wanted = paths.filter(Boolean);
  if (!wanted.length) return '';
  let ids = {};
  try { ids = await api.lookupIds(wanted) || {}; } catch (_) { return ''; }
  return bdRefIdFrontmatter(imageUrls.map((url, index) => (
    paths[index] && ids[paths[index]] ? { img: url, imgRef: { id: ids[paths[index]], path: paths[index] } } : null
  )));
}

// 画像をキャンバスで開く（リンクのみ保存）
async function openImageInCanvas(item, { directory } = {}) {
  const dir = directory ?? (_folderPath || _folderParentPath(item.path));
  const reservation = typeof historyReserve === 'function' ? historyReserve('フォルダ: 画像からボード作成', '') : null;
  try {
    const itemName = item?.name || item?.path?.split(/[\\/]/).pop() || 'image';
    const { boardName, boardPath } = await _findAvailableFolderBoardPath(dir, itemName.replace(/\.[^.]+$/, '') + '_canvas');
    const imgUrl = _folderItemRawUrl(item);
    const imageIds = await _folderBoardImageIdsFrontmatter([imgUrl]);
    const content = '---\ntype: board\npositions:\n  n0: {x: 100, y: 100}\nsizes:\n  n0: {w: 400, h: 0}\n' + imageIds + '---\n# [img]' + imgUrl + '\n';
    await apiPut('/file?path=' + encodeURIComponent(boardPath), { content, create_only: true });
    const register = () => pushCreatedOutlinerItemHistory({ path: boardPath, kind: 'file' }, 'フォルダ: 画像からボード作成', { scope: '' });
    if (reservation) reservation.capture(register); else register();
    openBoard(boardName, boardPath, { fromExplorer: true });
    showStatus('ボードを作成しました');
  } catch (e) { showStatus(e?.message || 'ボード作成に失敗', true); }
  finally { reservation?.cancel(); }
}

// 複数画像をキャンバスに並べて開く
async function openImagesInCanvas(items) {
  const dir = _folderPath || '';
  const reservation = typeof historyReserve === 'function' ? historyReserve('フォルダ: 画像からボード作成', '') : null;
  try {
    const { boardName, boardPath } = await _findAvailableFolderBoardPath(dir, 'images_canvas_' + new Date().toISOString().substring(0,10));

    // グリッド配置: 1行あたり4枚、300px間隔
    const cols = 4, gapX = 320, gapY = 280;
    let fm = '---\ntype: board\npositions:\n';
    items.forEach((it, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      fm += `  n${i}: {x: ${100 + col * gapX}, y: ${100 + row * gapY}}\n`;
    });
    fm += 'sizes:\n';
    items.forEach((it, i) => { fm += `  n${i}: {w: 280, h: 0}\n`; });
    const imgUrls = items.map(it => _folderItemRawUrl(it));
    fm += await _folderBoardImageIdsFrontmatter(imgUrls);
    fm += '---\n';
    items.forEach((it, i) => {
      fm += `# [img]${imgUrls[i]}\n${it.name}\n`;
    });

    await apiPut('/file?path=' + encodeURIComponent(boardPath), { content: fm, create_only: true });
    const register = () => pushCreatedOutlinerItemHistory({ path: boardPath, kind: 'file' }, 'フォルダ: 画像からボード作成', { scope: '' });
    if (reservation) reservation.capture(register); else register();
    openBoard(boardName, boardPath, { fromExplorer: true });
    showStatus(items.length + '枚の画像をボードに配置しました');
  } catch (e) { showStatus(e?.message || 'ボード作成に失敗', true); }
  finally { reservation?.cancel(); }
}

// チェックボックスの状態を選択状態と同期
function _folderSyncSelectionMark(grid) {
  if (!grid) return;
  const large = globalThis.MeldexFolderLarge;
  const any = large?.active?.() ? large.selectionCount() > 0
    : ((_folderSelectedItems || []).length > 0 || !!grid.querySelector('.fv-item.selected'));
  if (grid.classList.contains('fv-has-selection') !== any) grid.classList.toggle('fv-has-selection', any);
}

function _syncFolderCheckboxes() {
  const grid = _folderGridEl();
  if (!grid) return;
  grid.querySelectorAll('.fv-item').forEach(el => {
    const chk = el.querySelector('.fv-check');
    if (chk) chk.checked = el.classList.contains('selected');
  });
  _folderSyncSelectionMark(grid);
  document.querySelectorAll('.fv-list-select-all').forEach(selectAll => selectAll._syncFolderSelectAll?.());
}

function _normalizeFolderSelectionForVisibleItems() {
  if (globalThis.MeldexFolderLarge?.active?.()) return globalThis.MeldexFolderLarge.normalizeSelection();
  const grid = _folderGridEl();
  if (!grid) {
    _folderSelectedItems = [];
    _folderSelected = null;
    return 0;
  }
  const visibleItems = _folderVisibleItems.length ? _folderVisibleItems : _getFolderFilteredItems();
  const byPath = new Map((visibleItems || [])
    .filter(item => item?.path)
    .map(item => [String(item.path), item]));
  const selectedPaths = [];
  grid.querySelectorAll('.fv-item.selected').forEach(el => {
    const path = String(el.dataset.path || '');
    if (el.inert || !path || !byPath.has(path)) {
      el.classList.remove('selected');
      const chk = el.querySelector('.fv-check');
      if (chk) chk.checked = false;
      return;
    }
    selectedPaths.push(path);
  });
  _folderSelectedItems = selectedPaths.map(path => byPath.get(path)).filter(Boolean);
  _folderSelected = _folderSelectedItems[_folderSelectedItems.length - 1] || null;
  return _folderSelectedItems.length;
}

// 一括操作の対象（_folderSelectedItems）の後処理。
// 旧「一括操作バー」（#fv-bulk-bar）は撤去済み。複数選択時の一括操作は、選択中の項目の
// 「…」メニュー／右クリックメニュー（showFolderItemContextMenu）から実行する。
// 呼び出し元が多いため関数名は残し、選択の正規化と自動タグ付け対象の同期だけを行う。
function _updateFolderBulkBar() {
  // 独立した描画先（サブパネル等）が有効な間は、共有の_folderSelectedItemsが
  // サブパネル側の選択を指していても、メイン画面の自動タグ付け対象を動かさない。
  if (_folderIsIndependentSurface()) return;
  const selectedCount = (state.view === 'folder') ? _normalizeFolderSelectionForVisibleItems() : 0;
  // 大きなフォルダで多数を選んでいる間は、選択が変わった時だけ対象を渡す（毎回渡すと件数に比例して重い）
  if (selectedCount > 2000 && globalThis.MeldexFolderLarge?.active?.() && !globalThis.MeldexFolderLarge.selectionVersionChanged('auto-tag')) return;
  window.MeldexTagManagement?.setAutoTagTargets?.(selectedCount > 0 ? _folderSelectedItems : []);
}

// 一括操作: スライドショー
function fvBulkSlideshow() {
  if (!_folderSelectedItems.some(item => item.type === 'image')) {
    showStatus('画像が選択されていません', true);
    return;
  }
  const selected = new Set(_folderSelectedItems.map(item => item.path));
  _openFolderImageSlideshow(_folderVisibleItems.filter(item => selected.has(item.path)));
}

// 一括操作: ボードに並べる
function fvBulkBoard() {
  const imgItems = _folderSelectedItems.filter(i => i.type === 'image');
  if (imgItems.length === 0) { showStatus('画像が選択されていません', true); return; }
  openImagesInCanvas(imgItems);
}

// 一括操作: 削除
async function fvBulkDelete() {
  const targets = _folderSelectedItems.filter(item => !_folderMenuItemLocked(item));
  if (targets.length === 0) {
    showStatus('編集ロック中の項目は削除できません', true);
    return;
  }
  // handleDisplayedFolderLinkDelete は gb-folder-link-batch.js 側の定義。読み込み漏れ等で
  // 未定義の場合にReferenceErrorで削除処理全体が止まらないよう、存在確認してから呼ぶ。
  const linkedDelete = typeof handleDisplayedFolderLinkDelete === 'function'
    ? await handleDisplayedFolderLinkDelete(targets, _folderPath, {
      refresh: async () => { if (_folderPath) await openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}) }); },
    })
    : { handled: false, result: null };
  if (linkedDelete.handled) {
    if (!linkedDelete.result) return;
    _folderSelectedItems = [];
    _folderSelected = null;
    _updateFolderBulkBar();
    return;
  }
  const result = await deleteOutlinerItemsWithHistory(targets, {
    label: targets.length + ' 件を削除',
    refresh: async () => {
      if (_folderPath) await openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}) });
    },
  });
  _folderSelectedItems = [];
  _folderSelected = null;
  _updateFolderBulkBar();
  if (_folderPath) await openFolder(_folderPath.split('/').pop(), _folderPath, { ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}) });
  const deletedCount = result.deletedCount || result.succeeded.length;
  if (result.failedCount > 0) showStatus(`${deletedCount} 件を削除、${result.failedCount} 件は失敗しました`, true);
  else if (deletedCount > 0) showStatus(deletedCount + ' 件を削除しました（Undoで戻せます）');
  else showStatus('削除対象が見つからなかったため、表示を更新しました', true);
}

// 一括操作: パスをコピー
function fvBulkCopyPath() {
  const base = typeof state !== 'undefined' ? (state.vaultPath || '') : '';
  const paths = _folderSelectedItems
    .map(i => window.GBPathUtils?.resolveForClipboard?.(i.path, base) ?? i.path)
    .join('\n');
  navigator.clipboard.writeText(paths);
  showStatus(_folderSelectedItems.length + ' 件のパスをコピーしました');
}

// 一括操作: 選択解除
function fvBulkDeselect() {
  if (!_folderIsIndependentSurface()) _folderCancelSelectionSubpanel();
  if (globalThis.MeldexFolderLarge?.active?.()) globalThis.MeldexFolderLarge.clearSelection();
  (_folderGridEl() || document).querySelectorAll('.fv-item.selected').forEach(s => s.classList.remove('selected'));
  _folderSelectedItems = [];
  _folderSelected = null;
  _syncFolderCheckboxes();
  _updateFolderBulkBar();
}

function _folderKeyboardEventFromTextEditor(event) {
  const target = event?.target instanceof Element ? event.target : document.activeElement;
  const active = document.activeElement instanceof Element ? document.activeElement : target;
  return !!(
    target?.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]') ||
    active?.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]')
  );
}

function _folderKeyboardEventFromOutliner(event) {
  const target = event?.target instanceof Element ? event.target : null;
  const active = document.activeElement instanceof Element ? document.activeElement : null;
  if (target?.closest?.('#outliner-tree, #body-home, #tree-scroll-container')) return true;
  if (active?.closest?.('#outliner-tree, #body-home, #tree-scroll-container')) return true;
  return Number(window._outlinerKeyboardNavigationActiveUntil || 0) > Date.now();
}

// フォルダビュー: キーボード操作
// 離散ショートカット（Ctrl+A, Delete, F2, Enter）→ gb-shortcuts.js に移行済み
// 矢印キーのグリッドナビゲーションのみ残存
document.addEventListener('keydown', function(e) {
  if (e.defaultPrevented) return;
  if (state.view !== 'folder') return;
  if (_folderKeyboardEventFromTextEditor(e)) return;
  if (_folderKeyboardEventFromOutliner(e)) return;
  // Alt+←（パネル履歴を戻る）などの修飾キーつきは選択の移動に使わない。以前は Alt+← で選択が動くだけで
  // 前のフォルダへ戻れなかった（2026-11-22 M-014 フォルダパネル網羅テスト）。
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  // 大きなフォルダの表示: 上下左右・Home/End・PageUp/PageDown で、まだ取っていないページへも移る
  // Shift を押しながらだと、起点から移った先までを選ぶ
  if (globalThis.MeldexFolderLarge?.active?.()) { globalThis.MeldexFolderLarge.handleKey(e); return; }

  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const grid = _folderGridEl();
    if (!grid) return;
    const items = Array.from(grid.querySelectorAll('.fv-item')).filter(el => !el.inert);
    if (items.length === 0) return;
    const curIdx = _folderSelected ? items.findIndex(el => el.classList.contains('selected')) : -1;
    let cols = 1;
    const gridRect = grid.getBoundingClientRect();
    const rectOf = el => _folderCardRect(el, grid, gridRect);
    if (items.length > 1) {
      const firstTop = rectOf(items[0]).top;
      for (let i = 1; i < items.length; i++) {
        if (rectOf(items[i]).top > firstTop + 5) { cols = i; break; }
      }
      if (cols === 1 && items.length > 1 && rectOf(items[1]).top <= firstTop + 5) cols = items.length;
    }
    let nextIdx = curIdx;
    if (grid.classList.contains('vflow-layout') && curIdx >= 0) {
      // 幅揃えは段の上から下へ並ぶ。上下は前後の項目、左右は隣の段で高さの近い項目へ移る
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') nextIdx = Math.max(0, Math.min(items.length - 1, curIdx + (e.key === 'ArrowDown' ? 1 : -1)));
      else {
        const from = rectOf(items[curIdx]);
        const step = e.key === 'ArrowRight' ? 1 : -1;
        let best = -1;
        let bestScore = Infinity;
        items.forEach((el, index) => {
          const rect = rectOf(el);
          const dx = (rect.left - from.left) * step;
          if (dx < from.width / 2) return;
          const score = dx * 1000 + Math.abs((rect.top + rect.height / 2) - (from.top + from.height / 2));
          if (score < bestScore) { bestScore = score; best = index; }
        });
        if (best >= 0) nextIdx = best;
      }
    } else if (e.key === 'ArrowRight') nextIdx = Math.min(items.length - 1, curIdx + 1);
    else if (e.key === 'ArrowLeft') nextIdx = Math.max(0, curIdx - 1);
    else if (e.key === 'ArrowDown') nextIdx = Math.min(items.length - 1, curIdx + cols);
    else if (e.key === 'ArrowUp') nextIdx = Math.max(0, curIdx - cols);
    if (nextIdx < 0) nextIdx = 0;
    const filteredItems = _folderVisibleItems.length ? _folderVisibleItems : _getFolderFilteredItems();
    items.forEach(el => el.classList.remove('selected'));
    items[nextIdx].classList.add('selected');
    _folderRevealCard(items[nextIdx]);
    items[nextIdx].scrollIntoView({ block: 'nearest' });
    const item = filteredItems[parseInt(items[nextIdx].dataset.idx)];
    if (item) { _folderSelected = item; _folderSelectedItems = [item]; }
    _syncFolderCheckboxes();
    _updateFolderBulkBar();
    if (item) {
      const cfg = _getFvPanelCfg();
      if ((cfg.previewVisible ?? true) || (cfg.detailVisible ?? true)) showFolderPreview(item);
    }
    showStatus(item ? item.name : '');
  }
});

// ラッソ（矩形ドラッグ）選択
let _lassoJustCompleted = false;
function _installFolderLasso(grid) {
  let activePointer = null;
  let folderAtStart = '';
  const onSurface = run => event => {
    const surface = _folderSurfaceOfTarget(grid);
    if (surface === undefined) return;
    _folderOnSurface(surface, () => run(event, surface));
  };
  let _lassoActive = false, _lassoRect = null, _lassoStartX = 0, _lassoStartY = 0;
  let _lassoPreSelected = []; // ラッソ開始前の選択状態
  let _lassoMoved = false;
  grid.addEventListener('pointerdown', onSurface((e, surface) => {
    if (e.button !== 0 || activePointer != null || e.pointerType === 'touch') return;
    // Empty-state/retry controls are actions, not blank-space lasso starts.
    // Pointer capture on the grid would retarget their click to the grid.
    if (e.target.closest('.fv-item, button, a, input, textarea, select, [role="button"], [contenteditable="true"]')) return;
    _folderActivateSurface(surface);
    // 大きなフォルダの表示: ドラッグした範囲を位置で選ぶ（画面の外へスクロールした行・まだ取っていない行も入る）
    if (globalThis.MeldexFolderLarge?.active?.()) {
      const startedLarge = globalThis.MeldexFolderLarge.lassoBegin(e, grid, moved => {
        if (!moved) return;
        _lassoJustCompleted = true;
        setTimeout(() => { _lassoJustCompleted = false; }, 0);
      });
      if (startedLarge) e.preventDefault();
      return;
    }
    _lassoActive = true;
    activePointer = e.pointerId;
    folderAtStart = _folderPath;
    _lassoMoved = false;
    // Ctrl+ドラッグ: 既存選択を保持
    _lassoPreSelected = (e.ctrlKey || e.metaKey) ? [..._folderSelectedItems] : [];
    const gr = grid.getBoundingClientRect();
    _lassoStartX = e.clientX - gr.left + grid.scrollLeft;
    _lassoStartY = e.clientY - gr.top + grid.scrollTop;
    _lassoRect = document.createElement('div');
    _lassoRect.className = 'fv-lasso';
    _lassoRect.style.cssText = 'position:absolute;border:1px solid var(--accent);background:color-mix(in srgb,var(--ui-selection-bg,var(--selection)) 15%,transparent);pointer-events:none;z-index:10;';
    grid.style.position = 'relative';
    grid.appendChild(_lassoRect);
    try { grid.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  }));
  const moveLasso = onSurface(e => {
    if (_folderPath !== folderAtStart) return;
    const gr = grid.getBoundingClientRect();
    const curX = e.clientX - gr.left + grid.scrollLeft;
    const curY = e.clientY - gr.top + grid.scrollTop;
    const x = Math.min(_lassoStartX, curX), y = Math.min(_lassoStartY, curY);
    const w = Math.abs(curX - _lassoStartX), h = Math.abs(curY - _lassoStartY);
    if (w > 2 || h > 2) _lassoMoved = true;
    _lassoRect.style.left = x + 'px'; _lassoRect.style.top = y + 'px';
    _lassoRect.style.width = w + 'px'; _lassoRect.style.height = h + 'px';
    const selRect = { left: x, top: y, right: x + w, bottom: y + h };
    // 既存選択 + ラッソ矩形内のアイテムを合算
    _folderSelectedItems = [..._lassoPreSelected];
    grid.querySelectorAll('.fv-item').forEach(el => {
      const er = _folderCardRect(el, grid, gr);
      const elX = er.left - gr.left + grid.scrollLeft, elY = er.top - gr.top + grid.scrollTop;
      const overlap = !(elX + er.width < selRect.left || elX > selRect.right || elY + er.height < selRect.top || elY > selRect.bottom);
      const visibleItems = _folderVisibleItems.length ? _folderVisibleItems : _getFolderFilteredItems();
      const it = visibleItems?.[parseInt(el.dataset.idx)];
      const wasPreSelected = it && _lassoPreSelected.includes(it);
      el.classList.toggle('selected', overlap || wasPreSelected);
      if (overlap && it && !_folderSelectedItems.includes(it)) _folderSelectedItems.push(it);
    });
    if (_folderSelectedItems.length > 1) showStatus(_folderSelectedItems.length + ' 件選択中');
  });
  grid.addEventListener('pointermove', event => {
    if (_lassoActive && _lassoRect && event.pointerId === activePointer) moveLasso(event);
  });
  const _endLasso = onSurface(e => {
    if (!_lassoActive || e.pointerId !== activePointer) return;
    activePointer = null;
    _lassoActive = false;
    if (_lassoRect) { _lassoRect.remove(); _lassoRect = null; }
    if (_folderPath !== folderAtStart) return;
    _folderSelected = _folderSelectedItems[0] || null;
    _syncFolderCheckboxes();
    _updateFolderBulkBar();
    if (_folderSelected) {
      const cfg = _getFvPanelCfg();
      if ((cfg.previewVisible ?? true) || (cfg.detailVisible ?? true)) showFolderPreview(_folderSelected);
    }
    // 直後に発火する click イベントで「空域クリック → 選択解除」が走るのを抑止するため、
    // ラッソでドラッグが発生した場合はフラグを立てて 1 ティック保持する。
    if (_lassoMoved) {
      _lassoJustCompleted = true;
      setTimeout(() => { _lassoJustCompleted = false; }, 0);
    }
    _lassoMoved = false;
  });
  grid.addEventListener('pointerup', _endLasso);
  grid.addEventListener('pointercancel', _endLasso);
  grid.addEventListener('lostpointercapture', _endLasso);
}

// Ctrl+ホイールでフォルダビューのズーム
document.getElementById('folder-grid').addEventListener('wheel', function(e) {
  if (!e.ctrlKey) return;
  e.preventDefault();
  const display = getFolderDisplayConfig();
  if (display.allowThumbResize === false || display.showThumb === false || !e.deltaY) return;
  _folderZoom = Math.max(48 / 120, Math.min(1000 / 120, _folderZoom * (e.deltaY > 0 ? 0.9 : 1.1)));
  // サムネイルサイズも開いているフォルダの表示設定として保存する。
  if (!window.MeldexFolderDisplaySettings?.update?.({ thumbnailPx: Math.round(120 * _folderZoom) })) {
    localStorage.setItem('folder-zoom', _folderZoom);
    localStorage.setItem('folder-thumbnail-size-px', String(Math.round(120 * _folderZoom)));
  }
  applyFolderZoom();
}, {passive: false});

async function openFolderItem(item, options = {}) {
  // ダブルクリック等で開いた時は、直前の1回目のクリックで予約したサブパネル表示を取り消す
  if (typeof _folderCancelSelectionSubpanel === 'function') _folderCancelSelectionSubpanel();
  if (options.surface !== 'main' && (options.sourceEl?.closest?.('.gb-subpanel')
      || (!options.sourceEl && _folderIsIndependentSurface()))) {
    const sourceTabId = window.GBSubPanel?.getActiveTabId?.();
    if (!sourceTabId) return false;
    const sdk = window.GBLinkRouter || (typeof GBLinkRouter !== 'undefined' ? GBLinkRouter : null);
    const entry = await sdk?.resolveAsync?.({ ...item, linkType: item.type, label: item.name });
    if (options.sourceEl && !options.sourceEl.isConnected) return false;
    return entry && window.GBSubPanel?.open(entry, { sourceTabId });
  }
  _folderSelectedItems = [];
  _folderSelected = null;
  _updateFolderBulkBar();
  let _expOpts = { fromExplorer: true };
  const activation = window.GBOutlinerActivation;
  const generation = activation?.nextGeneration();
  if (item?.archive_path && typeof openArchiveItem === 'function') {
    openArchiveItem(item);
    return;
  }
  const clickPaneSnapshot = typeof _captureBrowseItemPaneSnapshot === 'function'
    ? _captureBrowseItemPaneSnapshot('', { requirePath: false })
    : null;
  if (typeof _applyCachedBrowseItemType === 'function') _applyCachedBrowseItemType(item);
  if (item.type === 'folder' && item.needs_type_check === true && typeof _scheduleBrowseItemTypeResolution === 'function') {
    const mobileExplorer = window.MeldexCloudMobileExplorer;
    const handledByMobileExplorer = !!(
      window.MeldexCloudMobile?.shouldUseSidebarDrawer?.()
      && mobileExplorer?.selectFolderFromTree
    );
    const folderVisiblePromise = openFolder(item.name, item.path, _expOpts);
    const paneSnapshot = typeof _captureBrowseItemPaneSnapshot === 'function'
      ? _captureBrowseItemPaneSnapshot(item.path, { requirePath: !handledByMobileExplorer })
      : null;
    _scheduleBrowseItemTypeResolution(null, item, folderVisiblePromise, {
      paneSnapshot,
      isStillActive: handledByMobileExplorer
        ? () => mobileExplorer?.currentFolderTarget?.()?.path === item.path
        : undefined,
      onResolved: handledByMobileExplorer && typeof mobileExplorer?.handleResolvedItemType === 'function'
        ? payload => mobileExplorer.handleResolvedItemType(payload)
        : undefined,
    });
    return folderVisiblePromise;
  }
  if (typeof _resolveBrowseItemTypeOnDemand === 'function' && typeof _browseItemNeedsTypeCheck === 'function'
      && _browseItemNeedsTypeCheck(item)) {
    await _resolveBrowseItemTypeOnDemand(item);
    if (activation && !activation.isCurrentGeneration(generation)) return;
    if (typeof _browseItemPaneSnapshotIsCurrent === 'function'
        && !_browseItemPaneSnapshotIsCurrent(clickPaneSnapshot)) return;
  }
  if (typeof _folderArchiveExtension === 'function'
      && _folderArchiveExtension(item?.path || item?.name || '') === '.zip'
      && typeof openArchiveFolder === 'function') {
    return openArchiveFolder(item.path, '');
  }
  const canUseSubpanel = typeof folderSelectionShowsInSubpanel === 'function'
    && folderSelectionShowsInSubpanel() && !window.MeldexCloudMobileSideDrawer?.isEnabled?.()
    && !item.external_reference && (['image', 'video', 'audio'].includes(item.type)
      || (item.type === 'document' && /\.(?:pdf|epub)$/i.test(item.name || '')));
  if (canUseSubpanel && typeof openLinkedPathInRightPane === 'function') {
    return openLinkedPathInRightPane(item.path, item.name, {
      linkType: item.type, sourceEl: options.sourceEl || document.getElementById('folder-grid'), firstSubpanelTab: true,
    });
  }
  _expOpts = window.GBOutlinerActivation?.fileOpenOptions(_expOpts) || _expOpts;
  if (item.type === 'folder') { openFolder(item.name, item.path, _expOpts); }
  else if (item.type === 'database') { selectDatabase(item.path, _expOpts.paneContext || null, _expOpts); }
  else if (item.type === 'page') { openPage(item.name, item.path, _expOpts); }
  else if (item.type === 'scriptnote' || item.type === 'scenario' || (typeof isScriptNotePath === 'function' && isScriptNotePath(item.path))) { if (typeof openScenarioInScriptNote === 'function') openScenarioInScriptNote(item.path, item.name || item.path, _expOpts); }
  else if (item.type === 'form-app') { openFormApp(item.path, item.name, _expOpts); }
  else if (item.type === 'map') { openMapApp(item.path, item.name, _expOpts); }
  else if (item.type === 'board') { openBoard(item.name, item.path, _expOpts); }
  else if (item.type === 'calendar') { openCalendarFile(item.name, item.path, _expOpts); }
  else if (item.type === 'chat') { openSavedChat(item.path); }
  else if (item.type === 'image' || item.type === 'video' || item.type === 'audio') { openMedia(item.name, item.path, item.type, _expOpts); }
  else if (item.type === 'html') { openHtmlFile(item.name, item.path, _expOpts); }
  else if (item.type === 'csv') { if (typeof openCsvFile === 'function') openCsvFile(item.name, item.path, _expOpts); else openPage(item.name, item.path, _expOpts); }
  else if (item.type === 'document' && item.name && /\.(?:pdf|epub)$/i.test(item.name)) {
    // EPUB もPDFと同じビューワーの経路で開く（ビューワーが拡張子でEPUBとして表示する）
    openMedia(item.name, item.path, 'pdf', _expOpts);
  }
  else { openNative(item.path); }
}

// パネル配置設定（フォルダごとに保存、子フォルダに継承）
function _getFvPanelCfg() {
  // 現在のフォルダ→親フォルダ→ルートの順で設定を探す
  let path = _folderPath || '';
  while (path) {
    // file_id キーを優先
    const fid = _pathToFileId(path);
    if (fid) { try { const cfg = JSON.parse(localStorage.getItem('fv-panel-cfg:' + fid)); if (cfg && Object.keys(cfg).length > 0) return cfg; } catch {} }
    try { const cfg = JSON.parse(localStorage.getItem('fv-panel-cfg:' + path)); if (cfg && Object.keys(cfg).length > 0) return cfg; } catch {}
    // 親パスへ
    const lastSlash = path.replace(/\\/g, '/').lastIndexOf('/');
    path = lastSlash > 0 ? path.substring(0, lastSlash) : '';
  }
  // デフォルト
  try { const cfg = JSON.parse(localStorage.getItem('fv-panel-cfg:')); if (cfg) return cfg; } catch {}
  return {};
}
function _saveFvPanelCfg(cfg) {
  const fid = _pathToFileId(_folderPath);
  localStorage.setItem('fv-panel-cfg:' + (fid || _folderPath || ''), JSON.stringify(cfg));
}
function _getFvPanelPos(type) {
  const cfg = _getFvPanelCfg();
  if (type === 'preview') return cfg.previewPos || 'right';
  return cfg.detailPos || 'right';
}
function _getFvPanelSize(type) {
  const cfg = _getFvPanelCfg();
  return (type === 'preview' ? cfg.previewSize : cfg.detailSize) || 300;
}
function _getFvPanelVisible(type) {
  const cfg = _getFvPanelCfg();
  return type === 'preview' ? (cfg.previewVisible ?? false) : (cfg.detailVisible ?? false);
}

// パネルID → DOM要素
function _panelEl(pos) { return document.getElementById('fv-panel-' + pos); }
function _resizeEl(pos) { return document.getElementById('fv-resize-' + pos); }

// パネルレイアウトを適用
function applyFvPanelLayout() {
  // プレビュー/詳細パネル（#fv-panel-*）はメイン画面専用UI。独立した描画先
  // （サブパネル等）はこのパネル群を持たないため触らない。
  if (_folderIsIndependentSurface()) return;
  const previewPos = _getFvPanelPos('preview');
  const detailPos = _getFvPanelPos('detail');
  const previewVisible = _getFvPanelVisible('preview');
  const detailVisible = _getFvPanelVisible('detail');
  const previewSize = _getFvPanelSize('preview');
  const detailSize = _getFvPanelSize('detail');

  // 全パネル・リサイズハンドルを非表示
  ['top','bottom','left','right'].forEach(pos => {
    const p = _panelEl(pos); if (p) { p.style.display = 'none'; p.innerHTML = ''; p._panelType = null; }
    const r = _resizeEl(pos); if (r) r.style.display = 'none';
  });

  // 同じ場所の場合は統合（プレビューが先）
  const sameSide = previewPos === detailPos;

  // プレビューパネル配置
  if (previewVisible) {
    const el = _panelEl(previewPos);
    if (el) {
      el.style.display = '';
      el._panelType = sameSide ? 'both' : 'preview';
      _applyPanelSize(el, previewPos, previewSize);
      const r = _resizeEl(previewPos); if (r) r.style.display = '';
    }
  }

  // 詳細パネル配置
  if (detailVisible) {
    if (sameSide && previewVisible) {
      // 統合: プレビューパネルに追加
      const el = _panelEl(detailPos);
      if (el) el._panelType = 'both';
    } else {
      const el = _panelEl(detailPos);
      if (el) {
        el.style.display = '';
        el._panelType = 'detail';
        _applyPanelSize(el, detailPos, detailSize);
        const r = _resizeEl(detailPos); if (r) r.style.display = '';
