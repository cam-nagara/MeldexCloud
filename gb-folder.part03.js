function _folderCurrentContextItem() {
  if (!_folderPath) return null;
  const mainTitle = !_folderIsIndependentSurface() && document.getElementById('folder-title')?.textContent;
  const title = mainTitle || _folderPath.split(/[\\/]/).pop() || _folderPath;
  return { name: title, path: _folderPath, type: 'folder' };
}

function _folderContextCreateParent(item) {
  if ((item?.type === 'folder' || item?.type === 'database') && item.path) return item.path;
  return _folderPath || '';
}

function _folderOpenType(item) {
  if (typeof _normalizeOpenTypeForNav === 'function') return _normalizeOpenTypeForNav(item?.type);
  if (item?.type === 'database') return 'pivot';
  if (item?.type === 'scenario') return 'scriptnote';
  return item?.type || 'page';
}

function _folderRefreshCurrentFolder() {
  if (window._archiveBrowseContext && typeof openArchiveFolder === 'function') {
    return openArchiveFolder(
      window._archiveBrowseContext.archivePath,
      window._archiveBrowseContext.member,
      { skipNavPush: true, skipSaveLastView: true },
    );
  }
  if (_folderPath) return openFolder(_folderPath.split(/[\\/]/).pop() || _folderPath, _folderPath, {
    ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
    keepInteractionSurface: true, silent: true, skipShowView: true, skipNavPush: true,
    skipSaveLastView: true, skipGlobalUi: true, reportError: true,
  });
  return Promise.resolve();
}

function _folderCopyMeldexLink(item) {
  if (!item?.path) return;
  if (typeof MeldexBroadcast === 'undefined') {
    showStatus('URLをコピーできませんでした', true);
    return;
  }
  const name = item.name || item.path.split(/[\\/]/).pop() || item.path;
  MeldexBroadcast.copyMeldexLink(name, item.path, item.type).then(ok => {
    if (ok) showStatus('URLをコピーしました');
    else showStatus('URLをコピーできませんでした', true);
  }).catch(() => showStatus('URLをコピーできませんでした', true));
}

function _folderOpenItemInNewTab(item) {
  if (!item?.path) return;
  const openType = _folderOpenType(item);
  if (typeof _openInNewTab === 'function') _openInNewTab(item.name || '', item.path, openType);
}

function _folderOpenItemInNewWindow(item) {
  if (!item?.path) return;
  const openType = _folderOpenType(item);
  const openItem = { name: item.name || '', path: item.path, type: openType };
  const openUrl = typeof buildSingleTabWindowUrl === 'function'
    ? buildSingleTabWindowUrl(openItem)
    : (window.MeldexResourceUrl?.appEntry
      ? window.MeldexResourceUrl.appEntry({ single: 1, open: openType, path: item.path, label: item.name || '' })
      : '/Meldex.html?single=1&open=' + encodeURIComponent(openType) + '&path=' + encodeURIComponent(item.path) + '&label=' + encodeURIComponent(item.name || ''));
  if (typeof _open_app_window_js === 'function') _open_app_window_js(openUrl);
  else window.open(openUrl, '_blank', 'width=1200,height=800,menubar=no,toolbar=no,location=no');
}

function _folderApplyItemColor(item, color) {
  if (!item?.path || typeof setNodeColor !== 'function') return;
  const colorSettingsKey = typeof NODE_COLORS_KEY !== 'undefined' ? NODE_COLORS_KEY : 'outliner-node-colors';
  const before = typeof captureOutlinerSettingsHistory === 'function' ? captureOutlinerSettingsHistory([colorSettingsKey]) : null;
  setNodeColor(item.path, color || null);
  if (typeof pushOutlinerSettingsHistory === 'function') {
    pushOutlinerSettingsHistory(
      color ? 'フォルダツリー: 色設定' : 'フォルダツリー: 色リセット',
      before,
      item.path,
      [colorSettingsKey]
    );
  }
  if (typeof loadOutliner === 'function') loadOutliner();
  if (typeof renderHomeFolderTree === 'function') renderHomeFolderTree();
  showStatus(color ? '色を設定しました' : '色をリセットしました');
}

