      }
    }
  }
}

function _applyPanelSize(el, pos, size) {
  if (pos === 'left' || pos === 'right') {
    el.style.width = size + 'px'; el.style.height = '';
  } else {
    el.style.height = size + 'px'; el.style.width = '';
  }
}

// プレビューコンテンツを生成
function _renderPreviewContent(item) {
  const frag = document.createDocumentFragment();
  // 画像・PDF・EPUB → viewer.htmlをiframeで埋め込み（EPUBも ?pdf= で渡し、ビューワーが拡張子で見分ける）
  const isPdf = item.name && /\.(?:pdf|epub)$/i.test(item.name);
  if (item.type === 'image' && item.external_reference) {
    const img = document.createElement('img');
    img.className = 'fp-img';
    img.src = _folderItemRawUrl(item);
    const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'fp-image-host' });
    frag.appendChild(imageHost || img);
    window.MeldexImageLoading?.track?.(img, { host: imageHost, label: '画像を読み込んでいます', allowDetached: true });
  } else if (item.type === 'image' || isPdf) {
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'width:100%;height:100%;min-height:300px;border:none;border-radius:4px;';
    if (isPdf) {
      iframe.src = '/viewer?pdf=' + encodeURIComponent(item.path) + '&embed=1';
    } else {
      iframe.src = _folderItemViewerUrl(item, true);
    }
    iframe.dataset.gbViewerCurrentUrl = iframe.src;
    if (typeof _gbBindViewerFastPathListeners === 'function') _gbBindViewerFastPathListeners(iframe);
    frag.appendChild(iframe);
  } else if (item.type === 'audio') {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.style.cssText = 'width:100%;margin-bottom:8px;';
    audio.src = _folderItemRawUrl(item);
    frag.appendChild(audio);
  } else if (item.type === 'video') {
    const video = document.createElement('video');
    video.controls = true;
    window.MeldexMediaPlayback?.prepare(video);
    video.style.cssText = 'width:100%;max-height:100%;margin-bottom:8px;border-radius:4px;object-fit:contain;';
    video.src = _folderItemRawUrl(item);
    frag.appendChild(video);
  } else if (['3d','psd','clip','document'].includes(item.type)) {
    const img = document.createElement('img');
    img.className = 'fp-img';
    img.src = '/api/thumbnail?path=' + encodeURIComponent(item.path) + '&size=512';
    img.onerror = () => {
      const icon = document.createElement('div');
      icon.style.cssText = 'text-align:center;margin:16px 0;color:var(--fg2);';
      icon.innerHTML = fileTypeIcon(item.type, 48);
      img.replaceWith(icon);
    };
    const imageHost = window.MeldexImageLoading?.createHost?.(img, { className: 'fp-image-host' });
    window.MeldexImageLoading?.track?.(img, { host: imageHost, label: 'プレビューを読み込んでいます', errorMode: 'silent', allowDetached: true });
    frag.appendChild(imageHost || img);
  } else {
    const icon = document.createElement('div');
    icon.style.cssText = 'text-align:center;margin:16px 0;color:var(--fg2);';
    icon.innerHTML = fileTypeIcon(item.type, 48);
    frag.appendChild(icon);
  }
  return frag;
}

// 詳細コンテンツを生成
function _renderDetailContent(item) {
  const frag = document.createDocumentFragment();

  // タイトル
  const title = document.createElement('div');
  title.className = 'fp-title';
  title.textContent = item.name;
  frag.appendChild(title);

  // メタデータ
  const meta = document.createElement('div');
  meta.className = 'fp-meta';
  const rows = [
    ['タイプ', FILE_TYPE_LABELS[item.type] || item.ext || 'unknown'],
    ['パス', item.path],
  ];
  if (item.external_reference && item.external_path) rows.push(['参照元', item.external_path]);
  if (item.size != null) rows.push(['ファイルサイズ', formatFileSize(item.size)]);
  if (item.modified) rows.push(['更新日時', item.modified.substring(0, 19).replace('T', ' ')]);
  if (item.type === 'image') rows.push(['解像度', '']); // onloadで更新
  rows.forEach(([k, v]) => {
    const row = document.createElement('div');
    row.className = 'fp-meta-row';
    const kSpan = document.createElement('span');
    kSpan.textContent = k;
    const vSpan = document.createElement('span');
    vSpan.style.textAlign = 'right';
    vSpan.style.wordBreak = 'break-all';
    vSpan.textContent = v;
    if (k === '解像度') vSpan.className = 'fp-img-dim';
    row.appendChild(kSpan);
    row.appendChild(vSpan);
    meta.appendChild(row);
  });
  frag.appendChild(meta);

  // アクションボタン
  const actions = document.createElement('div');
  actions.className = 'fp-actions';
  if (NATIVE_TYPES.has(item.type)) {
    const b = document.createElement('button');
    b.textContent = 'Meldexで開く';
    b.addEventListener('click', () => openFolderItem(item));
    actions.appendChild(b);
  }
  if (item.type !== 'folder') {
    const b = document.createElement('button');
    b.textContent = 'アプリで開く';
    b.addEventListener('click', () => openNative(item.path));
    actions.appendChild(b);
  }
  if (item.path && _folderCanCompress()) {
    const b = document.createElement('button');
    b.textContent = '圧縮';
    b.addEventListener('click', () => compressFolderItems([item]));
    actions.appendChild(b);
  }
  if (item.path && typeof _folderCanExtractArchive === 'function' && _folderCanExtractArchive(item)) {
    const b = document.createElement('button');
    b.textContent = '解凍';
    b.addEventListener('click', () => extractArchiveItem(item));
    actions.appendChild(b);
  }
  if (item.type === 'folder') {
    const b = document.createElement('button');
    b.innerHTML = lucide('play', 12) + ' スライドショー';
    b.addEventListener('click', () => openFolderSlideshow(item.path));
    actions.appendChild(b);
  }
  if (item.name && item.name.toLowerCase().endsWith('.pdf')) {
    const b = document.createElement('button');
    b.innerHTML = lucide('play', 12) + ' PDFビューワー';
    b.addEventListener('click', () => openViewer('/viewer?pdf=' + encodeURIComponent(item.path)));
    actions.appendChild(b);
  }
  frag.appendChild(actions);

  if (item.path && typeof renderGlobalTagTargetEditor === 'function') {
    const tagBox = document.createElement('div');
    renderGlobalTagTargetEditor(tagBox, item.path, { compact: true, boxed: false });
    frag.appendChild(tagBox);
  }

  if (item.type === 'folder' && item.path) {
    const duplicateBox = document.createElement('div');
    duplicateBox.dataset.duplicateFolderSetting = '';
    duplicateBox.dataset.path = item.path;
    frag.appendChild(duplicateBox);
    setTimeout(() => window.MeldexDuplicateMonitor?.renderFolderTargetControls?.(duplicateBox), 0);
  }

  // 所属フォルダ
  if (item.path) {
    const sec = document.createElement('div');
    sec.style.marginTop = '12px';
    const lbl = document.createElement('div');
    lbl.style.cssText = 'font-size:12px;color:var(--fg2);margin-bottom:4px;';
    lbl.textContent = '所属フォルダ:';
    sec.appendChild(lbl);
    const tags = document.createElement('div');
    tags.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;';
    sec.appendChild(tags);
    frag.appendChild(sec);
    loadFileFolderTags(item.path, tags);
  }
  return frag;
}

let _folderPreviewSeq = 0;

function _clearRemovedFolderItemPreview(item) {
  if (!item?.path || state.view !== 'folder' || _folderIsIndependentSurface()) return;
  const current = window.GBOptionTargetContext?.get?.();
  const itemKey = _normalizeFolderPathForCompare(item.path);
  if (current?.targets?.length && !current.targets.some(target =>
    _normalizeFolderPathForCompare(target.contextPath || target.path) === itemKey)) return;
  const previewSeq = ++_folderPreviewSeq;
  const preview = document.getElementById('gb-preview-pane');
  const frame = preview?.querySelector('iframe');
  if (frame && frame === window._meldexEmbeddedViewerFrame) {
    window._meldexEmbeddedViewerFrame = null;
    window._meldexEmbeddedViewerFilePath = '';
    window._meldexEmbeddedViewerPaneId = '';
  }
  preview?.replaceChildren();
  const path = _folderPath;
  void _syncDetailPanel(_folderDisplayLabel('', path), path, 'folder', {
    isCurrent: () => previewSeq === _folderPreviewSeq && _folderPath === path
      && state.view === 'folder' && !_folderIsIndependentSurface(),
  });
}

// 「選択対象をサブパネルに表示」（メインのフォルダパネルの表示設定。初期値はオン）。オフの時は、画像・動画等を
// 選んでもサブパネルのビューワーに出さない（選択・オプションパネルの対象は従来どおり変える: 2026-12-01）。
const FOLDER_SELECT_SHOWS_SUBPANEL_KEY = 'meldex-folder-select-shows-subpanel';
function folderSelectionShowsInSubpanel() {
  try { return localStorage.getItem(FOLDER_SELECT_SHOWS_SUBPANEL_KEY) !== '0'; } catch { return true; }
}
function setFolderSelectionShowsInSubpanel(enabled) {
  try { localStorage.setItem(FOLDER_SELECT_SHOWS_SUBPANEL_KEY, enabled ? '1' : '0'); } catch {}
  if (!enabled) _folderCancelSelectionSubpanel();
}

// メインのフォルダパネルで選んだファイルを、独立したサブパネルに表示する（フォルダツリーの
// 「選択対象をメインパネルに表示」と同じく、選ぶだけで表示先に出す: 2026-12-03）。
// 以前は旧プレビュータブ（#gb-preview-pane）だけを相手にしていて、今のサブパネルには何も出なかった。
// - 矢印キーで続けて選んだ時に毎回開き直さないよう、ボードの選択連動と同じく少し待ってから1回だけ開く。
// - フォルダは選択＝フォルダパネルの共有状態の切り替えになるため出さない（開くのはダブルクリック）。
// - ボードは画面に1つの状態を共有するため、選ぶだけでは開かない（ボードの選択連動と同じ判断）。
// - 待っている間に別の項目を選んだ・開いた・設定をオフにした時は出さない（番号で判定。共有の
//   選択状態は、サブパネル側のフォルダの面へつなぎ替わっていることがあるため見ない）。
const _FOLDER_SELECT_SUBPANEL_DELAY_MS = 250;
let _folderSelectSubpanelSeq = 0;
let _folderSelectSubpanelTimer = null;
let _folderSelectPendingPath = '';
let _folderPendingDetail = null;

function _folderCancelPendingSelection(items) {
  if (_folderPendingDetail && items.some(item => item?.path === _folderPendingDetail.path)) {
    clearTimeout(_folderPendingDetail.timer);
    _folderPendingDetail = null;
  }
  if (!_folderSelectPendingPath) return;
  const key = _folderMembershipKey(_folderSelectPendingPath);
  if (items.some(item => item?.path && _folderMembershipKey(item.path) === key)) {
    _folderCancelSelectionSubpanel();
  }
}
function _folderCancelSelectionSubpanel() {
  _folderSelectPendingPath = '';
  _folderSelectSubpanelSeq++;
  if (_folderSelectSubpanelTimer != null) {
    clearTimeout(_folderSelectSubpanelTimer);
    _folderSelectSubpanelTimer = null;
  }
}
function _folderIsBoardItem(item) {
  return String(item?.type || '').toLowerCase() === 'board'
    || /\.(?:mel-board|board\.md|board\.json|canvas\.json)$/i.test(String(item?.path || ''));
}
function _folderRequestSelectionSubpanel(item) {
  _folderCancelSelectionSubpanel();
  const seq = _folderSelectSubpanelSeq;
  if (!item?.path || item.type === 'folder' || item.external_reference || _folderIsBoardItem(item)) return;
  if (!folderSelectionShowsInSubpanel()) return;
  if (typeof GBSubPanel === 'undefined' || typeof GBSubPanel.open !== 'function') return;
  if (typeof openLinkedPathInRightPane !== 'function') return;
  // スマホは右サイドドロワーで全画面を覆うため、選ぶだけでは開かない
  if (window.MeldexCloudMobileSideDrawer?.isEnabled?.()) return;
  const target = { path: item.path, name: item.name || '', type: item.type || '' };
  const sourceEl = document.getElementById('folder-grid') || null;
  const selectionIsCurrent = () => seq === _folderSelectSubpanelSeq && folderSelectionShowsInSubpanel();
  _folderSelectPendingPath = target.path;
  _folderSelectSubpanelTimer = setTimeout(() => {
    _folderSelectSubpanelTimer = null;
    if (!selectionIsCurrent()) return;
    const current = typeof GBSubPanel.getCurrentTarget === 'function' ? GBSubPanel.getCurrentTarget() : null;
    if (current && current.path === target.path) return; // 同じ項目の再選択では読み直さない
    Promise.resolve(openLinkedPathInRightPane(target.path, target.name, {
      linkType: target.type,
      sourceEl,
      firstSubpanelTab: true,
      selectionIsCurrent,
    })).catch(() => {});
  }, _FOLDER_SELECT_SUBPANEL_DELAY_MS);
}

