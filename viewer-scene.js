/* viewer-scene.js — Meldexビューワーのコアエンジン（画像/PDF読み込み・表示状態・ズーム/パン/
   回転/反転・スライドショー・HUD・フォルダナビゲーション）。計画: viewer-stability-common-ui-gap-fix-plan-2026-08-04.md。
   分割元: viewer.html。PDF描画責務は viewer-pdf-renderer.js へ分離済み。関連: viewer-scene-utils.js
   （純粋ヘルパー）/ viewer-controls.js・viewer-context-menu.js（入力配線、本ファイルへ発呼のみ）/
   viewer-annotations.js（アノテート、本ファイルへコールバック登録）。公開: window.MeldexViewerScene。
   `viewer-layout-resize` / notifyResize() は寸法変更通知を受けて再フィット・状態復元する。 */
(function () {
  'use strict';

  const Utils = window.MeldexViewerSceneUtils;
  const API = Utils.API;

  const params = new URLSearchParams(location.search);
  let autoplay = params.get('autoplay') === '1';
  let folderPath = (params.get('folder') || '').replace(/\\/g, '/');
  let pdfPath = params.get('pdf') || '';
  let singleFile = params.get('file') || '';  // 単一ファイル表示
  // EPUB（DRMなし）。本体の各入口はPDFと同じ経路（?pdf=）で開くため、拡張子で見分ける（viewer-epub.js）。
  let epubPath = params.get('epub') || '';
  let sheetContextId = params.get('sheetContext') || ''; // iframe再利用の開き直し要求で更新されうる
  const archiveDisplayPath = Utils.archiveDisplayPath;
  if (archiveDisplayPath) {
    if (/\.pdf$/i.test(Utils.archiveMember)) pdfPath = archiveDisplayPath;
    else if (Utils.isEpubPath(Utils.archiveMember)) epubPath = archiveDisplayPath;
    else singleFile = archiveDisplayPath;
  }
  ({ pdfPath, singleFile, epubPath } = Utils.normalizeEpubTarget({ pdfPath, singleFile, epubPath }));
  let multiFilePaths = Utils.parseFilesParam(); // 複数ファイル
  // Windows版Meldex Viewerの作業範囲（開いているフォルダの絶対パス）。前後のフォルダ移動で切り替わる。
  let nativeRoot = '';
  let isPdf = false;
  let isEpub = false;
  let isSingle = false;
  let isMulti = false;

  function refreshViewerModeFlags() {
    isPdf = !!pdfPath;
    isEpub = !isPdf && !!epubPath;
    isSingle = !!singleFile;
    isMulti = multiFilePaths.length > 0;
  }

  function hasExplicitViewerTarget() {
    return !!(folderPath || pdfPath || epubPath || singleFile || archiveDisplayPath || sheetContextId || multiFilePaths.length);
  }

  function applyInitialOpenPath(path) {
    const value = String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!value) return false;
    const ext = value.split('?')[0].split('#')[0].split('.').pop().toLowerCase();
    if (ext === 'pdf') pdfPath = value;
    else if (ext === 'epub') epubPath = value;
    else singleFile = value;
    refreshViewerModeFlags();
    return true;
  }

  async function prepareNativeInitialTarget() {
    const openPath = params.get('open') || params.get('path') || '';
    if (window.MeldexStandaloneNative) {
      // 単独版はページの先頭で起動情報の問い合わせを先に出している（届いていれば、起動時の重い処理より前に
      // 画像を取りに行ける）。無い時はここで問い合わせる。This lightweight endpoint does not resolve main-app source roots/tags.
      const early = window.__meldexNativeInitialConfig;
      window.__meldexNativeInitialConfig = null;
      const config = early ? await early : await (async () => {
        const response = await fetch(API + '/standalone/config', { cache: 'no-store' });
        if (!response.ok) throw new Error('ファイルの起動情報を読み込めませんでした');
        return response.json();
      })();
      nativeRoot = String(config.root || '');
      if (applyInitialOpenPath(openPath || config.initialPath)) return;
    }
    if (!hasExplicitViewerTarget() && applyInitialOpenPath(openPath)) return;
    if (hasExplicitViewerTarget() || params.get('native') !== '1') return;
    try {
      const response = await fetch(API + '/standalone/config', { cache: 'no-store' });
      if (!response.ok) return;
      const config = await response.json();
      if (applyInitialOpenPath(config?.initialPath || '')) return;
      if (config?.root) {
        folderPath = '.';
        refreshViewerModeFlags();
        return;
      }
      // 単独版の変更系APIはJSON形式の送信だけを受け付ける（本文なしのPOSTは415で拒否され、
      // ファイルを指定せずに起動した時の「開く」ダイアログが出なかった）。
      const picked = await fetch(API + '/standalone/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!picked.ok) return;
      const selected = await picked.json();
      applyInitialOpenPath(selected?.initialPath || selected?.path || '');
    } catch {}
  }

  refreshViewerModeFlags();
  // ツールバーの自動表示/非表示は viewer-controls.js の統一ロジック（マウス近接+フォーカス保持+
  // タッチ常時表示）に一本化済み。埋め込み(embed=1)専用のhover制御はここでは行わない
  // （ビューワー残課題修正計画 2026-08-04「6. ツールバーの自動表示/非表示」）。

  let items = [];
  const archiveObjectUrls = new Set();
  let idx = 0;
  let playing = false;
  let reversePlay = false;  // 逆再生
  let timer = null;
  let activeLayer = 'A';
  const storedMode = localStorage.getItem('viewer-mode');
  const PageState = window.MeldexViewerPageState;
  // 表示モード（single=単ページ / spread=見開き）と進む方向（up / down / left / right）。
  // 進む方向は矢印キー・メニューの表記・見開きの並び順を決める（2026-11-27 利用者の依頼）。
  let { mode, direction } = PageState.resolve({}, storedMode);
  let firstSide = 'left';
  // 1枚ずらし（見開きの組を全体で1ページずらす）。開いている間だけの表示状態で、保存しない。
  // 開くファイル・表示モード・開始ページを変えたら元へ戻す。
  let pairShift = 0;
  let hiddenPdfPages = new Set();
  let visiblePdfPages = null;
  function pdfVisibilityKey() {
    return (pdfDoc?.fingerprints?.[1] || pdfDoc?.fingerprints?.[0] || '') + ':' + items.length;
  }
  function applyPdfVisibility(indices) {
    const hidden = new Set(indices.filter(i => Number.isInteger(i) && i >= 0 && i < items.length));
    hiddenPdfPages = hidden.size < items.length ? hidden : new Set();
    visiblePdfPages = hiddenPdfPages.size ? items.map((_, i) => i).filter(i => !hiddenPdfPages.has(i)) : null;
  }
  function restorePdfVisibility() {
    const saved = PageState.read(preferenceIdentity()).pdfVisibility;
    applyPdfVisibility(saved?.key === pdfVisibilityKey() && Array.isArray(saved.hidden) ? saved.hidden : []);
  }
  // 複製は元ページの直後へ挿入されるため、非表示状態もページ対応に沿って移す。
  // 削除・移動など対応を一意に復元できない操作は呼び出し側で従来どおりリセットする。
  function remapPdfVisibilityForDuplicate(indices, operations, direction = 'forward') {
    let hidden = new Set((indices || []).filter(i => Number.isInteger(i) && i >= 0));
    const list = Array.isArray(operations) ? operations : [];
    const ordered = direction === 'backward' ? [...list].reverse() : list;
    for (const operation of ordered) {
      if (operation?.op !== 'duplicate' || !Array.isArray(operation.pages)) return null;
      const pages = [...new Set(operation.pages.filter(i => Number.isInteger(i) && i >= 0))]
        .sort((a, b) => direction === 'backward' ? a - b : b - a);
      for (const page of pages) {
        if (direction === 'backward') {
          const sourceHidden = hidden.has(page);
          const next = new Set([...hidden]
            .filter(index => index !== page + 1)
            .map(index => index > page + 1 ? index - 1 : index));
          if (sourceHidden) next.add(page);
          hidden = next;
        } else {
          const next = new Set([...hidden].map(index => index > page ? index + 1 : index));
          if (hidden.has(page)) next.add(page + 1);
          hidden = next;
        }
      }
    }
    return [...hidden].sort((a, b) => a - b);
  }
  function setPdfPagesHidden(indices, hide) {
    if (!isPdf || !pdfDoc) return false;
    const hidden = new Set(hiddenPdfPages);
    indices.forEach(i => hide ? hidden.add(i) : hidden.delete(i));
    if (hidden.size >= items.length) {
      flashStatus('表示するページを少なくとも1ページ残してください');
      return false;
    }
    const pages = [...hidden];
    if (!savePageSettings({ pdfVisibility: { key: pdfVisibilityKey(), hidden: pages } })) return false;
    applyPdfVisibility(pages);
    void showGroup(idx);
    notifyPageState();
    return true;
  }
  function visiblePdfIndex(index) {
    if (!visiblePdfPages) return index;
    const next = visiblePdfPages.findIndex(page => page >= index);
    return next < 0 ? visiblePdfPages.length - 1 : next;
  }
  function goToVisiblePdfOrdinal(position) {
    if (!isPdf || !visiblePdfPages) return goToIndex(position);
    const target = visiblePdfPages[Math.max(0, Math.min(visiblePdfPages.length - 1, Number(position) || 0))];
    return showGroup(target);
  }
  // 見開きで右から左へめくるか（進む方向「左へ」）。最初のページを右に置く。
  function rightToLeft() { return mode !== 'single' && direction === 'left'; }
  function leadOffset() { return (PageState.leadingBlank(mode, firstSide, direction) ? 1 : 0) ^ pairShift; }
  function pdfPairStart(index) {
    const position = visiblePdfIndex(index);
    const offset = leadOffset();
    const start = mode === 'single' ? position
      : position < offset ? 0 : offset + Math.floor((position - offset) / 2) * 2;
    return visiblePdfPages?.[start] ?? start;
  }
  function preferenceIdentity() { return pdfPath || epubPath || singleFile || folderPath || sheetContextId || 'local'; }
  function savePageSettings(patch) {
    const ok = PageState.write(preferenceIdentity(), patch);
    window.dispatchEvent(new CustomEvent('viewer-page-settings-save', { detail: { ok } }));
    if (!ok) flashStatus('表示設定を保存できませんでした。もう一度操作してください');
    else reportDisplaySettingSaved();
    return ok;
  }
  function reportDisplaySettingSaved() {
    // 別の保存失敗は消さず、この設定の再試行が成功した時だけ更新する。
    if (document.getElementById('hud-status')?.textContent === '表示設定を保存できませんでした。もう一度操作してください') {
      flashStatus('表示設定を保存しました', 1500);
    }
  }
  // 設定を書けない時は表示だけ先に変えない。次の同じ操作で再試行できる。
  function saveDisplayPreference(key, value) {
    try {
      localStorage.setItem(key, value);
      reportDisplaySettingSaved();
      return true;
    } catch (_) {
      flashStatus('表示設定を保存できませんでした。もう一度操作してください', 5000);
      return false;
    }
  }
  function restorePageSettings() {
    pairShift = 0;
    const saved = PageState.read(preferenceIdentity());
    const previousDirection = direction;
    ({ mode, direction } = PageState.resolve(saved, PageState.defaultMode(preferenceIdentity(), storedMode)));
    firstSide = ['left', 'right'].includes(saved.firstSide) ? saved.firstSide : (direction === 'left' && mode !== 'single' ? 'left' : 'right');
    syncModeControls();
    if (previousDirection !== direction) notifyDirection();
  }
  function syncModeControls() {
    document.getElementById('sel-mode').value = mode;
    const directionSelect = document.getElementById('sel-direction');
    if (directionSelect) directionSelect.value = direction;
  }
  // 矢印キーの割り当て・アイコン・ショートカット表記を進む方向へ合わせる（viewer-controls.js が受ける）。
  function notifyDirection() { window.dispatchEvent(new CustomEvent('viewer-direction-change', { detail: { direction } })); }
  function pageSettingsPatch(nextMode, nextDirection, nextFirstSide) {
    return { mode: PageState.storedMode(nextMode, nextDirection), direction: nextDirection, firstSide: nextFirstSide };
  }
  function notifyPageState() { window.dispatchEvent(new CustomEvent('viewer-page-state')); }
  const storedSpeed = Number.parseFloat(localStorage.getItem('viewer-speed') || '3');
  let speed = Number.isFinite(storedSpeed) && storedSpeed >= 0.5 && storedSpeed <= 60 ? storedSpeed : 3;
  const storedFade = Number.parseInt(localStorage.getItem('viewer-fade') || '300', 10);
  let fadeMs = Number.isFinite(storedFade) && storedFade >= 0 && storedFade <= 5000 ? storedFade : 300;
  let bgBlur = localStorage.getItem('viewer-bg') !== 'false';
  const backgroundKey = 'viewer-background-color';
  const validBackground = value => /^(theme|black|white|checker|#[\da-f]{6})$/i.test(value || '');
  const storedBackground = localStorage.getItem(backgroundKey);
  let background = validBackground(storedBackground) ? storedBackground : 'theme';

  function applyBackground() {
    document.documentElement.dataset.viewerBackground = background.startsWith('#') ? 'custom' : background;
    document.documentElement.style.setProperty('--viewer-background-color', background.startsWith('#') ? background : '');
  }

  function setBackground(value) {
    if (!validBackground(value) || !saveDisplayPreference(backgroundKey, value)) return;
    background = value;
    applyBackground();
  }
  applyBackground();
  let hudVisible = localStorage.getItem('viewer-hud') === 'true';
  let zoom = 1;
  let pdfAutoFit = true;
  const storedFit = localStorage.getItem('viewer-fit');
  // 保存した設定がない時は「全体」（2026-11-27 利用者の依頼。以前は「原寸（収める）」）。
  let fitMode = ['original_contain', 'contain', 'width', 'height', 'none'].includes(storedFit) ? storedFit : 'contain';
  let flipH = false, flipV = false, rotateDeg = 0;
  let pdfDoc = null;
  let showGroupToken = 0;
  let collectionLoadToken = 0;
  let deferredSingleFileFolderRefresh = null;
  let folderItemsPending = null;
  let viewerLoadingToken = 0;
  const VIEWER_LOADING_DELAY_MS = 180;
  let viewerLoadingDelayTimer = 0;
  let targetGeneration = 0;
  let sheetContextTimer = 0;
  let retryCurrentTarget = null;

  syncModeControls();
  setFitUI(false);
  document.getElementById('speed').value = speed;
  document.getElementById('speed-label').textContent = speed.toFixed(1) + 's';
  if (!hudVisible) document.getElementById('hud').classList.add('hidden');
  document.getElementById('btn-bg').classList.toggle('active', bgBlur);
  document.getElementById('btn-hud').classList.toggle('active', hudVisible);
  document.documentElement.style.setProperty('--fade-ms', fadeMs + 'ms'); // fadeMsの初期反映

  // PDF.jsの読み込み・ページ描画は viewer-pdf-renderer.js（window.MeldexViewerPdfRenderer）へ分離済み
  // （ビューワー残課題修正計画 2026-08-04「1. 非破壊リサイズとPDF」。両ファイルを各1,000行以内にするため）。
  const PdfRenderer = window.MeldexViewerPdfRenderer;
  const viewerPreparation = (async () => {
    await prepareNativeInitialTarget();
    if (isPdf) await PdfRenderer.ensurePdfjs();
  })();

  // EPUBの部品。単独版は起動を速くするため、EPUBを開いた時に読む（standalone-native の 'epub'）。
  async function ensureEpubModule() {
    if (!window.MeldexViewerEpub && window.MeldexStandaloneNative?.loadFeature) await window.MeldexStandaloneNative.loadFeature('epub');
    if (!window.MeldexViewerEpub) throw new Error('EPUBを表示する部品を読み込めませんでした');
    return window.MeldexViewerEpub;
  }
  function epubLoadErrorMessage(error) {
    if (error?.name === 'EpubError') return error.message;
    return 'EPUBを読み込めませんでした: ' + (error?.message || error);
  }

  function pdfLoadErrorMessage(error) {
    const status = Number(error?.status);
    if (status === 401 || status === 403) return 'PDFを開く権限を確認して、もう一度お試しください。';
    if (status === 404) return 'PDFが見つかりません。保存場所を確認してください。';
    if (error?.name === 'InvalidPDFException') return 'PDFの内容を読み取れませんでした。ファイルを確認してください。';
    if (error?.name === 'PasswordException') return 'このPDFはパスワードで保護されています。開けるPDFを選んでください。';
    return 'PDFを読み込めませんでした。接続や保存先を確認して、再試行してください。';
  }

  function showViewerLoading(message = '読み込み中...') {
    clearTimeout(viewerLoadingDelayTimer);
    viewerLoadingDelayTimer = 0;
    const token = ++viewerLoadingToken;
    revealViewerLoading(message);
    return token;
  }

  // 表示中の内容があるうちの読み込み（前へ・次へ・開き直し）は、すぐ読めた時にちらつかないよう
  // 少し待ってから標準の読み込み表示（分割リング）を出す（2026-12-01 利用者の依頼）。表示は重ねるだけで
  // 寸法を変えない。何も表示していない時（最初の読み込み）はすぐに出す。
  function showViewerLoadingSoon(message = '読み込み中...') {
    if (!hasVisibleViewerContent()) return showViewerLoading(message);
    clearTimeout(viewerLoadingDelayTimer);
    const token = ++viewerLoadingToken;
    viewerLoadingDelayTimer = setTimeout(() => {
      viewerLoadingDelayTimer = 0;
      if (token === viewerLoadingToken) revealViewerLoading(message);
    }, VIEWER_LOADING_DELAY_MS);
    return token;
  }

  function isViewerLoadingPending() {
    return isViewerLoadingVisible() || !!viewerLoadingDelayTimer;
  }

  function revealViewerLoading(message) {
    const loading = document.getElementById('viewer-loading');
    const text = document.getElementById('viewer-loading-text');
    if (text) text.textContent = message;
    if (loading) {
      loading.dataset.state = 'loading';
      loading.classList.remove('hidden');
      loading.querySelector('.viewer-loading-card')?.setAttribute('role', 'status');
    }
    document.getElementById('viewer-retry')?.classList.add('hidden');
    const counter = document.getElementById('counter');
    if (counter && items.length === 0) counter.textContent = message;
  }

  function showViewerStableState(kind, message, retry = null) {
    const loading = document.getElementById('viewer-loading');
    const text = document.getElementById('viewer-loading-text');
    const retryButton = document.getElementById('viewer-retry');
    clearTimeout(viewerLoadingDelayTimer);
    viewerLoadingDelayTimer = 0;
    viewerLoadingToken++;
    if (text) text.textContent = message;
    if (loading) {
      loading.dataset.state = kind;
      loading.classList.remove('hidden');
      loading.querySelector('.viewer-loading-card')?.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    }
    retryCurrentTarget = typeof retry === 'function' ? retry : null;
    retryButton?.classList.toggle('hidden', !retryCurrentTarget);
    if (retryCurrentTarget) retryButton?.focus({ preventScroll: true });
  }

  document.getElementById('viewer-retry')?.addEventListener('click', () => retryCurrentTarget?.());

  function hideViewerLoading(token) {
    if (!token || token !== viewerLoadingToken) return;
    clearTimeout(viewerLoadingDelayTimer);
    viewerLoadingDelayTimer = 0;
    document.getElementById('viewer-loading')?.classList.add('hidden');
  }

  function isViewerLoadingVisible() {
    const loading = document.getElementById('viewer-loading');
    return !!loading && !loading.classList.contains('hidden');
  }

  function hasVisibleViewerContent() {
    return !!document.querySelector('.layer.show img, .layer.show video, .layer.show audio, .layer.show canvas');
  }

  function makeImageItem(path, name) {
    const fileName = name || String(path || '').split(/[\\/]/).filter(Boolean).pop() || String(path || '');
    const rawUrl = Utils.fileRawUrlForPath(path);
    if (Utils.isVideoPath(path)) {
      // 動画はプレビュー変換を経由せず file-raw をそのまま使う（Range対応のFileResponseで
      // ネイティブ<video>のシーク・ストリーミングに対応済み）。
      return {
        type: 'video',
        name: fileName,
        url: rawUrl,
        rawUrl,
        previewUrl: rawUrl,
        urlCandidates: [rawUrl],
        urlCandidateIndex: 0,
        w: 0,
        h: 0,
        path,
      };
    }
    if (Utils.isAudioPath(path)) {
      // 音声も動画と同じくプレビュー変換を経由せず file-raw をそのまま使う（Range対応の
      // FileResponseでネイティブ<audio>のシーク・ストリーミングに対応済み）。
      return {
        type: 'audio',
        name: fileName,
        url: rawUrl,
        rawUrl,
        previewUrl: rawUrl,
        urlCandidates: [rawUrl],
        urlCandidateIndex: 0,
        w: 0,
        h: 0,
        path,
      };
    }
    const previewUrl = Utils.imagePreviewUrlForPath(path);
    const urlCandidates = Utils.shouldPreferPreviewImagePath(path) ? [previewUrl, rawUrl] : [rawUrl, previewUrl];
    return {
      type: 'image',
      name: fileName,
      url: urlCandidates[0],
      rawUrl,
      previewUrl,
      urlCandidates,
      urlCandidateIndex: 0,
      w: 0,
      h: 0,
      path,
    };
  }

  function safeSheetMediaUrl(value) {
    const text = String(value || '').trim();
    if (!text || /[\u0000-\u001f]/.test(text)) return '';
    const inlineImage = text.match(/^data:image\/(png|jpeg|gif|webp|avif);base64,([A-Za-z0-9+/]*={0,2})$/i);
    if (inlineImage) {
      const kind = inlineImage[1].toLowerCase();
      const encoded = inlineImage[2];
      if (!encoded || encoded.length % 4 !== 0) return '';
      const padding = encoded.endsWith('==') ? 2 : (encoded.endsWith('=') ? 1 : 0);
      const decodedBytes = Math.floor(encoded.length * 3 / 4) - padding;
      if (decodedBytes > 5 * 1024 * 1024) return '';
      let head = [];
      try { head = [...atob(encoded.slice(0, 64))].map(ch => ch.charCodeAt(0)); } catch { return ''; }
      const ascii = String.fromCharCode(...head);
      const valid = (
        (kind === 'png' && head.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10')
        || (kind === 'jpeg' && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
        || (kind === 'gif' && (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')))
        || (kind === 'webp' && ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP')
        || (kind === 'avif' && ascii.slice(4, 8) === 'ftyp' && /^(?:avif|avis)$/.test(ascii.slice(8, 12)))
      );
      return valid ? text : '';
    }
    if (/^(?:https?:|blob:)/i.test(text)) return text;
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.startsWith('//')) return '';
    try {
      const parsed = new URL(text, location.origin);
      return parsed.origin === location.origin ? text : '';
    } catch {
      return '';
    }
  }

  function makeSheetContextImageItem(source) {
    const path = String(source?.path || '');
    const safeUrl = safeSheetMediaUrl(source?.url);
    const assetKind = String(source?.asset_kind || source?.assetKind || '').toLowerCase();
    // data: video is never playable. A saved video may however carry a bounded,
    // validated data:image preview, which is safe to use only as its poster.
    if (assetKind === 'video' && !path && /^data:/i.test(safeUrl)) return null;
    if (!path && !safeUrl) return null;
    const item = makeImageItem(path || safeUrl, source?.name || '');
    if (assetKind === 'video') item.type = 'video';
    if (safeUrl && assetKind === 'video' && path) {
      // X動画はpath=保存済み動画、url=プレビュー画像を同時に持つ。再生URLは
      // path由来のfile-rawのまま保持し、画像URLはposter用途だけに分離する。
      item.posterUrl = safeUrl;
    } else if (safeUrl) {
      item.url = safeUrl;
      item.rawUrl = item.url;
      // Sheet cells provide an explicit raw URL as well as a workspace path.
      // Retain the safe PNG fallback used by ordinary Viewer opens; otherwise
      // dot-prefixed raster images fail here after their thumbnails succeeded.
      item.previewUrl = path && item.type === 'image' ? Utils.imagePreviewUrlForPath(path) : item.url;
      item.urlCandidates = [...new Set([item.url, item.previewUrl])];
    }
    item.w = Number(source?.width || 0);
    item.h = Number(source?.height || 0);
    item.sheetImageId = String(source?.id || '');
    item.assetKind = assetKind || item.type;
    return item;
  }

  function requestSheetContext() {
    if (!sheetContextId || window.parent === window) return false;
    const generation = targetGeneration;
    showViewerLoading('シートの画像を読み込み中...');
    clearTimeout(sheetContextTimer);
    sheetContextTimer = setTimeout(() => {
      if (generation !== targetGeneration || !sheetContextId) return;
      showViewerStableState('error', 'シートから応答がありませんでした', requestSheetContext);
    }, 5000);
    parent.postMessage({
      type: 'viewer-sheet-context-request',
      contextId: sheetContextId,
    }, Utils.parentMessageTargetOrigin());
    return true;
  }

  function applySheetContextPayload(message) {
    if (!sheetContextId || message?.contextId !== sheetContextId) return false;
    if (message.boundary) {
      clearTimeout(sheetContextTimer);
      const messageText = message.message || 'これ以上の画像はありません';
      if (items.length) flashStatus(messageText, 2500);
      else showViewerStableState('empty', messageText, requestSheetContext);
      return true;
    }
    const nextItems = Array.isArray(message.images)
      ? message.images.map(makeSheetContextImageItem).filter(item => item && (item.url || item.path))
      : [];
    if (!nextItems.length) {
      clearTimeout(sheetContextTimer);
      items = [];
      updateViewerPositionControls();
      showViewerStableState('empty', message.message || 'このセルに画像はありません', requestSheetContext);
      return true;
    }
    clearTimeout(sheetContextTimer);
    pause();
    items = nextItems;
    idx = Math.max(0, Math.min(items.length - 1, Number(message.startIndex) || 0));
    collectionLoadToken++;
    preloadNearbyImageMeta(idx, items);
    showGroup(idx);
    const rowInfo = [message.rowName, message.column].filter(Boolean).join(' / ');
    if (rowInfo) flashStatus(rowInfo);
    return true;
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent) return;
    if (event.origin !== location.origin && event.origin !== 'null') return;
    if (event.data?.type === 'viewer-sheet-context-set') applySheetContextPayload(event.data);
  });

  function switchItemToPreviewUrl(item) {
    if (!item?.path || item._viewerPreviewFallbackUsed) return false;
    const candidates = Array.isArray(item.urlCandidates) && item.urlCandidates.length
      ? item.urlCandidates
      : [item.previewUrl || Utils.imagePreviewUrlForPath(item.path)].filter(Boolean);
    const currentIndex = Math.max(0, item.urlCandidateIndex || 0);
    const nextUrl = candidates[currentIndex + 1];
    if (!nextUrl || item.url === nextUrl) return false;
    item.urlCandidateIndex = currentIndex + 1;
    item.url = nextUrl;
    item.displayUrl = '';
    item._viewerPreviewFallbackUsed = item.urlCandidateIndex >= candidates.length - 1;
    return true;
  }

  async function waitForViewerImage(img) {
    const ok = await Utils.waitForImageElement(img);
    if (ok) return true;
    const item = img?._viewerItem;
    // Metadata probes can advance the shared item while this element still
    // waits for its old URL. Use that candidate before advancing it again.
    let nextSrc = displayItemUrl(item);
    if (!nextSrc || nextSrc === img.getAttribute('src')) {
      if (!switchItemToPreviewUrl(item)) return false;
      nextSrc = displayItemUrl(item);
    }
    if (!nextSrc) return false;
    const imageHost = window.MeldexImageLoading?.get?.(img)?.state?.host;
    img.src = nextSrc;
    window.MeldexImageLoading?.track?.(img, { host: imageHost, label: '画像を読み込んでいます' });
    return Utils.waitForImageElement(img);
  }

  async function refreshSingleFileFolderItems(parentFolder, fileName, filePath, loadToken, listing, firstShown) {
    let data = [];
    try {
      data = await listing;
    } catch (e) {
      if (loadToken === collectionLoadToken) flashStatus('画像一覧読み込みエラー');
      return;
    }
    // 表示中の1枚目の組み立てが終わってから一覧へ差し替える（組み立て中に items を入れ替えると
    // 別のファイルを描いてしまう）。
    await firstShown;
    if (loadToken !== collectionLoadToken || !Array.isArray(data) || data.length === 0) return;
    const folderItems = Utils.sortEntriesByName(data).map(it => makeImageItem(it.path, it.name));
    const startIdx = Utils.findImageItemIndex(folderItems, filePath, fileName);
    if (startIdx < 0) return;
    // Keep the locator used by the visible image and its annotations. The
    // sibling API can return a vault-relative alias for an absolute open path.
    folderItems[startIdx].path = filePath;
    items = folderItems;
    idx = startIdx;
    preloadNearbyImageMeta(idx, items);
    updateViewerPositionControls();
    updateHud();
    notifyParentCurrentViewerFile();
  }

  // 単一ファイル表示で同じフォルダのファイル一覧を読み込めるか。Windows版Meldex Viewerは開いた
  // ファイルのフォルダを作業範囲にするため、対象が「01.png」のようにフォルダ部分を持たない
  // （＝作業範囲の直下）。以前はこの場合に一覧を読み込まず、←/→ キーとスライドショーが
  // 開いた1枚から動かなかった（2026-09-15）。
  function canListSingleFileSiblings(filePath, parentFolder) {
    if (!filePath || filePath === archiveDisplayPath) return false;
    if (parentFolder) return true;
    return !/^[a-z][a-z0-9+.-]*:/i.test(filePath);
  }

  // 同じフォルダの一覧は、選んだ1枚と並行して取りに行き、1枚目を表示し終えたらすぐ差し替える。
  // 以前は表示の後に手が空くまで（最大1.6秒余り）待ってから取りに行ったため、開いた直後は
  // 前へ・次へ・矢印キーが効かず「単体としてしか開かない」状態になっていた（2026-12-01 利用者の報告）。
  // 一覧を待っている間に押された前へ・次へは、一覧が届いてから実行する（whenFolderItemsReady）。
  function scheduleSingleFileFolderItemsRefresh(parentFolder, fileName, filePath, loadToken) {
    deferredSingleFileFolderRefresh?.();
    const listing = Utils.fetchJsonChecked(API + '/images-in-folder?path=' + encodeURIComponent(parentFolder) + '&include_videos=1&include_audio=1');
    listing.catch(() => {});
    let releaseFirstShown = null;
    const firstShown = new Promise(resolve => { releaseFirstShown = resolve; });
    deferredSingleFileFolderRefresh = releaseFirstShown;
    const promise = refreshSingleFileFolderItems(parentFolder, fileName, filePath, loadToken, listing, firstShown);
    const pending = { token: loadToken, promise };
    folderItemsPending = pending;
    promise.finally(() => { if (folderItemsPending === pending) folderItemsPending = null; });
  }

  // 一覧の到着を待っている間の操作を、届いた後に1回ずつ実行する。待つ必要がなければ false。
  function whenFolderItemsReady(action) {
    const pending = folderItemsPending;
    if (!pending || pending.token !== collectionLoadToken || items.length > 1) return false;
    const token = collectionLoadToken;
    pending.promise.then(() => { if (token === collectionLoadToken) action(); });
    return true;
  }

  function clearViewerContent() {
    items = [];
    const layerA = document.getElementById('layerA');
    const layerB = document.getElementById('layerB');
    window.MeldexViewerTextLayer?.disposeIn(layerA);
    window.MeldexViewerTextLayer?.disposeIn(layerB);
    if (layerA) layerA.innerHTML = '';
    if (layerB) layerB.innerHTML = '';
    document.getElementById('bgA')?.classList.remove('show');
    document.getElementById('bgB')?.classList.remove('show');
  }

  // init()と「iframe再利用の開き直し要求」(項目7)の共通本体。target = { folderPath, pdfPath,
  // singleFile, multiFilePaths, sheetContextId }。呼び出し前にモジュール変数へ反映してから呼ぶこと
  // （refreshViewerModeFlags()も呼び出し側の責務）。戻り値: 表示対象を確定できたか。
  async function loadResolvedTarget(generation = targetGeneration) {
    archiveObjectUrls.forEach(url => URL.revokeObjectURL(url));
    archiveObjectUrls.clear();
    restorePageSettings();
    pdfDoc = null;
    renderCache.clear();
    if (!isEpub) window.MeldexViewerEpub?.close?.();
    if (isEpub) {
      showViewerLoading('EPUBを読み込み中...');
      clearViewerContent();
      try {
        const Epub = await ensureEpubModule();
        if (generation !== targetGeneration) return false;
        const saved = PageState.read(preferenceIdentity());
        zoom = Number(saved.epubFontScale) > 0 ? Number(saved.epubFontScale) : 1;
        const opened = await Epub.open(epubPath, { url: Utils.fileRawUrlForPath(epubPath), mode, direction, fontScale: zoom,
          // 進む方向を保存していないファイルは、本の綴じ方向に合わせる（右綴じ＝左へ、左綴じ＝右へ）。
          directionFor: book => (PageState.DIRECTIONS.includes(saved.direction) ? direction : (book.rtl ? 'left' : 'right')) });
        if (generation !== targetGeneration || !opened) return false;
        items = opened.items;
        idx = Math.max(0, Epub.currentSpine());
        if (opened.direction && opened.direction !== direction) {
          direction = opened.direction;
          if (!['left', 'right'].includes(saved.firstSide)) firstSide = direction === 'left' && mode !== 'single' ? 'left' : 'right';
          syncModeControls();
          notifyDirection();
        }
        hideViewerLoading(viewerLoadingToken);
        updateViewerPositionControls();
        notifyParentCurrentViewerFile();
        updateWindowTitle();
        updateHud();
        window.MeldexViewerAnnotations?.onSceneChanged?.();
        window.MeldexStandaloneNative?.markReady();
        pause();
        return true;
      } catch (e) {
        if (generation !== targetGeneration) return false;
        const message = epubLoadErrorMessage(e);
        // DRMのあるEPUB・壊れたEPUBは、何度読み直しても同じなので再試行を出さない。
        const retryable = !(e?.name === 'EpubError' && ['drm', 'corrupt', 'no_container', 'no_opf', 'bad_opf', 'no_spine', 'empty_spine'].includes(e.code));
        showViewerStableState('error', message, retryable ? () => retryTarget(generation) : null);
        document.getElementById('hud-info').textContent = message;
        window.MeldexStandaloneNative?.markReady();
        return false;
      }
    } else if (isPdf) {
      showViewerLoadingSoon('PDFを読み込み中...');
      try {
        // M-028 段階2: Cloudでは中継（範囲指定で読む）を通して読み込みながら開く（全体の取得を待たない）。使えない時は従来どおり全体を読む。
        const openedPdf = (await openCloudStreamPdf(pdfPath)) || await PdfRenderer.openDocument(Utils.fileRawUrlForPath(pdfPath));
        if (generation !== targetGeneration) return false;
        pdfDoc = openedPdf;
        items = [];
        for (let i = 1; i <= pdfDoc.numPages; i++) items.push({type: 'pdf-page', pageNum: i, url: '', w: 0, h: 0, path: pdfPath});
        restorePdfVisibility();
        // 新しく開いたPDFは先頭ページから表示する（直前に見ていたフォルダの画像番号を引き継がない）
        idx = pdfPairStart(0);
        const size0 = await PdfRenderer.getPageNaturalSize(pdfDoc, idx + 1);
        if (generation !== targetGeneration) return false;
        items[idx].w = size0.width; items[idx].h = size0.height;
        applyFit();
      } catch (e) {
        if (generation !== targetGeneration) return false;
        const message = pdfLoadErrorMessage(e);
        showViewerStableState('error', message, () => retryTarget(generation));
        document.getElementById('hud-info').textContent = message;
        return false;
      }
    } else if (isMulti) {
      // 複数ファイル選択 → 選択されたファイルだけを再生
      showViewerLoadingSoon('画像を読み込み中...');
      collectionLoadToken++;
      items = multiFilePaths.map(p => makeImageItem(p));
      idx = 0;
      preloadNearbyImageMeta(0, items);
    } else if (singleFile) {
      // 単一ファイルは選択画像を先に表示し、フォルダ一覧は後から読み込む。
      showViewerLoadingSoon('画像を読み込み中...');
      const loadToken = ++collectionLoadToken;
      const { name: fileName, folder: parentFolder } = Utils.splitViewerPath(singleFile);
      items = [makeImageItem(singleFile, fileName)];
      idx = 0;
      // singleFile === archiveDisplayPath の時だけ zip内エントリ表示（兄弟一覧の概念がない）。
      // 開き直し要求(項目7)はarchiveパラメータ非対応のため、この等価判定で正しく再有効化される。
      if (canListSingleFileSiblings(singleFile, parentFolder)) scheduleSingleFileFolderItemsRefresh(parentFolder, fileName, singleFile, loadToken);
    } else if (folderPath) {
      showViewerLoading('ファイル一覧を読み込み中...');
      const loadToken = ++collectionLoadToken;
      let data = [];
      try {
        data = await Utils.fetchJsonChecked(API + '/images-in-folder?path=' + encodeURIComponent(folderPath) + '&include_videos=1&include_audio=1');
      } catch (e) {
        if (generation !== targetGeneration) return false;
        showViewerStableState('error', '画像一覧を読み込めませんでした: ' + (e?.message || e), () => retryTarget(generation));
        document.getElementById('hud-info').textContent = '画像一覧読み込み失敗: ' + (e?.message || e);
        return false;
      }
      if (loadToken !== collectionLoadToken) return false;
      items = Utils.sortEntriesByName(data).map(it => makeImageItem(it.path, it.name));
      if (items.length === 0) {
        showViewerStableState('empty', 'このフォルダに表示できるファイルはありません', () => retryTarget(generation));
        document.getElementById('hud-info').textContent = '画像がありません';
        return false;
      }
      idx = 0;
      preloadNearbyImageMeta(0, items);
    } else if (sheetContextId) {
      requestSheetContext();
    } else {
      showViewerStableState('empty', '表示するファイルがありません');
      document.getElementById('hud-info').textContent = '画像またはPDFを開いてください';
      clearViewerContent();
      return false;
    }
    if (items.length > 0) {
      // 描画中に同じ iframe で別の読み込みが始まることがある。
      // 古い描画の完了で次の一覧が先に差し替わらないよう、この回の待機だけを解除する。
      const releaseFolderItems = deferredSingleFileFolderRefresh;
      deferredSingleFileFolderRefresh = null;
      await showGroup(idx);
      releaseFolderItems?.();
      if (generation !== targetGeneration) return false;
      updateHud();
      if (autoplay) play();
      else pause();
    }
    return true;
  }

  async function retryTarget(expectedGeneration = targetGeneration) {
    if (expectedGeneration !== targetGeneration) return;
    const generation = ++targetGeneration;
    showGroupToken++;
    collectionLoadToken++;
    await loadResolvedTarget(generation);
  }

  async function init() {
    await viewerPreparation;
    _currentFolderPath = folderPath || Utils.splitViewerPath(singleFile || pdfPath || epubPath).folder || '';
    // Native folder navigation is requested only when the user uses its buttons.
    // PDFはフォルダの兄弟一覧（NASでは時間がかかる）を待たずに開き始める。前後のフォルダの移動は一覧の後で使える。
    const siblings = window.MeldexStandaloneNative ? null : loadSiblingFolders();
    if (siblings && !isPdf) await siblings;
    const generation = ++targetGeneration;
    const displayed = await loadResolvedTarget(generation);
    if (siblings && isPdf) await siblings;
    if (!displayed && !singleFile && !pdfPath && !epubPath && !folderPath) window.MeldexStandaloneNative?.markReady();
  }

  // ============================================================
  // iframe再利用: 親から同一iframeへの開き直し要求(viewer-open-request)受け口。
  // プロトコル(ack/nack/postMessage)自体は viewer-open-request.js が担当し、URL解析・対応可否判定
  // の純粋ヘルパーは viewer-scene-utils.js（Utils.canReopenWithUrl 等）へ集約済み。本ファイルは
  // 「実際に開き直す」状態変更だけを担当する。
  // ============================================================

  // 別のファイル・フォルダへ切り替える時の表示の初期化。ズーム/パン/回転/反転は戻し、
  // fitMode・表示モード(mode)は保つ。zoom は画像では「フィットに対する倍率」、PDFでは
  // 「原寸に対する倍率」と意味が違うため、PDFから画像（またはその逆）へ移る時に前の値を
  // 残すと、戻った画像まで拡大されて表示が崩れていた（2026-12-01 前後のフォルダの移動）。
  function resetViewForNewTarget() {
    window.MeldexViewerAnnotations?.resetPointerPath?.();
    zoom = 1;
    pdfAutoFit = true;
    panX = 0; panY = 0;
    flipH = false; flipV = false; rotateDeg = 0;
    applyViewerTransform();
    document.getElementById('btn-flip-h')?.classList.remove('active');
    document.getElementById('btn-flip-v')?.classList.remove('active');
  }

  // canReopenWithUrl()がtrueの場合のみ呼び出すこと。ズーム/パン/回転はリセットし、
  // fitMode・表示モード(mode)は維持する。ページ遷移は行わない。
  async function reopenWithUrl(urlString) {
    const sp = new URL(String(urlString || ''), location.origin).searchParams;
    autoplay = sp.get('autoplay') === '1';
    if (window.MeldexViewerAnnotationNotes?.hasUnsaved?.()) flashStatus('未保存のアノテートがあります');
    pause();
    showGroupToken++;
    collectionLoadToken++;
    resetViewForNewTarget();
    const target = Utils.deriveViewerTargetFromSearchParams(sp);
    folderPath = target.folderPath;
    pdfPath = target.pdfPath;
    epubPath = target.epubPath || '';
    singleFile = target.singleFile;
    multiFilePaths = target.multiFilePaths;
    sheetContextId = target.sheetContextId;
    refreshViewerModeFlags();
    _currentFolderPath = folderPath || Utils.splitViewerPath(singleFile || pdfPath || epubPath).folder || '';
    _siblingFolders = [];
    _siblingIdx = -1;
    clearTimeout(sheetContextTimer);
    const generation = ++targetGeneration;
    await loadResolvedTarget(generation);
    if (generation === targetGeneration) loadSiblingFolders();
  }

  // PDFのページを編集した後に、同じPDFを読み直す。表示モード・倍率・回転は保ち、指定のページの辺りを表示する。
  // 読み直しに失敗したら前の表示のまま知らせる（編集の結果はファイルに保存済み）。
  async function reloadPdfDocument(nextIndex = idx, {
    preserveEditRevision = false,
    resetPdfVisibility = false,
    pdfVisibilityOperations = null,
    pdfVisibilityDirection = 'forward',
    committedPdf = null,
  } = {}) {
    if (!isPdf || !pdfPath) return false;
    const generation = ++targetGeneration;
    showGroupToken++;
    cancelPdfPrefetch();
    const base = Utils.fileRawUrlForPath(pdfPath);
    const url = base + (base.includes('?') ? '&' : '?') + 'rev=' + Date.now();
    let data = null;
    if (preserveEditRevision && committedPdf?.path === pdfPath && committedPdf.etag
        && typeof committedPdf.base64 === 'string' && committedPdf.base64.length <= Math.ceil(2 * 1024 * 1024 / 3) * 4) {
      try {
        const decoded = atob(committedPdf.base64);
        if (decoded.length <= 2 * 1024 * 1024) data = Uint8Array.from(decoded, char => char.charCodeAt(0));
      } catch (_) { /* An unusable receipt retains the normal authenticated reload. */ }
    }
    let opened;
    try {
      if (data) {
        try { opened = await PdfRenderer.openDocument(url, { data }); }
        catch (_) { if (generation !== targetGeneration) return false; }
      }
      if (!opened) opened = await PdfRenderer.openDocument(url);
    } catch (error) {
      if (generation === targetGeneration) flashStatus('編集後のPDFを読み直せませんでした: ' + (error?.message || error), 6000);
      return false;
    }
    if (generation !== targetGeneration) { try { opened.destroy?.(); } catch {} return false; }
    const previous = pdfDoc;
    pdfDoc = opened;
    renderCache.clear();
    renderInflight.clear();
    items = [];
    for (let i = 1; i <= pdfDoc.numPages; i++) items.push({ type: 'pdf-page', pageNum: i, url: '', w: 0, h: 0, path: pdfPath });
    if (preserveEditRevision && hiddenPdfPages.size) {
      let hidden = resetPdfVisibility ? [] : [...hiddenPdfPages];
      if (!resetPdfVisibility && pdfVisibilityOperations) {
        hidden = remapPdfVisibilityForDuplicate(hidden, pdfVisibilityOperations, pdfVisibilityDirection) || [];
      }
      savePageSettings({ pdfVisibility: { key: pdfVisibilityKey(), hidden } });
      applyPdfVisibility(hidden);
    } else restorePdfVisibility();
    idx = pdfPairStart(Math.max(0, Math.min(items.length - 1, Number(nextIndex) || 0)));
    if (previous && previous !== opened) { try { previous.destroy?.(); } catch (_) {} }
    // 描画前の寸法確認は表示するページをまとめて行う showGroup に任せる。
    await showGroup(idx);
    if (generation !== targetGeneration) return false;
    if (!preserveEditRevision) window.dispatchEvent(new CustomEvent('viewer-pdf-document-reloaded', { detail: { path: pdfPath } }));
    notifyPageState();
    return true;
  }

  function rawItemUrl(item) { return item?.url || item?.path || ''; }
  function displayItemUrl(item) { return item?.displayUrl || window.MeldexPwaFileUrl?.displayUrl?.(rawItemUrl(item)) || item?.url || ''; }
  async function ensureItemUrl(item) {
    if (archiveDisplayPath && item?.path === archiveDisplayPath && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.()) {
      // img/video/audioの直読みでは認証ヘッダーを送れない。既存の認証付きfetchで
      // ZIP内の1ファイルを取得する。サーバーの認証・読取範囲は緩めない。
      if (!item._archiveDisplayPromise) item._archiveDisplayPromise = (async () => {
        const response = await fetch(rawItemUrl(item));
        if (!response.ok) throw new Error('ZIP内のファイルを読み込めませんでした (HTTP ' + response.status + ')');
        const url = URL.createObjectURL(await response.blob());
        archiveObjectUrls.add(url);
        return url;
      })().catch(error => { delete item._archiveDisplayPromise; throw error; });
      item.displayUrl = await item._archiveDisplayPromise;
      return item.displayUrl;
    }
    if (!item) return '';
    // M-028 段階2: Cloudの動画・音声は、全体を取得せず中継（範囲指定で読む）を通して再生する（失敗時は従来の全体取得）。
    if (isCloudStreamItem(item)) {
      const streamed = await ensureStreamItemUrl(item);
      if (streamed) return streamed;
    }
    // M-028: Cloudの画像は、一覧の縮小版 → w2048h1536 の縮小版 → 原寸の順に出す（表示中の順位で取る）。
    if (isCloudProgressiveItem(item) && item._viewerStage !== 'original') {
      const shown = await ensureProgressiveItemUrl(item, VIEW_PRIORITY.VISIBLE);
      if (shown) return shown;
    }
    const requestedUrl = rawItemUrl(item);
    try {
      const info = await window.MeldexPwaFileUrl?.ensureDisplayUrl?.(requestedUrl, { allowLargeBlob: item.type === 'image' });
      if (info?.url && rawItemUrl(item) === requestedUrl) item.displayUrl = info.url;
    } catch {}
    return displayItemUrl(item);
  }

  // ---- M-028 段階1: Cloudの画像の段階表示（Desktopは従来どおり原寸を直接読む） ----
  // 寸法とアノテートの座標は常に原寸の値。縮小版を表示している間は <img> に原寸の寸法を持たせ、
  // 寸法が分からない間はアノテートのシーンを作らず、原寸の読み込みを表示中の順位で待つ。
  const VIEW_PRIORITY = Object.freeze({ VISIBLE: 0, THUMBNAIL: 1, PREFETCH: 2, BACKGROUND: 3 });
  const VIEW_STAGE_RANK = { thumb: 1, preview: 2, original: 3 };
  let viewerNavigation = null;
  let viewerNavigationKey = '';
  function viewerNavigationSignal() {
    if (!viewerNavigation && typeof AbortController === 'function') viewerNavigation = new AbortController();
    return viewerNavigation?.signal;
  }
  // 画面を移ったら、まだ送っていない先読み・裏の要求を取り消す。
  function renewViewerNavigation(key) {
    if (key === viewerNavigationKey) return;
    const previous = viewerNavigationKey;
    viewerNavigationKey = key;
    // 開いた直後（まだ表示していない）の先読みは、最初の表示の分なので取り消さない。
    if (!previous) return;
    try { viewerNavigation?.abort(); } catch (_) {}
    viewerNavigation = null;
  }
  function cloudProgressiveViewer() {
    const runtime = window.MeldexRuntimeAdapter;
    return !!(runtime?.isBrowserDataMode?.() && runtime?.isDropboxMode?.()
      && typeof window.MeldexPwaFileUrl?.ensureViewerPreview === 'function');
  }
  function isCloudProgressiveItem(item) {
    if (!item || item.type !== 'image' || !item.path || item._viewerOriginalOnly || !cloudProgressiveViewer()) return false;
    if (archiveDisplayPath && item.path === archiveDisplayPath) return false;
    return rawItemUrl(item) === item.rawUrl && item.rawUrl === Utils.fileRawUrlForPath(item.path);
  }
  function applyPreviewToItem(item, preview) {
    if (!preview?.url) return;
    item._viewerProgressive = true;
    item._viewerPreviewUrl = preview.url;
    if (preview.originalWidth > 0 && preview.originalHeight > 0) {
      item._viewerOriginalSize = { w: preview.originalWidth, h: preview.originalHeight };
      item.w = preview.originalWidth; item.h = preview.originalHeight;
      item._viewerDimsProvisional = false;
      item._viewerMetaDone = true;
    } else if (!(item.w && item.h) && preview.previewWidth > 0 && preview.previewHeight > 0) {
      // 縦横比だけ分かる（見開きの組み合わせ判定に使う）。アノテートは原寸を読み終えるまで待つ。
      item.w = preview.previewWidth; item.h = preview.previewHeight;
      item._viewerDimsProvisional = true;
      item._viewerMetaDone = true;
    }
  }
  async function loadItemPreview(item, priority, signal) {
    try {
      const preview = await window.MeldexPwaFileUrl.ensureViewerPreview(rawItemUrl(item), { priority, signal });
      if (!preview?.url) {
        // 縮小版を作れない画像（20MB超・変換不可など）は従来どおり原寸で表示する。
        if (preview === null) item._viewerOriginalOnly = true;
        return null;
      }
      applyPreviewToItem(item, preview);
      return preview;
    } catch (_) {
      return null;
    }
  }
  function prepareViewerImage(img, item) {
    if (!img || !item?._viewerProgressive) return;
    const reduced = item._viewerStage !== 'original';
    img._viewerReduced = reduced;
    img._viewerOriginalSize = item._viewerOriginalSize ? { ...item._viewerOriginalSize } : null;
    img._viewerScenePending = reduced && !img._viewerOriginalSize;
  }
  function upgradeDisplayedItem(item, url, stage) {
    if (!url || !item) return;
    if (item.displayUrl && (VIEW_STAGE_RANK[item._viewerStage] || 0) >= VIEW_STAGE_RANK[stage]) return;
    const previousStage = item._viewerStage;
    item.displayUrl = url;
    item._viewerStage = stage;
    for (const img of document.querySelectorAll('.layer img')) {
      if (img._viewerItem !== item || img.getAttribute('src') === url) continue;
      const before = img.getAttribute('src');
      const wasPending = !!img._viewerScenePending;
      const onLoad = () => {
        img.removeEventListener('error', onError);
        if (stage === 'original' && img.naturalWidth && img.naturalHeight) {
          item._viewerOriginalSize = { w: img.naturalWidth, h: img.naturalHeight };
          item.w = img.naturalWidth; item.h = img.naturalHeight; item._viewerDimsProvisional = false;
        }
        prepareViewerImage(img, item);
        applyImageFitStyle(img, !!img.closest('.spread'));
        // 寸法が分からず作っていなかったアノテートのシーンを、原寸の寸法で作る。
        if (wasPending && !img._viewerScenePending && img.closest('.layer.show')) window.MeldexViewerAnnotations?.onSceneChanged?.();
      };
      const onError = () => {
        img.removeEventListener('load', onLoad);
        // 差し替えに失敗しても、表示中の縮小版は残す。
        item._viewerStage = previousStage;
        if (before) img.src = before;
      };
      img.addEventListener('load', onLoad, { once: true });
      img.addEventListener('error', onError, { once: true });
      img.src = url;
    }
  }
  // 原寸を取る。表示中の順位（拡大・アノテート）または裏の処理の順位（画面を移ったら取り消す）。
  function requestItemOriginal(item, priority = VIEW_PRIORITY.BACKGROUND) {
    if (!item?._viewerProgressive || item._viewerStage === 'original') return item?._viewerOriginalPromise || Promise.resolve(null);
    const urgent = priority <= VIEW_PRIORITY.VISIBLE;
    if (item._viewerOriginalPromise) {
      if (urgent && !item._viewerOriginalUrgent) {
        item._viewerOriginalUrgent = true;
        // 同じ版のダウンロードに合流し、待ち列の順位を上げる（取り消しの対象から外す）。
        void window.MeldexPwaFileUrl?.ensureDisplayUrl?.(rawItemUrl(item), { allowLargeBlob: true, priority }).catch(() => null);
      }
      return item._viewerOriginalPromise;
    }
    item._viewerOriginalUrgent = urgent;
    const requestedUrl = rawItemUrl(item);
    const options = { allowLargeBlob: true, priority };
    if (!urgent) options.signal = viewerNavigationSignal();
    const promise = Promise.resolve(window.MeldexPwaFileUrl?.ensureDisplayUrl?.(requestedUrl, options)).then(info => {
      if (info?.url && rawItemUrl(item) === requestedUrl) upgradeDisplayedItem(item, info.url, 'original');
      return info || null;
    }).catch(() => {
      if (item._viewerOriginalPromise === promise) item._viewerOriginalPromise = null;
      return null;
    });
    item._viewerOriginalPromise = promise;
    return promise;
  }
  async function ensureProgressiveItemUrl(item, priority) {
    if (item._viewerPreviewUrl) {
      if (!item.displayUrl || (VIEW_STAGE_RANK[item._viewerStage] || 0) < VIEW_STAGE_RANK.preview) {
        item.displayUrl = item._viewerPreviewUrl;
        item._viewerStage = 'preview';
      }
      requestItemOriginal(item);
      return item.displayUrl;
    }
    if (!item.displayUrl) {
      // 一覧で取得済みの縮小版があれば、通信なしで即座に出す。
      let peek = '';
      try { peek = await window.MeldexPwaFileUrl.peekThumbnailUrl?.(rawItemUrl(item)) || ''; } catch (_) {}
      if (peek && !item.displayUrl) {
        item.displayUrl = peek;
        item._viewerStage = 'thumb';
        item._viewerProgressive = true;
      }
    }
    const previewPromise = loadItemPreview(item, priority);
    if (item.displayUrl && item._viewerStage === 'thumb') {
      void previewPromise.then(preview => {
        if (preview?.url) {
          upgradeDisplayedItem(item, preview.url, 'preview');
          requestItemOriginal(item);
        } else {
          // 縮小版を取れなかった時は、一覧の縮小版のまま止めず原寸を表示中の順位で取る。
          requestItemOriginal(item, VIEW_PRIORITY.VISIBLE);
        }
      });
      return item.displayUrl;
    }
    const preview = await previewPromise;
    if (!preview?.url) return '';
    if (!item.displayUrl || (VIEW_STAGE_RANK[item._viewerStage] || 0) < VIEW_STAGE_RANK.preview) {
      item.displayUrl = preview.url;
      item._viewerStage = 'preview';
    }
    requestItemOriginal(item);
    return item.displayUrl;
  }
  // 拡大で縮小版の解像度を超えた時、表示中の原寸を表示中の順位で取る。
  function requestOriginalsForZoom() {
    if (isPdf || isEpub || !cloudProgressiveViewer()) return;
    const layer = document.getElementById('layer' + activeLayer);
    // フィットより拡大した時と原寸表示の時だけ（フィットのままなら裏の空き時間の取得に任せる）。
    if (!(zoom > 1.001) && fitMode !== 'none') return;
    for (const img of layer ? layer.querySelectorAll('img') : []) {
      const item = img._viewerItem;
      if (!item?._viewerProgressive || item._viewerStage === 'original') continue;
      const rendered = parseFloat(img.style.width || '') || img.clientWidth || 0;
      if (!img.naturalWidth || rendered * (window.devicePixelRatio || 1) > img.naturalWidth) {
        requestItemOriginal(item, VIEW_PRIORITY.VISIBLE);
      }
    }
  }
  // アノテートのシーンが寸法待ちの時に呼ばれる（viewer-annotation-scene.js）。
  function ensureItemOriginalForEdit(item) {
    if (!item?._viewerProgressive || item._viewerStage === 'original') return;
    flashStatus('原寸の画像を読み込み中...', 2500);
    requestItemOriginal(item, VIEW_PRIORITY.VISIBLE);
  }
  // 「今 → 次 → 前」の順で、縮小版だけを先読みする（原寸は取らない）。
  function prefetchNearbyPreviews(centerIdx, sourceItems) {
    const center = Math.max(0, centerIdx || 0);
    const span = mode === 'single' ? 1 : 2;
    const order = [center];
    for (let step = 1; step <= span; step++) order.push(center + step);
    for (let step = 1; step <= span; step++) order.push(center - step);
    const signal = viewerNavigationSignal();
    return Promise.all(order.filter(index => index >= 0 && index < sourceItems.length).map(index => {
      const item = sourceItems[index];
      if (!isCloudProgressiveItem(item) || item._viewerPreviewUrl) return null;
      return loadItemPreview(item, index === center ? VIEW_PRIORITY.VISIBLE : VIEW_PRIORITY.PREFETCH, index === center ? undefined : signal);
    }));
  }

  // ---- M-028 段階2: Cloudの動画・音声・PDFは、中継（範囲指定で読む）を通して読み込みながら表示する（Desktopは従来どおり） ----
  function cloudStreamViewer() {
    const runtime = window.MeldexRuntimeAdapter;
    return !!(runtime?.isBrowserDataMode?.() && runtime?.isDropboxMode?.()
      && typeof window.MeldexPwaFileUrl?.ensureStreamUrl === 'function');
  }
  function isCloudStreamItem(item) {
    if (!item || (item.type !== 'video' && item.type !== 'audio') || !item.path || item._viewerStreamFailed || !cloudStreamViewer()) return false;
    if (archiveDisplayPath && item.path === archiveDisplayPath) return false;
    return rawItemUrl(item) === item.rawUrl && item.rawUrl === Utils.fileRawUrlForPath(item.path);
  }
  async function ensureStreamItemUrl(item) {
    if (item._viewerStreamed && item.displayUrl) return item.displayUrl;
    try {
      const info = await window.MeldexPwaFileUrl.ensureStreamUrl(rawItemUrl(item), { priority: VIEW_PRIORITY.VISIBLE });
      if (!info?.url) return '';
      item.displayUrl = info.url;
      item._viewerStreamed = true;
      return info.url;
    } catch (_) {
      return '';
    }
  }
  // 中継で読めなかった時（接続の失効・権限・範囲指定が使えない）は、中継の登録を1回取り直し、
  // それでも読めなければ従来の全体取得へ戻す。再生位置は引き継ぐ。
  function attachStreamFallback(media, item) {
    if (!media || !item?._viewerStreamed) return;
    let retried = false;
    media.addEventListener('error', async () => {
      if (!item._viewerStreamed || media._viewerItem !== item) return;
      const position = Number(media.currentTime) || 0;
      const resume = () => {
        if (position > 0) media.addEventListener('loadedmetadata', () => { try { media.currentTime = position; } catch (_) {} }, { once: true });
      };
      window.MeldexPwaFileUrl?.invalidateStreamUrl?.(rawItemUrl(item));
      item.displayUrl = '';
      item._viewerStreamed = false;
      if (!retried) {
        retried = true;
        const again = await ensureStreamItemUrl(item);
        if (again && media._viewerItem === item) { resume(); media.src = again; return; }
      }
      item._viewerStreamFailed = true;
      const url = await ensureItemUrl(item).catch(() => '');
      if (url && media._viewerItem === item) { resume(); media.src = url; }
    });
  }
  // PDFは、Cloudでは中継の住所をPDF.jsへ渡す。Desktopと同じく全体を順に読みながら、足りない部分を
  // 範囲指定で取るので、1ページ目の表示は全体の取得を待たない。範囲指定だけで読む形（disableStream）は、
  // ページの記述がファイル全体に散らばるPDFで往復がページ数だけ直列に並び、全体の取得より遅くなる
  // （2026-12-02 計測: 50MB・300ms で9秒台に対し30秒超）。読めなければ従来の取得へ戻す。
  async function openCloudStreamPdf(path) {
    if (!cloudStreamViewer()) return null;
    let info = null;
    try {
      info = await window.MeldexPwaFileUrl.ensureStreamUrl(Utils.fileRawUrlForPath(path), { priority: VIEW_PRIORITY.VISIBLE });
    } catch (_) { return null; }
    if (!info?.url) return null;
    try {
      return await PdfRenderer.openDocument(info.url);
    } catch (_) {
      window.MeldexPwaFileUrl?.invalidateStreamUrl?.(Utils.fileRawUrlForPath(path));
      return null;
    }
  }

  async function loadImageMeta(img) {
    if ((img.w && img.h) || img._viewerMetaDone || img.type !== 'image') return;
    if (isCloudProgressiveItem(img)) {
      // Cloudでは原寸を読まずに寸法を得る（縮小版と get_metadata の写真の寸法）。
      await loadItemPreview(img, VIEW_PRIORITY.VISIBLE);
      if ((img.w && img.h) || img._viewerMetaDone) return;
      if (!img._viewerOriginalOnly) return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const src = await ensureItemUrl(img);
      const probe = new Image();
      probe.src = src || img.url;
      const ok = await Utils.waitForImageElement(probe);
      if (ok) {
        img.w = probe.naturalWidth;
        img.h = probe.naturalHeight;
        img._viewerMetaDone = true;
        return;
      }
      if (!switchItemToPreviewUrl(img)) break;
    }
    img._viewerMetaDone = true;
  }

  async function preloadImageMeta(startIdx, sourceItems = items) {
    let next = Math.max(0, startIdx || 0);
    const workers = Array.from({ length: Math.min(3, Math.max(0, sourceItems.length - next)) }, async () => {
      while (next < sourceItems.length) await loadImageMeta(sourceItems[next++]);
    });
    await Promise.all(workers);
  }

  function preloadNearbyImageMeta(centerIdx, sourceItems = items) {
    // M-028: Cloudでは原寸の先読みをやめ、「今 → 次 → 前」の順で縮小版だけを先読みする。
    if (cloudProgressiveViewer()) return prefetchNearbyPreviews(centerIdx, sourceItems);
    const start = Math.max(0, (centerIdx || 0) - 1);
    const end = Math.min(sourceItems.length, (centerIdx || 0) + 3);
    return preloadImageMeta(0, sourceItems.slice(start, end));
  }

  async function ensureGroupMeta(startIdx) {
    if (!isPdf) await Promise.all(getGroup(startIdx).map(i => items[i]).filter(Boolean).map(loadImageMeta));
  }

  function getGroup(startIdx) {
    if (items.length === 0) return [];
    if (startIdx < 0 || startIdx >= items.length) startIdx = 0;
    if (isPdf && visiblePdfPages) {
      const position = visiblePdfIndex(startIdx);
      const page = visiblePdfPages[position];
      const next = visiblePdfPages[position + 1];
      return mode === 'single' || (position === 0 && leadOffset() === 1) || next === undefined
        ? [page] : [page, next];
    }
    // シート画像セルでは「前へ／次へ」をセル内の画像1枚単位で扱う。
    // 通常フォルダ閲覧の見開き設定は維持するが、セルをまたぐグループ化はしない。
    if (sheetContextId) return [startIdx];
    if (mode === 'single') return [startIdx];
    const a = items[startIdx];
    if (!a) return [startIdx];
    if (isPdf) {
      if (startIdx === 0 && leadOffset() === 1) return [0];
      if (startIdx + 1 < items.length) return [startIdx, startIdx + 1];
      return [startIdx];
    }
    if (startIdx === 0 && leadOffset() === 1) return [0];
    // 動画・音声は見開き/マンガモードでも常に単体表示
    if (a.type === 'video' || a.type === 'audio') return [startIdx];
    // 画像: 縦長2枚連続→見開き
    if (!Utils.isPortrait(a) || startIdx + 1 >= items.length) return [startIdx];
    const b = items[startIdx + 1];
    if (!b || b.type === 'video' || b.type === 'audio' || !Utils.isPortrait(b)) return [startIdx];
    return [startIdx, startIdx + 1];
  }

  function currentDisplayOrder() {
    const group = getGroup(idx);
    return rightToLeft() && group.length === 2 ? [group[1], group[0]] : group;
  }

  function itemAnnotationPath(item) {
    return !item ? '' : (isPdf ? (item.path || pdfPath || '') + '#page=' + (item.pageNum || idx + 1) : item.path || pdfPath || singleFile || '');
  }

  // 描画済みのPDFページ（キー: ページ番号_倍率）。表示中・先読みしたページを再利用する。
  // 枚数と画素数の両方に上限を設け、拡大した大きなページでメモリーを使い切らない。
  const renderCache = new Map();
  const RENDER_CACHE_MAX_PAGES = 8;
  const RENDER_CACHE_MAX_PIXELS = 48 * 1024 * 1024;
  function renderCachePixels() {
    let total = 0;
    renderCache.forEach(canvas => { total += (canvas.width || 0) * (canvas.height || 0); });
    return total;
  }
  function cachePdfCanvas(key, canvas) {
    renderCache.delete(key);
    renderCache.set(key, canvas);
    while (renderCache.size > RENDER_CACHE_MAX_PAGES
        || (renderCache.size > 1 && renderCachePixels() > RENDER_CACHE_MAX_PIXELS)) {
      // 表示中のページは残し、古い順に手放す。
      const oldest = [...renderCache.keys()].find(entry => !renderCache.get(entry).isConnected && entry !== key)
        ?? renderCache.keys().next().value;
      if (oldest === key) break;
      const evicted = renderCache.get(oldest);
      renderCache.delete(oldest);
      if (!evicted.isConnected) window.MeldexViewerTextLayer?.dispose(evicted);
    }
  }
  // 同じページを同時に2回描かない（先読み中のページへ移った時は、その描画を待って使う）。
  const renderInflight = new Map();
  // 先読み（次・前のページ）。利用者の操作を優先し、別のページへ移ったら取り消す。
  let prefetchTimer = 0;
  let prefetchGeneration = 0;
  const prefetchTasks = new Set();
  // 本文のページを描いている間は、ページ一覧のサムネイルが待つ（viewer-page-list.js）。
  let mainPdfRenders = 0;
  let pdfIdleWaiters = [];
  function beginPdfWork() {
    if (++mainPdfRenders === 1) window.dispatchEvent(new CustomEvent('viewer-pdf-busy'));
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      mainPdfRenders--;
      releasePdfIdleWaiters();
    };
  }
  function isPdfBusy() { return mainPdfRenders > 0; }
  function whenPdfIdle() {
    if (!mainPdfRenders) return Promise.resolve();
    return new Promise(resolve => pdfIdleWaiters.push(resolve));
  }
  function releasePdfIdleWaiters() {
    if (mainPdfRenders) return;
    const waiters = pdfIdleWaiters;
    pdfIdleWaiters = [];
    waiters.forEach(resolve => resolve());
  }
  // keepPages: これから表示するページ番号。その先読みは取り消さず、描き上がりを使う。
  function cancelPdfPrefetch(keepPages = null) {
    prefetchGeneration++;
    clearTimeout(prefetchTimer);
    prefetchTimer = 0;
    prefetchTasks.forEach(handle => {
      if (keepPages?.has(handle.pageNum)) return;
      handle.cancel();
      // 取り消した描画を、後から同じページを開く時に使い回さない。
      renderInflight.delete(handle.key);
      prefetchTasks.delete(handle);
    });
  }

  function notifyParentCurrentViewerFile() {
    if (window.parent === window) return;
    const item = items.length ? items[Math.max(0, Math.min(items.length - 1, idx))] : null;
    const path = item?.path || item?.url || '';
    if (!path) return;
    const currentFolder = _currentFolderPath || Utils.splitViewerPath(path).folder || folderPath || Utils.splitViewerPath(singleFile || pdfPath || epubPath).folder || '';
    try {
      parent?.postMessage?.({
        type: 'viewer-current-file-changed',
        path,
        name: item?.name || path.split(/[\\/]/).pop() || path,
        folderPath: currentFolder,
        index: idx,
        total: items.length,
      }, Utils.parentMessageTargetOrigin());
    } catch {}
  }

  // 単独アプリのタイトルバーへ、開いているファイル名とフォルダを出す。
  // pywebview は document.title の変化をネイティブのタイトルバーへ反映しないため、
  // 単独版サーバー（/api/standalone/window-title）経由でウィンドウ名を変えてもらう。
  let _windowTitlePath = '';
  // 単独アプリではファイル種別のアイコン部品（gb-file-icons.js）が遅延層で届く（M-035）。届いたら描き直す。
  window.addEventListener('meldex:standalone-native-deferred', () => updateViewerFileChrome());
  function updateViewerFileChrome() {
    const icon = document.getElementById('viewer-file-icon');
    const title = document.getElementById('viewer-file-title');
    if (!icon || !title) return;
    const item = items.length ? items[Math.max(0, Math.min(items.length - 1, idx))] : null;
    const rawPath = String(currentViewerPathForFolderNavigation() || '');
    const documentPath = String(pdfPath || epubPath || '');
    const documentName = documentPath.split(/[\\/]/).pop() || '';
    const name = documentName || String(item?.name || '') || rawPath.split(/[\\/]/).pop() || '';
    const type = item?.type === 'video' ? 'video' : item?.type === 'audio' ? 'audio' : item?.type === 'folder' ? 'folder' : item?.type === 'image' ? 'image' : 'page';
    title.textContent = name;
    title.title = name;
    icon.dataset.fileIconType = type;
    icon.dataset.fileIconPath = rawPath;
    icon.innerHTML = window.MeldexFileIcons?.itemIconHtml?.({ path: rawPath, type }, 16)
      || (typeof lucide === 'function' ? lucide(type === 'folder' ? 'folder' : type === 'video' ? 'video' : type === 'audio' ? 'music' : 'fileText', 16) : '');
    icon.setAttribute('aria-label', name ? `${name}のファイルアイコン` : '開いているファイルのアイコン');
    icon.hidden = !name;
    title.hidden = !name;
  }
  function updateWindowTitle() {
    updateViewerFileChrome();
    if (Utils.isEmbeddedMeldexViewer()) return;
    // items[].path は作業範囲からの相対パスのことがある（単独版は開いたファイルのフォルダが作業範囲）。
    // その場合は作業範囲の絶対パス（nativeRoot）を前に付けてフォルダを組み立てる。
    const item = items.length ? items[Math.max(0, Math.min(items.length - 1, idx))] : null;
    const rawPath = String(currentViewerPathForFolderNavigation() || '');
    const name = String(item?.name || '') || rawPath.split(/[\\/]/).pop() || '';
    const rawFolder = String(Utils.splitViewerPath(rawPath).folder || '');
    const absolute = /^([a-zA-Z]:[\\/]|[\\/][\\/]|[\\/])/.test(rawPath);
    const base = absolute ? '' : [nativeRoot, _currentFolderPath, folderPath].find(value => value && value !== '.') || '';
    let folder = [base, rawFolder].filter(Boolean).join('/').replace(/[\\/]+$/, '');
    // Windowsのパスは区切りを「\」で揃える（開き方によって「/」と「\」が混ざって見えるため）。
    if (/^([a-zA-Z]:|\\\\)/.test(folder)) folder = folder.replace(/\//g, '\\');
    const fullPath = name ? (folder ? folder + '/' + name : name) : '';
    if (fullPath === _windowTitlePath) return;
    _windowTitlePath = fullPath;
    document.title = name
      ? ['Meldex ビューワー', name, folder].filter(Boolean).join(' — ')
      : 'Meldex ビューワー';
    if (params.get('native') !== '1') return;
    fetch(API + '/standalone/window-title', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: fullPath }),
    }).catch(() => { /* タイトルを変えられなくても表示は続ける。 */ });
  }

  function updateViewerPositionControls() {
    notifyPageState();
    // 動画・音声を表示している間は、シークバーと件数表示を再生位置・再生時間に使う
    // （viewer-media-seek.js）。画像・PDFでは従来どおり何枚目かを示す。
    if (window.MeldexViewerMediaSeek?.syncControls?.()) {
      updateZoomLabel();
      return;
    }
    const visibleCount = isPdf && visiblePdfPages ? visiblePdfPages.length : items.length;
    const visiblePosition = isPdf && visiblePdfPages ? visiblePdfIndex(idx) + 1 : idx + 1;
    document.getElementById('counter').textContent = isEpub && window.MeldexViewerEpub?.isReady?.()
      ? window.MeldexViewerEpub.positionLabel()
      : (items.length ? visiblePosition + ' / ' + visibleCount : '0 / 0');
    const seekBar = document.getElementById('seek-bar');
    seekBar.min = 0;
    seekBar.step = 1;
    seekBar.max = Math.max(0, visibleCount - 1);
    seekBar.value = isPdf && visiblePdfPages ? Math.max(0, visiblePosition - 1) : idx;
    updateZoomLabel();
  }

  async function renderPdfPage(pageNum, pageZoom = zoom, options = {}) {
    const key = pageNum + '_' + pageZoom.toFixed(4);
    if (renderCache.has(key)) {
      const cached = renderCache.get(key);
      cachePdfCanvas(key, cached); // 使ったページを新しい側へ
      return cached;
    }
    if (renderInflight.has(key)) return renderInflight.get(key);
    const doc = pdfDoc;
    const task = (async () => {
      // 原寸ページサイズをitems[]へキャッシュ（viewer-annotation-scene.jsがmediaWidth/Heightで参照）
      const pageEntry = items[pageNum - 1];
      if (pageEntry && (!pageEntry.w || !pageEntry.h)) {
        const size = await PdfRenderer.getPageNaturalSize(doc, pageNum);
        pageEntry.w = size.width; pageEntry.h = size.height;
      }
      const canvas = await PdfRenderer.renderPageToNewCanvas(doc, pageNum, pageZoom, options);
      // 取り消した描画・閉じた文書の描画は残さない。
      if (canvas._viewerRenderCancelled || doc !== pdfDoc) return canvas;
      cachePdfCanvas(key, canvas);
      return canvas;
    })();
    renderInflight.set(key, task);
    const settle = () => { if (renderInflight.get(key) === task) renderInflight.delete(key); };
    task.then(settle, settle);
    return task;
  }

  // 表示したページの次と前（読む順）を、手が空いた時に描いておく。次のページへ進んだ時に待たない。
  function schedulePdfPrefetch() {
    cancelPdfPrefetch();
    if (!isPdf || !pdfDoc || items.length < 2) return;
    const generation = prefetchGeneration;
    const doc = pdfDoc;
    prefetchTimer = setTimeout(async () => {
      prefetchTimer = 0;
      const current = getGroup(idx);
      const nextStart = (current.at(-1) ?? idx) + 1 < items.length ? (current.at(-1) ?? idx) + 1 : -1;
      const prevPage = previousVisiblePdfPage(idx, false);
      const prevStart = prevPage >= 0 ? pdfPairStart(prevPage) : -1;
      for (const start of [nextStart, prevStart]) {
        if (start < 0 || generation !== prefetchGeneration || doc !== pdfDoc) return;
        const group = getGroup(start);
        try {
          if (fitMode !== 'none') {
            await Promise.all(group.map(async i => {
              if (items[i].w && items[i].h) return;
              const size = await PdfRenderer.getPageNaturalSize(doc, items[i].pageNum);
              items[i].w = size.width; items[i].h = size.height;
            }));
          }
          if (generation !== prefetchGeneration || doc !== pdfDoc) return;
          const pageZoom = pdfAutoFit && fitMode !== 'none' ? computeFitZoomForPdfGroup(group) : zoom;
          for (const i of group) {
            if (generation !== prefetchGeneration || doc !== pdfDoc) return;
            await whenPdfIdle();
            if (generation !== prefetchGeneration) return;
            const handle = { pageNum: items[i].pageNum, key: items[i].pageNum + '_' + pageZoom.toFixed(4), cancel: () => {} };
            prefetchTasks.add(handle);
            try {
              await renderPdfPage(items[i].pageNum, pageZoom, { onTask: task => { handle.cancel = () => { try { task.cancel(); } catch (_) {} }; } });
            } finally { prefetchTasks.delete(handle); }
          }
        } catch (error) {
          // 先読みの失敗は表示に影響させない（実際に開いた時に通常の描画と失敗表示を行う）。
          console.debug('[viewer] PDF prefetch skipped', error?.message || error);
        }
      }
    }, 150);
  }

  async function showGroup(newIdx) {
    if (items.length === 0) return;
    // EPUBはシークバー・目次から章へ移る（章の中のページ送りは viewer-epub.js）
    if (isEpub) return window.MeldexViewerEpub?.goToChapter?.(newIdx);
    if (!isPdf) return showGroupNow(newIdx);
    // 先読み中の描画は、今から表示するページ以外を取り消して手を空ける。
    let target = newIdx < 0 ? items.length - 1 : (newIdx >= items.length ? 0 : newIdx);
    target = pdfPairStart(target);
    cancelPdfPrefetch(new Set(getGroup(target).map(i => items[i]?.pageNum)));
    const finishPdfWork = beginPdfWork();
    try {
      return await showGroupNow(newIdx);
    } finally {
      finishPdfWork();
    }
  }

  async function showGroupNow(newIdx) {
    const token = ++showGroupToken;
    const loadingToken = isViewerLoadingPending()
      ? viewerLoadingToken
      : showViewerLoadingSoon(isPdf ? 'PDFを読み込み中...' : '画像を読み込み中...');
    resetPan();
    if (newIdx < 0) newIdx = items.length - 1;
    if (newIdx >= items.length) newIdx = 0;
    // PDF見開き: 1ページ目は単体、以降は 2-3 / 4-5 相当の組に調整
    if (isPdf) newIdx = pdfPairStart(newIdx);
    if (mode === 'single') {
      if (!isPdf) loadImageMeta(items[newIdx]);
    } else {
      await ensureGroupMeta(newIdx);
    }
    if (token !== showGroupToken) return;
    window.MeldexViewerAnnotations?.resetPointerPath?.();
    idx = newIdx;
    const group = getGroup(idx);
    if (group.length === 0) return;
    // 件数表示・シークバー・ページ一覧は、描画の完了を待たずに選んだページへ合わせる。
    // 大きなスキャンPDFでは1ページの描画に時間がかかり、待つと一覧が古い位置に残っていた
    // （2026-11-27 利用者の依頼「本文でページを変えたらページ一覧もそのページへ」）。
    updateViewerPositionControls();
    notifyParentCurrentViewerFile();
    updateWindowTitle();
    if (!isPdf) {
      const progressive = cloudProgressiveViewer();
      // M-028: 別の画像へ移ったら、前の画像のための先読み・裏の要求（未送信分）を取り消す。
      if (progressive) renewViewerNavigation(group.map(i => items[i]?.path || '').join('\n'));
      const shown = Promise.all(group.map(i => ensureItemUrl(items[i])));
      // 表示中の画像を先に待ち列へ入れてから、「今 → 次 → 前」の縮小版を先読みする。
      if (progressive) void prefetchNearbyPreviews(idx, items);
      await shown;
      if (token !== showGroupToken) return;
    }
    if (isPdf && fitMode !== 'none') {
      await Promise.all(group.map(async i => {
        if (items[i].w && items[i].h) return;
        const size = await PdfRenderer.getPageNaturalSize(pdfDoc, items[i].pageNum);
        items[i].w = size.width;
        items[i].h = size.height;
      }));
      if (token !== showGroupToken) return;
      // 倍率はキャッシュのキーに含まれるため、ページを移るたびに描画済みのページを捨てない。
      if (pdfAutoFit) zoom = computeFitZoomForPdfGroup(group);
    }
    const target = activeLayer === 'A' ? 'B' : 'A';
    const layer = document.getElementById('layer' + target);
    window.MeldexViewerTextLayer?.disposeIn(layer);
    layer.innerHTML = '';
    incomingLayer = target;

    if (group.length === 1) {
      if (isPdf) {
        const canvas = await renderPdfPage(items[group[0]].pageNum);
        if (token !== showGroupToken) return;
        layer.appendChild(canvas);
      } else if (items[group[0]].type === 'video') {
        const video = window.MeldexViewerVideo.buildVideoElement(items[group[0]], displayItemUrl(items[group[0]]), { className: 'img-single' });
        if (items[group[0]].posterUrl) video.poster = items[group[0]].posterUrl;
        attachStreamFallback(video, items[group[0]]);
        applyImageFitStyle(video, false);
        layer.appendChild(video);
      } else if (items[group[0]].type === 'audio') {
        // 音声には寸法が無いため applyImageFitStyle は使わない（固定サイズのカード表示。
        // viewer.css の .viewer-audio-player）。
        const audioCard = window.MeldexViewerAudio.buildAudioElement(items[group[0]], displayItemUrl(items[group[0]]));
        attachStreamFallback(audioCard.querySelector?.('audio'), items[group[0]]);
        layer.appendChild(audioCard);
      } else {
        const img = document.createElement('img');
        img.className = 'img-single'; img.src = displayItemUrl(items[group[0]]); img.draggable = false;
        img._viewerItem = items[group[0]];
        prepareViewerImage(img, items[group[0]]);
        wireImageDragToggle(img, () => items[group[0]]);
        applyImageFitStyle(img, false);
        layer.appendChild(img);
        window.MeldexImageLoading?.track?.(img, { host: layer, label: '画像を読み込んでいます' });
      }
    } else {
      const spread = document.createElement('div');
      spread.className = 'spread';
      const order = rightToLeft() ? [group[1], group[0]] : group;
      for (const i of order) {
        if (isPdf) {
          const canvas = await renderPdfPage(items[i].pageNum);
          if (token !== showGroupToken) return;
          spread.appendChild(canvas);
        } else {
          // 見開き対象は常に画像（動画はgetGroup()で常に単体になるためここには来ない）
          const img = document.createElement('img');
          img.src = displayItemUrl(items[i]); img.draggable = false;
          img._viewerItem = items[i];
          prepareViewerImage(img, items[i]);
          wireImageDragToggle(img, () => items[i]);
          applyImageFitStyle(img, true);
          spread.appendChild(img);
          window.MeldexImageLoading?.track?.(img, { host: spread, label: '画像を読み込んでいます' });
        }
      }
      layer.appendChild(spread);
    }

    // A solitary cover/end page occupies its physical side of the spread.
    if (mode !== 'single' && group.length === 1 && (isPdf || items[group[0]].type === 'image')) {
      const media = layer.firstElementChild;
      if (media) {
        const spread = document.createElement('div');
        spread.className = 'spread viewer-solitary-page';
        spread.dataset.side = idx === 0 ? firstSide : (rightToLeft() ? 'right' : 'left');
        const blank = document.createElement('div');
        blank.className = 'viewer-blank-page'; blank.setAttribute('aria-hidden', 'true');
        spread.appendChild(media); spread.appendChild(blank); layer.appendChild(spread);
        if (!isPdf) applyImageFitStyle(media, true);
      }
    }

    // 背景ブラー（画像のみ。動画・音声のCSS背景描画は不可/無意味なので対象外）
    const primaryItem = items[group[0]];
    const isSingleMediaTakeover = primaryItem?.type === 'video' || primaryItem?.type === 'audio';
    if (bgBlur && !isPdf && !isSingleMediaTakeover) {
      const bgT = activeLayer === 'A' ? 'bgB' : 'bgA';
      const bgO = activeLayer === 'A' ? 'bgA' : 'bgB';
      document.getElementById(bgT).style.backgroundImage = Utils.cssUrl(displayItemUrl(items[group[0]]));
      document.getElementById(bgT).classList.add('show');
      document.getElementById(bgO).classList.remove('show');
    } else {
      document.getElementById('bgA')?.classList.remove('show');
      document.getElementById('bgB')?.classList.remove('show');
    }

    // 動画・音声表示中は見開き/マンガの切替を無効化（常に単体表示のため）
    const selMode = document.getElementById('sel-mode');
    if (selMode) selMode.disabled = isSingleMediaTakeover;

    // メディアロード完了後にレイヤー切り替え（白フラッシュ防止）
    const media = layer.querySelectorAll('img, video, audio');
    updateViewerPositionControls();
    updateHud();
    const swapLayers = () => {
      if (token !== showGroupToken) return;
      const previousLayer = document.getElementById('layer' + activeLayer);
      previousLayer.classList.remove('show');
      window.MeldexViewerTextLayer?.disposeIn(previousLayer);
      layer.classList.add('show');
      activeLayer = target;
      incomingLayer = '';
      updateMediaDragSource(layer, items[group[0]]);
      // レイヤーを入れ替えた後にもう一度合わせる。入替前は直前の画像・動画がまだ
      // 表示中扱いのため、動画から画像へ移ってもシークバーが再生位置のままになる。
      updateViewerPositionControls();
      updateZoomLabel();
      hideViewerLoading(loadingToken);
      // メディアロード完了・レイヤー入替後に呼ぶ（早期呼び出しはしない）
      window.MeldexViewerAnnotations?.onSceneChanged?.();
      if (!window.MeldexViewerAnnotations) void window.MeldexViewerHighlights?.loadNativeExisting?.();
      if (isPdf) layer.querySelectorAll('canvas.page-canvas').forEach(canvas => {
        canvas._viewerNativeTextReady = window.MeldexViewerTextLayer?.pdf(canvas, pdfDoc, canvas._viewerPageNum, zoom, pdfPath);
        canvas._viewerTextReady = canvas._viewerNativeTextReady
          .then(() => window.MeldexViewerOcr?.onSceneChanged())
          .catch(error => console.warn('テキストを読み込めませんでした', error));
      });
      window.MeldexViewerTextLayer?.updateIndicator();
      if (isPdf) schedulePdfPrefetch();
      if (!isPdf) window.MeldexViewerOcr?.onSceneChanged();
      window.MeldexViewerVideo?.startActiveVideoPlayback?.();
      window.MeldexViewerAudio?.startActiveAudioPlayback?.();
      window.MeldexStandaloneNative?.markReady();
      if (!isPdf) requestOriginalsForZoom();
    };
    if (media.length > 0) {
      await Promise.all([...media].map(el => {
        if (el.tagName === 'VIDEO') return window.MeldexViewerVideo.waitForVideoReady(el);
        if (el.tagName === 'AUDIO') return window.MeldexViewerAudio.waitForAudioReady(el);
        return waitForViewerImage(el);
      })).then(results => {
        if (token !== showGroupToken) return;
        if (results.some(ok => !ok)) {
          showViewerStableState('error', 'メディアを読み込めませんでした', () => {
            showViewerLoading('メディアを再読み込み中...');
            showGroup(idx);
          });
          return;
        }
        swapLayers();
      });
    } else {
      swapLayers();
    }
  }

  // 画像のD&D(ボードへのカード化)は既定で無効化し、パンとのジェスチャー競合(ネイティブドラッグゴースト)
  // を避ける。Ctrlキーを押しながらのmousedownの間だけ従来のD&Dを有効化する
  // （ビューワー残課題修正計画 2026-08-04「1. 非破壊リサイズ」）。
  function wireImageDragToggle(img, getItem) {
    img.addEventListener('mousedown', (ev) => { img.draggable = !!ev.ctrlKey; });
    img.addEventListener('dragstart', (ev) => {
      if (!img.draggable) { ev.preventDefault(); return; }
      const item = getItem();
      if (!item) return;
      ev.dataTransfer.setData('text/plain', item.url);
      ev.dataTransfer.setData('text/uri-list', new URL(item.url, location.href).href);
      ev.dataTransfer.setData('application/x-meldex-node', JSON.stringify({ name: item.name || item.path, path: item.path || '', type: 'image' }));
      ev.dataTransfer.effectAllowed = 'copy';
    });
    img.addEventListener('dragend', () => { img.draggable = false; });
  }

  function writeViewerMediaDrag(transfer, item) {
    if (!transfer || !item?.path || !['image', 'video'].includes(item.type)) return false;
    const local = window.MeldexViewerCloudFileOpen?.fileForUrl?.(item.path);
    if (local && transfer.items.add(local)) {
      transfer.effectAllowed = 'copy';
      return true;
    }
    if (/^(?:https?:|blob:|data:)/i.test(item.path)) {
      if (!/^https?:/i.test(item.path)) return false;
      transfer.setData('text/uri-list', item.path);
      transfer.setData('text/plain', item.path);
      transfer.effectAllowed = 'copy';
      return true;
    }
    const payload = MeldexDnD.writeNodePayload(transfer, item, 'viewer');
    if (payload) transfer.effectAllowed = 'copy';
    return Boolean(payload);
  }

  const mediaDragButton = document.getElementById('btn-drag-media');
  // あふれメニューの操作はクリックで中継するため、ドラッグするボタンは元の行に置く。
  window.MeldexToolbarOverflow?.setup({ toolbar: '#controls', keep: ['#btn-drag-media'] });
  let mediaDragItem = null;
  let mediaDragFile = null;
  let mediaDragRevision = 0;
  function updateMediaDragSource(layer, item) {
    const revision = ++mediaDragRevision;
    mediaDragItem = null;
    mediaDragFile = null;
    if (!mediaDragButton) return;
    const canvas = layer.querySelector('canvas.page-canvas');
    mediaDragButton.hidden = !canvas && !['image', 'video'].includes(item?.type);
    mediaDragButton.disabled = !!canvas;
    if (!canvas) {
      mediaDragItem = item;
      return;
    }
    // DataTransfer へ書けるのは dragstart 中だけなので、表示が確定したページを先に画像にする。
    const capture = () => {
      if (revision !== mediaDragRevision || !canvas.isConnected) return;
      const snapshot = document.createElement('canvas');
      const ratio = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
      snapshot.width = Math.max(1, Math.round(canvas.width * ratio));
      snapshot.height = Math.max(1, Math.round(canvas.height * ratio));
      snapshot.getContext('2d').drawImage(canvas, 0, 0, snapshot.width, snapshot.height);
      const localName = window.MeldexViewerCloudFileOpen?.fileForUrl?.(pdfPath)?.name;
      const stem = (localName || pdfPath.split(/[\\/]/).pop() || 'PDF').replace(/\.pdf$/i, '');
      const pageNumber = canvas._viewerPageNum;
      snapshot.toBlob(blob => {
        if (!blob || revision !== mediaDragRevision) return;
        mediaDragFile = new File([blob], stem + ' - ' + pageNumber + '.png', { type: 'image/png' });
        mediaDragButton.disabled = false;
        snapshot.width = snapshot.height = 0;
      }, 'image/png');
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(capture, { timeout: 150 });
    else setTimeout(capture, 0);
  }

  mediaDragButton?.addEventListener('dragstart', event => {
    if (!event.dataTransfer || isViewerLoadingVisible()) {
      event.preventDefault();
      return;
    }
    if (mediaDragFile && event.dataTransfer.items.add(mediaDragFile)) {
      event.dataTransfer.effectAllowed = 'copy';
      return;
    }
    if (!writeViewerMediaDrag(event.dataTransfer, mediaDragItem)) event.preventDefault();
  });

  function nextGroup() {
    if (isEpub) return window.MeldexViewerEpub?.next?.();
    if (whenFolderItemsReady(nextGroup)) return;
    const group = getGroup(idx);
    const last = group.at(-1) ?? idx;
    showGroup(isPdf && visiblePdfPages && last === visiblePdfPages.at(-1) ? 0 : last + 1);
  }
  function previousVisiblePdfPage(index, wrap = true) {
    if (!visiblePdfPages) return index > 0 ? index - 1 : (wrap ? items.length - 1 : -1);
    return visiblePdfPages[visiblePdfIndex(index) - 1] ?? (wrap ? visiblePdfPages.at(-1) : -1);
  }
  function goToIndex(newIdx) { return showGroup(newIdx); } // シークバー等の直接ジャンプ用

  // 本体のフォルダツリー・フォルダパネルで選択を矢印キーで動かした時に、表示をその選択へ合わせる
  // （2026-12-01 利用者の依頼「選択の移動に表示先も追従」）。表示中の一覧にそのファイルがある時だけ
  // 同じビューワーの中で移り（読み込み直さない）、無ければ false を返す。一覧は絶対パスと
  // 保存先からの相対パスが混ざるため、片方が相対の時は末尾の一致で照合する。
  function viewerItemPathKey(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/#page=\d+$/i, '').replace(/\/$/, '').toLowerCase();
  }
  function indexOfItemPath(path) {
    const key = viewerItemPathKey(path);
    if (!key) return -1;
    return items.findIndex(item => {
      const itemKey = viewerItemPathKey(item?.path);
      return !!itemKey && (itemKey === key || itemKey.endsWith('/' + key) || key.endsWith('/' + itemKey));
    });
  }
  async function goToPath(path) {
    if (isPdf || isEpub || sheetContextId || !items.length) return false;
    let index = indexOfItemPath(path);
    const pending = folderItemsPending;
    if (index < 0 && pending && pending.token === collectionLoadToken) {
      await pending.promise;
      if (pending.token !== collectionLoadToken) return false;
      index = indexOfItemPath(path);
    }
    if (index < 0) return false;
    if (!getGroup(idx).includes(index)) {
      pause();
      await showGroup(index);
    }
    return true;
  }
  async function prevGroup() {
    if (isEpub) return window.MeldexViewerEpub?.prev?.();
    if (items.length === 0) return;
    if (whenFolderItemsReady(prevGroup)) return;
    if (isPdf) { showGroup(previousVisiblePdfPage(idx)); return; }
    if (mode === 'single') { showGroup(idx <= 0 ? items.length - 1 : idx - 1); return; }
    if (!isPdf && idx <= 0 && cloudProgressiveViewer()) {
      // M-028: Cloudでは見開きの末尾へ戻る時にフォルダ内の全画像を取らない。末尾2枚の寸法（縮小版）だけで、
      // 他の「前へ」と同じく縦長2枚なら見開きにする。
      let last = items.length - 1;
      await Promise.all([items[last], items[last - 1]].filter(Boolean).map(loadImageMeta));
      if (last > 0 && items[last] && items[last - 1] && Utils.isPortrait(items[last]) && Utils.isPortrait(items[last - 1])) last--;
      showGroup(last);
      return;
    }
    if (!isPdf && idx <= 0) {
      await preloadImageMeta(0);
      const starts = [];
      for (let i = 0; i < items.length;) { starts.push(i); i += Math.max(1, getGroup(i).length); }
      showGroup(starts[starts.length - 1] || 0);
      return;
    }
    let prev = idx - 1;
    if (prev < 0) prev = items.length - 1;
    if (!isPdf) await Promise.all([items[prev], items[prev - 1]].filter(Boolean).map(loadImageMeta));
    if (mode !== 'single' && !isPdf && prev > 0 && items[prev] && items[prev-1] && Utils.isPortrait(items[prev]) && Utils.isPortrait(items[prev-1])) prev--;
    showGroup(prev);
  }

  function viewerIcon(name, size=16) {
    return typeof window.lucide === 'function' ? window.lucide(name, size) : '';
  }
  function play() {
    playing = true;
    const button = document.getElementById('btn-play');
    button.innerHTML = viewerIcon('pause');
    button.setAttribute('aria-label', '一時停止');
    scheduleNext();
  }
  function pause() {
    playing = false;
    clearTimeout(timer);
    const button = document.getElementById('btn-play');
    button.innerHTML = viewerIcon('play');
    button.setAttribute('aria-label', '再生');
  }
  function isPlaybackActive() {
    const media = document.querySelector('.layer.show video, .layer.show audio');
    return media ? !media.paused && !media.ended : playing;
  }
  function togglePlay() {
    // 動画・音声表示中はスライドショーのタイマーではなくメディア自体の再生/一時停止を
    // 切り替える（ビューワー残課題修正計画 2026-08-04「4. 動画ファイル対応」。音声は
    // サブパネル用の音声再生実装で同じパターンを踏襲）。
    if (items[idx]?.type === 'video' && window.MeldexViewerVideo?.toggleCurrentVideoPlayback?.()) return;
    if (items[idx]?.type === 'audio' && window.MeldexViewerAudio?.toggleCurrentAudioPlayback?.()) return;
    playing ? pause() : play();
  }
  function toggleReversePlay() {
    reversePlay = !reversePlay;
    flashStatus(reversePlay ? '逆順再生: ON' : '逆順再生: OFF');
    updateHud();
  }
  function scheduleNext() {
    clearTimeout(timer);
    if (!playing) return;
    // 動画・音声は自身の終了イベントから送る。画像用タイマーでは途中で飛ばさない。
    if (['video', 'audio'].includes(items[idx]?.type)) return;
    timer = setTimeout(() => { advanceSlideshow(); scheduleNext(); }, speed * 1000);
  }
  function advanceSlideshow() {
    return reversePlay ? prevGroup() : nextGroup();
  }

  // 1枚ずつシフト（見開き時に見開きの組み合わせを1枚ずらす）
  // 見開きでは組み合わせを全体で1ページずらし、1ページ先（前）から表示する。
  // 例: p01, p02-p03, p04-p05 で p02-p03 を表示中に「1枚進む」→ p01-p02, p03-p04, p05 の p03-p04。
  // PDFは組の始まりを規則で決め直すため、ずれを持たないと元の組へ戻っていた。
  function shiftForward() {
    if (mode === 'single' || isEpub) { nextGroup(); return; }
    pairShift ^= 1;
    showGroup(Math.min(items.length - 1, idx + 1));
  }
  function shiftBackward() {
    if (mode === 'single' || isEpub) { prevGroup(); return; }
    pairShift ^= 1;
    showGroup(isPdf ? Math.max(0, previousVisiblePdfPage(idx, false)) : Math.max(0, idx - 1));
  }

  // 画像要素にフィットモード+ズームを適用（width/heightで直接サイズ指定）
  // img/video 両対応（動画対応: ビューワー残課題修正計画 2026-08-04「4. 動画ファイル対応」）。
  // ズーム(item 2)のインプレース更新にも再利用する（DOM再構築なしでサイズだけ再計算）。
  // 表示倍率（ツールバーの%表示）は「原寸=100%」で表す（2026-09-15。以前はフィットした状態を
  // 100%と表示していた）。zoom はフィット方式が決める基準サイズに対する倍率のまま持ち、
  // 画面上の倍率＝基準倍率×zoom に換算して、表示・拡大縮小の上限下限・段階ズームに使う。
  // PDFは zoom 自体がページ原寸に対する倍率なので基準倍率を1とする。
  const DISPLAY_SCALE_MAX = 16;          // 原寸比の上限（1600%）
  const DISPLAY_EDGE_MAX_PX = 200000;    // 巨大画像を拡大しすぎて描画が破綻しないための長辺の上限
  let incomingLayer = '';                // showGroup() が組み立て中で、まだ表示を切り替えていないレイヤー

  function mediaNaturalSize(mediaEl) {
    if (!mediaEl) return null;
    const isVideo = mediaEl.tagName === 'VIDEO';
    // M-028: 縮小版を表示中の画像は、原寸の寸法で倍率と配置を計算する（差し替えても位置・倍率が変わらない）。
    if (!isVideo && mediaEl._viewerOriginalSize?.w && mediaEl._viewerOriginalSize?.h) {
      return { w: mediaEl._viewerOriginalSize.w, h: mediaEl._viewerOriginalSize.h };
    }
    const w = isVideo ? (mediaEl.videoWidth || 0) : (mediaEl.naturalWidth || mediaEl.width || 0);
    const h = isVideo ? (mediaEl.videoHeight || 0) : (mediaEl.naturalHeight || mediaEl.height || 0);
    return w && h ? { w, h } : null;
  }

  // フィット方式が決める基準倍率（原寸に対する倍率）。
  function fitBaseScale(nw, nh, isSpread) {
    const d = document.getElementById('display');
    const vw = isSpread ? (d.clientWidth - 24) / 2 : d.clientWidth;
    const vh = d.clientHeight;
    if (fitMode === 'original_contain') return Math.min(vw / nw, vh / nh, 1);
    if (fitMode === 'contain') return Math.min(vw / nw, vh / nh); // 長い方の辺をパネルにフィット
    if (fitMode === 'width') return vw / nw;
    if (fitMode === 'height') return vh / nh;
    return 1; // none（原寸）
  }

  function primaryMediaElement() {
    const layer = document.getElementById('layer' + (incomingLayer || activeLayer));
    return layer ? layer.querySelector('img, video') : null;
  }

  // 表示中の主メディア（見開きは先頭）の基準倍率。寸法がまだ分からない時は 0。
  function currentFitBaseScale() {
    if (isPdf || isEpub) return 1;
    const mediaEl = primaryMediaElement();
    const size = mediaNaturalSize(mediaEl);
    return size ? fitBaseScale(size.w, size.h, !!mediaEl.closest('.spread')) : 0;
  }

  function getDisplayScale() {
    const base = currentFitBaseScale();
    return (base > 0 ? base : 1) * zoom;
  }

  function updateZoomLabel() {
    const label = document.getElementById('zoom-label');
    if (label) label.textContent = Math.round(getDisplayScale() * 100) + '%';
  }

  // 要求された zoom を、画面上の倍率の上限・下限に収めて返す。以前はフィット時の20%〜500%に
  // 固定していたため、縦長画像などフィット倍率が小さい画像は原寸まで拡大できず、小さな画像を
  // 幅フィット等で引き伸ばしている時は原寸まで縮小できなかった。
  // 下限: フィット時の20%（ただし原寸より大きくはしない）。
  // 上限: 原寸の1600%（フィット時の5倍の方が大きい小さな画像はそちら）。
  function clampZoomMultiplier(requested) {
    const value = Number(requested) || 1;
    if (isEpub) return Math.max(0.5, Math.min(3, value)); // EPUBの倍率＝文字の大きさ
    if (isPdf) return Math.max(0.2, Math.min(5, value));
    const mediaEl = primaryMediaElement();
    const size = mediaNaturalSize(mediaEl);
    const base = size ? fitBaseScale(size.w, size.h, !!mediaEl.closest('.spread')) : 0;
    if (!(base > 0)) return Math.max(0.2, Math.min(5, value));
    const minScale = Math.min(base * 0.2, 1);
    const maxScale = Math.max(base * 5, Math.min(DISPLAY_SCALE_MAX, DISPLAY_EDGE_MAX_PX / Math.max(size.w, size.h)));
    return Math.max(minScale, Math.min(maxScale, value * base)) / base;
  }

  function applyImageFitStyle(mediaEl, isSpread) {
    const isVideo = mediaEl.tagName === 'VIDEO';
    const apply = () => {
      const size = mediaNaturalSize(mediaEl);
      if (!size) return;
      const scale = fitBaseScale(size.w, size.h, isSpread) * zoom;
      mediaEl.style.width = (size.w * scale) + 'px';
      mediaEl.style.height = (size.h * scale) + 'px';
      mediaEl.style.maxWidth = 'none';
      mediaEl.style.maxHeight = 'none';
      updateZoomLabel();
    };

    if (isVideo) {
      if (mediaEl.videoWidth) apply();
      else mediaEl.addEventListener('loadedmetadata', apply, { once: true });
    } else if (mediaEl.naturalWidth) {
      apply();
    } else {
      mediaEl.onload = apply;
    }
  }

  // PDFページのフィット倍率計算（副作用なし）。applyFit()とrefitPdfForResize()が使う。
  // 表示先の大きさがまだ無い（隠れたパネル・作り直し中）時に計算した倍率は0以下になり、
  // ページを描けなくなる。その時は今の倍率のままにし、大きさが決まった時の再フィットに任せる。
  function usableFitZoom(value) {
    return Number.isFinite(value) && value > 0 ? value : (zoom > 0 ? zoom : 1);
  }

  function computeFitZoomForPdfPage(pageW, pageH) {
    const d = document.getElementById('display');
    const vw = mode === 'single' ? d.clientWidth - 16 : (d.clientWidth - 24) / 2;
    const vh = d.clientHeight - 16;
    return usableFitZoom(PdfRenderer.computeFitZoom(fitMode, pageW, pageH, vw, vh));
  }

  function computeFitZoomForPdfGroup(group = getGroup(idx)) {
    const pages = group.map(i => items[i]).filter(item => item?.w && item?.h);
    if (!pages.length) return zoom;
    if (pages.length === 1) return computeFitZoomForPdfPage(pages[0].w, pages[0].h);
    const d = document.getElementById('display');
    const width = pages.reduce((sum, page) => sum + page.w, 0);
    const height = Math.max(...pages.map(page => page.h));
    return usableFitZoom(PdfRenderer.computeFitZoom(fitMode, width, height, d.clientWidth - 16, d.clientHeight - 16));
  }

  function applyFit() {
    pdfAutoFit = true;
    if (isEpub) return; // EPUBの倍率は文字の大きさ。フィットの計算はしない
    if (isPdf && items.length > 0 && items[0].w) {
      zoom = computeFitZoomForPdfGroup();
      renderCache.clear();
    } else {
      zoom = 1;
    }
  }

  // 既存canvasを再利用しbacking storeだけ更新する非破壊PDFズーム適用（DOM再構築なし）。
  // ページ・パン・回転・反転・アノテート状態は変更しない。refitPdfForResize()とズーム系(item 2)が共用する。
  function applyPdfZoomInPlace(newZoom) {
    if (Math.abs(newZoom - zoom) < 0.0005) { zoom = newZoom; return; }
    zoom = newZoom;
    renderCache.clear();
    updateViewerPositionControls();
    const layer = document.getElementById('layer' + activeLayer);
    const canvases = layer ? Array.from(layer.querySelectorAll('canvas.page-canvas')) : [];
    return Promise.all(canvases.map(canvas => {
      const pageNum = canvas._viewerPageNum;
      if (!pageNum || !pdfDoc) return;
      return PdfRenderer.refitCanvas(canvas, pdfDoc, pageNum, zoom)
        .then(() => {
          cachePdfCanvas(pageNum + '_' + zoom.toFixed(4), canvas);
          // refitCanvas()はasync（canvas.style.width/heightの更新が非同期）のため、
          // 直後のclampPan()は旧サイズを見てしまうことがある。実サイズ確定後に再クランプする。
          clampPan();
          applyPan();
        })
        .catch(() => {});
    }));
  }

  // リサイズ後の非破壊PDF再フィット。fitMode==='none'では倍率を変えない。
  function refitPdfForResize() {
    if (!isPdf || !items.length || fitMode === 'none' || !pdfAutoFit) return;
    const group = getGroup(idx);
    if (!group.every(i => items[i]?.w && items[i]?.h)) return;
    applyPdfZoomInPlace(computeFitZoomForPdfGroup(group));
  }

  function setFitUI(flash = true) {
    // モードごとに異なるアイコンを割り当てる（ビューワー残課題修正計画 2026-08-04
    // 「5. フィット切替ボタンのアイコン」）。
    const fitLabels = {original_contain:window.MeldexStandaloneNative ? 'フィット: 縮小のみ' : 'フィット: 原寸（収める）',contain:'フィット: 全体',height:'フィット: 高さ',width:'フィット: 幅',none:'フィット: 原寸'};
    const fitIcons = {original_contain:'minimize2',contain:'maximize2',height:'moveVertical',width:'moveHorizontal',none:'scanLine'};
    const btn = document.getElementById('btn-fit');
    btn.classList.toggle('active', fitMode !== 'original_contain' && fitMode !== 'contain');
    btn.innerHTML = viewerIcon(fitIcons[fitMode] || 'maximize2');
    btn.title = fitLabels[fitMode] || 'フィット';
    btn.setAttribute('aria-label', btn.title);
    if (flash) flashStatus(({original_contain:window.MeldexStandaloneNative ? '縮小のみ' : '原寸（収める）',contain:'全体フィット',height:'高さフィット',width:'幅フィット',none:'原寸表示'})[fitMode] || fitMode);
  }

  let flashStatusTimer = 0;
  let flashStatusRestore = '';
  function flashStatus(msg, ms=1500) {
    const el = document.getElementById('hud-status');
    if (!flashStatusTimer) flashStatusRestore = el.textContent;
    clearTimeout(flashStatusTimer);
    el.textContent = msg;
    document.getElementById('hud-info').hidden = !hudVisible;
    document.getElementById('hud').classList.remove('hidden');
    flashStatusTimer = setTimeout(() => {
      el.textContent = flashStatusRestore;
      flashStatusTimer = 0;
      if (!hudVisible) document.getElementById('hud').classList.add('hidden');
    }, ms);
  }

  function setHudInfo(lines) {
    const el = document.getElementById('hud-info');
    el.replaceChildren();
    lines.forEach((line, i) => {
      if (i > 0) el.appendChild(document.createElement('br'));
      el.appendChild(document.createTextNode(line));
    });
  }

  function updateHud() {
    document.getElementById('hud-info').hidden = !hudVisible;
    const fitLabels = {original_contain:window.MeldexStandaloneNative ? '縮小のみ' : '原寸（収める）',contain:'全体',width:'幅',height:'高さ',none:'原寸'};
    const info = [isPdf ? 'PDF: ' + pdfPath.split('/').pop() : isEpub ? 'EPUB: ' + epubPath.split(/[\\/]/).pop() : isSingle ? singleFile.split('/').pop() : '画像: ' + items.length + '枚'];
    info.push('モード: ' + ({single:'単ページ',spread:'見開き'}[mode] || mode));
    info.push('進む方向: ' + ({up:'上へ',down:'下へ',left:'左へ',right:'右へ'}[direction] || direction));
    info.push('フィット: ' + (fitLabels[fitMode] || fitMode));
    if (!isPdf) info.push('再生速度: ' + speed.toFixed(1) + 's' + (reversePlay ? ' (逆順)' : ''));
    if (isPdf) info.push('ズーム: ' + Math.round(zoom * 100) + '%');
    if (isEpub) info.push('文字の大きさ: ' + Math.round(zoom * 100) + '%');
    setHudInfo(info);
    const status = playing ? (reversePlay ? '◀ 逆再生中' : '▶ 再生中') : '⏸ 停止';
    if (flashStatusTimer) flashStatusRestore = status;
    else document.getElementById('hud-status').textContent = status;
  }

  // 動画・音声は showGroup() で作り直すと <video>/<audio> ごと差し替わり、再生位置が
  // 先頭へ戻ってしまう。表示対象が変わらない再表示（フィット切替・表示モード・背景ブラー）は
  // DOMを作り直さず、その場でフィットだけ適用し直す。
  function refreshCurrentGroupInPlace(fitOnly = false) {
    if (isPdf || items.length === 0) return false;
    const type = items[idx]?.type;
    const layer = document.getElementById('layer' + activeLayer);
    const image = fitOnly && !incomingLayer && layer?.querySelector('img.img-single, .spread img');
    if (!image && (type !== 'video' && type !== 'audio' || !layer?.querySelector('video, audio'))) return false;
    resetPan();
    reapplyMediaFitStyle();
    clampPan();
    applyPan();
    updateViewerPositionControls();
    updateHud();
    return true;
  }

  function setMode(nextMode) {
    if (!['single', 'spread', 'manga'].includes(nextMode)) return;
    // 旧名 manga（見開き_左へ）は「見開き＋左へ」として受ける（スクリーンショットの位置・外部の呼出し）。
    const nextDirection = nextMode === 'manga' ? 'left' : direction;
    if (nextMode === 'manga') nextMode = 'spread';
    if (!savePageSettings(pageSettingsPatch(nextMode, nextDirection, firstSide))) {
      syncModeControls();
      return false;
    }
    const directionChanged = nextDirection !== direction;
    mode = nextMode;
    direction = nextDirection;
    pairShift = 0;
    syncModeControls();
    if (directionChanged) notifyDirection();
    notifyPageState();
    if (isEpub) { window.MeldexViewerEpub?.setDirection?.(direction); window.MeldexViewerEpub?.setMode?.(mode); updateHud(); return; }
    if (isPdf) applyFit();
    if (refreshCurrentGroupInPlace()) return;
    showGroup(idx);
  }

  function setDirection(nextDirection) {
    if (!PageState.DIRECTIONS.includes(nextDirection)) return false;
    if (nextDirection === direction) { syncModeControls(); return true; }
    if (!savePageSettings(pageSettingsPatch(mode, nextDirection, firstSide))) {
      syncModeControls();
      return false;
    }
    const orderChanged = mode !== 'single' && (direction === 'left') !== (nextDirection === 'left');
    direction = nextDirection;
    pairShift = 0;
    syncModeControls();
    notifyDirection();
    notifyPageState();
    updateHud();
    if (isEpub) { window.MeldexViewerEpub?.setDirection?.(direction); return true; }
    // 見開きの並び順（左右）が変わる時だけ描き直す。上下左右の切替だけなら表示はそのまま。
    if (orderChanged && !refreshCurrentGroupInPlace()) showGroup(idx);
    return true;
  }

  function setFirstSide(value) {
    if (!['left', 'right'].includes(value)) return;
    if (!savePageSettings(pageSettingsPatch(mode, direction, value))) return false;
    firstSide = value;
    pairShift = 0;
    notifyPageState();
    if (isEpub) return;
    if (!refreshCurrentGroupInPlace()) showGroup(idx);
  }

  function setFitMode(nextFit) {
    if (!['original_contain', 'contain', 'height', 'width', 'none'].includes(nextFit)) return false;
    if (!saveDisplayPreference('viewer-fit', nextFit)) return false;
    fitMode = nextFit;
    // EPUBのフィットは文字の大きさを標準（100%）へ戻す
    if (isEpub) { setFitUI(); setZoomAt(null, null, 1); return true; }
    if (nextFit === 'none') zoom = 1;
    renderCache.clear();
    applyFit();
    setFitUI();
    if (refreshCurrentGroupInPlace(true)) return true;
    showGroup(idx);
    return true;
  }

  function cycleFit() {
    const modes = ['original_contain', 'contain', 'height', 'width', 'none'];
    setFitMode(modes[(modes.indexOf(fitMode) + 1) % modes.length]);
  }

  // 画像/動画の現レイヤーへインプレースでフィットスタイルを再適用する（DOM再構築なし）。
  function reapplyMediaFitStyle() {
    const layer = document.getElementById('layer' + activeLayer);
    if (!layer) return;
    const isSpread = !!layer.querySelector('.spread');
    layer.querySelectorAll('img, video').forEach(el => applyImageFitStyle(el, isSpread));
    requestOriginalsForZoom();
  }

  // ズームを showGroup() の全再描画ではなくインプレース適用する（ビューワー残課題修正計画
  // 2026-08-04「2. カーソル位置中心のホイールズーム」）。PDFはcanvasのbacking storeだけ更新、
  // 画像/動画はstyle.width/heightだけ再計算する。clientX/Yを渡すとカーソル位置を中心にズームする
  // （渡さない場合は#display中心を基準にする）。
  // PDFでは再描画完了のPromiseを返す。位置の復元はこれを待ってからパンを適用する。
  function setZoomAt(clientX, clientY, requestedZoom) {
    if (items.length === 0) return;
    const oldZoom = zoom;
    const targetZoom = clampZoomMultiplier(requestedZoom);
    if (Math.abs(targetZoom - oldZoom) < 0.0005) return;
    if (isEpub) {
      zoom = window.MeldexViewerEpub?.setFontScale?.(targetZoom) ?? targetZoom;
      updateViewerPositionControls();
      updateHud();
      return;
    }
    const display = document.getElementById('display');
    const point = viewerLogicalPoint(display, clientX, clientY);
    // c = カーソル位置（回転・反転を戻したビューポート論理座標）− #display中心。
    // 変形後のメディア矩形を基準にしないため、連続ズームでも誤差を累積させない。
    const cX = point.x;
    const cY = point.y;
    const oldPanX = panX, oldPanY = panY;
    let rendering;
    if (isPdf) { pdfAutoFit = false; rendering = applyPdfZoomInPlace(targetZoom); }
    else { zoom = targetZoom; reapplyMediaFitStyle(); }
    const k = targetZoom / oldZoom; // ズーム前後の倍率比
    // newPan = c − k*(c − oldPan)
    panX = cX - k * (cX - oldPanX);
    panY = cY - k * (cY - oldPanY);
    clampPan();
    applyPan();
    updateViewerPositionControls();
    updateHud();
    return rendering;
  }
  // ボタン・キー・ホイールの段階ズーム。画面上の倍率で1.2倍ずつ変え、原寸（100%）をまたぐ時は
  // 一度100%で止める。
  function zoomAt(clientX, clientY, dir) {
    const base = currentFitBaseScale();
    if (!(base > 0)) {
      setZoomAt(clientX, clientY, dir === 'out' ? zoom / 1.2 : zoom * 1.2);
      return;
    }
    const current = base * zoom;
    let next = dir === 'out' ? current / 1.2 : current * 1.2;
    if ((current < 0.999 && next > 1.001) || (current > 1.001 && next < 0.999)) next = 1;
    setZoomAt(clientX, clientY, next / base);
  }
  function zoomIn() { zoomAt(null, null, 'in'); }
  function zoomOut() { zoomAt(null, null, 'out'); }

  // ダブルクリック／ダブルタップは、現在のフィット方式を壊さず倍率とパンだけを初期値へ戻す。
  // setOriginal() は fitMode 自体を none に変えるため、ズームリセット用途には使わない。
  function resetZoom() {
    if (items.length === 0) return;
    if (isEpub) { setZoomAt(null, null, 1); return; }
    if (isPdf) { pdfAutoFit = false; applyPdfZoomInPlace(1); }
    else { zoom = 1; reapplyMediaFitStyle(); }
    resetPan();
    updateViewerPositionControls();
    updateHud();
  }

  function toggleBg() {
    if (!saveDisplayPreference('viewer-bg', !bgBlur)) return;
    bgBlur = !bgBlur;
    document.getElementById('btn-bg').classList.toggle('active', bgBlur);
    if (!bgBlur) { document.getElementById('bgA').classList.remove('show'); document.getElementById('bgB').classList.remove('show'); }
    else if (!isPdf && !refreshCurrentGroupInPlace()) showGroup(idx);
  }

  function toggleHud() {
    if (!saveDisplayPreference('viewer-hud', !hudVisible)) return;
    hudVisible = !hudVisible;
    document.getElementById('hud-info').hidden = !hudVisible;
    document.getElementById('hud').classList.toggle('hidden', !hudVisible);
    document.getElementById('btn-hud').classList.toggle('active', hudVisible);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  }
  document.addEventListener('fullscreenchange', () => {
    document.getElementById('btn-fullscreen').classList.toggle('active', !!document.fullscreenElement);
  });

  function applyViewerTransform() {
    const display = document.getElementById('display');
    const sx = flipH ? -1 : 1;
    const sy = flipV ? -1 : 1;
    display.style.transform = `scale(${sx},${sy}) rotate(${rotateDeg}deg)`;
  }

  function toggleFlipH() {
    flipH = !flipH;
    document.getElementById('btn-flip-h').classList.toggle('active', flipH);
    applyViewerTransform();
  }
  function toggleFlipV() {
    flipV = !flipV;
    document.getElementById('btn-flip-v').classList.toggle('active', flipV);
    applyViewerTransform();
  }
  function rotate() {
    rotateDeg = (rotateDeg + 90) % 360;
    applyViewerTransform();
  }
  function setRotateDeg(value) {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    rotateDeg = ((next % 360) + 360) % 360;
    applyViewerTransform();
  }
  function setOriginal() {
    return setFitMode('none');
  }

  function setSpeed(value) {
    const requested = Number.parseFloat(value);
    const next = Number.isFinite(requested) ? Math.max(0.5, Math.min(60, requested)) : 3;
    if (!saveDisplayPreference('viewer-speed', next)) {
      document.getElementById('speed').value = speed;
      return;
    }
    speed = next;
    document.getElementById('speed').value = speed;
    document.getElementById('speed-label').textContent = speed.toFixed(1) + 's';
    if (playing) scheduleNext();
  }
  function setFadeMs(value) {
    const requested = Number.parseInt(value, 10);
    const next = Number.isFinite(requested) ? Math.max(0, Math.min(5000, requested)) : 300;
    if (!saveDisplayPreference('viewer-fade', next)) return;
    fadeMs = next;
    document.documentElement.style.setProperty('--fade-ms', fadeMs + 'ms');
  }

  let panX = 0, panY = 0; // ドラッグで画像位置移動（transform方式: 画像がウィンドウ内に収まっていてもパン可能）
  function applyPan() {
    const layer = document.getElementById('layer' + activeLayer);
    if (layer) layer.style.transform = `translate(${panX}px, ${panY}px)`;
  }
  function resetPan() { panX = 0; panY = 0; document.getElementById('layerA').style.transform = ''; document.getElementById('layerB').style.transform = ''; }
  function panBy(deltaX, deltaY) {
    panX += Number(deltaX) || 0;
    panY += Number(deltaY) || 0;
    // PDFはcanvasの寸法更新が非同期なので、旧寸法でパンを狭くクランプしない。
    // applyPdfZoomInPlace()のrefit完了時に新寸法でクランプされる。
    if (!isPdf) clampPan();
    applyPan();
  }
  function setPan(nextX, nextY) {
    panX = Number(nextX) || 0;
    panY = Number(nextY) || 0;
    if (!isPdf) clampPan();
    applyPan();
  }

  function viewerLogicalPoint(display, clientX, clientY) {
    if (!display) return { x: 0, y: 0 };
    const rect = display.getBoundingClientRect();
    let dx = (typeof clientX === 'number' ? clientX : rect.left + rect.width / 2) - (rect.left + rect.width / 2);
    let dy = (typeof clientY === 'number' ? clientY : rect.top + rect.height / 2) - (rect.top + rect.height / 2);
    // applyViewerTransform() は scale(...) rotate(...) の順で宣言するため、画面座標から
    // 論理座標へ戻す時は反転を戻してから逆回転する。
    return Utils.logicalPointFromScreenDelta(dx, dy, flipH, flipV, rotateDeg);
  }

  // パンの可動範囲を、回転・反転を戻した表示面の座標（panX/panY と同じ座標系）で求める。
  // 実メディア要素（img/video/canvas。見開きは2枚の合算）のレイアウト上の位置と大きさ
  // （offsetLeft/Top の累積。パン用の transform を含まない）を使う。ラッパー
  // （.viewer-ann-scene-wrap / .spread）の矩形は使わない（コンテナ寸法に頭打ちされ、はみ出し量が
  // 常に0になることを v0.7.139 検証で実測）。以前は画面上の矩形のはみ出し量を中央配置前提で
  // 上下左右へ対称に振り分けていたため、上端に寄った縦長画像は下端まで届かず、90度回転時は
  // 縦横の取り違えで長辺方向へパンできなかった（2026-09-15）。見える範囲は #display の大きさを
  // 現在の回転角で表示面の座標へ戻した範囲とする。
  function getPanLimits() {
    const display = document.getElementById('display');
    const layer = document.getElementById('layer' + activeLayer);
    if (!display || !layer) return null;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    layer.querySelectorAll('img, video, canvas').forEach(el => {
      const width = el.offsetWidth, height = el.offsetHeight;
      if (!width || !height) return;
      let x = 0, y = 0, node = el;
      while (node && node !== layer) { x += node.offsetLeft; y += node.offsetTop; node = node.offsetParent; }
      if (node !== layer) return;
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x + width); bottom = Math.max(bottom, y + height);
    });
    if (!(right > left && bottom > top)) return null;
    const rad = rotateDeg * Math.PI / 180;
    const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
    const halfWidth = (display.clientWidth * cos + display.clientHeight * sin) / 2;
    const halfHeight = (display.clientWidth * sin + display.clientHeight * cos) / 2;
    return {
      x: panAxisLimit(left, right, layer.clientWidth / 2, halfWidth),
      y: panAxisLimit(top, bottom, layer.clientHeight / 2, halfHeight),
    };
  }

  // 1軸分の可動範囲。見える範囲に収まる軸は null（中央のまま動かさない）。
  function panAxisLimit(start, end, center, half) {
    if (end - start <= half * 2 + 1) return null;
    return { min: center + half - end, max: center - half - start };
  }

  // パン移動時・ズーム変更後に適用する。コンテンツが見える範囲に収まる軸はpan=0に固定する。
  function clampPan() {
    const limits = getPanLimits();
    panX = limits?.x ? Math.max(limits.x.min, Math.min(limits.x.max, panX)) : 0;
    panY = limits?.y ? Math.max(limits.y.min, Math.min(limits.y.max, panY)) : 0;
  }

  (function installPointerPan() {
    const display = document.getElementById('display');
    let activePointerId = null, startX = 0, startY = 0, panX0 = 0, panY0 = 0;
    function isBlockedTarget(e) {
      if (e.target.closest('.viewer-text-layer, .nav-area, #controls, .sa-toolbar, .sa-note, button, input, select, textarea, [contenteditable="true"]')) return true;
      if (e.target.tagName === 'VIDEO') {
        const videoRect = e.target.getBoundingClientRect();
        if (e.clientY >= videoRect.bottom - 40) return true;
      }
      // 音声カード（.viewer-audio-player）はカード全体がネイティブ<audio controls>を
      // 含む操作面のため、動画の「下端40px」のような部分判定ではなく全体を対象外にする。
      if (e.target.closest('.viewer-audio-player')) return true;
      return false;
    }
    display.addEventListener('pointerdown', (e) => {
      // Ctrl押下時はD&D(ボードへのカード化)を優先し、パンは開始しない
      // （ビューワー残課題修正計画 2026-08-04「1. 画像ドラッグ=パン即応」）。
      if (activePointerId !== null || e.pointerType === 'touch' || isBlockedTarget(e)
          || window.MeldexViewerAnnotations?.isActive?.() || e.button !== 0 || e.ctrlKey) return;
      // pan用のpreventDefaultで直前のボタンにフォーカスが残ると、画像を
      // 選んだ後のSpaceがそのボタンを押してしまう。内容側へ操作を戻す。
      document.activeElement?.blur?.();
      // 既定動作を止めるため、押しただけではビューワーへキーの受け手が移らない。本体のフォルダツリー等に
      // 残ったままだと、画像を押した後の矢印キーがツリーへ届いていた（2026-12-01）。
      if (!document.hasFocus()) { try { window.focus(); } catch {} }
      activePointerId = e.pointerId;
      startX = e.clientX; startY = e.clientY;
      panX0 = panX; panY0 = panY;
      try { display.setPointerCapture(e.pointerId); } catch {}
      display.classList.add('panning');
      e.preventDefault();
    });
    display.addEventListener('pointermove', (e) => {
      if (e.pointerId !== activePointerId) return;
      const start = viewerLogicalPoint(display, startX, startY);
      const current = viewerLogicalPoint(display, e.clientX, e.clientY);
      panX = panX0 + (current.x - start.x);
      panY = panY0 + (current.y - start.y);
      clampPan();
      applyPan();
      e.preventDefault();
    });
    function finish(e) {
      if (e.pointerId !== activePointerId) return;
      try { display.releasePointerCapture(e.pointerId); } catch {}
      activePointerId = null;
      display.classList.remove('panning');
    }
    display.addEventListener('pointerup', finish);
    display.addEventListener('pointercancel', finish);
    display.addEventListener('lostpointercapture', e => {
      if (e.pointerId === activePointerId) {
        activePointerId = null;
        display.classList.remove('panning');
      }
    });
  })();

  // フォルダナビゲーション（前/次のフォルダ）
  let _currentFolderPath = folderPath || Utils.splitViewerPath(singleFile || pdfPath || epubPath).folder || '';
  let _siblingFolders = [];
  let _siblingIdx = -1;
  // Windows版Meldex Viewer（native=1）は開いたファイルのフォルダだけを作業範囲にするため、
  // 兄弟フォルダの一覧と移動は単独版サーバー（/api/standalone/viewer-folders・
  // /api/standalone/viewer-folder-navigate）が受け持つ。以前はブラウザ側から作業範囲の外にある
  // 兄弟フォルダを参照できず、前後のフォルダへ移動できなかった（2026-09-15）。
  let _nativeFolderState = null;
  let _nativeFolderStateSeq = 0;
  let _nativeFolderNavigating = false;

  function isNativeStandaloneViewer() {
    return params.get('native') === '1' && !Utils.isEmbeddedMeldexViewer();
  }

  // プロパティの評価・メモを画像ファイルへ書き込む時に、編集欄を作った時点の作業範囲を添える
  // （gb-file-metadata.js が編集欄の作成時に呼ぶ）。フォルダ移動の後に古い編集欄から保存が
  // 遅れて届いても、サーバーが別フォルダの同名ファイルへ書き込まずに拒否できる。
  window.MeldexEmbeddedMetadataWriteContext = () => (
    isNativeStandaloneViewer() && nativeRoot ? { expected_root: nativeRoot } : null
  );

  function currentViewerPathForFolderNavigation() {
    const item = items.length ? items[Math.max(0, Math.min(items.length - 1, idx))] : null;
    return item?.path || item?.url || singleFile || pdfPath || epubPath || folderPath || '';
  }

  function requestParentFolderNavigation(direction) {
    if (!Utils.isEmbeddedMeldexViewer()) return false;
    if (sheetContextId) {
      try {
        parent?.postMessage?.({
          type: 'viewer-sheet-row-nav-request',
          contextId: sheetContextId,
          direction,
        }, Utils.parentMessageTargetOrigin());
        return true;
      } catch {
        return false;
      }
    }
    const currentPath = currentViewerPathForFolderNavigation();
    const currentFolder = _currentFolderPath || Utils.splitViewerPath(currentPath).folder || folderPath || '';
    try {
      parent?.postMessage?.({
        type: 'viewer-folder-nav-request',
        direction,
        currentPath,
        folderPath: currentFolder,
      }, Utils.parentMessageTargetOrigin());
      return true;
    } catch {
      return false;
    }
  }

  async function loadSiblingFolders() {
    if (Utils.isEmbeddedMeldexViewer()) {
      updateFolderNavButtons();
      return;
    }
    if (isNativeStandaloneViewer()) {
      await loadNativeFolderState();
      return;
    }
    if (!_currentFolderPath) {
      // singleFileからフォルダパスを推定
      if (singleFile) {
        const parts = singleFile.split('/');
        parts.pop();
        _currentFolderPath = parts.join('/');
      }
    }
    if (!_currentFolderPath) {
      _siblingFolders = [];
      _siblingIdx = -1;
      updateFolderNavButtons();
      return;
    }
    // 親フォルダを取得
    const parts = _currentFolderPath.split('/');
    parts.pop();
    const parentPath = parts.join('/');
    try {
      const siblingItems = await fetch(API + '/browse?path=' + encodeURIComponent(parentPath) + '&all_files=true').then(r => r.json());
      _siblingFolders = siblingItems.filter(it => it.type === 'folder').map(it => it.path);
      _siblingIdx = _siblingFolders.indexOf(_currentFolderPath);
      if (_siblingIdx < 0) {
        // 絶対パスの場合、名前で一致を試みる
        const curName = _currentFolderPath.split('/').pop();
        _siblingIdx = _siblingFolders.findIndex(p => p.split('/').pop() === curName);
      }
      updateFolderNavButtons();
    } catch(e) {
      _siblingFolders = [];
      _siblingIdx = -1;
      updateFolderNavButtons();
    }
  }

  // 下端ツールバーの「前のフォルダ」「次のフォルダ」ボタンの有効・無効と表示名。
  // 本体のパネル内では移動先の判定を本体（フォルダツリーの並び）へ任せるため常に有効にする。
  function updateFolderNavButtons() {
    const prevButton = document.getElementById('btn-prev-folder');
    const nextButton = document.getElementById('btn-next-folder');
    if (!prevButton || !nextButton) return;
    let prevEnabled = false, nextEnabled = false, prevName = '', nextName = '';
    if (Utils.isEmbeddedMeldexViewer()) {
      prevEnabled = true;
      nextEnabled = true;
    } else if (isNativeStandaloneViewer()) {
      prevName = String(_nativeFolderState?.prev?.name || '');
      nextName = String(_nativeFolderState?.next?.name || '');
      const unknown = !!window.MeldexStandaloneNative && !_nativeFolderState;
      prevEnabled = (unknown || !!prevName) && !_nativeFolderNavigating;
      nextEnabled = (unknown || !!nextName) && !_nativeFolderNavigating;
    } else {
      prevEnabled = _siblingIdx > 0;
      nextEnabled = _siblingIdx >= 0 && _siblingIdx < _siblingFolders.length - 1;
      prevName = prevEnabled ? String(_siblingFolders[_siblingIdx - 1] || '').split('/').pop() : '';
      nextName = nextEnabled ? String(_siblingFolders[_siblingIdx + 1] || '').split('/').pop() : '';
    }
    const rowNavigation = !!sheetContextId;
    setFolderNavButton(prevButton, rowNavigation ? '前の画像行' : '前のフォルダ', '↑', prevEnabled, prevName);
    setFolderNavButton(nextButton, rowNavigation ? '次の画像行' : '次のフォルダ', '↓', nextEnabled, nextName);
  }

  function setFolderNavButton(button, label, keyLabel, enabled, targetName) {
    button.disabled = !enabled;
    const title = label + ' (' + keyLabel + ')' + (targetName ? ': ' + targetName : '');
    button.title = title;
    // 共通ツールチップはホバー中に title を退避するため、退避先も同じ内容へ更新する
    if (button.hasAttribute('data-gb-native-title')) button.setAttribute('data-gb-native-title', title);
    button.setAttribute('aria-label', targetName ? label + ': ' + targetName : label);
  }

  async function loadNativeFolderState() {
    const seq = ++_nativeFolderStateSeq;
    let nextState = null;
    try {
      const response = await fetch(API + '/standalone/viewer-folders', { cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload && typeof payload === 'object') nextState = payload;
    } catch {}
    if (seq !== _nativeFolderStateSeq) return;
    _nativeFolderState = nextState;
    if (nextState?.root) nativeRoot = String(nextState.root);
    updateFolderNavButtons();
    // 作業範囲が分かってからタイトルバーへフォルダを出す（items[].path は相対パスのため）。
    updateWindowTitle();
  }

  // 単独版サーバーに作業範囲を前後の兄弟フォルダへ切り替えてもらい、そのフォルダを開き直す。
  async function navigateNativeFolder(direction) {
    if (_nativeFolderNavigating) return;
    if (window.MeldexStandaloneNative && !_nativeFolderState) await loadNativeFolderState();
    const neighbor = direction < 0 ? _nativeFolderState?.prev : _nativeFolderState?.next;
    if (!neighbor) {
      flashStatus(direction < 0 ? '前のフォルダはありません' : '次のフォルダはありません');
      return;
    }
    // 作業範囲を切り替えるとアノテート・評価・メモの保存先の基準も変わるため、編集中・保存中・
    // 保存失敗が残っている間は移動しない（移動後に別フォルダの同名ファイルへ書き込まないようにする）。
    // アノテートの付箋は入力が止まってから保存するため、アノテートを開いている間は移動しない。
    if (window.MeldexViewerAnnotations?.isActive?.() || window.MeldexViewerAnnotations?.isDrawing?.()) {
      flashStatus('アノテートを閉じてからフォルダを移動してください');
      return;
    }
    if (window.MeldexViewerAnnotationNotes?.hasUnsaved?.()) {
      flashStatus('保存できていないアノテートがあるため、フォルダを移動できません');
      return;
    }
    _nativeFolderNavigating = true;
    updateFolderNavButtons();
    // 移動中は右サイドバー（プロパティの評価・メモ・タグ）を操作できないようにし、入力中のメモは
    // 先に保存し終える（入力欄からフォーカスが外れた時点でも保存が始まる）。
    const sidePanels = [...document.querySelectorAll('.sa-secondary-panel')];
    sidePanels.forEach(panel => { panel.inert = true; });
    try {
      await window.MeldexEmbeddedMetadata?.flushPendingMemos?.();
      if (window.MeldexEmbeddedMetadata?.hasPendingMemos?.()) {
        flashStatus('保存できていないメモがあるため、フォルダを移動できません');
        return;
      }
      if (await window.MeldexStandaloneSaveQueue?.flush?.() === false) {
        flashStatus('保存が完了していないため、フォルダを移動できません');
        return;
      }
      const response = await fetch(API + '/standalone/viewer-folder-navigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction: direction < 0 ? -1 : 1, expectedRoot: _nativeFolderState?.root || '' }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        flashStatus(payload?.detail || 'フォルダを移動できませんでした');
        return;
      }
      await openNativeFolderTarget(payload);
    } catch (error) {
      flashStatus('フォルダを移動できませんでした: ' + (error?.message || error));
    } finally {
      sidePanels.forEach(panel => { panel.inert = false; });
      _nativeFolderNavigating = false;
      await loadNativeFolderState();
    }
  }

  async function openNativeFolderTarget(payload) {
    pause();
    showGroupToken++;
    collectionLoadToken++;
    resetViewForNewTarget();
    if (payload?.root) nativeRoot = String(payload.root);
    folderPath = '';
    pdfPath = '';
    singleFile = '';
    multiFilePaths = [];
    // 画像・動画のあるフォルダはフォルダごと、PDFだけのフォルダは先頭のPDFを開く
    if (!applyInitialOpenPath(payload?.initialPath || '')) {
      folderPath = '.';
      refreshViewerModeFlags();
    }
    _currentFolderPath = '';
    if (payload?.rootName) flashStatus('フォルダ: ' + payload.rootName);
    const generation = ++targetGeneration;
    await loadResolvedTarget(generation);
  }

  async function goToFolder(nextFolderPath) {
    pause();
    const generation = ++targetGeneration;
    showGroupToken++;
    const loadToken = ++collectionLoadToken;
    resetViewForNewTarget();
    _currentFolderPath = nextFolderPath;
    // 表示先が変わった時点で既知の兄弟一覧の位置も進める。一覧の再取得を待つ間に
    // 逆方向を押しても、移動前の位置を参照して無反応にならないようにする。
    const knownSiblingIndex = _siblingFolders.indexOf(nextFolderPath);
    if (knownSiblingIndex >= 0) _siblingIdx = knownSiblingIndex;
    updateFolderNavButtons();
    flashStatus('フォルダ: ' + nextFolderPath.split('/').pop());
    showViewerLoading('ファイル一覧を読み込み中...');
    // 新しいフォルダの画像を読み込み
    try {
      const data = await Utils.fetchJsonChecked(API + '/images-in-folder?path=' + encodeURIComponent(nextFolderPath) + '&include_videos=1&include_audio=1');
      if (loadToken !== collectionLoadToken || generation !== targetGeneration) return;
      items = Utils.sortEntriesByName(data).map(it => makeImageItem(it.path, it.name));
      if (items.length === 0) {
        showViewerStableState('empty', 'このフォルダに表示できるファイルはありません', () => goToFolder(nextFolderPath));
        return;
      }
      idx = 0;
      preloadNearbyImageMeta(0, items);
      showGroup(0);
      updateHud();
      // 兄弟フォルダ一覧を更新
      loadSiblingFolders();
    } catch(e) {
      if (generation !== targetGeneration) return;
      showViewerStableState('error', 'フォルダを読み込めませんでした: ' + (e?.message || e), () => goToFolder(nextFolderPath));
    }
  }

  function prevFolder() {
    if (requestParentFolderNavigation(-1)) return;
    if (isNativeStandaloneViewer()) { navigateNativeFolder(-1); return; }
    if (_siblingIdx > 0) goToFolder(_siblingFolders[_siblingIdx - 1]);
  }
  function nextFolder() {
    if (requestParentFolderNavigation(1)) return;
    if (isNativeStandaloneViewer()) { navigateNativeFolder(1); return; }
    if (_siblingIdx >= 0 && _siblingIdx < _siblingFolders.length - 1) goToFolder(_siblingFolders[_siblingIdx + 1]);
  }

  // btn-prev-folder/btn-next-folder のクリック配線は viewer-controls.js が委譲する
  if (!window.MeldexStandaloneNative) loadSiblingFolders();
  else updateFolderNavButtons();

  // 拡大縮小した後にウィンドウや右サイドバーで表示領域の大きさが変わっても、画面上の倍率
  // （原寸比）を保つ。フィットのまま（zoom=1）の時は従来どおり新しい大きさへ合わせ直す。
  function preserveDisplayScaleAcrossResize() {
    if (isPdf || Math.abs(zoom - 1) < 0.0005) return;
    const mediaEl = primaryMediaElement();
    const size = mediaNaturalSize(mediaEl);
    // 縮小版の表示中も原寸の寸法で比べる（mediaNaturalSize と同じ基準）。
    const naturalWidth = size?.w || 0;
    const renderedWidth = parseFloat(mediaEl?.style.width || '');
    if (!(naturalWidth > 0) || !(renderedWidth > 0)) return;
    const base = size ? fitBaseScale(size.w, size.h, !!mediaEl.closest('.spread')) : 0;
    if (base > 0) zoom = (renderedWidth / naturalWidth) / base;
  }

  // リサイズ後の表示状態復元・PDF再フィット（寸法変更通知の受け口）
  let lastPageListInset = 0;
  function notifyResize() {
    const pageListInset = parseFloat(getComputedStyle(document.getElementById('display')).marginLeft) || 0;
    const pageListChanged = pageListInset !== lastPageListInset;
    lastPageListInset = pageListInset;
    preserveDisplayScaleAcrossResize();
    document.querySelectorAll('#layerA img, #layerA video, #layerB img, #layerB video').forEach(el => {
      applyImageFitStyle(el, !!el.closest('.spread'));
    });
    // Opening/resizing the outline preserves zoom and PDF text nodes/selection.
    // Explicit fit commands and ordinary window resizing still refit as before.
    if (!pageListChanged) refitPdfForResize();
    applyViewerTransform();
    // 外部のパネル開閉・寸法変更では利用者の閲覧位置を動かさない。
    applyPan();
  }
  window.addEventListener('viewer-layout-resize', notifyResize);

  // EPUBの表示位置が変わった（ページ送り・章の移動・目次・ハイライトへの移動）。件数表示・シークバー・目次を合わせる。
  window.addEventListener('viewer-epub-position', event => {
    if (!isEpub) return;
    idx = Math.max(0, Math.min(items.length - 1, Number(event.detail?.spine) || 0));
    updateViewerPositionControls();
    notifyParentCurrentViewerFile();
  });

  const ready = init();

  window.MeldexViewerScene = {
    ready, icon: viewerIcon,
    // 再生・ナビゲーション
    pause, play, togglePlay, toggleReversePlay, advanceSlideshow, rescheduleSlideshow: scheduleNext,
    isReversePlay: () => reversePlay,
    prevGroup, nextGroup, shiftBackward, shiftForward, goToIndex, goToPath, prevFolder, nextFolder,
    // 表示状態の参照
    getGroup, currentDisplayOrder, itemAnnotationPath,
    // 単独ビューワーの右サイドバー「プロパティ」タブが、表示中のファイルを知るために使う
    currentPath: currentViewerPathForFolderNavigation,
    currentRootPath: () => nativeRoot,
    preferenceIdentity, savePageSettings, getFirstSide: () => firstSide, setFirstSide,
    getFolderPath: () => _currentFolderPath,
    canListFolder: () => !isPdf && !isEpub && !sheetContextId && !isMulti && !/^(?:blob:|data:|zip:)/i.test(singleFile),
    ensureItemUrl, ensureItemOriginalForEdit,
    getItems: () => items, getIndex: () => idx, getMode: () => mode, getDirection: () => direction, goToVisiblePdfOrdinal, isPdf: () => isPdf,
    isEpub: () => isEpub, getEpubPath: () => epubPath,
    getPdfDocument: () => pdfDoc, isPdfBusy, whenPdfIdle, beginPdfWork, getPdfPath: () => pdfPath, getSingleFile: () => singleFile, getActiveLayerId: () => activeLayer,
    isPdfPageHidden: index => isPdf && hiddenPdfPages.has(index), setPdfPagesHidden,
    getFitMode: () => fitMode, isPdfAutoFit: () => pdfAutoFit, getZoom: () => zoom, getDisplayScale, getPanX: () => panX, getPanY: () => panY,
    getFlipH: () => flipH, getFlipV: () => flipV,
    getRotateDeg: () => rotateDeg, isBgBlur: () => bgBlur, isHudVisible: () => hudVisible,
    getSpeed: () => speed, getFadeMs: () => fadeMs, isPlaying: () => playing, isPlaybackActive,
    isSheetContext: () => !!sheetContextId,
    // 表示状態の変更・その他
    setMode, setDirection, setFitMode, cycleFit, zoomIn, zoomOut, zoomAt, setZoomAt, resetZoom,
    panBy, setPan, setOriginal, toggleFlipH, toggleFlipV, rotate, setRotateDeg,
    getBackground: () => background, setBackground, toggleBg, toggleHud, toggleFullscreen, setSpeed, setFadeMs, flashStatus, notifyResize,
    // iframe再利用（項目7。プロトコルはviewer-open-request.jsが担当し、本APIは判定/実行のみ）
    canReopenWithUrl: Utils.canReopenWithUrl, reopenWithUrl, reloadPdfDocument,
  };
  window.MeldexViewerOpenRequest?.watchReady(ready);
})();