// 複数選択時の色設定。取り消しを1回で戻せるよう、履歴は1件にまとめる。
function _folderApplyItemsColor(items, color) {
  const targets = (items || []).filter(target => target?.path);
  if (!targets.length || typeof setNodeColor !== 'function') return;
  if (targets.length === 1) { _folderApplyItemColor(targets[0], color); return; }
  const colorSettingsKey = typeof NODE_COLORS_KEY !== 'undefined' ? NODE_COLORS_KEY : 'outliner-node-colors';
  const before = typeof captureOutlinerSettingsHistory === 'function' ? captureOutlinerSettingsHistory([colorSettingsKey]) : null;
  targets.forEach(target => setNodeColor(target.path, color || null));
  if (typeof pushOutlinerSettingsHistory === 'function') {
    pushOutlinerSettingsHistory(
      color ? 'フォルダツリー: 色設定' : 'フォルダツリー: 色リセット',
      before,
      `${targets.length}件`,
      [colorSettingsKey]
    );
  }
  if (typeof loadOutliner === 'function') loadOutliner();
  if (typeof renderHomeFolderTree === 'function') renderHomeFolderTree();
  showStatus(color ? `${targets.length}件の色を設定しました` : `${targets.length}件の色をリセットしました`);
}

function _folderExportItems(item) {
  const items = [];
  if (!item?.path) return items;
  const baseName = (typeof MeldexExportSave !== 'undefined' && typeof MeldexExportSave.guessNameFromPath === 'function')
    ? MeldexExportSave.guessNameFromPath(item.path, item.name || '無題')
    : (item.name || '無題');
  const stem = String(baseName || '無題').replace(/\.[^.]+$/, '') || '無題';
  const push = (label, url, extension, filetypes) => items.push({ label, url, filename: stem + extension, extension, filetypes });
  if (item.type === 'database') {
    push('CSV', '/export/db?path=' + encodeURIComponent(item.path) + '&format=csv', '.csv', [['CSVファイル', '*.csv'], ['すべてのファイル', '*.*']]);
    push('HTML', '/export/db?path=' + encodeURIComponent(item.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
    push('Excel', '/export/db?path=' + encodeURIComponent(item.path) + '&format=xlsx', '.xlsx', [['Excelファイル', '*.xlsx'], ['すべてのファイル', '*.*']]);
  } else if (item.type === 'board') {
    push('HTML', '/export/canvas?path=' + encodeURIComponent(item.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
    push('SVG画像', '/export/canvas?path=' + encodeURIComponent(item.path) + '&format=svg', '.svg', [['SVGファイル', '*.svg'], ['すべてのファイル', '*.*']]);
    push('Markdown', '/export/canvas?path=' + encodeURIComponent(item.path) + '&format=md', '.md', [['Markdownファイル', '*.md'], ['すべてのファイル', '*.*']]);
  } else if (item.type === 'page') {
    push('テキスト', '/export/note?path=' + encodeURIComponent(item.path) + '&format=txt', '.txt', [['テキストファイル', '*.txt'], ['すべてのファイル', '*.*']]);
    push('Markdown', '/export/note?path=' + encodeURIComponent(item.path) + '&format=md', '.md', [['Markdownファイル', '*.md'], ['すべてのファイル', '*.*']]);
    push('HTML', '/export/note?path=' + encodeURIComponent(item.path) + '&format=html', '.html', [['HTMLファイル', '*.html'], ['すべてのファイル', '*.*']]);
    push('Word', '/export/note?path=' + encodeURIComponent(item.path) + '&format=docx', '.docx', [['Wordファイル', '*.docx'], ['すべてのファイル', '*.*']]);
  }
  return items;
}

function _installFolderGridInteractions(container) {
  if (!container || container.dataset.folderInteractionsBound === '1') return;
  container.dataset.folderInteractionsBound = '1';
  _installFolderLasso(container);
  container.tabIndex = 0;
  container.addEventListener('pointerdown', event => {
    if (event.button === 0 && !event.target.closest?.('button, a, input, textarea, select, [contenteditable]')) {
      container.focus({ preventScroll: true });
    }
  }, true);
  container.addEventListener('click', event => {
    if (_lassoJustCompleted || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey
        || event.target.closest?.('.fv-item, .fv-list-header, button, a, input, textarea, select, [contenteditable]')) return;
    if ((_folderSelectedItems?.length || globalThis.MeldexFolderLarge?.selectionCount?.())
        && typeof fvBulkDeselect === 'function') fvBulkDeselect();
  });
  function recordSelectionChange() {
    const surface = _folderSurfaceOfTarget(container);
    if (surface === undefined) return;
    const path = _folderPath;
    const large = globalThis.MeldexFolderLarge;
    const largeState = large?.active?.() ? large.state() : null;
    const capture = () => largeState ? large.captureSelection() : {
      paths: _folderSelectedItems.map(item => item.path), anchor: _folderSelected?.path || '',
    };
    const before = capture();
    queueMicrotask(() => _folderOnSurface(surface, () => {
      if (!path || _folderPath !== path || (largeState && large.state() !== largeState)) return;
      const after = capture();
      if (!before || !after || (before.all === after.all && JSON.stringify(before.paths) === JSON.stringify(after.paths))) return;
      const restore = selection => _folderOnSurface(surface, () => {
        if (_folderPath !== path || (largeState && large.state() !== largeState)) return { historyWarning: '選択を復元するには元のフォルダを開いてください' };
        if (!_folderIsIndependentSurface()) _folderCancelSelectionSubpanel();
        if (largeState) {
          large.restoreSelection(selection);
        } else {
          const paths = new Set(selection.paths);
          _folderSelectedItems = _folderItems.filter(item => paths.has(item.path));
          _folderSelected = _folderItems.find(item => item.path === selection.anchor) || null;
          container.querySelectorAll('.fv-item[data-path]').forEach(card => {
            card.classList.toggle('selected', !card.inert && paths.has(card.dataset.path));
          });
        }
        _syncFolderCheckboxes();
        _updateFolderBulkBar();
      });
      historyPush('フォルダパネル: 選択を変更', () => restore(before), () => restore(after));
    }));
  }
  container.addEventListener('click', event => {
    if (!_lassoJustCompleted && event.button === 0 && event.detail < 2
        && !event.target.closest?.('button, a, input:not(.fv-check), textarea, select, [contenteditable]')) recordSelectionChange();
  }, true);
  container.addEventListener('keydown', event => {
    if (!event.defaultPrevented && !event.altKey && (
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape'].includes(event.key)
      || (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
    ) && !_folderKeyboardEventFromTextEditor(event)) recordSelectionChange();
  }, true);

  function folderDropTarget(event, routed = false) {
    if (!_folderPath || event.defaultPrevented || typeof MeldexDnD === 'undefined') return false;
    if (!routed && (!MeldexDnD.hasDropKind(event, 'node')
        || MeldexDnD.resolveTargetRoute(event).kind !== 'topic-placement')) return false;
    // 入力欄と、カード側が扱うフォルダ・シートを一度の祖先探索で除く。
    return !event.target.closest?.('input, textarea, [contenteditable], .fv-item[data-item-type="folder"], .fv-item[data-item-type="database"]');
  }
  // 通常一覧・仮想一覧ともカード作成時の項目を使い、カードと一覧で同じ入力を二重に処理しない。
  container.addEventListener('dragover', event => {
    const routedNode = typeof MeldexDnD !== 'undefined' && MeldexDnD.hasDropKind(event, 'node');
    if (routedNode && MeldexDnD.resolveTargetRoute?.(event)?.kind !== 'topic-placement') return;
    const el = event.target.closest?.('.fv-item');
    const item = el?._folderItem;
    if (item) {
      const isFolderItem = item.type === 'folder' || item.type === 'database';
      const osDrop = isFolderItem && _folderCanAcceptOsDrop(event, item);
      const nodeDrag = routedNode || (typeof MeldexDnD === 'undefined'
        && Array.from(event.dataTransfer?.types || []).includes('application/x-meldex-node'));
      if (!osDrop && !nodeDrag && !window._gbOutlinerDragPayload && !window._gbFolderViewDragPayload) return;
      // 通常ファイルは同じ一覧内の並べ替えだけを受ける。移動先が一覧なら並び順の読み出しも不要。
      // ツリーからの実ドラッグでも、直下の項目がなければ手動順の確認は不要。
      const direct = !isFolderItem && event.isTrusted && (window._gbFolderViewDragPayload || window._gbOutlinerDragPayload)
        ? _folderDirectDragSourcesForOver(event) : null;
      const canReorder = !direct || direct.length > 1 || (direct.length === 1 && direct[0].path !== item.path);
      if (canReorder) {
        const manualSort = typeof getSortForFolder === 'function' && getSortForFolder(_folderPath || '').sort === 'manual';
        const manualDrop = !osDrop && manualSort ? _folderManualDropIntent(event, el, item, direct) : null;
        const decision = osDrop ? { operation: 'import' } : manualDrop ? { operation: 'reorder' }
          : nodeDrag && isFolderItem ? _folderDropDecision(event, item) : null;
        if (decision) {
          event.preventDefault();
          event.stopPropagation();
          if (manualDrop) MeldexDnD.hideDropIndicator(null, { keepHint: true });
          _folderShowDropDecision(event, manualDrop ? null : manualSort ? el : container, decision);
          _folderSetCardDropMark(el, decision.blocked ? ''
            : manualDrop ? (manualDrop.position === 'before' ? 'fv-manual-before' : 'fv-manual-after') : '');
          return;
        }
      }
    }
    if (!routedNode || !folderDropTarget(event, true)) return;
    const target = { path: _folderPath, type: 'folder' };
    event.preventDefault();
    event.stopPropagation();
    // 今のフォルダへのドロップ。Alt はリンクファイルの作成、実行できない時は理由を出す（M-024 段階2）
    _folderShowDropDecision(event, container, _folderDropDecision(event, target));
  });
  container.addEventListener('drop', async event => {
    if (!folderDropTarget(event)) return;
    const target = _folderCurrentContextItem();
    event.preventDefault();
    event.stopPropagation();
    MeldexDnD.hideDropIndicator();
    const decision = _folderDropDecision(event, target);
    if (!decision || decision.blocked) { if (decision?.reason) showStatus(decision.reason, true); return; }
    const surface = _folderResolveRenderOverride();
    let resolved;
    try {
      resolved = await MeldexDnD.resolveDropData(event, 'node');
      if (!resolved) return;
      const completed = await _folderOnSurface(surface, () => (decision.operation === 'link'
        ? _folderCreateLinksFromDrop(event, target, resolved.payload)
        : _folderMoveItemsFromDrop(event, target, resolved.payload)));
      if (completed > 0) MeldexDnD.completeDrop(resolved);
      else MeldexDnD.failDrop(resolved);
    } catch (error) {
      if (resolved) MeldexDnD.failDrop(resolved);
      _folderReportFailure('フォルダへのドロップ', error);
    }
  });
  container.addEventListener('contextmenu', (e) => {
    if (e.target.closest?.('.fv-item')) return;
    if (e.target.closest?.('.gb-context-menu')) return;
    e.preventDefault();
    const item = _folderCurrentContextItem();
    if (item) showFolderItemContextMenu(e, item, { blankTarget: true });
  });
}