function showFolderPreview(item, options) {
  const previewSeq = ++_folderPreviewSeq;
  if (!item) return;
  // プレビュー/詳細タブ（#gb-preview-pane・#rp-detail）はメイン画面専用UI。独立した
  // 描画先（サブパネル等）が有効な間は、サブパネルにこれらのタブが無いため触らない
  // （ボードのリンクカード計画 Phase B-2 縮小スコープ）。
  if (typeof _folderIsIndependentSurface === 'function' && _folderIsIndependentSurface()) return;
  const selectedItems = typeof _folderSelectedItems !== 'undefined'
    ? (_folderSelectedItems || []).filter(selected => selected?.path)
    : [];
  const tagManagement = window.MeldexTagManagement;
  if (selectedItems.length && typeof tagManagement?.setAutoTagTargets === 'function') {
    tagManagement.setAutoTagTargets(selectedItems);
  } else {
    tagManagement?.setAutoTagTarget?.(item.path || '', item.type === 'folder');
  }
  // 利用者が選んだ時だけ（一覧の描き直しで選択を戻した時は出さない）。複数選択中は出さない。
  if (!options?.restoreOnly && selectedItems.length <= 1) _folderRequestSelectionSubpanel(item);

  // v5.0: プレビュータブにプレビュー表示（設定「選択対象をサブパネルに表示」がオフなら出さない）
  const previewPane = document.getElementById('gb-preview-pane');
  if (previewPane && previewPane.closest('.gb-pane-content') && folderSelectionShowsInSubpanel()) {
    // 白フラッシュ防止: 同種のコンテンツならsrc更新のみ
    // EPUB もPDFと同じ ?pdf= でビューワーへ渡す（ビューワーが拡張子でEPUBとして表示する）
    const isPdf = item.name && /\.(?:pdf|epub)$/i.test(item.name);
    const existingIframe = previewPane.querySelector('iframe');
    if ((item.type === 'image' || isPdf) && existingIframe && !item.external_reference) {
      const newSrc = isPdf
        ? '/viewer?pdf=' + encodeURIComponent(item.path) + '&embed=1'
        : _folderItemViewerUrl(item, true);
      const applyPreviewSwitch = ok => {
        if (previewSeq !== _folderPreviewSeq || !existingIframe.isConnected
          || previewPane.querySelector('iframe') !== existingIframe) return;
        existingIframe.dataset.gbViewerCurrentUrl = newSrc;
        if (!ok) existingIframe.src = newSrc;
      };
      if (typeof _gbTryFastViewerSwitch === 'function') {
        _gbTryFastViewerSwitch(existingIframe, newSrc).then(applyPreviewSwitch, () => applyPreviewSwitch(false));
      } else {
        applyPreviewSwitch(false);
      }
    } else {
      if (existingIframe && window._meldexEmbeddedViewerFrame === existingIframe) {
        window._meldexEmbeddedViewerFrame = null;
        window._meldexEmbeddedViewerFilePath = '';
        window._meldexEmbeddedViewerPaneId = '';
      }
      previewPane.innerHTML = '';
      previewPane.appendChild(_renderPreviewContent(item));
      window.MeldexMediaPlayback?.start(previewPane.querySelector('video'));
    }
  }

  // オプションパネル: ファイル選択時はエディタタブに統一表示（_showFileInfoInDetailPanel 経由）。
  // ビューワーiframe のメッセージ経由でも同じ関数が呼ばれるため、二重描画/フラッシュを防止する。
  // フォルダ選択時はビューワーiframe を経由しないので、従来の簡易表示を維持する。
  const detailPane = document.getElementById('rp-detail');
  if (detailPane && detailPane.closest('.gb-pane-content')) {
    if (item.type !== 'folder' && item.path && typeof _showFileInfoInDetailPanel === 'function') {
      if (item.type === 'page' && selectedItems.length === 1) {
        // 選択先はすぐに更新し、直後に改名・移動・削除するノートの旧パスへタグを取りに行かない。
        const path = item.path;
        _showFileInfoInDetailPanel(path, item, { autoTagTargets: selectedItems, contextOnly: true });
        if (_folderPendingDetail) clearTimeout(_folderPendingDetail.timer);
        const timer = setTimeout(() => {
          _folderPendingDetail = null;
          if (previewSeq !== _folderPreviewSeq || state.view !== 'folder' || item.path !== path
              || _folderSelectedItems.length !== 1 || _folderSelectedItems[0]?.path !== path) return;
          _showFileInfoInDetailPanel(path, item, { autoTagTargets: selectedItems, updateTargetContext: false });
        }, _FOLDER_SELECT_SUBPANEL_DELAY_MS);
        _folderPendingDetail = { path, timer };
      } else {
        _showFileInfoInDetailPanel(item.path, item, { autoTagTargets: selectedItems });
      }
    } else {
      // フォルダ選択はバックリンクの対象から除外する（計画書§2.3）。この簡易表示
      // 経路は _showFileInfoInDetailPanel を通らないため、ここで明示的に選択対象を
      // クリアしないと前に選択していたファイルの古いバックリンクが残ってしまう。
      window.GBOptionTargetContext?.clear('folder-panel-select-folder');
      detailPane.innerHTML = '';
      const header = document.createElement('div');
      header.style.cssText = 'padding:8px 12px;border-bottom:1px solid var(--border);font-size:14px;font-weight:bold;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      header.textContent = item.name;
      detailPane.appendChild(header);
      const body = document.createElement('div');
      body.style.cssText = 'padding:12px;overflow-y:auto;flex:1;';
      body.appendChild(_renderDetailContent(item));
      detailPane.appendChild(body);
    }
  }
}

// パネル配置設定ドロップダウン
function showFolderPanelSettings() {
  document.querySelectorAll('.fv-panel-dropdown').forEach(el => el.remove());
  if (typeof showFolderDisplaySettings === 'function') showFolderDisplaySettings();
}

function _bindFolderPanelSettingsButton() {
  const btn = document.querySelector('[data-action="showFolderPanelSettings()"]');
  if (!btn || btn._folderPanelSettingsBound) return;
  btn._folderPanelSettingsBound = true;
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    showFolderPanelSettings();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _bindFolderPanelSettingsButton);
} else {
  _bindFolderPanelSettingsButton();
}

// リサイズハンドルの初期化
(function() {
  ['top','bottom','left','right'].forEach(pos => {
    const handle = document.getElementById('fv-resize-' + pos);
    if (!handle) return;
    const isV = pos === 'left' || pos === 'right';
    let startPos, startSize, panel;
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      panel = _panelEl(pos);
      if (!panel) return;
      startPos = isV ? e.clientX : e.clientY;
      startSize = isV ? panel.offsetWidth : panel.offsetHeight;
      handle.style.background = 'var(--accent)';
      // iframe がドラッグイベントを吸収するのを防止
      document.querySelectorAll('iframe').forEach(f => f.style.pointerEvents = 'none');
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });
    // ドラッグ中は見た目だけを変える。保存は指を離した時の1回（動かすたびに設定を書かない）。
    function onMove(e) {
      const delta = (isV ? e.clientX : e.clientY) - startPos;
      const sign = (pos === 'right' || pos === 'bottom') ? -1 : 1;
      const newSize = Math.max(100, Math.min(800, startSize + delta * sign));
      if (isV) panel.style.width = newSize + 'px';
      else panel.style.height = newSize + 'px';
    }
    // 幅・高さを端末内の設定へ保存し、元に戻す／やり直しへ載せる。保存できない時は理由を出す（見た目はそのまま）。
    function savePanelSize() {
      const size = isV ? panel.offsetWidth : panel.offsetHeight;
      if (size === startSize) return;
      const fields = [];
      if (panel._panelType === 'preview' || panel._panelType === 'both') fields.push('previewSize');
      if (panel._panelType === 'detail') fields.push('detailSize');
      if (!fields.length) return;
      const key = 'fv-panel-cfg:' + (_pathToFileId(_folderPath) || _folderPath || '');
      const folder = _folderPath;
      let before, after;
      try {
        before = localStorage.getItem(key);
        const cfg = _getFvPanelCfg();
        for (const name of fields) cfg[name] = size;
        after = JSON.stringify(cfg);
        localStorage.setItem(key, after);
        if (typeof historyPush !== 'function' ||
            (typeof isLocalStorageSettingsHistorySuppressed === 'function' && isLocalStorageSettingsHistorySuppressed())) return;
        const restorePanelSize = (expected, target) => {
          if (localStorage.getItem(key) !== expected) {
            throw new Error('他の操作でパネルの大きさが変わりました。現在の表示を確認してください。');
          }
          if (target === null) localStorage.removeItem(key);
          else localStorage.setItem(key, target);
          if (_folderPath === folder && typeof applyFvPanelLayout === 'function') applyFvPanelLayout();
          return true;
        };
        historyPush('プレビュー・詳細パネルの大きさ', () => restorePanelSize(after, before), () => restorePanelSize(before, after), '', '');
      } catch {
        showStatus('パネルの大きさを保存できませんでした。端末の空き容量と保存の許可を確認し、もう一度操作してください。', true);
      }
    }
    function onUp() {
      handle.style.background = '';
      document.querySelectorAll('iframe').forEach(f => f.style.pointerEvents = '');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      savePanelSize();
    }
  });
})();

function _refreshFolderLinkUi(filePath, folderPath, tagsContainer) {
  if (tagsContainer) loadFileFolderTags(filePath, tagsContainer);
  if (typeof loadOutliner === 'function') loadOutliner();
  if (folderPath && _folderPath === folderPath && typeof openFolder === 'function') {
    openFolder(folderPath.split('/').pop() || folderPath, folderPath, {
      ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
      skipNavPush: true,
      skipSaveLastView: true,
      skipHighlight: true,
      fromExplorer: true,
    });
  }
}

function _pushFolderLinkHistory(label, filePath, fileId, folderPath, folderId, tagsContainer, detail, historyScope) {
  if (typeof historyPush !== 'function' || !fileId || (!folderPath && !folderId)) return false;
  const removePayload = { file_id: fileId };
  if (folderId) removePayload.folder_id = folderId;
  else removePayload.folder_path = folderPath;
  const addPayload = { file_path: filePath };
  if (folderId) addPayload.folder_id = folderId;
  else addPayload.folder_path = folderPath;
  historyPush(
    label,
    async () => {
      if (label.includes('登録')) await apiPost('/folder-links/remove', removePayload);
      else await apiPost('/folder-links/add', addPayload);
      _refreshFolderLinkUi(filePath, folderPath, tagsContainer);
    },
    async () => {
      if (label.includes('登録')) await apiPost('/folder-links/add', addPayload);
      else await apiPost('/folder-links/remove', removePayload);
      _refreshFolderLinkUi(filePath, folderPath, tagsContainer);
    },
    // 操作した画面の取り消し範囲へ積む（共通の範囲に積むと、シート等の画面では Ctrl+Z が
    // その画面の別の操作を戻し、登録が取り消せなかった）。localStorage の設定履歴と同じ扱い。
    // ただしフォルダツリー・フォルダパネルの右クリックから登録した時は、ファイルの作成・移動・削除と同じ
    // 共通の履歴へ積む（開いているノートの範囲に積むと、ツリーやパネルからの Ctrl+Z が届かなかった:
    // 2026-11-22 M-014 フォルダツリー網羅テスト）。呼び出し側が historyScope で指定する。
    typeof historyScope === 'string' ? historyScope
      : ((typeof _historyActiveScope !== 'undefined' ? _historyActiveScope : '') || ''),
    detail || ''
  );
  return true;
}

async function addFolderLinkWithHistory(filePath, folderPath, options = {}) {
  const folderId = options.folderId || '';
  const tagsContainer = options.tagsContainer || null;
  const payload = { file_path: filePath };
  if (folderId) payload.folder_id = folderId;
  else payload.folder_path = folderPath;
  const res = await apiPost('/folder-links/add', payload);
  const fileId = res?.file_id || options.fileId || '';
  const resolvedFolderPath = res?.folder_path || folderPath || '';
  const resolvedFolderId = res?.folder_id || folderId || '';
  if (typeof _folderInvalidateMembershipsForPath === 'function') _folderInvalidateMembershipsForPath(filePath);
  if (res?.created !== false) {
    _pushFolderLinkHistory(
      '所属フォルダリンク: 登録',
      filePath,
      fileId,
      resolvedFolderPath,
      resolvedFolderId,
      tagsContainer,
      (filePath || '') + ' → ' + (resolvedFolderPath || resolvedFolderId),
      options.historyScope
    );
  }
  _refreshFolderLinkUi(filePath, resolvedFolderPath, tagsContainer);
  return res;
}

async function removeFolderLinkWithHistory(filePath, fileId, folderPath, options = {}) {
  const folderId = options.folderId || '';
  const tagsContainer = options.tagsContainer || null;
  const payload = { file_id: fileId };
  if (folderId) payload.folder_id = folderId;
  else payload.folder_path = folderPath;
  const res = await apiPost('/folder-links/remove', payload);
  if (typeof _folderInvalidateMembershipsForPath === 'function') _folderInvalidateMembershipsForPath(filePath);
  if (res?.removed !== false) {
    _pushFolderLinkHistory(
      '所属フォルダリンク: 解除',
      filePath,
      fileId,
      folderPath || '',
      folderId,
      tagsContainer,
      (filePath || '') + ' ← ' + (folderPath || folderId)
    );
  }
  _refreshFolderLinkUi(filePath, folderPath || '', tagsContainer);
  return res;
}

