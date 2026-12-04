/* Bounded, lazy page list. The viewer's document and media nodes stay mounted. */
(function () {
  'use strict';
  const Scene = window.MeldexViewerScene;
  const prefs = window.MeldexViewerPageState;
  const pane = document.getElementById('viewer-pages');
  const toggle = document.getElementById('btn-page-list');
  const scroll = document.getElementById('viewer-pages-scroll');
  const rowsHost = document.getElementById('viewer-pages-rows');
  const mode = document.getElementById('viewer-pages-mode');
  const first = document.getElementById('viewer-pages-first');
  const direction = document.getElementById('viewer-pages-direction');
  const showHiddenToggle = document.getElementById('viewer-pages-show-hidden');
  const thumbnailSettings = document.getElementById('viewer-pages-thumbnail-settings');
  const thumbnailSize = document.getElementById('viewer-pages-thumbnail-size');
  const thumbnailFit = document.getElementById('viewer-pages-thumbnail-fit');
  const defaultThumbnailSize = Number(thumbnailSize.defaultValue);
  let savedThumbnailSize = defaultThumbnailSize;
  const grip = document.getElementById('viewer-pages-resize');
  const status = document.getElementById('viewer-pages-status');
  const folderStatus = document.getElementById('viewer-pages-load-status');
  const narrow = () => document.documentElement.dataset.toolbarDensity !== 'desktop' && matchMedia('(max-width: 820px)').matches;
  const THUMBNAIL_MAX_ASPECT_HEIGHT = 1.5;
  const THUMBNAIL_ROW_EXTRA = 32;
  // EPUBは縮小画像ではなく本の目次（nav / NCX、無ければ章の一覧）を1行ずつ出す（viewer-epub.js）。
  const EPUB_ROW_HEIGHT = 30;
  let rowHeight = EPUB_ROW_HEIGHT;
  let drawnVersion = -1, drawnBegin = -1, drawnEnd = -1;
  const isEpub = () => !!Scene.isEpub?.() && !!window.MeldexViewerEpub?.isReady?.();
  const heading = pane.querySelector('.viewer-pages-header strong');
  function epubEntries() {
    const toc = window.MeldexViewerEpub.toc();
    const items = Scene.getItems();
    if (toc.length) return toc.map(entry => ({ ...entry, spine: window.MeldexViewerEpub.spineIndexOf(entry.href) }));
    return items.map((item, index) => ({ label: item.name || ('章 ' + (index + 1)), href: '', fragment: '', depth: 0, spine: index }));
  }
  function epubCurrentRow(entries) {
    const current = Scene.getIndex();
    let row = 0;
    entries.forEach((entry, index) => { if (entry.spine >= 0 && entry.spine <= current) row = index; });
    return row;
  }
  function syncEpub(reveal) {
    const entries = source && signature.startsWith('epub:') && !reveal && source.length ? source : epubEntries();
    const nextSignature = 'epub:' + entries.length + ':' + Scene.getIndex();
    rowHeight = EPUB_ROW_HEIGHT;
    rowsHost.style.setProperty('--viewer-row-height', rowHeight + 'px');
    rowsHost.style.removeProperty('--viewer-grid-width');
    if (heading) heading.textContent = '目次';
    if (source !== entries || signature !== nextSignature) {
      source = entries; signature = nextSignature;
      groups = entries.map((_, index) => [index]);
      indexRows = [];
      rowsHost.style.height = groups.length * rowHeight + 'px';
      version++;
    }
    const top = epubCurrentRow(entries) * rowHeight;
    if (reveal || top < scroll.scrollTop || top + rowHeight > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = Math.max(0, top - rowHeight * 2);
    schedule();
  }
  function makeEpubCell(index) {
    const entry = source[index];
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'note-toc-item viewer-page-item viewer-epub-toc-item';
    button.dataset.index = index;
    button.style.paddingInlineStart = (8 + Math.min(6, entry.depth || 0) * 12) + 'px';
    button.setAttribute('aria-current', epubCurrentRow(source) === index ? 'page' : 'false');
    button.title = entry.label; button.textContent = entry.label;
    button.onclick = () => {
      Scene.pause();
      if (entry.href) window.MeldexViewerEpub.goToHref(entry.href + (entry.fragment ? '#' + entry.fragment : ''));
      else window.MeldexViewerEpub.goToChapter(entry.spine);
      if (narrow()) setVisible(false);
    };
    return button;
  }
  let identity = '', source = null, signature = '', groups = [], indexRows = [];
  let scrollTargetItems = null, scrollTargetKey = '';
  let showHiddenPages = false;
  let displayOrdinal = [];
  let visible = false, width = 200, frame = 0, version = 0, rendering = false;
  let thumbnailColumns = 0;
  let documentRef = null;
  let extraEntries = [], folderEntries = [], folderRequest = null;
  async function loadFolder() {
    if (!visible || !Scene.canListFolder() || folderRequest) return;
    const requestIdentity = identity;
    folderRequest = { identity };
    try {
      const entries = await window.MeldexViewerSceneUtils.fetchJsonChecked('/api/browse?path=' + encodeURIComponent(Scene.getFolderPath()) + '&all_files=true');
      if (requestIdentity !== identity) return;
      folderEntries = entries.filter(entry => entry.type !== 'folder' && !entry.is_dir);
      signature = ''; sync();
    } catch (_) {
      if (requestIdentity === identity) {
        folderStatus.textContent = 'ファイル一覧を読み込めませんでした。';
        const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '再試行';
        retry.onclick = () => { folderStatus.replaceChildren(); folderRequest = null; loadFolder(); };
        folderStatus.appendChild(retry);
      }
    }
  }
  const cache = new Map(); // At most 64 small previews; never full-size PDF pages.
  // 画像・動画のサムネイルの縦横比と表示用URL。ページを移るたびに行を作り直しても、作った直後から
  // 正しい寸法・同じ画像で出す（縦横比が未確定の正方形で一瞬はみ出してから縮む「ちらつき」を出さない）。
  const thumbnailAspects = new Map();
  const thumbnailUrls = new Map();
  function rememberThumbnail(map, key, value) {
    if (!key) return;
    map.delete(key); map.set(key, value);
    if (map.size > 512) map.delete(map.keys().next().value);
  }
  function save(patch) {
    const ok = Scene.savePageSettings(patch);
    status.textContent = ok ? '' : '表示設定を保存できませんでした。もう一度操作してください';
    return ok;
  }
  let applied = null;
  function layout() {
    // 値が変わらない時は書き換えない。画面全体の幅の指定を書き換えると、閉じたままでも
    // 起動直後に見た目の再計算が走り、最初の画像の表示が遅れる。
    const key = visible + ':' + width;
    if (applied === key) return;
    applied = key;
    pane.hidden = !visible;
    toggle.setAttribute('aria-expanded', String(visible));
    if (visible || document.body.style.getPropertyValue('--viewer-page-list-width')) {
      document.body.style.setProperty('--viewer-page-list-width', width + 'px');
    }
    document.body.classList.toggle('viewer-pages-open', visible);
    grip.setAttribute('aria-valuenow', String(width));
    // viewer-resize observes the actual display size once, after layout.
  }
  function setVisible(value) {
    if (!save({ visible: value })) return false;
    visible = value;
    layout();
    if (visible) sync(true);
    else toggle.focus({ preventScroll: true });
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
  }
  function resizeThumbnails() {
    if (!visible || isEpub()) return;
    const columns = mode.value === 'spread' ? 2 : 1;
    thumbnailColumns = columns;
    const gridWidth = thumbnailFit.checked ? scroll.clientWidth : Number(thumbnailSize.value) * columns;
    const height = Math.ceil(gridWidth / columns * THUMBNAIL_MAX_ASPECT_HEIGHT);
    rowsHost.style.setProperty('--viewer-grid-width', gridWidth + 'px');
    rowsHost.style.setProperty('--viewer-thumbnail-height', height + 'px');
    const nextRowHeight = height + THUMBNAIL_ROW_EXTRA;
    if (rowHeight !== nextRowHeight) {
      const anchor = scroll.scrollTop / rowHeight;
      rowHeight = nextRowHeight;
      rowsHost.style.setProperty('--viewer-row-height', rowHeight + 'px');
      rowsHost.style.height = groups.length * rowHeight + 'px';
      scroll.scrollTop = anchor * rowHeight;
    }
  }
  function sync(reveal = false) {
    const nextIdentity = Scene.preferenceIdentity();
    if (identity !== nextIdentity) {
      identity = nextIdentity;
      const saved = prefs.read(identity);
      thumbnailSize.value = Number.isFinite(saved.thumbnailSize) ? saved.thumbnailSize : defaultThumbnailSize;
      savedThumbnailSize = Number(thumbnailSize.value);
      thumbnailColumns = 0;
      thumbnailFit.checked = saved.thumbnailFit !== false;
      thumbnailSize.disabled = thumbnailFit.checked;
      showHiddenPages = false;
      if (showHiddenToggle) showHiddenToggle.checked = false;
      window.GBUI?.refreshRangeFill(thumbnailSize);
      visible = saved.visible === true;
      width = Number.isFinite(saved.width) ? Math.max(160, Math.min(480, saved.width)) : 200;
      // 閉じている間は位置を読み書きしない（読むだけで配置の計算が走る）。開く時に先頭へ戻す。
      if (visible) scroll.scrollTop = 0;
      extraEntries = []; folderEntries = []; folderRequest = null;
      folderStatus.replaceChildren(); status.replaceChildren();
      layout();
      reveal = true;
    }
    mode.value = Scene.getMode();
    first.value = Scene.getFirstSide();
    direction.value = Scene.getDirection();
    first.disabled = mode.value === 'single';
    if (!visible) {
      // 閉じている間はページの組み分けを作らない。開いた時に作り直す（起動直後の最初の画像を待たせない）。
      source = null;
      scrollTargetItems = null; scrollTargetKey = '';
      return;
    }
    const epub = isEpub();
    thumbnailSettings.hidden = epub;
    if (epub) { syncEpub(reveal); return; }
    // 幅の変化はResizeObserver、設定の変更は各入力で反映する。
    // ページの位置や寸法の通知ごとに同じ幅を読み、本文の配置を強制し直さない。
    if (thumbnailColumns !== (mode.value === 'spread' ? 2 : 1)) resizeThumbnails();
    if (heading && heading.textContent !== 'ページ一覧') heading.textContent = 'ページ一覧';
    const items = Scene.getItems();
    const names = new Set(items.map(item => item.name));
    extraEntries = folderEntries.filter(entry => !names.has(entry.name));
    const nextSignature = mode.value + ':' + (Scene.getDirection?.() || '') + ':' + first.value + ':' + Scene.getIndex() + ':' + items.map((item, index) => item.w + 'x' + item.h + (item._viewerAspectHint > 1 ? 'p' : '') + (Scene.isPdfPageHidden(index) ? 'h' : '')).join(',') + ':' + extraEntries.length;
    if (source !== items || signature !== nextSignature) {
      source = items; signature = nextSignature;
      groups = []; indexRows = []; displayOrdinal = [];
      if (Scene.isPdf() && showHiddenPages) {
        // 復元モードは通常ページを混ぜず、非表示ページだけを物理番号で並べる。
        items.forEach((_, n) => {
          if (Scene.isPdfPageHidden(n)) {
            indexRows[n] = groups.length;
            groups.push([n]);
          }
        });
      } else {
        const visited = new Set();
        let ordinal = 0;
        for (let i = 0; i < items.length; i++) {
          if (Scene.isPdf() && Scene.isPdfPageHidden(i)) continue;
          if (visited.has(i)) continue;
          const physicalGroup = Scene.getGroup(i).filter(n => n >= 0 && n < items.length);
          let group = physicalGroup.filter(n => !visited.has(n) && (!Scene.isPdf() || !Scene.isPdfPageHidden(n)));
          if (!group.length) group = [i];
          if (i < Scene.getIndex() && group.includes(Scene.getIndex())) group = group.filter(n => n < Scene.getIndex());
          if (group.length) {
            group.forEach(n => { indexRows[n] = groups.length; });
            groups.push(group);
            group.forEach(n => { visited.add(n); displayOrdinal[n] = ++ordinal; });
          }
        }
      }
      extraEntries.forEach((_, i) => groups.push([items.length + i]));
      // Keep complete spread groups together while sorting all folder files naturally.
      if (!Scene.isPdf()) {
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        groups.sort((a, b) => collator.compare((items[a[0]] || extraEntries[a[0] - items.length]).name, (items[b[0]] || extraEntries[b[0] - items.length]).name));
        groups.forEach((group, row) => group.forEach(n => { if (n < items.length) indexRows[n] = row; }));
      }
      rowsHost.style.height = groups.length * rowHeight + 'px';
      version++;
    }
    if (documentRef !== Scene.getPdfDocument()) {
      documentRef = Scene.getPdfDocument(); cache.clear(); version++;
    }
    if (visible) {
      const top = (indexRows[Scene.getIndex()] || 0) * rowHeight;
      const targetKey = [Scene.getIndex(), top, mode.value, first.value, direction.value].join(':');
      // 同じページの寸法通知では、目次を再計測したり閲覧中のスクロールを戻したりしない。
      if (reveal || scrollTargetItems !== items || scrollTargetKey !== targetKey) {
        if (reveal || top < scroll.scrollTop || top + rowHeight > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = top;
        scrollTargetItems = items; scrollTargetKey = targetKey;
      }
      schedule();
      loadFolder();
    }
  }
  function setThumbnailAspect(preview, width, height) {
    if (width > 0 && height > 0) preview.parentElement.style.setProperty('--viewer-thumbnail-aspect', width / height);
  }
  function showThumbnail(preview, canvas) {
    setThumbnailAspect(preview, canvas.width, canvas.height);
    preview.onclick = null;
    preview.replaceChildren(canvas);
  }
  // フォルダの画像の見開き: 寸法がまだ分からない画像は、縮小画像の縦横比を組み分けに使う（viewer-scene-utils の isPortrait）。
  // 縦横比が新しく分かったら、少し待ってまとめて組み分けし直す（1枚ごとに並べ直さない）。
  let regroupTimer = 0;
  function noteAspectHint(item, width, height) {
    if (!item || item.type !== 'image' || (item.w > 0 && item.h > 0) || !(width > 0 && height > 0)) return;
    const hint = height / width;
    if (item._viewerAspectHint === hint) return;
    const changed = (item._viewerAspectHint > 1) !== (hint > 1);
    item._viewerAspectHint = hint;
    if (!changed || mode.value === 'single') return;
    clearTimeout(regroupTimer);
    regroupTimer = setTimeout(() => { regroupTimer = 0; if (visible) sync(); }, 120);
  }
  // 見開き表示では、見えている行の少し先まで縦横比だけを先に調べる（行が後から2枚組に変わって並びがずれるのを減らす）。
  const hintQueue = new Set();
  let hintWorkers = 0;
  function prefetchAspectHints(fromRow, toRow) {
    if (mode.value === 'single' || Scene.isPdf() || isEpub() || !source) return;
    for (let row = Math.max(0, fromRow); row < Math.min(groups.length, toRow); row++) {
      for (const n of groups[row] || []) {
        const item = source[n];
        if (item && item.type === 'image' && !(item.w > 0 && item.h > 0) && item._viewerAspectHint == null && item.path) hintQueue.add(item);
      }
    }
    while (hintWorkers < 3 && hintQueue.size) {
      hintWorkers++;
      (async () => {
        try {
          while (hintQueue.size && visible) {
            const item = hintQueue.values().next().value;
            hintQueue.delete(item);
            if (item._viewerAspectHint != null || (item.w > 0 && item.h > 0)) continue;
            const thumbnail = window.MeldexStandaloneNative || /^(?:blob:|data:)/i.test(item.path || '') ? item.url
              : '/api/thumbnail?path=' + encodeURIComponent(item.path) + '&size=160';
            const known = thumbnailAspects.get(item.path || item.url || thumbnail);
            if (known) { noteAspectHint(item, known[0], known[1]); continue; }
            let url = thumbnailUrls.get(thumbnail);
            if (!url) {
              const info = await Promise.resolve(window.MeldexPwaFileUrl?.ensureDisplayUrl?.(thumbnail)).catch(() => null);
              url = info?.url || thumbnail;
              if (!/^blob:/i.test(url)) rememberThumbnail(thumbnailUrls, thumbnail, url);
            }
            const probe = new Image();
            probe.decoding = 'async';
            const ok = await new Promise(resolve => { probe.onload = () => resolve(true); probe.onerror = () => resolve(false); probe.src = url; });
            if (ok && probe.naturalWidth > 0) {
              rememberThumbnail(thumbnailAspects, item.path || item.url || thumbnail, [probe.naturalWidth, probe.naturalHeight]);
              noteAspectHint(item, probe.naturalWidth, probe.naturalHeight);
            } else item._viewerAspectHint = 0;
          }
        } finally { hintWorkers--; }
      })();
    }
  }
  function makeCell(index) {
    const item = source[index] || extraEntries[index - source.length];
    const extra = index >= source.length;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'note-toc-item viewer-page-item';
    button.dataset.index = index;
    const current = Scene.getGroup(Scene.getIndex()).includes(index);
    button.setAttribute('aria-current', current ? 'page' : 'false');
    const hidden = Scene.isPdfPageHidden(index);
    const hiddenRestore = Scene.isPdf() && showHiddenPages && hidden;
    const label = Scene.isPdf() ? (hiddenRestore ? '非表示ページ' : 'ページ ' + (displayOrdinal[index] || index + 1)) : item.name || item.path;
    const displayLabel = hiddenRestore ? 'このページを再表示' : (hidden ? label + '（非表示）' : label);
    button.title = displayLabel; button.setAttribute('aria-label', displayLabel);
    button.classList.toggle('viewer-page-hidden', hidden);
    const figure = document.createElement('span'); figure.className = 'viewer-page-figure';
    const preview = document.createElement('span'); preview.className = 'viewer-page-preview';
    figure.appendChild(preview);
    if (Scene.isPdf()) {
      const cached = cache.get(index);
      if (cached) showThumbnail(preview, cached);
      else { preview.textContent = 'PDF'; button.dataset.pending = 'true'; }
    } else if ((!extra && item.type === 'image') || item.type === 'video') {
      const image = document.createElement('img'); image.loading = 'lazy'; image.alt = '';
      const thumbnail = item.type === 'video' ? '/api/thumbnail?path=' + encodeURIComponent(item.path) + '&size=160'
        : window.MeldexStandaloneNative || /^(?:blob:|data:)/i.test(item.path || '') ? item.url
        : '/api/thumbnail?path=' + encodeURIComponent(item.path) + '&size=160';
      let posterStarted = false;
      const startVideoPoster = () => {
        const browserDataMode = !!window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
        if (posterStarted || item.type !== 'video' || !item.url || browserDataMode || !image.isConnected) {
          if (image.isConnected && item.type !== 'video') preview.textContent = '画像';
          return;
        }
        posterStarted = true;
        // Shell/キャッシュが使えない環境では、表示対象の動画から最初の1枚だけを
        // 取り出す。動画本体を目次へ埋め込まず、失敗時は従来のアイコンへ戻す。
        const video = document.createElement('video');
        video.preload = 'metadata'; video.muted = true; video.playsInline = true;
        let finished = false;
        const cleanup = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timeout);
          video.removeAttribute('src');
          try { video.load(); } catch (_) {}
        };
        const timeout = setTimeout(() => {
          cleanup();
          if (image.isConnected) preview.textContent = '▶ 動画';
        }, 8000);
        video.onloadeddata = () => {
          try {
            const width = video.videoWidth, height = video.videoHeight;
            if (!width || !height || !image.isConnected) throw new Error('動画の寸法を取得できません');
            const canvas = document.createElement('canvas');
            const scale = Math.min(160 / width, 160 / height, 1);
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
            image.src = canvas.toDataURL('image/png');
          } catch (_) { if (image.isConnected) preview.textContent = '▶ 動画'; }
          cleanup();
        };
        video.onerror = () => { cleanup(); if (image.isConnected) preview.textContent = '▶ 動画'; };
        video.src = item.url;
      };
      const aspectKey = item.path || item.url || thumbnail;
      const knownAspect = thumbnailAspects.get(aspectKey);
      if (knownAspect) { setThumbnailAspect(preview, knownAspect[0], knownAspect[1]); if (!extra) noteAspectHint(item, knownAspect[0], knownAspect[1]); }
      else if (item.type === 'image' && item.w > 0 && item.h > 0) setThumbnailAspect(preview, item.w, item.h);
      const knownUrl = thumbnailUrls.get(thumbnail);
      if (knownUrl) image.src = knownUrl;
      else {
        Promise.resolve(window.MeldexPwaFileUrl?.ensureDisplayUrl?.(thumbnail)).then(info => {
          const url = info?.url || thumbnail;
          // 一時URL（blob:）は解放されることがあるので覚えない（縦横比は覚えるので寸法は変わらない）
          if (!/^blob:/i.test(url)) rememberThumbnail(thumbnailUrls, thumbnail, url);
          if (image.isConnected) image.src = url;
        }).catch(startVideoPoster);
      }
      image.onload = () => {
        if (image.naturalWidth > 0 && image.naturalHeight > 0) rememberThumbnail(thumbnailAspects, aspectKey, [image.naturalWidth, image.naturalHeight]);
        setThumbnailAspect(preview, image.naturalWidth, image.naturalHeight);
        if (!extra) noteAspectHint(item, image.naturalWidth, image.naturalHeight);
      };
      image.onerror = () => item.type === 'video' ? startVideoPoster() : (preview.textContent = '画像');
      preview.appendChild(image);
    } else preview.textContent = item.type === 'video' ? '▶ 動画' : item.type === 'audio' ? '♪ 音声' : /\.pdf$/i.test(item.name) ? 'PDF' : 'ファイル';
    const text = document.createElement('span'); text.className = 'viewer-page-label';
    text.textContent = Scene.isPdf() ? (hiddenRestore ? '非表示' : 'p' + (displayOrdinal[index] || index + 1)) : displayLabel;
    figure.appendChild(text);
    button.appendChild(figure);
    // ページの編集（PDFだけ）の選択の印・ドラッグ・説明を付ける（viewer-page-edit.js）
    if (!hiddenRestore) window.MeldexViewerPageEdit?.decorateCell?.(button, index, { pdf: Scene.isPdf(), extra });
    button.onclick = async () => {
      if (hidden) {
        if (hiddenRestore && Scene.setPdfPagesHidden([index], false)) {
          const remainingHidden = source.some((_, n) => n !== index && Scene.isPdfPageHidden(n));
          if (!remainingHidden) {
            showHiddenPages = false;
            if (showHiddenToggle) showHiddenToggle.checked = false;
          }
          signature = ''; source = null; version++;
          sync(true);
        } else {
          Scene.flashStatus('目次の設定から「非表示ページを復元」をオンにしてください');
        }
        return;
      }
      Scene.pause();
      if (!extra) Scene.goToIndex(groups[indexRows[index]]?.[0] ?? index);
      else if (/\.pdf$/i.test(item.name)) await Scene.reopenWithUrl('viewer.html?pdf=' + encodeURIComponent(item.path));
      else if (window.parent !== window && window.parent.GBSubPanel && window.parent.GBLinkRouter) {
        window.parent.GBSubPanel.open(window.parent.GBLinkRouter.resolve(item.path, { label: item.name }));
      } else if (window.MeldexStandaloneNative) {
        try {
          await window.MeldexStandaloneNative.loadFeature('integration');
          await window.MeldexStandaloneParity.openTarget({ path: item.path, type: item.type }, 'main', { expectedRoot: Scene.currentRootPath() });
        } catch (error) { Scene.flashStatus('ファイルを開けませんでした: ' + error.message); }
      } else Scene.flashStatus('この形式はMeldex本体の対応アプリで開いてください');
      if (narrow()) setVisible(false);
    };
    return button;
  }
  function draw() {
    if (!visible || !source) return;
    const focused = document.hasFocus() && rowsHost.contains(document.activeElement) ? document.activeElement.closest?.('.viewer-page-item') : null;
    const focusedIndex = focused?.dataset.index;
    const begin = Math.max(0, Math.floor(scroll.scrollTop / rowHeight) - 1);
    const end = Math.min(groups.length, begin + Math.ceil(scroll.clientHeight / rowHeight) + 3);
    if (drawnVersion === version && drawnBegin === begin && drawnEnd === end) { pump(); return; }
    // 内容が同じ（版が同じ）なら、描いてある行はそのまま使い、範囲から外れた行の削除と新しい行の追加だけを行う。
    // 目次の幅を変える間（フィット時はサムネイルの高さも変わる）に全行を作り直すと、縮小画像が
    // 読み込み直しになって点滅していた（2026-12-03）。行の位置は行の高さの変数で決まるので作り直しは要らない。
    prefetchAspectHints(begin, end + 12);
    const reuse = drawnVersion === version;
    drawnVersion = version; drawnBegin = begin; drawnEnd = end;
    if (reuse) {
      for (const [index, row] of drawnRows) {
        if (index < begin || index >= end || !row.isConnected) { row.remove(); drawnRows.delete(index); }
      }
      for (let i = begin; i < end; i++) {
        if (drawnRows.has(i)) continue;
        const row = makeRow(i);
        drawnRows.set(i, row);
        let next = null;
        for (let j = i + 1; j < end && !next; j++) next = drawnRows.get(j) || null;
        rowsHost.insertBefore(row, next);
      }
      pump();
      return;
    }
    drawnRows.clear();
    const fragment = document.createDocumentFragment();
    for (let i = begin; i < end; i++) {
      const row = makeRow(i);
      drawnRows.set(i, row);
      fragment.appendChild(row);
    }
    rowsHost.replaceChildren(fragment);
    // 現在の行や縮小画像の更新で、Deleteなどの入力先を失わない。外の操作面からは奪わない。
    if (focusedIndex != null) rowsHost.querySelector('.viewer-page-item[data-index="' + Number(focusedIndex) + '"]')?.focus({ preventScroll: true });
    pump();
  }
  const drawnRows = new Map();
  function makeRow(i) {
    const row = document.createElement('div'); row.className = 'viewer-page-row'; row.style.top = 'calc(var(--viewer-row-height) * ' + i + ')';
    if (signature.startsWith('epub:')) {
      row.classList.add('viewer-epub-toc-row');
      row.appendChild(makeEpubCell(i));
      return row;
    }
    const group = groups[i];
    // 見開き＋左へ（右から左へめくる）は、本文と同じく最初のページを右に置く。
    const rightToLeft = mode.value !== 'single' && Scene.getDirection?.() === 'left';
    const order = rightToLeft ? [...group].reverse() : group;
    if (mode.value !== 'single') {
      row.classList.add('viewer-page-spread');
      if (group.length === 1 && group[0] < source.length) row.dataset.firstSide = group[0] === 0 ? first.value : (rightToLeft ? 'right' : 'left');
    }
    order.forEach(n => row.appendChild(makeCell(n)));
    return row;
  }
  // 本文のページを描き始めたら、描いている途中のサムネイルを止めて手を譲る（viewer-scene.js が知らせる）。
  let activeThumbnailTask = null;
  let thumbnailBodyGeneration = 0;
  window.addEventListener('viewer-pdf-busy', () => { thumbnailBodyGeneration++; try { activeThumbnailTask?.cancel(); } catch (_) {} });
  async function pump() {
    if (rendering || !visible || !documentRef) return;
    rendering = true;
    try {
      while (visible) {
        const cell = rowsHost.querySelector('[data-pending="true"]');
        if (!cell) break;
        // 本文のページを描いている間は待つ。サムネイルもページ全体の画像を読み解くため、
        // 先に描くと、まだ見ていないページへ移った時の表示が遅れていた（2026-11-27）。
        // 本文の描画完了だけでなく、その画面更新を先に通す。直後の縮小画像の
        // 読解・配置が本文の最初の表示を待たせないよう、別フレームへ譲る。
        let bodyGeneration;
        do {
          bodyGeneration = thumbnailBodyGeneration;
          await Scene.whenPdfIdle?.();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        } while (visible && bodyGeneration !== thumbnailBodyGeneration);
        if (!visible || cell.dataset.pending !== 'true' || !cell.isConnected) continue;
        cell.dataset.pending = 'working';
        const index = Number(cell.dataset.index), stamp = version, doc = documentRef;
        try {
          const page = await doc.getPage(index + 1);
          if (stamp !== version || !visible || !cell.isConnected) continue;
          const natural = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: Math.min(240 / natural.width, 360 / natural.height) });
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
          const task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
          activeThumbnailTask = task;
          try {
            await task.promise;
          } catch (error) {
            // 本文の描画を優先して取り消した時は、後で描き直す（失敗の表示にしない）。
            if (error?.name === 'RenderingCancelledException') { cell.dataset.pending = 'true'; continue; }
            throw error;
          } finally {
            if (activeThumbnailTask === task) activeThumbnailTask = null;
          }
          if (stamp !== version || !visible) continue;
          cache.set(index, canvas);
          if (cache.size > 64) cache.delete(cache.keys().next().value);
          if (cell.isConnected) {
            // 描き終えたら「描画中」の印を外す（残すと、描き終えた行が描画中のままに見える）
            delete cell.dataset.pending;
            showThumbnail(cell.querySelector('.viewer-page-preview'), canvas);
          }
          else {
            const current = rowsHost.querySelector('.viewer-page-item[data-index="' + index + '"] .viewer-page-preview');
            if (current) {
              delete current.closest('.viewer-page-item').dataset.pending;
              showThumbnail(current, canvas);
            }
          }
        } catch (_) {
          if (cell.isConnected) {
            const preview = cell.querySelector('.viewer-page-preview');
            preview.textContent = '再試行';
            preview.onclick = e => { e.stopPropagation(); cell.dataset.pending = 'true'; pump(); };
          }
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    } finally { rendering = false; }
  }
  toggle.onclick = () => setVisible(!visible);
  toggle.addEventListener('mousedown', e => e.preventDefault());
  document.getElementById('viewer-pages-close').onclick = () => setVisible(false);
  // 選んで閉じたら選択欄からフォーカスを外し、続く矢印キーをページ送りにする（表示モードを変えない）。
  mode.onchange = () => { Scene.setMode(mode.value); sync(true); window.MeldexViewerControls?.releaseViewSelect?.(mode); };
  first.onchange = () => { Scene.setFirstSide(first.value); sync(true); window.MeldexViewerControls?.releaseViewSelect?.(first); };
  direction.onchange = () => { Scene.setDirection(direction.value); sync(true); window.MeldexViewerControls?.releaseViewSelect?.(direction); };
  thumbnailFit.onchange = () => {
    const next = thumbnailFit.checked;
    if (!save({ thumbnailFit: next })) thumbnailFit.checked = !next;
    thumbnailSize.disabled = thumbnailFit.checked;
    resizeThumbnails();
    schedule();
  };
  showHiddenToggle?.addEventListener('change', () => {
    showHiddenPages = showHiddenToggle.checked;
    // 復元一覧を選んだ直後に設定ポップアップがサムネイルを覆わないよう閉じる。
    const settingsPopup = document.getElementById('viewer-pages-settings-popup');
    const settingsToggle = document.getElementById('viewer-pages-settings-toggle');
    if (settingsPopup?.hidden === false) {
      settingsPopup.hidden = true;
      settingsToggle?.setAttribute('aria-expanded', 'false');
      settingsToggle?.setAttribute('aria-label', '目次の設定を開く');
      if (settingsToggle) settingsToggle.title = '目次の設定';
    }
    signature = '';
    source = null;
    version++;
    sync(true);
  });
  thumbnailSize.oninput = () => { resizeThumbnails(); schedule(); };
  thumbnailSize.onchange = () => {
    const next = Number(thumbnailSize.value);
    if (save({ thumbnailSize: next })) savedThumbnailSize = next;
    else {
      thumbnailSize.value = savedThumbnailSize;
      window.GBUI?.refreshRangeFill(thumbnailSize);
      resizeThumbnails();
      schedule();
    }
  };
  scroll.addEventListener('scroll', schedule, { passive: true });
  pane.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); setVisible(false); } });
  function resize(value, persist) {
    const next = Math.max(160, Math.min(480, value));
    if (persist && !save({ width: next })) return false;
    width = next; layout();
  }
  grip.onpointerdown = e => {
    if (narrow()) return;
    e.preventDefault(); // 目次のページはドラッグで並べ替えられるため、幅の変更をページのドラッグにしない
    grip.setPointerCapture(e.pointerId);
    const start = e.clientX, initial = width;
    grip.onpointermove = event => resize(initial + event.clientX - start, false);
    grip.onpointerup = grip.onpointercancel = () => {
      grip.onpointermove = null;
      if (!save({ width })) { width = initial; layout(); }
    };
  };
  grip.onkeydown = e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); e.stopPropagation(); resize(width + (e.key === 'ArrowLeft' ? -16 : 16), true);
    }
  };
  new ResizeObserver(() => { resizeThumbnails(); schedule(); }).observe(scroll);
  window.addEventListener('viewer-page-state', () => sync());
  window.addEventListener('viewer-page-settings-save', e => {
    status.textContent = e.detail.ok ? '' : '表示設定を保存できませんでした。もう一度操作してください';
  });
  window.addEventListener('resize', layout);
  // ページの編集の後など、目次を描き直す入口
  window.MeldexViewerPageList = Object.freeze({
    redraw() { signature = ''; source = null; cache.clear(); version++; sync(); },
    isVisible: () => visible,
    setVisible,
    rowsHost, scroll,
  });
  Scene.ready.then(() => sync(true));
})();