async function loadFileFolderTags(filePath, container) {
  // まとめてのリンク登録の後に、表示中の1件だけを読み直すための印（gb-folder-link-batch.js）
  if (container?.dataset) container.dataset.fileFoldersPath = filePath;
  try {
    const folders = await apiFetch('/file-folders?path=' + encodeURIComponent(filePath));
    if (typeof _folderStoreMembershipsForPath === 'function') _folderStoreMembershipsForPath(filePath, folders);
    container.innerHTML = '';
    folders.forEach(f => {
      const tag = document.createElement('span');
      tag.style.cssText = 'display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:10px;font-size:11px;background:var(--ui-bg-control,var(--bg3));color:var(--fg);cursor:pointer;';
      const name = f.folder.split('/').pop() || f.folder;
      tag.textContent = (f.type === 'link' ? '\u2197 ' : '') + name;
      tag.title = f.folder + '（クリックで開く）';
      tag.dataset.gbTooltip = f.folder + '（クリックで開く）';
      tag.addEventListener('click', () => openFolder(name, f.folder, { fromExplorer: true }));
      // リンクフォルダは解除ボタン付き
      if (f.type === 'link' && f.file_id) {
        const removeBtn = document.createElement('span');
        removeBtn.textContent = '\u00d7';
        removeBtn.style.cssText = 'cursor:pointer;color:var(--fg2);margin-left:2px;';
        removeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          return _folderRemoveLinkFromTag(filePath, f, container);
        });
        tag.appendChild(removeBtn);
      }
      container.appendChild(tag);
    });

    container.appendChild(_folderLinkAddButton(filePath, container));
  } catch (error) {
    // 読込失敗で＋ボタンごと消さない。原因を表示し、再試行と追加の操作を残す。
    console.error('[folder links] 所属フォルダを読み込めませんでした', error);
    container.innerHTML = '';
    const retry = document.createElement('span');
    retry.className = 'folder-link-load-failed';
    retry.style.cssText = 'display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:10px;font-size:11px;background:var(--ui-bg-control,var(--bg3));color:var(--red,var(--fg2));cursor:pointer;';
    retry.textContent = '読み込めませんでした（再試行）';
    retry.title = '所属フォルダをもう一度読み込みます';
    retry.dataset.gbTooltip = '所属フォルダをもう一度読み込みます';
    retry.addEventListener('click', (e) => {
      e.stopPropagation();
      return loadFileFolderTags(filePath, container);
    });
    container.appendChild(retry);
    container.appendChild(_folderLinkAddButton(filePath, container));
    _folderReportFailure('所属フォルダを読み込めませんでした', error);
  }
}

function _folderLinkAddButton(filePath, container) {
  const addBtn = document.createElement('span');
  addBtn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:10px;font-size:14px;background:var(--ui-bg-control,var(--bg3));color:var(--fg2);cursor:pointer;';
  addBtn.textContent = '+';
  addBtn.title = 'フォルダにリンク登録';
  addBtn.dataset.gbTooltip = 'このファイルを別フォルダにもリンク登録します';
  addBtn.addEventListener('click', () => showAddFolderLinkModal(filePath, container));
  return addBtn;
}

// 所属フォルダの解除。失敗を原因つきで表示し、成功表示は解除の完了後だけ。
async function _folderRemoveLinkFromTag(filePath, link, container) {
  try {
    const res = await removeFolderLinkWithHistory(filePath, link.file_id, link.folder, { tagsContainer: container });
    if (res?.removed === false) {
      showStatus('リンクを解除できませんでした：既に解除されているか、見つかりません', true);
      return false;
    }
    showStatus('リンク解除しました');
    return true;
  } catch (error) {
    console.error('[folder links] リンクを解除できませんでした', error);
    _folderReportFailure('リンクを解除できませんでした', error);
    return false;
  }
}

function showAddFolderLinkModal(filePath, tagsContainer, options = {}) {
  if (typeof window.GBUI?.createModal !== 'function') {
    throw new Error('フォルダリンク登録を初期化できませんでした。');
  }
  const existing = document.querySelector('.folder-link-register-overlay');
  if (existing?._folderLinkModalApi?.isOpen?.()) {
    existing._folderLinkModalApi.modal.focus?.({ preventScroll: true });
    return existing._folderLinkModalApi;
  }
  const content = document.createElement('div');
  content.innerHTML = `
    <div style="margin-bottom:8px;color:var(--fg2);font-size:12px;">${esc(filePath.split('/').pop())}</div>
    <div class="field"><label>フォルダパス（直接入力またはツリーから選択）</label><input id="modal-link-folder" type="text" placeholder="例: 作品/『サンプル作品』/第1話登場"></div>
    <div id="modal-link-tree" class="gb-folder-picker-embed folder-link-register-tree"></div>
    <div class="gb-dialog-inline-status" data-folder-link-status role="status" aria-live="polite" hidden></div>`;
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'gb-btn gb-btn-sm';
  cancelButton.dataset.role = 'cancel';
  cancelButton.dataset.e2eId = 'folder-link-register-cancel';
  cancelButton.textContent = 'キャンセル';
  const submitButton = document.createElement('button');
  submitButton.type = 'button';
  submitButton.className = 'gb-btn gb-btn-sm gb-btn-primary primary';
  submitButton.dataset.role = 'submit';
  submitButton.dataset.e2eId = 'folder-link-register-submit';
  submitButton.textContent = '登録';
  let busy = false;
  const modalApi = window.GBUI.createModal({
    id: 'folder-link-register',
    title: 'フォルダにリンク登録',
    body: [...content.childNodes],
    footer: [cancelButton, submitButton],
    variant: 'standard',
    extraClass: 'folder-link-register-modal',
    geometryKey: 'folder-link-register',
    minWidth: '0',
    initialFocus: '#modal-link-folder',
    returnFocus: document.activeElement,
    closeLabel: 'フォルダリンク登録を閉じる',
    closeOnEsc: true,
    closeOnOverlay: true,
    onBeforeClose: reason => !busy || ['saved', 'test-cleanup'].includes(reason),
  });
  const o = modalApi.overlay;
  o.classList.add('modal-overlay', 'folder-link-register-overlay');
  o.dataset.e2eId = 'folder-link-register-overlay';
  o._folderLinkModalApi = modalApi;
  o._folderLinkFilePath = filePath;
  o._folderLinkTagsContainer = tagsContainer;
  o._folderLinkHistoryScope = typeof options.historyScope === 'string' ? options.historyScope : undefined;
  o._setFolderLinkBusy = value => {
    busy = !!value;
    o.setAttribute('aria-busy', busy ? 'true' : 'false');
    cancelButton.disabled = busy;
    submitButton.disabled = busy;
    const closeButton = modalApi.header.querySelector('.gb-modal-close');
    if (closeButton) closeButton.disabled = busy;
    modalApi.body.querySelector('#modal-link-folder').disabled = busy;
  };
  cancelButton.addEventListener('click', () => modalApi.close('cancel'));
  submitButton.addEventListener('click', () => submitAddFolderLink(filePath, o));
  modalApi.open();
  // フォルダツリーは共通のフォルダ選択部品を埋め込む（UI共通ルール 4.1）
  _mountFolderLinkTree(modalApi.body.querySelector('#modal-link-tree'), o, filePath);
  return modalApi;
}

function _mountFolderLinkTree(container, overlay, filePath) {
  if (!container) return null;
  if (typeof window.GBFolderPicker?.createBrowser !== 'function') {
    container.textContent = 'フォルダツリーを表示できませんでした。パスを直接入力してください。';
    return null;
  }
  const browser = window.GBFolderPicker.createBrowser({
    currentLabel: '選択中:',
    onSelect: selection => {
      const input = overlay.querySelector('#modal-link-folder');
      if (input && selection?.path) input.value = selection.path;
    },
    onActivate: selection => {
      if (!selection?.path) return;
      const input = overlay.querySelector('#modal-link-folder');
      if (input) input.value = selection.path;
      submitAddFolderLink(filePath, overlay);
    },
  });
  browser.tree.setAttribute('aria-label', 'リンク先のフォルダツリー');
  container.replaceChildren(browser.element);
  browser.start();
  return browser;
}

async function submitAddFolderLink(filePath, overlay) {
  const activeOverlay = overlay || document.querySelector('.folder-link-register-overlay');
  const input = activeOverlay?.querySelector('#modal-link-folder');
  const folder = input?.value.trim() || '';
  if (!folder) { showStatus('フォルダパスを入力してください', true); return; }
  if (activeOverlay?.getAttribute('aria-busy') === 'true') return;
  const status = activeOverlay?.querySelector('[data-folder-link-status]');
  if (status) {
    status.hidden = true;
    status.textContent = '';
  }
  activeOverlay?._setFolderLinkBusy?.(true);
  try {
    const res = await addFolderLinkWithHistory(filePath, folder, {
      tagsContainer: activeOverlay?._folderLinkTagsContainer,
      historyScope: activeOverlay?._folderLinkHistoryScope,
    });
    // 既に登録済みの時は「登録しました」と出さない（作られていないのに成功と表示していた）
    showStatus(res?.created === false ? 'このフォルダにはすでにリンクがあります' : 'リンク登録しました');
    activeOverlay?._folderLinkModalApi?.close?.('saved');
  } catch (e) {
    showStatus('リンク登録に失敗', true);
    if (status) {
      status.hidden = false;
      status.textContent = 'リンク登録に失敗しました。内容を確認して再試行してください。';
    }
  } finally {
    if (activeOverlay?.isConnected) activeOverlay._setFolderLinkBusy?.(false);
  }
}

function _getViewerParam(params, key) {
  const value = params.get(key) || '';
  return value ? String(value) : '';
}

function _inferViewerFileTypeFromPath(path) {
  const ext = String(path || '').split('?')[0].split('#')[0].split('.').pop().toLowerCase();
  if (!ext || ext === String(path || '').toLowerCase()) return '';
  if (['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'apng', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico', 'tif', 'tiff', 'heic', 'heif', 'psd', 'psb'].includes(ext)) return 'image';
  if (['mp4', 'm4v', 'ogv', 'mov', 'avi', 'webm', 'mkv', 'wmv', 'mpg', 'mpeg'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a'].includes(ext)) return 'audio';
  if (ext === 'pdf' || ext === 'epub') return 'pdf';
  if (ext === 'csv') return 'csv';
  if (ext === 'html' || ext === 'htm') return 'html';
  return '';
}

function _firstViewerFilesPath(filesValue) {
  if (!filesValue) return '';
  try {
    const files = JSON.parse(filesValue);
    if (Array.isArray(files)) return files[0] || '';
  } catch {}
  return String(filesValue).split(',').filter(Boolean)[0] || '';
}

function _inferViewerFileType(url) {
  const query = String(url || '').includes('?') ? String(url || '').substring(String(url || '').indexOf('?') + 1) : '';
  if (!query) return '';
  const params = new URLSearchParams(query);
  if (_getViewerParam(params, 'folder')) return 'folder';
  if (_getViewerParam(params, 'pdf')) return 'pdf';
  const filePath = _getViewerParam(params, 'file')
    || _firstViewerFilesPath(_getViewerParam(params, 'files'))
    || _getViewerParam(params, 'path')
    || String(url || '').split('?')[0];
  return _inferViewerFileTypeFromPath(filePath);
}

function _viewerPrimaryPathFromUrl(url) {
  const query = String(url || '').includes('?') ? String(url || '').substring(String(url || '').indexOf('?') + 1) : '';
  if (!query) return '';
  const params = new URLSearchParams(query);
  return _getViewerParam(params, 'file')
    || _getViewerParam(params, 'pdf')
    || _getViewerParam(params, 'folder')
    || _firstViewerFilesPath(_getViewerParam(params, 'files'))
    || '';
}

function _syncViewerInitialPathToOutliner(url, openOpts) {
  if (openOpts?.skipHighlight || typeof highlightOutlinerNode !== 'function') return;
  const filePath = _viewerPrimaryPathFromUrl(url);
  if (filePath) highlightOutlinerNode(filePath);
}

// === ビューワーiframeの高速切替（フルナビゲーションなしでの表示差し替え） ===
// viewer.html は初期化完了時に {type:'viewer-ready'} を親へ post し、親から
// {type:'viewer-open-request', requestId, url} を受けたらページ遷移なしで表示対象を
// 差し替え、{type:'viewer-open-ack', requestId} を返す（対応不能なら 'viewer-open-nack'）。
// これはビューワー担当と並行実装中の契約。この応答が来た場合のみ iframe.src の
// 再代入（=viewer.htmlのフルナビゲーション、スクリプト再実行を伴う重い処理）を回避する。
const _gbViewerFastPathState = new WeakMap(); // iframe要素 -> {ready, readySrc, seq, bound}
const _gbViewerFastPathByWindow = new WeakMap(); // WindowProxy -> {iframe, state}
let _gbViewerReadyListenerBound = false;

function _gbViewerFastPathStateFor(iframe) {
  let st = _gbViewerFastPathState.get(iframe);
  if (!st) {
    st = { ready: false, readySrc: '', seq: 0, bound: false };
    _gbViewerFastPathState.set(iframe, st);
  }
  return st;
}

function _gbIsViewerRouteUrl(url) {
  // 論理URL（/viewer?...）と解決済URL（/viewer.html?...、絶対URL含む）の両方を受け付ける。
  // 解決形を弾くと高速パスが一度も成立しない（rewriteInternalUrl後のURLが渡るため）。
  try {
    const u = new URL(String(url || '').trim(), window.location.origin);
    if (u.origin !== window.location.origin) return false;
    return u.pathname === '/viewer' || u.pathname === '/viewer.html' || u.pathname.endsWith('/viewer.html');
  } catch {
    return false;
  }
}

// このiframeにビューワーが生きているか。同一オリジンなら直接確認し、sandbox等で
// contentWindowへアクセスできない場合は viewer-ready の受信状態を使う。
// readySrcも照合することで、外部HTMLへ遷移した後に古いreadyを再利用しない。
function _gbViewerFrameLive(iframe) {
  if (!iframe) return false;
  try {
    if (iframe.contentWindow?.MeldexViewerScene) return true;
  } catch {}
  const st = _gbViewerFastPathState.get(iframe);
  const currentSrc = iframe.getAttribute('src') || '';
  return !!(st?.ready && st.readySrc === currentSrc && _gbIsViewerRouteUrl(currentSrc));
}

// requestId採番とready通知を保持する（生成直後・高速切替直前のどちらから呼んでもよい）。
// loadではreadyを落とさない。viewer-readyがloadより先に届く環境があるため、srcの照合で
// 新旧ナビゲーションを区別する。
function _gbBindViewerFastPathListeners(iframe) {
  if (!iframe) return null;
  const st = _gbViewerFastPathStateFor(iframe);
  if (!st.bound) st.bound = true;
  const bindFrameWindow = () => {
    if (iframe.contentWindow) _gbViewerFastPathByWindow.set(iframe.contentWindow, { iframe, state: st });
  };
  bindFrameWindow();
  if (!iframe.contentWindow) queueMicrotask(bindFrameWindow);
  if (!_gbViewerReadyListenerBound) {
    _gbViewerReadyListenerBound = true;
    window.addEventListener('message', ev => {
      if (ev.data?.type !== 'viewer-ready') return;
      const binding = _gbViewerFastPathByWindow.get(ev.source);
      if (!binding || binding.iframe.contentWindow !== ev.source) return;
      const currentSrc = binding.iframe.getAttribute('src') || '';
      if (!_gbIsViewerRouteUrl(currentSrc)) return;
      binding.state.ready = true;
      binding.state.readySrc = currentSrc;
    });
  }
  return st;
}

function _gbViewerMessageTargetOrigin(iframe) {
  try {
    if (iframe?.contentWindow?.location?.origin === window.location.origin) return window.location.origin;
  } catch {}
  // sandboxでopaque originになった内部ビューワーにも届ける。受信側はparent windowだけを
  // 許可し、親側もiframe.contentWindowとrequestIdを照合する。
  return '*';
}

// resolvedUrl へ、可能ならページ遷移なしで切り替える。250ms以内にackが来なければ
// false を返す（呼び出し側は従来どおり iframe.src の代入へフォールバックすること）。
function _gbTryFastViewerSwitch(iframe, resolvedUrl) {
  if (!iframe || !_gbIsViewerRouteUrl(resolvedUrl)) return Promise.resolve(false);
  const st = _gbBindViewerFastPathListeners(iframe);
  if (!st || !_gbViewerFrameLive(iframe)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const requestId = 'vreq-' + (++st.seq) + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    let settled = false;
    const timer = setTimeout(() => finish(false), 250);
    function finish(ok) {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      resolve(ok);
    }
    function onMessage(ev) {
      if (ev.source !== iframe.contentWindow) return;
      const data = ev.data;
      if (!data || data.requestId !== requestId) return;
      if (data.type === 'viewer-open-ack') finish(true);
      else if (data.type === 'viewer-open-nack') finish(false);
    }
    window.addEventListener('message', onMessage);
    try {
      iframe.contentWindow.postMessage(
        { type: 'viewer-open-request', requestId, url: resolvedUrl },
        _gbViewerMessageTargetOrigin(iframe)
      );
    } catch {
      finish(false);
    }
  });
}

function _gbNavigateViewerIframeSlow(iframe, url, resolvedUrl, openOpts) {
  const frameState = _gbBindViewerFastPathListeners(iframe);
  if (frameState) {
    frameState.ready = false;
    frameState.readySrc = '';
  }
  if (typeof trackIframeLoading === 'function') {
    const inferredType = _inferViewerFileType(url);
    const loadingLabel = inferredType === 'pdf' ? 'PDFを読み込み中...' : 'ビューアを読み込み中...';
    if (!(inferredType === 'image' && !openOpts.forceViewerLoading)) {
      trackIframeLoading(iframe, loadingLabel, openOpts);
    }
  }
  // datasetには論理URL（openViewerへ渡された形）を保存する。タブ復帰時の実内容検証
  // （gb-pane-bridge.part02.part01.js の _gbVerifyAndFixMediaContainer）が期待値として
  // 論理URLを組み立てるため、解決済URLを入れると常に不一致→毎回開き直しになる。
  iframe.dataset.gbViewerCurrentUrl = url;
  iframe.src = resolvedUrl;
}

// メインビューワーiframe（#html-iframe）を対象URLへ開く。高速パスが使えれば
// フルナビゲーションなしで切替え、250ms以内に応答がない／非対応の場合のみ
// 従来どおり src 代入（+ローディング表示）にフォールバックする。
// 高速パス成功時はローディング表示を出さない。
function _gbOpenViewerIframe(iframe, url, resolvedUrl, openOpts) {
  if (!iframe) return;
  // タブ復帰の表示検証（gb-pane-bridge の _gbScheduleMediaContainerResync）が、
  // 検証待ちの間に新しく開いた内容を古いタブの内容へ戻さないための世代。
  window.GBViewerOpenGeneration = (Number(window.GBViewerOpenGeneration) || 0) + 1;
  const frameState = _gbBindViewerFastPathListeners(iframe);
  const openSeq = frameState.openSeq = (frameState.openSeq || 0) + 1;
  const finishSwitch = ok => {
    if (frameState.openSeq !== openSeq || !iframe.isConnected) return;
    if (ok) iframe.dataset.gbViewerCurrentUrl = url;
    else _gbNavigateViewerIframeSlow(iframe, url, resolvedUrl, openOpts);
  };
  if (_gbViewerFrameLive(iframe) && _gbIsViewerRouteUrl(resolvedUrl)) {
    _gbTryFastViewerSwitch(iframe, resolvedUrl).then(finishSwitch, () => finishSwitch(false));
    return;
  }
  _gbNavigateViewerIframeSlow(iframe, url, resolvedUrl, openOpts);
}

function _gbInitMainViewerIframeFastPath() {
  const iframe = document.getElementById('html-iframe');
  if (iframe) _gbBindViewerFastPathListeners(iframe);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _gbInitMainViewerIframeFastPath);
} else {
  _gbInitMainViewerIframeFastPath();
}

// Keep the empty viewer shell ready while a Sheet is idle. The first image
// open can then use the existing postMessage fast path instead of navigating
// and initializing viewer.html after the click.
let _gbViewerPrewarmHandle = null;
function _gbPrewarmMainViewerIframe() {
  _gbViewerPrewarmHandle = null;
  const iframe = document.getElementById('html-iframe');
  if (!iframe || !iframe.isConnected || iframe.getAttribute('src') || iframe.dataset.gbViewerCurrentUrl) return false;
  const htmlView = iframe.closest('#html-view');
  const paneId = typeof GBLayout !== 'undefined' ? GBLayout.activePane : '';
  const paneContent = paneId ? GBLayout?.paneMap?.[paneId]?.contentEl : null;
  const activeTab = paneId && typeof GBTabs !== 'undefined' ? GBTabs.getActiveTab?.(paneId) : null;
  const sheetTypes = new Set(['database', 'pivot', 'tree', 'gallery', 'blog', 'kanban', 'timeline', 'gantt', 'chart', 'graph', 'form']);
  // Put the hidden shell beside the active Sheet once. Keeping the same parent
  // is what prevents Chromium from reloading the iframe when the image opens.
  if (htmlView && paneContent && sheetTypes.has(activeTab?.type) && htmlView.parentNode !== paneContent) {
    if (htmlView.getClientRects().length) return false;
    htmlView.style.display = 'none';
    paneContent.appendChild(htmlView);
  }
  const logicalUrl = '/viewer';
  const resolvedUrl = window.MeldexResourceUrl?.rewriteInternalUrl?.(logicalUrl) || logicalUrl;
  const preparedIframe = typeof _gbPrepareUntrustedIframe === 'function'
    ? _gbPrepareUntrustedIframe(iframe, resolvedUrl)
    : iframe;
  const target = preparedIframe || iframe;
  const frameState = _gbBindViewerFastPathListeners(target);
  if (frameState) {
    frameState.ready = false;
    frameState.readySrc = '';
  }
  target.dataset.gbViewerCurrentUrl = logicalUrl;
  target.dataset.gbViewerPrewarmed = '1';
  target.src = resolvedUrl;
  return true;
}

function _gbScheduleMainViewerPrewarm() {
  if (_gbViewerPrewarmHandle != null) return;
  const run = () => _gbPrewarmMainViewerIframe();
  if (typeof requestIdleCallback === 'function') {
    _gbViewerPrewarmHandle = requestIdleCallback(run, { timeout: 1500 });
  } else {
    _gbViewerPrewarmHandle = setTimeout(run, 180);
  }
}

window.MeldexViewerPrewarm = {
  prepare: _gbPrewarmMainViewerIframe,
  schedule: _gbScheduleMainViewerPrewarm,
};

function openViewer(url, opts) {
  const openOpts = opts || {};
  if (!openOpts.skipShowView) showView('html');
  _syncViewerInitialPathToOutliner(url, openOpts);
  const iframe = document.getElementById('html-iframe');
  const resolvedUrl = window.MeldexResourceUrl?.rewriteInternalUrl?.(url) || url;
  if (iframe) {
    const preparedIframe = typeof _gbPrepareUntrustedIframe === 'function'
      ? _gbPrepareUntrustedIframe(iframe, resolvedUrl)
      : iframe;
    _gbOpenViewerIframe(preparedIframe || iframe, url, resolvedUrl, openOpts);
  }
  // ビューワー表示時に詳細パネルにファイル情報を表示
  if (!openOpts.skipGlobalUi) {
    const filePath = _viewerPrimaryPathFromUrl(url);
    if (filePath && typeof _showFileInfoInDetailPanel === 'function') {
      _showFileInfoInDetailPanel(filePath);
    }
  }
  // ステータスバー右側にビューワーのショートカット一覧を表示する。showView('media')→
  // showView('html') の順で走るとhtml分岐が空文字で上書きするため、ビューワーを開いた
  // 時点で直接反映して表示を確定させる（メインiframeでの表示時のみ）。
  if (!openOpts.skipGlobalUi && typeof updateMediaViewerShortcutStatusbar === 'function') {
    updateMediaViewerShortcutStatusbar();
  }
}

// フォルダビュー表示設定
// 表示項目（ファイル名・更新日時・サムネイルの表示など）は開いているフォルダごと（gb-folder-display-settings.js）。
// フィルタ・検索の条件は従来どおり端末内の全体の値。
function getFolderDisplayConfig() {
  const defaults = { showThumb: true, allowThumbResize: true, showName: true, showDate: true, showType: true,
    showSize: false, showDimensions: false, showRating: false, showTags: false };
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem('folder-display-config') || '{}') || {}; } catch { stored = {}; }
  const perFolder = window.MeldexFolderDisplaySettings;
  if (!perFolder?.currentPath?.()) return { ...defaults, ...stored };
  return { ...defaults, ...stored, ...perFolder.displayConfig() };
}
function saveFolderDisplayConfig(cfg) {
  const perFolder = window.MeldexFolderDisplaySettings;
  if (!perFolder?.currentPath?.()) {
    localStorage.setItem('folder-display-config', JSON.stringify(cfg));
    return;
  }
  // 表示項目はフォルダへ、それ以外（フィルタ等）は全体へ。全体の表示項目は保存の無いフォルダの初期値として残す。
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem('folder-display-config') || '{}') || {}; } catch { stored = {}; }
  const display = {};
  const shared = { ...stored };
  Object.keys(cfg || {}).forEach(name => {
    if (perFolder.DISPLAY_KEYS.includes(name)) display[name] = cfg[name];
    else shared[name] = cfg[name];
  });
  localStorage.setItem('folder-display-config', JSON.stringify(shared));
  perFolder.update({ display });
}

function _fdSection(menu, title, actionNode, titleDataset) {
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 12px 4px;font-size:11px;font-weight:bold;color:var(--accent);cursor:default;';
  const label = document.createElement('span');
  label.textContent = title;
  if (titleDataset) Object.assign(label.dataset, titleDataset);
  head.appendChild(label);
  if (actionNode) {
    const spacer = document.createElement('span');
    spacer.style.flex = '1';
    head.appendChild(spacer);
    head.appendChild(actionNode);
  }
  menu.appendChild(head);
}

function _fdSep(menu) {
  const sep = document.createElement('div');
  sep.className = 'gb-context-menu-sep';
  menu.appendChild(sep);
}

function _fdCheckboxRow(label, checked, onChange, options = {}) {
  const row = document.createElement('div');
  row.className = 'gb-context-menu-item';
  row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 14px;cursor:pointer;font-size:13px;';
  if (options.dataset) {
    Object.keys(options.dataset).forEach(key => { row.dataset[key] = options.dataset[key]; });
  }
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !!checked;
  input.style.flexShrink = '0';
  const text = document.createElement('span');
  text.textContent = label;
  text.style.overflow = 'hidden';
  text.style.textOverflow = 'ellipsis';
  text.style.whiteSpace = 'nowrap';
  row.appendChild(input);
  row.appendChild(text);
  input.addEventListener('change', () => {
    if (onChange(input.checked) === false) input.checked = !input.checked;
  });
  row.addEventListener('click', (event) => {
    event.stopPropagation();
    if (event.target === input) return;
    input.checked = !input.checked;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return row;
}

// フォルダツリー・フォルダパネル共通の一覧の表示設定（2026-12-07 利用者要望）。値は端末内の全体の値で、
// どちらのポップアップで変えても両方に効く（gb-folder-display-settings.js の MeldexFolderListingPrefs）。
async function _folderApplyHiddenFilesSetting(shown) {
  const prefs = window.MeldexFolderListingPrefs;
  if (!prefs) return;
  prefs.setHiddenFilesShown(shown);
  // 一覧に出す項目が変わるので、フォルダツリーと表示中のフォルダを読み直す（展開・選択は各読み直しが保つ）。
  const jobs = [];
  if (typeof refreshOutliner === 'function') jobs.push(refreshOutliner({ force: true, reason: 'tree-hidden-files' }));
  if (typeof _folderPath !== 'undefined' && _folderPath && typeof _folderRefreshCurrentFolder === 'function') {
    jobs.push(_folderRefreshCurrentFolder());
  }
  if (typeof _folderNotifyFoldersChanged === 'function') _folderNotifyFoldersChanged();
  const results = await Promise.allSettled(jobs);
  const failed = results.some(result => result.status === 'rejected'
    || (Array.isArray(result.value) && result.value.some(item => item?.status === 'rejected')));
  if (failed && typeof showStatus === 'function') {
    showStatus('隠しファイルの表示を切り替えましたが、一覧の一部を更新できませんでした。再読み込みしてください', true);
  }
}

function _fdAppendListingPrefRows(menu, runOnSurface, ids) {
  const prefs = window.MeldexFolderListingPrefs;
  if (!prefs) return;
  // 同期状態の印はデスクトップ版の Dropbox 同期フォルダだけに出るので、Cloud版では項目を出さない。
  if (prefs.syncMarksAvailable()) {
    menu.appendChild(_fdCheckboxRow('Dropboxの同期状態マーク', prefs.syncMarksVisible(), (enabled) => {
      prefs.setSyncMarksVisible(enabled);
    }, { dataset: { e2eId: ids.syncMarks.e2eId, gbTooltip: 'ファイル名の前の同期状態の印を表示します' } }));
  }
  menu.appendChild(_fdCheckboxRow('隠しファイルを表示', prefs.hiddenFilesShown(), (enabled) => runOnSurface(() => {
    _folderApplyHiddenFilesSetting(enabled).catch(error => console.warn('[folder] 隠しファイルの表示の切り替えに失敗', error));
  }), { dataset: { e2eId: ids.hiddenFiles.e2eId, gbTooltip: '名前が「_」で始まる管理用の項目も薄く表示します' } }));
}

// 絞り込みは端末内の設定。フォルダ固有の表示項目を書き直さず、履歴も変更した欄だけを戻す。
function _fdCommitFilter(key, patch) {
  let before, after;
  const fields = Object.keys(patch);
  try {
    before = JSON.parse(localStorage.getItem(key) || '{}') || {};
    after = { ...before, ...patch };
    localStorage.setItem(key, JSON.stringify(after));
  } catch {
    showStatus('絞り込みを保存できませんでした。端末の空き容量と保存の許可を確認し、もう一度操作してください。', true);
    return false;
  }
  if (typeof historyPush !== 'function' ||
      (typeof isLocalStorageSettingsHistorySuppressed === 'function' && isLocalStorageSettingsHistorySuppressed())) return true;
  const changed = fields.filter(name => JSON.stringify(before[name]) !== JSON.stringify(after[name]));
  if (!changed.length) return true;
  const restore = (expected, target) => {
    const current = JSON.parse(localStorage.getItem(key) || '{}') || {};
    if (changed.some(name => JSON.stringify(current[name]) !== JSON.stringify(expected[name]))) {
      throw new Error('他の操作で絞り込み条件が変わりました。現在の条件を確認してください。');
    }
    for (const name of changed) {
      if (Object.hasOwn(target, name)) current[name] = target[name];
      else delete current[name];
    }
    if (Object.keys(current).length) localStorage.setItem(key, JSON.stringify(current));
    else localStorage.removeItem(key);
    const search = window.MeldexUnifiedSearch;
    if (key === search?.STORAGE_KEY) {
      window.dispatchEvent(new CustomEvent('meldex:search-scopes-changed', { detail: search.read() }));
    } else if (key === search?.TAG_CONDITION_KEY) {
      window.dispatchEvent(new CustomEvent('meldex:search-tag-condition-changed', { detail: search.readTagCondition() }));
    }
    if (typeof _folderPath !== 'undefined' && _folderPath) {
      // 検索対象の変更は既存のイベントで再検索する。タグの復元は検索文字列が空でも再評価する。
      if (key === search?.TAG_CONDITION_KEY) _refreshFolderUnifiedSearch(getFolderDisplayConfig().filterText || '');
      if (key === search?.STORAGE_KEY) _folderUnifiedSearchPaths = new Set();
      renderFolderGrid();
    }
    document.querySelector('.fd-dropdown [data-folder-filter="text"]')?.closest('.fd-dropdown')?.remove();
    document.querySelector('.meldex-search-scope-popup')?._removeSearchScope?.();
    if (['folder-filter', 'unified-search'].includes(window.GBTagPickerPanel?.currentOwnerKey?.())) {
      window.GBTagPickerPanel.close();
    }
    return true;
  };
  historyPush('フォルダの絞り込み',
    () => restore(after, before), () => restore(before, after), '', '');
  return true;
}

function _fdSetArrayFilter(cfg, key, value, enabled) {
  const next = getFolderDisplayConfig();
  const set = new Set((typeof _folderFilterArray === 'function' ? _folderFilterArray(next[key]) : []).map(String));
  if (enabled) set.add(String(value));
  else set.delete(String(value));
  next[key] = Array.from(set);
  if (!_fdCommitFilter('folder-display-config', { [key]: next[key] })) return false;
  Object.assign(cfg, next);
  renderFolderGrid();
  return true;
}

function _fdButton(label, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.style.cssText = 'font-size:11px;padding:2px 7px;background:var(--bg3);color:var(--fg2);border:1px solid var(--border);border-radius:4px;cursor:pointer;';
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return btn;
}

function _applyTreeLayoutMode(mode) {
  const resolved = mode === 'grid' ? 'grid' : 'list';
  const enabled = resolved === 'grid';
  document.getElementById('outliner-tree')?.classList.toggle('tree-grid-layout', enabled);
  document.getElementById('tree-scroll-container')?.classList.toggle('tree-grid-layout', enabled);
  return resolved;
}

function _treeThumbnailDisplaySize() {
  const thumbnails = window.GBOutlinerThumbnails;
  const enabled = typeof thumbnails?.isEnabled === 'function'
    ? thumbnails.isEnabled()
    : localStorage.getItem('gb:tree-thumbnails-enabled') !== '0';
  if (!enabled) return 'none';
  const mode = typeof thumbnails?.sizeMode === 'function'
    ? thumbnails.sizeMode()
    : (localStorage.getItem('gb:tree-thumbnail-size') || 'medium');
  return mode === 'small' ? 'sm' : (mode === 'large' ? 'lg' : 'md');
}

function _setTreeThumbnailDisplaySize(displaySize) {
  const enabled = displaySize !== 'none';
  const mode = displaySize === 'sm' ? 'small' : (displaySize === 'lg' ? 'large' : 'medium');
  // このメニューは2項目を一緒に戻すため、保存拒否を呼び出し側へ伝える。
  localStorage.setItem('gb:tree-thumbnails-enabled', enabled ? '1' : '0');
  if (!enabled) return;
  if (mode === 'medium') localStorage.removeItem('gb:tree-thumbnail-size');
  else localStorage.setItem('gb:tree-thumbnail-size', mode);
}

function _saveTreeDisplayChange(reason, keys, writeDisplayStorage, replay = false) {
  const before = new Map();
  const after = new Map();
  function restoreDisplayStorage(values) {
    for (const [key, value] of values) {
      if (localStorage.getItem(key) === value) continue;
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
  }
  try {
    for (const key of keys) before.set(key, localStorage.getItem(key));
    writeDisplayStorage();
    for (const key of keys) after.set(key, localStorage.getItem(key));
  } catch (error) {
    try { restoreDisplayStorage(before); }
    catch (rollbackError) { console.warn('ツリー表示設定の復元に失敗', rollbackError); }
    showStatus('ツリーの表示設定を保存できませんでした。端末の空き容量と保存設定を確認してください', true);
    if (replay) throw error;
    return false;
  }
  if (replay || typeof historyPush !== 'function') return true;
  if (keys.some(key => before.get(key) !== after.get(key))) {
    const label = reason === 'tree-layout' ? 'ツリーの表示形式' : 'ツリーのサムネイル';
    const replayDisplayChange = values => {
      _saveTreeDisplayChange(reason, keys, () => restoreDisplayStorage(values), true);
      return _refreshTreeAfterDisplaySettingsChange(reason);
    };
    historyPush(label, () => replayDisplayChange(before), () => replayDisplayChange(after), '');
  }
  return true;
}

function _restoreTreeDisplaySettings() {
  _applyTreeLayoutMode(globalThis.localStorage?.getItem?.('tree-layout') || 'list');
}

// 「サブフォルダの内容を表示」を切り替えた時に、開いているフォルダの一覧を1回だけ描き直す。
// フォルダパネルの表示設定とフォルダツリーの表示設定の両方から呼ぶ（画面の切り替えや履歴の追加はしない）。
async function _fdRedrawOpenFolderListForSubfolderContents() {
  const folderPath = (typeof _folderToolbarCurrentPath === 'function') ? _folderToolbarCurrentPath() : (typeof _folderPath !== 'undefined' ? _folderPath : '');
  if (!folderPath || typeof openFolder !== 'function') return;
  const label = document.getElementById('folder-title')?.textContent || folderPath;
  await openFolder(label, folderPath, {
    ...(typeof _folderSurfaceOpts === 'function' ? _folderSurfaceOpts() : {}),
    silent: true,
    skipShowView: true,
    skipNavPush: true,
    skipSaveLastView: true,
    skipHighlight: true,
    skipGlobalUi: true,
  });
}

function _refreshTreeAfterDisplaySettingsChange(reason) {
  // 表示だけの変更ではルート/子項目を再取得しない。既存ノードの展開と選択を保つ。
  const tree = document.getElementById('outliner-tree');
  const scroller = document.getElementById('tree-scroll-container');
  const scrollTop = scroller?.scrollTop || 0;
  _restoreTreeDisplaySettings();
  if (reason === 'tree-layout' && localStorage.getItem('tree-layout') === 'grid') {
    window.GBOutlinerVirtualRender?.materializeForGrid?.(tree);
  }
  if (reason === 'tree-thumbnail-size') {
    if (typeof applyThumbnailSize === 'function') applyThumbnailSize(localStorage.getItem('gb:tree-thumbnail-size') || 'medium');
    tree?.querySelectorAll('.tree-node').forEach(node => {
      const row = node.querySelector(':scope > .tree-node-row');
      const icon = row?.querySelector('.tree-icon');
      if (!row || !icon || !node._nodeData) return;
      const thumbnails = window.GBOutlinerThumbnails;
      thumbnails?.detachRow(row);
      row.querySelectorAll('.tree-thumb-shell').forEach(shell => shell.remove());
      row.classList.remove('thumb-ready');
      thumbnails?.attachToRow(row, node._nodeData, icon);
      const height = thumbnails?.compactRowHeight?.() || 22;
      window.GBOutlinerVirtualRender?.updateRowHeight(node, height);
    });
  }
  window.GBOutlinerVirtualRender?.forceRefreshVisible?.();
  if (scroller) scroller.scrollTop = scrollTop;
  return Promise.resolve(true);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _restoreTreeDisplaySettings, { once: true });
} else {
  _restoreTreeDisplaySettings();
}

function showFolderDisplaySettings(options) {
  const filterOnly = options?.filterOnly === true;
  const isTreeSurface = options?.surface === 'tree';
  // 既存メニューを閉じる
  document.querySelectorAll('.fd-dropdown').forEach(el => el.remove());

  const cfg = getFolderDisplayConfig();
  const btn = options?.triggerEl || document.querySelector(isTreeSurface
    ? '#btn-tree-display'
    : (filterOnly
      ? '[data-action="showFolderFilterSettings()"], #folder-filter-btn'
      : '[data-action="showFolderDisplaySettings()"], #folder-display-btn'));
  const rect = btn?.getBoundingClientRect?.() || { left: window.innerWidth / 2, bottom: window.innerHeight / 2 };

  const menu = document.createElement('div');
  menu.className = 'fd-dropdown gb-context-menu';
  const menuSurface = !isTreeSurface ? (_folderResolveRenderOverride() || null) : null;
  if (!isTreeSurface) menu._meldexFolderSurface = menuSurface;
  const onMenuSurface = fn => (!isTreeSurface && typeof _folderOnSurface === 'function')
    ? _folderOnSurface(menuSurface, fn)
    : fn();
  menu.style.minWidth = '300px';
  menu.style.maxWidth = '360px';
  menu.style.maxHeight = 'min(78vh, 680px)';
  menu.style.overflowY = 'auto';
  if (!isTreeSurface) {
    const z = _getZoom();
    menu.style.left = (rect.left / z) + 'px';
    menu.style.top = (rect.bottom / z + 2) + 'px';
  }

  if (isTreeSurface) {
    const treeLayout = localStorage.getItem('tree-layout') || 'list';
    const treeThumbSize = _treeThumbnailDisplaySize();

    _fdSection(menu, 'ツリー表示形式');
    [
      { key: 'list', label: 'リスト', icon: 'list' },
      { key: 'grid', label: 'グリッド', icon: 'grid3x3' },
    ].forEach(item => {
      const row = document.createElement('div');
      row.className = 'gb-context-menu-item';
      row.innerHTML = radioMark(treeLayout === item.key) + (typeof lucide === 'function' ? lucide(item.icon, 14) + ' ' : '') + item.label;
      row.addEventListener('click', async () => {
        const saved = _saveTreeDisplayChange(
          'tree-layout', ['tree-layout'], () => {
            localStorage.setItem('tree-layout', item.key);
          });
        if (!saved) return;
        _applyTreeLayoutMode(item.key);
        menu.remove();
        await _refreshTreeAfterDisplaySettingsChange('tree-layout');
      });
      menu.appendChild(row);
    });

    _fdSep(menu);
    _fdSection(menu, 'ツリーサムネイル');
    [
      { key: 'none', label: 'なし' },
      { key: 'sm', label: '小' },
      { key: 'md', label: '中' },
      { key: 'lg', label: '大' },
    ].forEach(it => {
      const row = document.createElement('div');
      row.className = 'gb-context-menu-item';
      row.innerHTML = radioMark(treeThumbSize === it.key) + it.label;
      row.addEventListener('click', () => {
        const saved = _saveTreeDisplayChange(
          'tree-thumbnail-size', ['gb:tree-thumbnails-enabled', 'gb:tree-thumbnail-size'], () => {
            _setTreeThumbnailDisplaySize(it.key);
          });
        if (!saved) return;
        _refreshTreeAfterDisplaySettingsChange('tree-thumbnail-size').catch(() => {});
        menu.remove();
      });
      menu.appendChild(row);
    });

    _fdSep(menu);
    _fdSection(menu, '詳細設定');
    const subfolderChecked = typeof isFolderSubfolderContentsEnabled === 'function' && isFolderSubfolderContentsEnabled();
    const subfolderRow = _fdCheckboxRow('サブフォルダの内容を表示', subfolderChecked, async (enabled) => {
      if (typeof setFolderSubfolderContentsEnabled === 'function') setFolderSubfolderContentsEnabled(enabled);
      if (typeof syncFolderSubfolderContentsButtons === 'function') syncFolderSubfolderContentsButtons();
      await _refreshTreeAfterDisplaySettingsChange('tree-subfolder-toggle');
      // フォルダパネル側の同じ設定と揃える: 開いているフォルダの一覧へその場で反映する（2026-12-23 利用者決定）。
      // 画面に出ている一覧だけを1回描き直す。閉じているパネルや全体の読み直しはしない。
      const grid = document.getElementById('folder-grid');
      if (grid && grid.getClientRects().length) await _fdRedrawOpenFolderListForSubfolderContents();
    }, { dataset: { e2eId: 'tree-display-subfolder-contents-toggle' } });
    menu.appendChild(subfolderRow);
    const showsMain = window.GBOutlinerActivation?.selectionShowsInMain?.() !== false;
    menu.appendChild(_fdCheckboxRow('選択対象をメインパネルに表示', showsMain, (enabled) => {
      window.GBOutlinerActivation?.setSelectionShowsInMain?.(enabled);
    }, { dataset: { e2eId: 'tree-display-select-shows-main-toggle' } }));
    _fdAppendListingPrefRows(menu, fn => fn(), {
      syncMarks: { e2eId: 'tree-display-dropbox-sync-marks-toggle' },
      hiddenFiles: { e2eId: 'tree-display-hidden-files-toggle' },
    });

    document.body.appendChild(menu);
    if (btn?.getBoundingClientRect && typeof positionPopup === 'function') {
      positionPopup(menu, btn.getBoundingClientRect(), { prefer: 'below', gap: 4 });
    } else {
      const z = _getZoom();
      menu.style.left = (rect.left / z) + 'px';
      menu.style.top = (rect.bottom / z + 4) + 'px';
      if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    }
    setTimeout(() => document.addEventListener('pointerdown', function closer(pointerEvent) {
      if (menu.contains(pointerEvent.target) || btn?.contains(pointerEvent.target)) return;
      document.removeEventListener('pointerdown', closer, true);
      menu.remove();
    }, true), 0);
    return;
  }

  // 表示形式はツールバーの表示形式のプルダウンで選ぶ（このポップアップには置かない。2026-11-22）。
  _fdSection(menu, 'サムネイルサイズ');
  const thumbControls = document.createElement('div');
  thumbControls.className = 'fd-thumbnail-size-controls';
  thumbControls.style.cssText = 'display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;align-items:center;padding:7px 14px;min-width:260px;';
  const showThumbLabel = document.createElement('label');
  showThumbLabel.style.cssText = 'grid-column:1 / -1;display:flex;align-items:center;gap:8px;cursor:pointer;';
  const showThumbInput = document.createElement('input');
  showThumbInput.type = 'checkbox';
  showThumbInput.checked = cfg.showThumb !== false;
  showThumbInput.dataset.e2eId = 'folder-thumbnail-visible';
  showThumbInput.addEventListener('change', () => onMenuSurface(() => {
    cfg.showThumb = showThumbInput.checked;
    thumbRange.disabled = !showThumbInput.checked || !resizeInput.checked;
    thumbNumber.disabled = !showThumbInput.checked || !resizeInput.checked;
    saveFolderDisplayConfig(cfg);
    renderFolderGrid();
  }));
  showThumbLabel.append(showThumbInput, document.createTextNode('サムネイルを表示'));
  const resizeLabel = showThumbLabel.cloneNode(false);
  const resizeInput = document.createElement('input');
  resizeInput.type = 'checkbox';
  resizeInput.checked = cfg.allowThumbResize !== false;
  resizeInput.dataset.e2eId = 'folder-thumbnail-resizable';
  resizeLabel.append(resizeInput, document.createTextNode('サイズ調整を有効にする'));
  resizeInput.addEventListener('change', () => onMenuSurface(() => {
    cfg.allowThumbResize = resizeInput.checked;
    thumbRange.disabled = thumbNumber.disabled = !showThumbInput.checked || !resizeInput.checked;
    saveFolderDisplayConfig(cfg);
  }));
  const thumbRange = document.createElement('input');
  thumbRange.type = 'range';
  thumbRange.min = '48';
  thumbRange.max = '1000';
  thumbRange.step = '1';
  thumbRange.style.width = '100%';
  thumbRange.value = String(Math.max(48, Math.min(1000, Math.round(120 * _folderZoom))));
  thumbRange.dataset.e2eId = 'folder-thumbnail-size-slider';
  thumbRange.setAttribute('aria-label', 'サムネイルサイズ');
  thumbRange.disabled = !showThumbInput.checked || !resizeInput.checked;
  const thumbNumber = document.createElement('input');
  thumbNumber.type = 'number';
  thumbNumber.className = 'gb-input';
  thumbNumber.min = thumbRange.min;
  thumbNumber.max = thumbRange.max;
  thumbNumber.step = thumbRange.step;
  thumbNumber.value = thumbRange.value;
  thumbNumber.disabled = thumbRange.disabled;
  thumbNumber.dataset.e2eId = 'folder-thumbnail-size-input';
  thumbNumber.setAttribute('aria-label', 'サムネイルサイズ（px）');
  thumbNumber.style.width = '5.5em';
  const thumbValue = document.createElement('span');
  thumbValue.style.cssText = 'display:flex;align-items:center;gap:4px;white-space:nowrap;';
  thumbValue.append(thumbNumber, document.createTextNode('px'));
  const applyThumbSize = (persist) => onMenuSurface(() => {
    const px = Math.max(48, Math.min(1000, parseInt(thumbRange.value, 10) || 120));
    thumbNumber.value = String(px);
    _folderZoom = px / 120;
    if (!window.MeldexFolderDisplaySettings?.update?.({ thumbnailPx: px })) {
      localStorage.setItem('folder-zoom', String(_folderZoom));
      localStorage.setItem('folder-thumbnail-size-px', String(px));
    }
    if (persist && cfg.showThumb === false) {
      cfg.showThumb = true;
      showThumbInput.checked = true;
      thumbRange.disabled = false;
      thumbNumber.disabled = false;
      saveFolderDisplayConfig(cfg);
      renderFolderGrid();
    } else {
      applyFolderZoom();
    }
    if (persist) saveFolderDisplayConfig(cfg);
  });
  thumbRange.addEventListener('input', () => applyThumbSize(false));
  thumbRange.addEventListener('change', () => applyThumbSize(true));
  const commitThumbNumber = () => {
    if (Number.isFinite(thumbNumber.valueAsNumber)) {
      thumbRange.value = String(Math.round(thumbNumber.valueAsNumber));
    }
    applyThumbSize(true);
  };
  thumbNumber.addEventListener('change', commitThumbNumber);
  thumbNumber.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    commitThumbNumber();
  });
  thumbControls.append(showThumbLabel, resizeLabel, thumbRange, thumbValue);
  menu.appendChild(thumbControls);

  _fdSep(menu);

  const visibilityItems = [
    {key: 'showName', label: 'ファイル名'},
    {key: 'showSize', label: 'ファイルサイズ'},
    {key: 'showDate', label: '更新日時'},
    {key: 'showType', label: 'タイプ'},
    {key: 'showDimensions', label: '画像サイズ'},
    {key: 'showRating', label: '評価'},
    {key: 'showTags', label: 'タグ'},
  ];

  _fdSection(menu, '表示項目');
  visibilityItems.forEach(it => {
    const checked = cfg[it.key] !== false;
    const el = _fdCheckboxRow(it.label, checked, (next) => onMenuSurface(() => {
      cfg[it.key] = next;
      saveFolderDisplayConfig(cfg);
      renderFolderGrid();
    }), { dataset: { folderDisplayItem: it.key } });
    menu.appendChild(el);
  });

  const tagLimitRow = document.createElement('label');
  tagLimitRow.className = 'fd-tag-display-limit';
  tagLimitRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 14px;font-size:12px;color:var(--fg);';
  const tagLimitLabel = document.createElement('span');
  tagLimitLabel.textContent = 'タグ表示数';
  const tagLimitInput = document.createElement('input');
  tagLimitInput.type = 'number';
  tagLimitInput.min = '1';
  tagLimitInput.max = '999';
  tagLimitInput.step = '1';
  tagLimitInput.dataset.e2eId = 'folder-tag-display-limit';
  tagLimitInput.setAttribute('aria-label', 'ファイルカードのタグ表示数');
  const fallbackTagLimit = window.MeldexTagDisplayPreferences?.legacyLimit?.() || 10;
  tagLimitInput.value = String(window.MeldexTagDisplayPreferences?.normalizeLimit?.(
    cfg.tagDisplayLimit,
    fallbackTagLimit,
  ) || fallbackTagLimit);
  tagLimitInput.style.cssText = 'width:64px;padding:3px 5px;background:var(--bg);color:var(--fg);border:1px solid var(--ui-border,var(--border));border-radius:4px;';
  const saveTagLimit = () => onMenuSurface(() => {
    const next = window.MeldexTagDisplayPreferences?.normalizeLimit?.(
      tagLimitInput.value,
      fallbackTagLimit,
    ) || fallbackTagLimit;
    tagLimitInput.value = String(next);
    cfg.tagDisplayLimit = next;
    saveFolderDisplayConfig(cfg);
    window.dispatchEvent?.(new CustomEvent('meldex:folder-tag-display-limit-changed', {
      detail: { value: next },
    }));
  });
  tagLimitInput.addEventListener('change', saveTagLimit);
  tagLimitInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveTagLimit();
    }
  });
  tagLimitRow.append(tagLimitLabel, tagLimitInput);
  menu.appendChild(tagLimitRow);

  _fdSep(menu);
  _fdSection(menu, '詳細設定');
  const subfolderChecked = typeof isFolderSubfolderContentsEnabled === 'function' && isFolderSubfolderContentsEnabled();
  const subfolderRow = _fdCheckboxRow('サブフォルダの内容を表示', subfolderChecked, async (enabled) => {
    if (typeof setFolderSubfolderContentsEnabled === 'function') setFolderSubfolderContentsEnabled(enabled);
    if (typeof syncFolderSubfolderContentsButtons === 'function') syncFolderSubfolderContentsButtons();
    await _fdRedrawOpenFolderListForSubfolderContents();
  }, { dataset: { e2eId: 'folder-display-subfolder-contents-toggle' } });
  menu.appendChild(subfolderRow);
  if (!menu._meldexFolderSurface) {
    menu.appendChild(_fdCheckboxRow('選択対象をサブパネルに表示', folderSelectionShowsInSubpanel(), (enabled) => {
      setFolderSelectionShowsInSubpanel(enabled);
    }, { dataset: { e2eId: 'folder-display-select-shows-subpanel-toggle' } }));
  }
  _fdAppendListingPrefRows(menu, onMenuSurface, {
    syncMarks: { e2eId: 'folder-display-dropbox-sync-marks-toggle' },
    hiddenFiles: { e2eId: 'folder-display-hidden-files-toggle' },
  });

  const filterStartIndex = menu.childNodes.length;
  _fdSep(menu);

  const resetBtn = _fdButton('解除', () => {
    if (typeof _clearFolderFilters === 'function') _clearFolderFilters();
    renderFolderGrid();
    menu.remove();
    showFolderFilterSettings();
  });
  resetBtn.dataset.folderFilterReset = 'true';
  _fdSection(menu, 'フィルタ', resetBtn);

  const searchRow = document.createElement('div');
  searchRow.style.cssText = 'padding:5px 12px;display:flex;flex-direction:column;gap:4px;';
  const searchLabel = document.createElement('label');
  searchLabel.textContent = 'ファイル名・パス';
  searchLabel.style.cssText = 'font-size:11px;color:var(--fg2);';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.value = cfg.filterText || '';
  searchInput.placeholder = '名前やパスで絞り込み';
  searchInput.dataset.folderFilter = 'text';
  searchInput.style.cssText = 'width:100%;box-sizing:border-box;padding:4px 6px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:4px;font-size:12px;';
  searchInput.addEventListener('input', () => {
    const latest = getFolderDisplayConfig();
    latest.filterText = searchInput.value;
    saveFolderDisplayConfig(latest);
    renderFolderGrid();
    _scheduleFolderUnifiedSearch(searchInput.value);
  });
  searchRow.appendChild(searchLabel);
  const searchControls = document.createElement('div');
  searchControls.style.cssText = 'display:flex;align-items:center;gap:4px;';
  searchInput.style.flex = '1 1 auto';
  searchControls.appendChild(searchInput);
  window.MeldexUnifiedSearch?.button?.(searchControls, { e2eId: 'folder-panel-search-scope-trigger', save: _fdCommitFilter });
  window.MeldexUnifiedSearch?.tagButton?.(searchControls, {
    e2eId: 'folder-panel-search-tag-trigger', save: _fdCommitFilter,
    sourceFolder: () => ((typeof _folderPath !== 'undefined' && window.MeldexAutoTagSourceFolder?.(_folderPath)) || ''),
    onChange: () => _scheduleFolderUnifiedSearch(searchInput.value),
  });
  searchRow.appendChild(searchControls);
  // 検索対象「画像の内容」が使えない理由・日本語クエリの注意を出す小さな
  // テキスト行（1-A追記）。_refreshFolderUnifiedSearch() がIDで参照する。
  const searchHint = document.createElement('div');
  searchHint.id = 'folder-panel-search-hint';
  searchHint.dataset.e2eId = 'folder-panel-search-hint';
  searchHint.style.cssText = 'display:none;font-size:11px;line-height:1.4;color:var(--fg2);';
  window.MeldexUnifiedSearch?.updateHint?.(searchHint, null, searchInput.value);
  searchRow.appendChild(searchHint);
  menu.appendChild(searchRow);

  const membershipsPromise = typeof _folderEnsureMemberships === 'function' ? _folderEnsureMemberships(_folderItems) : Promise.resolve(false);
  const tagsPromise = typeof _folderEnsureTags === 'function' ? _folderEnsureTags(_folderItems) : Promise.resolve(false);
  const choices = typeof _folderFilterChoices === 'function' ? _folderFilterChoices() : { types: [], exts: [], folders: [], tags: [] };
  const selectedTypes = new Set(typeof _folderFilterArray === 'function' ? _folderFilterArray(cfg.filterTypes) : []);
  const selectedExts = new Set((typeof _folderFilterArray === 'function' ? _folderFilterArray(cfg.filterExts) : []).map(ext => String(ext).toLowerCase()));
  const selectedFolders = new Set(typeof _folderFilterFolderKeys === 'function'
    ? _folderFilterFolderKeys(cfg)
    : ((typeof _folderFilterArray === 'function' ? _folderFilterArray(cfg.filterFolders) : []).map(folder => String(folder).replace(/\\/g, '/').replace(/\/+$/, ''))));
  const selectedTags = new Set(typeof _folderFilterTagKeys === 'function'
    ? _folderFilterTagKeys(cfg)
    : (typeof _folderFilterArray === 'function' ? _folderFilterArray(cfg.filterTags).map(tag => String(tag).toLowerCase()) : []));

  _fdSection(menu, '種類');
  const typeBox = document.createElement('div');
  typeBox.style.maxHeight = '150px';
  typeBox.dataset.folderFilterSection = 'type';
  typeBox.style.overflowY = 'auto';
  if (choices.types.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:5px 14px;color:var(--fg2);font-size:12px;';
    empty.textContent = '項目がありません';
    typeBox.appendChild(empty);
  } else {
    choices.types.forEach(([type, label]) => {
      typeBox.appendChild(_fdCheckboxRow(label, selectedTypes.has(type), (enabled) => {
        return _fdSetArrayFilter(cfg, 'filterTypes', type, enabled);
      }, { dataset: { folderFilterType: type } }));
    });
  }
  menu.appendChild(typeBox);

  _fdSection(menu, '拡張子');
  const extBox = document.createElement('div');
  extBox.style.maxHeight = '130px';
  extBox.dataset.folderFilterSection = 'ext';
  extBox.style.overflowY = 'auto';
  if (choices.exts.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:5px 14px;color:var(--fg2);font-size:12px;';
    empty.textContent = '拡張子のある項目がありません';
    extBox.appendChild(empty);
  } else {
    choices.exts.forEach(([ext, label]) => {
      extBox.appendChild(_fdCheckboxRow(label, selectedExts.has(ext), (enabled) => {
        return _fdSetArrayFilter(cfg, 'filterExts', ext, enabled);
      }, { dataset: { folderFilterExt: ext } }));
    });
  }
  menu.appendChild(extBox);

  _fdSection(menu, '所属フォルダ');
  const folderBox = document.createElement('div');
  folderBox.style.maxHeight = '150px';
  folderBox.dataset.folderFilterSection = 'folder';
  folderBox.style.overflowY = 'auto';
  if (!choices.folders || choices.folders.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:5px 14px;color:var(--fg2);font-size:12px;';
    empty.textContent = (typeof _folderMembershipsAreLoading === 'function' && _folderMembershipsAreLoading(_folderItems))
      ? '所属フォルダを読み込み中...'
      : '複数の所属フォルダはありません';
    folderBox.appendChild(empty);
  } else {
    choices.folders.forEach(([folder, label]) => {
      folderBox.appendChild(_fdCheckboxRow(label, selectedFolders.has(folder), (enabled) => {
        return _fdSetArrayFilter(cfg, 'filterFolders', folder, enabled);
      }, { dataset: { folderFilterFolder: folder } }));
    });
  }
  menu.appendChild(folderBox);

  const tagModeLabel = { all: 'すべて含む', any: 'どれかを含む' };
  const tagSectionAction = document.createElement('div');
  tagSectionAction.style.cssText = 'display:flex;align-items:center;gap:4px;';
  const tagModeSelect = document.createElement('select');
  tagModeSelect.dataset.e2eId = 'folder-filter-tag-mode';
  tagModeSelect.setAttribute('aria-label', 'タグの判定方法');
  tagModeSelect.style.cssText = 'font-size:11px;padding:2px 4px;background:var(--bg3);color:var(--fg2);border:1px solid var(--border);border-radius:4px;';
  [['all', 'すべて含む'], ['any', 'どれかを含む']].forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    tagModeSelect.appendChild(option);
  });
  tagModeSelect.value = (typeof _folderTagFilterMode === 'function') ? _folderTagFilterMode(cfg) : 'all';
  tagModeSelect.addEventListener('change', () => {
    if (!_fdCommitFilter('folder-display-config', { filterTagMode: tagModeSelect.value })) {
      refreshTagSectionUi(getFolderDisplayConfig());
      return;
    }
    const latestCfg = getFolderDisplayConfig();
    renderFolderGrid();
    refreshTagSectionUi(latestCfg);
  });
  tagSectionAction.appendChild(tagModeSelect);
  const tagPickerBtn = window.GBTagPickerPanel?.createTriggerButton?.({
    title: 'タグツリーから選ぶ',
    icon: 'listTree',
    className: 'gb-btn gb-btn-xs gb-btn-quiet gb-btn-icon',
    e2eId: 'folder-filter-tag-picker-trigger',
    onOpen: (btn) => {
      const existingIds = new Set((choices.tags || []).map(([tag]) => String(tag).toLowerCase()));
      const latestCfg = getFolderDisplayConfig();
      window.GBTagPickerPanel.open({
        ownerKey: 'folder-filter',
        headerLabel: 'フォルダの絞り込みに使うタグ',
        sourceFolder: (typeof _folderPath !== 'undefined' && window.MeldexAutoTagSourceFolder?.(_folderPath)) || '',
        existingTagIds: existingIds,
        tagIds: _folderFilterArray(latestCfg.filterTags),
        matchMode: (typeof _folderTagFilterMode === 'function') ? _folderTagFilterMode(latestCfg) : 'all',
        onChange: (tagIds, mode) => {
          if (!_fdCommitFilter('folder-display-config', {
            filterTags: tagIds.map(id => String(id).toLowerCase()),
            filterTagMode: mode,
          })) return false;
          const nextCfg = getFolderDisplayConfig();
          if (typeof _folderEnsureTags === 'function') _folderEnsureTags(_folderItems, { rerender: true });
          renderFolderGrid();
          refreshTagSectionUi(nextCfg);
        },
      });
      window.GBTagPickerPanel.syncTriggerButton(btn, 'folder-filter');
    },
  });
  if (tagPickerBtn) tagSectionAction.appendChild(tagPickerBtn);
  _fdSection(menu, `タグ（${tagModeLabel[tagModeSelect.value] || 'すべて含む'}）`, tagSectionAction, { fdTagSectionTitle: '1' });

  const tagChips = document.createElement('div');
  tagChips.className = 'fd-tag-filter-chips';
  tagChips.dataset.folderFilterSection = 'tag-chips';
  tagChips.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;padding:2px 12px 4px;';
  menu.appendChild(tagChips);

  const tagBox = document.createElement('div');
  tagBox.style.maxHeight = '150px';
  tagBox.dataset.folderFilterSection = 'tag';
  tagBox.style.overflowY = 'auto';
  if (!choices.tags || choices.tags.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:5px 14px;color:var(--fg2);font-size:12px;';
    empty.textContent = (typeof _folderTagsAreLoading === 'function' && _folderTagsAreLoading(_folderItems))
      ? 'タグを読み込み中...'
      : 'このフォルダ内にタグ付き項目はありません';
    tagBox.appendChild(empty);
  } else {
    choices.tags.forEach(([tag, label]) => {
      tagBox.appendChild(_fdCheckboxRow(label, selectedTags.has(String(tag).toLowerCase()), (enabled) => {
        const saved = _fdSetArrayFilter(cfg, 'filterTags', tag, enabled);
        if (saved) refreshTagSectionUi(getFolderDisplayConfig());
        return saved;
      }, { dataset: { folderFilterTag: tag } }));
    });
  }
  menu.appendChild(tagBox);

  // ピッカーでの選択・チップの×・チェックボックスのどれで変えても、この3つの
  // 表示（見出しの判定方法／チップ／チェック状態）が食い違わないようにする。
  function refreshTagSectionUi(latestCfg) {
    const mode = (typeof _folderTagFilterMode === 'function') ? _folderTagFilterMode(latestCfg) : 'all';
    tagModeSelect.value = mode;
    const heading = menu.querySelector('[data-fd-tag-section-title]');
    if (heading) heading.textContent = `タグ（${tagModeLabel[mode] || 'すべて含む'}）`;
    const selectedNow = new Set(typeof _folderFilterTagKeys === 'function' ? _folderFilterTagKeys(latestCfg) : []);
    tagBox.querySelectorAll('[data-folder-filter-tag]').forEach(row => {
      const key = String(row.dataset.folderFilterTag || '').toLowerCase();
      const input = row.querySelector('input[type="checkbox"]');
      if (input) input.checked = selectedNow.has(key);
    });
    if (window.GBTagPickerPanel?.renderSelectedChips) {
      window.GBTagPickerPanel.renderSelectedChips(tagChips, {
        tagIds: Array.from(selectedNow),
        sourceFolder: (typeof _folderPath !== 'undefined' && window.MeldexAutoTagSourceFolder?.(_folderPath)) || '',
        onRemove: (id) => {
          _fdSetArrayFilter(getFolderDisplayConfig(), 'filterTags', id, false);
          refreshTagSectionUi(getFolderDisplayConfig());
        },
      });
    }
  }
  refreshTagSectionUi(cfg);

  _fdSection(menu, '更新期間');
  const periodRow = document.createElement('div');
  periodRow.dataset.folderFilterSection = 'modified';
  periodRow.style.cssText = 'padding:5px 12px;display:flex;flex-direction:column;gap:6px;';
  const select = document.createElement('select');
  select.dataset.folderFilter = 'modified-preset';
  select.style.cssText = 'width:100%;box-sizing:border-box;padding:4px 6px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:4px;font-size:12px;';
  [
    ['all', 'すべて'],
    ['today', '今日更新'],
    ['7d', '7日以内'],
    ['30d', '30日以内'],
    ['90d', '90日以内'],
    ['custom', '期間指定'],
  ].forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  });
  select.value = cfg.filterModifiedPreset || 'all';
  const customRow = document.createElement('div');
  customRow.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px;';
  const from = document.createElement('input');
  from.type = 'date';
  from.value = cfg.filterModifiedFrom || '';
  from.dataset.folderFilter = 'modified-from';
  const to = document.createElement('input');
  to.type = 'date';
  to.value = cfg.filterModifiedTo || '';
  to.dataset.folderFilter = 'modified-to';
  [from, to].forEach(input => {
    input.style.cssText = 'min-width:0;padding:4px 6px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:4px;font-size:12px;';
  });
  customRow.appendChild(from);
  customRow.appendChild(to);
  const syncCustomVisibility = () => { customRow.style.display = select.value === 'custom' ? 'grid' : 'none'; };
  const savePeriod = patch => {
    const saved = _fdCommitFilter('folder-display-config', patch);
    const current = getFolderDisplayConfig();
    select.value = current.filterModifiedPreset || 'all';
    from.value = current.filterModifiedFrom || '';
    to.value = current.filterModifiedTo || '';
    syncCustomVisibility();
    if (saved) renderFolderGrid();
  };
  select.addEventListener('change', () => {
    savePeriod({ filterModifiedPreset: select.value });
  });
  from.addEventListener('change', () => {
    savePeriod({ filterModifiedPreset: 'custom', filterModifiedFrom: from.value });
  });
  to.addEventListener('change', () => {
    savePeriod({ filterModifiedPreset: 'custom', filterModifiedTo: to.value });
  });
  periodRow.appendChild(select);
  periodRow.appendChild(customRow);
  menu.appendChild(periodRow);
  syncCustomVisibility();
  // 大きなフォルダの表示では、種類はサーバーで絞り込める6種だけにし、サーバーで扱えない絞り込みは使えないことを示す
  globalThis.MeldexFolderLarge?.adjustFilterMenu?.(menu, cfg);
  if (filterOnly) {
    for (let i = 0; i < filterStartIndex; i += 1) menu.firstChild?.remove();
    if (menu.firstElementChild?.classList?.contains('gb-context-menu-sep')) {
      menu.firstElementChild.remove();
    }
  } else {
    while (menu.childNodes.length > filterStartIndex) menu.lastChild?.remove();
  }
  if (typeof attachMeldexDropdownCloseButton === 'function') {
    attachMeldexDropdownCloseButton(menu, {
      trigger: btn,
      close: () => menu.remove(),
    });
  }

  document.body.appendChild(menu);

  // 画面外補正
  clampPopupToViewport(menu);
  if (filterOnly) searchInput.focus({ preventScroll: true });
  if (filterOnly && membershipsPromise && typeof membershipsPromise.then === 'function') {
    membershipsPromise.then((changed) => {
      if (!changed) return;
      const latestCfg = getFolderDisplayConfig();
      if (typeof _folderHasActiveFolderFilter === 'function' && _folderHasActiveFolderFilter(latestCfg)) renderFolderGrid();
      if (document.body.contains(menu)) {
        menu.remove();
        showFolderFilterSettings();
      }
    }).catch(() => {});
  }
  if (filterOnly && tagsPromise && typeof tagsPromise.then === 'function') {
    tagsPromise.then((changed) => {
      if (!changed) return;
      const latestCfg = getFolderDisplayConfig();
      if (typeof _folderHasActiveTagFilter === 'function' && _folderHasActiveTagFilter(latestCfg)) renderFolderGrid();
      if (document.body.contains(menu)) {
        menu.remove();
        showFolderFilterSettings();
      }
    }).catch(() => {});
  }

  setTimeout(() => {
    const closer = (ev) => {
      if (!menu.contains(ev.target) && ev.target !== btn) { menu.remove(); document.removeEventListener('pointerdown', closer); }
    };
    document.addEventListener('pointerdown', closer);
  }, 0);
}

function showFolderFilterSettings() {
  return showFolderDisplaySettings({ filterOnly: true });
}

function showTreeDisplaySettings(event) {
  const eventTarget = event?.target?.closest?.('#btn-tree-display');
  const currentTarget = event?.currentTarget?.id === 'btn-tree-display' ? event.currentTarget : null;
  return showFolderDisplaySettings({
    surface: 'tree',
    triggerEl: eventTarget || currentTarget || document.getElementById('btn-tree-display'),
  });
}

async function openFolderSlideshow(path = _folderPath) {
  if (!path) return;
  if (_folderMembershipKey(path) !== _folderMembershipKey(_folderPath)) {
    await openFolder(path.split(/[\\/]/).pop(), path);
    if (_folderMembershipKey(path) !== _folderMembershipKey(_folderPath)) return;
  }
  _openFolderImageSlideshow(_folderVisibleItems);
}

// 表示中の並びと絞り込みを確定した一覧を渡す。ビューワーでフォルダを取り直さない。
function _openFolderImageSlideshow(items) {
  const paths = items.filter(item => item.type === 'image').map(item => item.path);
  if (!paths.length) { showStatus('表示中の画像がありません', true); return; }
  openViewer('/viewer?files=' + encodeURIComponent(JSON.stringify(paths)) + '&autoplay=1', { skipHighlight: true });
}

async function openNative(path) {
  try {
    await apiPost('/open-native', { path });
    showStatus('ネイティブアプリで開きました');
  } catch (e) {
    showStatus('開けませんでした: ' + e.message, true);
  }
}

function _folderArchiveExtension(path) {
  const lower = String(path || '').split(/[?#]/)[0].toLowerCase();
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  if (lower.endsWith('.tar.bz2')) return '.tar.bz2';
  if (lower.endsWith('.tar.xz')) return '.tar.xz';
  const index = lower.lastIndexOf('.');
  return index >= 0 ? lower.slice(index) : '';
}

// クラウド版（端末内保存／Dropbox直結）はgb-archive-zip-engine.jsの自己完結ZIP
// エンジンで圧縮・解凍する。TAR系はデスクトップ版のみの対応のまま
// （クラウド版では解凍対象からZIP以外を除外する）。
function _folderArchiveCloudEngineReady() {
  return !!window.MeldexArchiveZipEngine;
}

function _folderCanCompress() {
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) return _folderArchiveCloudEngineReady();
  return true;
}

function _folderCanExtractArchive(item) {
  const ext = _folderArchiveExtension(item?.path || item?.name || '');
  if (window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
    return _folderArchiveCloudEngineReady() && ext === '.zip';
  }
  return ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz'].includes(ext);
}

async function compressFolderItems(items) {
  const targets = (Array.isArray(items) ? items : [items]).filter(item => item?.path);
  if (!targets.length) return;
  if (window.MeldexArchiveTools?.desktop()) return window.MeldexArchiveTools.run('compress', targets);
  if (!_folderCanCompress()) {
    showStatus('圧縮機能を利用できません（お使いのブラウザが対応していない可能性があります）', true);
    return;
  }
  const reservation = typeof historyReserve === 'function' ? historyReserve('フォルダ: 圧縮', '', null, { preserveRedoOnCancel: true }) : null;
  try {
    showStatus('圧縮しています...');
    const result = await apiPost('/archive/compress', { paths: targets.map(item => item.path) }, { silentError: true });
    if (result?.path) {
      const register = () => pushCreatedOutlinerItemHistory({ path: result.path, kind: 'file' }, 'フォルダ: 圧縮', { scope: '' });
      if (reservation) reservation.capture(register); else register();
    }
    if (window.MeldexArchiveTools) await window.MeldexArchiveTools.refreshAffected(result);
    showStatus('圧縮しました: ' + (result?.name || result?.path || 'ZIP'));
  } catch (err) {
    showStatus('圧縮に失敗しました: ' + (err?.userMessage || err?.message || err), true);
  } finally {
    reservation?.cancel();
  }
}

async function extractArchiveItem(item) {
  if (!item?.path) return;
  if (window.MeldexArchiveTools?.desktop()) return window.MeldexArchiveTools.run('extract', [item]);
  if (!_folderCanExtractArchive(item)) {
    openNative(item.path);
    return;
  }
  return extractArchiveItems([item]);
}

async function extractArchiveItems(items) {
  if (window.MeldexArchiveTools?.desktop()) return window.MeldexArchiveTools.run('extract', (Array.isArray(items) ? items : [items]).filter(i => i?.path));
  const targets = (Array.isArray(items) ? items : [items])
    .filter(item => item?.path && _folderCanExtractArchive(item));
  if (!targets.length) return;
  const failures = [];
  const results = [];
  try {
    showStatus(targets.length > 1 ? `${targets.length}件を解凍しています...` : '解凍しています...');
    // 各圧縮ファイルを独立して最後まで展開する。1件の失敗で残りを止めない。
    for (const target of targets) {
      try {
        results.push(await apiPost('/archive/extract', { path: target.path }, { silentError: true }));
      } catch (error) {
        failures.push({ target, error });
      }
    }
    if (window.MeldexArchiveTools) for (const result of results) await window.MeldexArchiveTools.refreshAffected({ ...result, is_dir: true });
    if (failures.length) {
      const first = failures[0];
      if (targets.length === 1) {
        const error = first.error;
        showStatus('解凍に失敗しました: ' + (error?.userMessage || error?.message || error), true);
      } else {
        showStatus(`${results.length}件を解凍、${failures.length}件に失敗しました: ${first.target.name || first.target.path}`, true);
      }
      return { ok: false, results, failures };
    }
    if (targets.length > 1) showStatus(`${targets.length}件をすべて解凍しました`);
    else showStatus('解凍しました: ' + (results[0]?.name || results[0]?.path || 'フォルダ'));
    return { ok: true, results, failures: [] };
  } catch (err) {
    showStatus('解凍に失敗しました: ' + (err?.userMessage || err?.message || err), true);
    return { ok: false, results, failures: failures.concat([{ target: null, error: err }]) };
  }
}

async function autoTagFolderTarget(item, options = {}) {
  const path = item?.path || (typeof _folderPath !== 'undefined' ? _folderPath : '');
  if (!path || !window.MeldexGlobalTags?.autoTag) return;
  const recursive = options.recursive ?? (item?.type === 'folder');
  try {
    showStatus('自動タグ付けを準備しています...');
    const sourceFolder = window.MeldexAutoTagSourceFolder?.(path) || '';
    const result = await window.MeldexGlobalTags.autoTag({
      path,
      recursive,
      ...(sourceFolder ? { source_folder: sourceFolder } : {}),
    });
    if (result?.background) {
      showStatus('自動タグ付けをバックグラウンドで開始しました');
      return;
    }
    if (result?.stopped) {
      showStatus('自動タグ付けを中断しました: ' + (result.warning || result.reason || ''), true);
      return;
    }
    if (typeof _folderRefreshTags === 'function') {
      await _folderRefreshTags(_folderItems, { rerender: true, all: true });
    }
    if (window.MeldexTagManagement?.refresh) window.MeldexTagManagement.refresh(false);
    showStatus((result?.total || 0) + '件に自動タグ付けしました');
  } catch (err) {
    showStatus('自動タグ付けに失敗しました: ' + (err?.userMessage || err?.message || err), true);
  }
}

function fvBulkCompress() {
  compressFolderItems(_folderSelectedItems);
}

function fvBulkAutoTag(sourceItems = _folderSelectedItems) {
  const items = (sourceItems || []).filter(item => item?.path);
  if (!items.length) return;
  if (!window.MeldexGlobalTags?.autoTag) {
    showStatus('自動タグ付けを初期化できませんでした', true);
    return;
  }
  const sourceFolder = window.MeldexAutoTagSourceFolder?.(items[0]?.path) || '';
  window.MeldexGlobalTags.autoTag({
    targets: items.map(item => ({ path: item.path, recursive: item.type === 'folder' })),
    label: `${items.length}件の選択項目`,
    ...(sourceFolder ? { source_folder: sourceFolder } : {}),
  }).then(result => {
    if (result?.background) {
      showStatus('選択項目の自動タグ付けをバックグラウンドで開始しました');
      return;
    }
    if (typeof _folderRefreshTags === 'function') {
      void _folderRefreshTags(_folderItems, { rerender: true, all: true }).catch(error => {
        console.warn('[Meldex] 自動タグ付け後のフォルダタグ更新に失敗しました', error);
      });
    }
    showStatus((result?.total || 0) + '件に自動タグ付けしました');
  }).catch(err => {
    showStatus('自動タグ付けに失敗しました: ' + (err?.userMessage || err?.message || err), true);
  });
}

// formatFileSize は meldex-core.js で定義済み

// === ビューワーペインへのD&D ===
(function() {
  function _initPreviewDrop() {
    const pane = document.getElementById('gb-preview-pane');
    if (!pane) return;
    pane.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; pane.style.outline = '2px solid var(--accent)'; });
    pane.addEventListener('dragleave', () => { pane.style.outline = ''; });
    pane.addEventListener('drop', (e) => {
      e.preventDefault();
      pane.style.outline = '';
      // ツリーノードからのドロップ
      const nodeData = e.dataTransfer.getData('application/x-meldex-node');
      if (nodeData) {
        try {
          const data = JSON.parse(nodeData);
          if (data.path) {
            const name = data.path.split(/[/\\]/).pop();
            const ext = name.split('.').pop().toLowerCase();
            const imgExts = ['jpg','jpeg','png','gif','bmp','webp','svg','ico'];
            const vidExts = ['mp4','webm','mov','avi','mkv'];
            const type = imgExts.includes(ext) ? 'image' : vidExts.includes(ext) ? 'video' : (ext === 'pdf' || ext === 'epub') ? 'pdf' : 'file';
            showFolderPreview({ name, path: data.path, type });
          }
        } catch {}
        return;
      }
      // OSファイルのドロップ（パス解決不可のためスキップ）
      // テキスト/URLのドロップ
      const text = e.dataTransfer.getData('text/plain');
      if (text && text.startsWith('/')) {
        const name = text.split(/[/\\]/).pop();
        showFolderPreview({ name, path: text, type: 'image' });
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _initPreviewDrop);
  else setTimeout(_initPreviewDrop, 1000);
})();
