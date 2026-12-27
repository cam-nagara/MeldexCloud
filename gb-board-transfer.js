/* gb-board-transfer.js: Board D&D and clipboard transfer bridge */
(function (global) {
  'use strict';

  const NODE_MIME = 'application/x-meldex-node';
  const TEXT_MIME = 'application/x-meldex-text';
  const BOARD_MIME = 'application/x-meldex-board-nodes';
  const GRID_COLUMNS = 4;
  const MAX_ITEMS = 100;
  const MAX_EMBEDDED_BOARD_BYTES = 20 * 1024 * 1024;
  const IMAGE_EXT = /\.(?:a?png|jpe?g|jpe|jfif|gif|webp|bmp|svg|avif|ico)$/i;
  const VIDEO_EXT = /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv|wmv|mpg|mpeg)$/i;
  const AUDIO_EXT = /\.(?:mp3|wav|ogg|m4a|flac|aac)$/i;
  let lastBoardPoint = null;
  let internalCopy = {
    plainText: '',
    capturedAt: 0,
    writeFailed: false,
  };

  function dndApi() {
    return typeof MeldexDnD !== 'undefined' ? MeldexDnD : global.MeldexDnD;
  }

  function boardCanvas() {
    const paneCanvas = typeof bdGetBoardElement === 'function'
      ? bdGetBoardElement('canvas')
      : null;
    return paneCanvas || document.getElementById('bd-canvas');
  }

  function isEditableTarget(target) {
    return !!target?.closest?.(
      'input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"],.CodeMirror,.monaco-editor',
    );
  }

  function isBoardActive(target) {
    const canvas = boardCanvas();
    if (!canvas || !canvas.isConnected || typeof bd === 'undefined') return false;
    if (target?.closest?.('#bd-canvas,[data-bd-role="canvas"],#board-app')) return true;
    if (global.MeldexBoardStandalone) return true;
    return typeof state !== 'undefined' && state?.view === 'board';
  }

  function canPasteOnBoard(target) {
    if (!isBoardActive(target) || isEditableTarget(target)) return false;
    if (document.querySelector('.modal-overlay')) return false;
    return typeof bdEnsureInteractiveCanvas !== 'function'
      || bdEnsureInteractiveCanvas(boardCanvas());
  }

  function boardCenterPoint() {
    const canvas = boardCanvas();
    if (!canvas) return { x: 160, y: 140 };
    const rect = canvas.getBoundingClientRect();
    return bdScreenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function pastePoint(explicitPoint) {
    const point = explicitPoint || lastBoardPoint || boardCenterPoint();
    return {
      x: Number.isFinite(Number(point?.x)) ? Number(point.x) : 160,
      y: Number.isFinite(Number(point?.y)) ? Number(point.y) : 140,
    };
  }

  function normalizePath(path) {
    return String(path || '').trim().replace(/\\/g, '/');
  }

  function filename(path) {
    const clean = normalizePath(path).replace(/[?#].*$/, '');
    return clean.split('/').filter(Boolean).pop() || clean;
  }

  function apiUrl(route, path, extra) {
    const base = typeof API_BASE !== 'undefined' ? API_BASE : '/api';
    return `${base}${route}?path=${encodeURIComponent(path)}${extra || ''}`;
  }

  function inferLinkType(path, explicitType) {
    const type = String(explicitType || '').trim();
    if (type) return type;
    if (typeof _bdInferLinkType === 'function') return _bdInferLinkType(path, '');
    const lower = String(path || '').toLowerCase();
    if (IMAGE_EXT.test(lower)) return 'image';
    if (VIDEO_EXT.test(lower)) return 'video';
    if (AUDIO_EXT.test(lower)) return 'audio';
    if (/\.html?$/i.test(lower)) return 'html';
    if (/\.pdf$/i.test(lower)) return 'pdf';
    if (/^https?:\/\//i.test(lower)) return 'html';
    return 'file';
  }

  function safeExternalUrl(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    if (/^(?:https?:|mailto:|tel:)/i.test(text)) return text;
    if (/^file:\/\//i.test(text)) {
      try {
        const url = new URL(text);
        let decoded = decodeURIComponent(url.pathname || '');
        if (/^\/[A-Za-z](?:\:|\|)\//.test(decoded)) decoded = decoded.slice(1);
        if (/^[A-Za-z]\|/.test(decoded)) decoded = decoded[0] + ':' + decoded.slice(2);
        if (url.host && url.host !== 'localhost') decoded = `//${url.host}${decoded}`;
        return decoded || '';
      } catch {
        return '';
      }
    }
    return '';
  }

  function meldexPathFromUrl(value) {
    const text = String(value || '').trim();
    if (!/^https?:\/\//i.test(text)) return '';
    try {
      const url = new URL(text, location.href);
      const path = url.searchParams.get('path');
      if (path && /\/(?:file-raw|thumbnail|file)(?:\/|$)/.test(url.pathname)) {
        return normalizePath(path);
      }
    } catch {}
    return '';
  }

  function isPathLike(value) {
    const text = String(value || '').trim();
    return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(text)
      || /\.(?:md|txt|json|csv|pdf|html?|mel-board|mel-sheet|mel-scenario|mel-timer|png|jpe?g|gif|webp|bmp|svg|avif|ico|mp4|mov|webm|avi|mkv|mp3|wav|ogg|m4a|flac|aac)$/i.test(text);
  }

  function imageSpec(path, label, source) {
    const normalized = normalizePath(path);
    const src = String(source || '').trim()
      || (/^https?:/i.test(normalized) ? normalized : normalized ? apiUrl('/file-raw', normalized) : '');
    return {
      kind: 'image',
      label: String(label || filename(normalized) || '画像'),
      path: normalized,
      linkType: 'image',
      src,
    };
  }

  function linkSpec(path, label, explicitType) {
    const normalized = normalizePath(path);
    const linkType = inferLinkType(normalized, explicitType);
    const spec = {
      kind: 'link',
      label: String(label || filename(normalized) || normalized),
      path: normalized,
      linkType,
    };
    if (linkType === 'video' && normalized && !/^https?:\/\//i.test(normalized)) {
      spec.preview = apiUrl('/thumbnail', normalized, '&size=512');
    }
    return spec;
  }

  // M-026: 運ぶパスと番号の記録のパスが同じ時だけ、その番号を添える（ずれた記録は持ち込まない）。
  function trustedRef(record, path) {
    if (!path || typeof bdRefTrusted !== 'function') return null;
    const trusted = bdRefTrusted(record, path);
    return trusted ? { id: trusted.id, path: trusted.path } : null;
  }

  function specFromMeldexItem(item) {
    const path = normalizePath(item?.path);
    if (!path) return null;
    const label = String(item?.name || item?.label || filename(path) || path);
    const type = String(item?.type || item?.linkType || '').trim();
    const spec = type === 'image' || IMAGE_EXT.test(path)
      ? imageSpec(path, label)
      : linkSpec(path, label, type);
    const ref = trustedRef(item?.ref, path);
    if (ref) spec.ref = ref;
    return spec;
  }

  // M-026: 貼り付けるカードへ番号を付ける。画像の値のパスが番号の記録と同じ時だけ画像側にも付ける。
  function attachSpecRef(options, spec) {
    if (!spec?.ref) return options;
    options.linkRef = { ...spec.ref };
    const imagePath = options.img && typeof bdRefImagePath === 'function' ? bdRefImagePath(options.img) : '';
    if (imagePath && imagePath === spec.ref.path) options.imgRef = { ...spec.ref };
    return options;
  }

  function parseMeldexNodes(raw) {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed?.items) && parsed.items.length
        ? parsed.items
        : [parsed];
      return items.slice(0, MAX_ITEMS).map(specFromMeldexItem).filter(Boolean);
    } catch {
      return [];
    }
  }

  function parseMarkdownLink(text) {
    const match = String(text || '').trim().match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    return match ? { label: match[1].trim(), path: match[2].trim() } : null;
  }

  // Windows の CF_UNICODETEXT は WebView では text/plain。担当範囲を開く
  // 形式だけを取り込み、任意のコマンドや別の URI を外部アプリに渡さない。
  function paintTaskLink(value) {
    const text = String(value || '').trim();
    if (text.length > 4096) return null;
    const m = /^meldpaint:\/\/open\?protocol_v=2&work_id=([\w.%~-]+)&page_id=([\w.%~-]+)&panel_id=[\w-]{0,128}&file_layer_id=([1-9]\d{0,9}|part-[\w-]{1,123})$/.exec(text);
    if (!m) return null;
    if (/^\d+$/.test(m[3]) && !(Number(m[3]) > 0 && Number(m[3]) <= 4294967295)) return null;
    try {
      const work = decodeURIComponent(m[1]), page = decodeURIComponent(m[2]);
      if ([work, page].some(v => v.length > 512 || /[\s\x00-\x1f\x7f\/\\?#&=]/.test(v))) return null;
      return { kind: 'link', label: 'Meld Paint 担当範囲（' + page + '・' + m[3] + '）', path: text, linkType: 'html' };
    } catch { return null; }
  }

  function plainLineSpec(line) {
    const text = String(line || '').trim();
    if (!text) return null;
    if (/^meldpaint:/i.test(text)) return paintTaskLink(text);
    const markdown = parseMarkdownLink(text);
    if (markdown) {
      const meldexPath = meldexPathFromUrl(markdown.path);
      const external = safeExternalUrl(markdown.path);
      if (meldexPath || external) return linkSpec(meldexPath || external, markdown.label);
      if (isPathLike(markdown.path)) return linkSpec(markdown.path, markdown.label);
      return null;
    }
    const meldexPath = meldexPathFromUrl(text);
    if (meldexPath) return specFromMeldexItem({ path: meldexPath, name: filename(meldexPath) });
    const external = safeExternalUrl(text);
    if (external) {
      if (/^https?:/i.test(external) && IMAGE_EXT.test(external.split(/[?#]/)[0])) {
        return imageSpec(external, filename(external), external);
      }
      if (IMAGE_EXT.test(external)) return imageSpec(external, filename(external));
      return linkSpec(external, filename(external) || external);
    }
    if (isPathLike(text)) return specFromMeldexItem({ path: text, name: filename(text) });
    return null;
  }

  function specsFromPlainText(raw) {
    const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return [];
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
    if (lines.length <= MAX_ITEMS) {
      const lineSpecs = lines.map(plainLineSpec);
      if (lineSpecs.every(Boolean)) return lineSpecs;
    }
    return [{ kind: 'text', text, label: text }];
  }

  function htmlMediaSource(element) {
    return String(
      element?.getAttribute?.('src')
      || element?.getAttribute?.('data-src')
      || element?.querySelector?.('source[src]')?.getAttribute?.('src')
      || '',
    ).trim();
  }

  function htmlImageSpec(img) {
    const source = htmlMediaSource(img);
    if (!source || /^(?:javascript:|data:text\/html)/i.test(source)) return null;
    const label = String(img.getAttribute('alt') || img.getAttribute('title') || filename(source) || '画像');
    if (/^data:image\//i.test(source)) return imageSpec('', label, source);
    const meldexPath = meldexPathFromUrl(source);
    if (meldexPath) return imageSpec(meldexPath, label);
    const external = safeExternalUrl(source);
    return external ? imageSpec(external, label) : null;
  }

  function specsFromHtml(raw, draggedUrl = '') {
    if (!raw || typeof DOMParser === 'undefined') return [];
    const documentValue = new DOMParser().parseFromString(String(raw), 'text/html');
    const specs = [];
    documentValue.querySelectorAll('img').forEach(img => {
      const spec = htmlImageSpec(img);
      if (spec) specs.push(spec);
    });
    if (draggedUrl && specs.length) {
      const draggedImage = specs.find(spec => (spec.path || spec.src) === draggedUrl);
      if (draggedImage) return [draggedImage];
      const sourceAnchor = [...documentValue.querySelectorAll('a[href]')].find(anchor => {
        const href = anchor.getAttribute('href');
        return (meldexPathFromUrl(href) || safeExternalUrl(href)) === draggedUrl
          && anchor.querySelectorAll('img').length === 1;
      });
      const wrappedImage = sourceAnchor && htmlImageSpec(sourceAnchor.querySelector('img'));
      if (wrappedImage) return [wrappedImage];
    }
    documentValue.querySelectorAll('video,audio').forEach(media => {
      const source = htmlMediaSource(media);
      const path = meldexPathFromUrl(source) || safeExternalUrl(source);
      if (!path) return;
      specs.push(linkSpec(path, media.getAttribute('title') || filename(path), media.tagName.toLowerCase()));
    });
    documentValue.querySelectorAll('a[href]').forEach(anchor => {
      if (anchor.querySelector('img,video,audio')) return;
      const href = String(anchor.getAttribute('href') || '').trim();
      if (!href || /^(?:javascript:|data:)/i.test(href)) return;
      const path = meldexPathFromUrl(href) || safeExternalUrl(href);
      if (!path) return;
      specs.push(linkSpec(path, anchor.textContent?.trim() || filename(path) || path));
    });
    const unique = [];
    const keys = new Set();
    specs.forEach(spec => {
      const target = spec.path || spec.src;
      const key = JSON.stringify([spec.kind, target, spec.kind === 'image' ? '' : spec.label]);
      if (draggedUrl && spec.kind === 'link' && specs.some(image => image.kind === 'image' && image.path === target)) return;
      if (!keys.has(key) && unique.length < MAX_ITEMS) {
        keys.add(key);
        unique.push(spec);
      }
    });
    const visibleText = String(documentValue.body?.textContent || '').replace(/\s+/g, ' ').trim();
    const labelText = unique.map(spec => spec.label).join(' ').trim();
    if (visibleText && (!unique.length || (visibleText !== labelText && visibleText.length > labelText.length + 8))) {
      unique.push({ kind: 'text', text: visibleText, label: visibleText });
    }
    return unique;
  }

  function dataTransferTypes(transfer) {
    try {
      return Array.from(transfer?.types || []).map(String);
    } catch {
      return [];
    }
  }

  function dataTransferText(transfer, type) {
    try {
      return String(transfer?.getData?.(type) || '');
    } catch {
      return '';
    }
  }

  function dataTransferFiles(transfer) {
    const files = [];
    const seen = new Set();
    const add = file => {
      if (!file) return;
      const key = `${file.name || ''}:${file.size || 0}:${file.type || ''}:${file.lastModified || 0}`;
      if (seen.has(key)) return;
      seen.add(key);
      files.push(file);
    };
    Array.from(transfer?.files || []).forEach(add);
    Array.from(transfer?.items || []).forEach(item => {
      if (item?.kind === 'file') add(item.getAsFile?.());
    });
    return files.slice(0, MAX_ITEMS);
  }

  function boardSnapshotIsCurrent(snapshot) {
    return typeof bd !== 'undefined'
      && bd.path === snapshot.path
      && (!snapshot.openSeq || Number(bd._openSeq) === snapshot.openSeq);
  }

  function showIntakeCards(names, point, mediaOnly) {
    const world = typeof bdGetBoardElement === 'function' ? bdGetBoardElement('world') : null;
    if (!world || !global.MeldexImageLoading?.createPendingCard) return () => {};
    const origin = pastePoint(point);
    const cards = names.map((name, index) => {
      const card = global.MeldexImageLoading.createPendingCard(name);
      const offset = specOffset(index, mediaOnly);
      card.style.left = (origin.x + offset.x) + 'px';
      card.style.top = (origin.y + offset.y) + 'px';
      world.appendChild(card);
      return card;
    });
    return () => cards.forEach(card => card.remove());
  }

  function nodeForSpec(spec, x, y) {
    if (!spec) return null;
    if (spec.kind === 'text') {
      const text = String(spec.text || spec.label || '').trim();
      if (!text) return null;
      return typeof bdCreateNodeWithStyle === 'function'
        ? bdCreateNodeWithStyle(text, x, y, { w: 260 })
        : bdNode(text, x, y, 260, 0, {});
    }
    if (spec.kind === 'image') {
      const source = String(spec.src || '').trim();
      if (!source) return null;
      const options = {
        img: source,
        linkType: 'image',
        w: 250,
      };
      if (spec.path) {
        options.link = spec.path;
        options.imageSourcePath = spec.path;
        attachSpecRef(options, spec);
      } else {
        options.text = spec.label || '';
      }
      const text = !spec.path || spec.preservedMedia ? spec.label : '';
      return typeof bdCreateNodeWithStyle === 'function'
        ? bdCreateNodeWithStyle(text, x, y, options)
        : bdNode(text, x, y, 250, 0, options);
    }
    if (spec.kind === 'link' && spec.path) {
      const options = {
        link: spec.path,
        linkType: spec.linkType || inferLinkType(spec.path, ''),
        w: spec.preview ? 240 : 210,
      };
      if (spec.preview) options.img = spec.preview;
      attachSpecRef(options, spec);
      return typeof bdCreateNodeWithStyle === 'function'
        ? bdCreateNodeWithStyle(spec.label || filename(spec.path), x, y, options)
        : bdNode(spec.label || filename(spec.path), x, y, options.w, 0, options);
    }
    return null;
  }

  function specOffset(index, mediaOnly) {
    const columns = mediaOnly ? GRID_COLUMNS : 3;
    return {
      x: (index % columns) * (mediaOnly ? 280 : 240),
      y: Math.floor(index / columns) * (mediaOnly ? 220 : 160),
    };
  }

  function finalizeAddedNodes(nodes, reason) {
    if (!nodes.length) return [];
    const ids = nodes.map(node => node.id);
    let needsFullRender = false;
    if (typeof bdBeginFastBoardMutation === 'function') bdBeginFastBoardMutation();
    try {
      nodes.forEach(node => {
        if (typeof bdAppendFastNode !== 'function' || !bdAppendFastNode(node)) {
          needsFullRender = true;
          if (typeof bdMarkNodeDirty === 'function') bdMarkNodeDirty(node.id, reason);
        }
      });
      if (needsFullRender) {
        if (typeof bdRequestFullRender === 'function') bdRequestFullRender(`${reason}-fallback`);
        else if (typeof bdRender === 'function') bdRender();
      }
      if (typeof bdMarkExtrasDirty === 'function') {
        bdMarkExtrasDirty({ minimap: true, boardUi: typeof bdSyncBoardUi !== 'function', comments: ids }, reason);
      }
    } finally {
      if (typeof bdEndFastBoardMutation === 'function') bdEndFastBoardMutation();
    }
    bd.selected = new Set(ids);
    bd._activeNode = ids.length === 1 ? ids[0] : null;
    if (typeof bdClearConnectionSelection === 'function') bdClearConnectionSelection();
    if (typeof bdApplySelectionDomClass === 'function') bdApplySelectionDomClass();
    ids.forEach(id => {
      if (typeof bdSyncResizeHandleForNode === 'function') bdSyncResizeHandleForNode(id);
    });
    if (typeof bdSyncResizeHandleForNode !== 'function' && typeof bdSyncResizeHandles === 'function') {
      bdSyncResizeHandles();
    }
    if (typeof bdSyncBoardUi === 'function') bdSyncBoardUi(true);
    if (typeof bdDirty === 'function') bdDirty();
    global.MeldexBoardImmersive?.updateEmptyGuide?.();
    return ids;
  }

  function addCardSpecs(rawSpecs, point, options) {
    const specs = (Array.isArray(rawSpecs) ? rawSpecs : []).filter(Boolean).slice(0, MAX_ITEMS);
    if (!specs.length || typeof bd === 'undefined' || !Array.isArray(bd.nodes)) return [];
    const append = () => addCardSpecsWithUi(specs, point, options);
    return typeof bdWithNormalizedBoardUiState === 'function'
      ? bdWithNormalizedBoardUiState(append) : append();
  }

  function addCardSpecsWithUi(specs, point, options) {
    const origin = pastePoint(point);
    const mediaOnly = specs.every(spec => spec.kind === 'image');
    const nodes = specs.map((spec, index) => {
      const offset = specOffset(index, mediaOnly);
      return nodeForSpec(spec, origin.x + offset.x, origin.y + offset.y);
    }).filter(Boolean);
    if (!nodes.length) return [];
    if (typeof bdPushUndo === 'function') bdPushUndo(options?.undoLabel || 'ボードへ貼り付け');
    bd.nodes.push(...nodes);
    const ids = finalizeAddedNodes(nodes, options?.reason || 'paste-cards');
    if (typeof showStatus === 'function' && options?.silent !== true) {
      showStatus(ids.length > 1 ? `${ids.length}件のトピックを貼り付けました` : 'トピックを貼り付けました');
    }
    return ids;
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = event => resolve(String(event.target?.result || ''));
      reader.onerror = () => reject(reader.error || new Error('ファイルを読み込めません'));
      reader.readAsDataURL(file);
    });
  }

  function isImageFile(file) {
    return String(file?.type || '').startsWith('image/') || IMAGE_EXT.test(String(file?.name || ''));
  }

  function clipboardFileLinkType(file) {
    const type = String(file?.type || '').toLowerCase();
    if (type.startsWith('video/')) return 'video';
    if (type.startsWith('audio/')) return 'audio';
    return '';
  }

  function embeddedBoardBytes() {
    if (typeof bd === 'undefined' || !Array.isArray(bd.nodes)) return 0;
    return bd.nodes.reduce((total, node) => {
      const source = String(node?.img || '');
      if (!/^data:/i.test(source)) return total;
      const comma = source.indexOf(',');
      if (comma < 0) return total;
      const payload = source.slice(comma + 1);
      return total + (/;base64,/i.test(source.slice(0, comma + 1))
        ? Math.ceil(payload.length * 3 / 4)
        : payload.length);
    }, 0);
  }

  async function cleanupUploads(specs) {
    if (typeof apiPost !== 'function') return;
    const paths = specs.map(spec => spec?.path).filter(path => path && !/^https?:/i.test(path));
    await Promise.allSettled(paths.map(path => (
      apiPost('/outliner/delete', { path }, { silentError: true })
    )));
  }

  async function addFiles(rawFiles, point, options) {
    const files = (Array.isArray(rawFiles) ? rawFiles : Array.from(rawFiles || [])).slice(0, MAX_ITEMS);
    if (!files.length || typeof bd === 'undefined') return [];
    const clear = showIntakeCards(files.map(file => file.name), point, files.every(isImageFile));
    try { return await storeFiles(files, point, options); }
    finally { clear(); }
  }

  async function storeFiles(files, point, options) {
    const snapshot = { path: bd.path, openSeq: Number(bd._openSeq) || 0 };
    const boardDir = snapshot.path ? snapshot.path.substring(0, snapshot.path.lastIndexOf('/')) : '';
    const imageMode = typeof bdGetImageDropMode === 'function' ? bdGetImageDropMode() : 'link';
    const specsByIndex = new Array(files.length);
    const uploadQueue = [];
    let embeddedBytes = embeddedBoardBytes();
    let failed = 0;
    let uploadError = '';
    if (typeof showStatus === 'function') {
      showStatus(files.length > 1 ? `${files.length}件のファイルを取り込み中…` : 'ファイルを取り込み中…');
    }
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const image = isImageFile(file);
      let embed = image && imageMode === 'embed'
        && embeddedBytes + Math.max(0, Number(file.size) || 0) <= MAX_EMBEDDED_BOARD_BYTES;
      if (embed && typeof global.bdResolveImageEmbedChoice === 'function') {
        embed = await global.bdResolveImageEmbedChoice(file.size, file.name) === 'embed';
      }
      if (!boardSnapshotIsCurrent(snapshot)) return [];
      if (embed) {
        try {
          const dataUrl = await readFileAsDataUrl(file);
          if (!boardSnapshotIsCurrent(snapshot)) return [];
          specsByIndex[index] = imageSpec('', file.name || '貼り付けた画像', dataUrl);
          embeddedBytes += Math.max(0, Number(file.size) || 0);
        } catch {
          failed += 1;
        }
      } else {
        uploadQueue.push({ file, index });
      }
    }
    if (uploadQueue.length) {
      const dnd = dndApi();
      if (typeof dnd?.uploadFiles !== 'function') {
        failed += uploadQueue.length;
      } else {
        let uploaded = [];
        // 保存は時間がかかることがあるので処理パネルに出し、調査用の記録（段階ごとの時間とDropboxとの通信）を
        // 失敗した時と遅かった時だけ詳しい結果に載せる（2026-12-03: Cloud版で外部からの貼り付けが失敗し続けた）。
        const progress = global.MeldexImportProgress;
        const progressToken = progress?.beginOperation?.('ボードへファイルを取り込み中', uploadQueue.length,
          { delayMs: 0, kind: 'external-file-intake' });
        // 今どの段階かを処理パネルへ出す（0%のまま何分も何も表示されなかった、2026-12-03）
        const trace = global.MeldexIntakeTrace?.begin?.('ボードへの取り込み', {
          onStage: (name, stage) => progress?.updateOperation?.(0,
            `ボードへファイルを取り込み中（${name}: ${stage}）`, progressToken),
        });
        const failures = [];
        try {
          uploaded = await dnd.uploadFiles(
            uploadQueue.map(item => item.file),
            boardDir,
            { source: 'board-drop', silentError: true },
          );
        } catch (error) {
          console.error('[board-transfer] file upload failed:', error);
        } finally {
          uploadQueue.forEach((item, resultIndex) => {
            const response = uploaded[resultIndex];
            if (!response?.ok || !response.path) {
              failures.push({ name: item.file?.name || 'ファイル', error: String(response?.error || '保存先の応答がありません') });
            }
          });
          const traced = trace?.finish?.();
          const keepTrace = !!traced && (failures.length > 0 || traced.slow);
          progress?.updateOperation?.(uploadQueue.length - failures.length, 'ボードへファイルを取り込み中', progressToken);
          progress?.finishOperation?.(progressToken, {
            failed: failures.length,
            summary: `${uploadQueue.length - failures.length}件保存・${failures.length}件失敗`,
            details: keepTrace ? [...failures, ...trace.details()] : failures,
            ...(keepTrace && !failures.length ? { dismissMs: 120000 } : {}),
          });
        }
        uploadQueue.forEach((item, resultIndex) => {
          const response = uploaded[resultIndex];
          if (!response?.ok || !response.path) {
            failed += 1;
            // 保存の失敗（通信・権限・容量）の原因を利用者へ伝えるため、最初の理由を残す。
            if (!uploadError) uploadError = String(response?.error || '').trim() || '保存先の応答がありません';
            return;
          }
          const path = normalizePath(response.path);
          specsByIndex[item.index] = isImageFile(item.file)
            ? imageSpec(path, item.file.name || filename(path))
            : linkSpec(path, item.file.name || filename(path), clipboardFileLinkType(item.file));
        });
      }
    }
    const specs = specsByIndex.filter(Boolean);
    if (!boardSnapshotIsCurrent(snapshot)) {
      await cleanupUploads(specs);
      if (typeof showStatus === 'function') {
        showStatus('別のボードに切り替わったため、貼り付けを中止しました', true);
      }
      return [];
    }
    const ids = addCardSpecs(specs, point, {
      reason: options?.reason || 'paste-files',
      undoLabel: 'ファイルをボードへ貼り付け',
      silent: true,
    });
    if (typeof showStatus === 'function') {
      if (ids.length) {
        const suffix = failed
          ? (uploadError ? `（${failed}件はファイルを保存できませんでした: ${uploadError}）` : `（${failed}件は読み込めませんでした）`)
          : '';
        showStatus(ids.length > 1 ? `${ids.length}件のファイルトピックを貼り付けました${suffix}` : `ファイルトピックを貼り付けました${suffix}`, !!(failed && uploadError));
      } else if (uploadError) {
        // 以前は保存の失敗でも「貼り付けられるファイルがありませんでした」と出て、原因が分からなかった（M-014 link）。
        showStatus(`ファイルを保存できませんでした: ${uploadError}`, true);
      } else {
        showStatus('貼り付けられるファイルがありませんでした', true);
      }
    }
    return ids;
  }

  function transferHasContent(transfer) {
    return dataTransferFiles(transfer).length > 0
      || dataTransferTypes(transfer).length > 0
      || !!dataTransferText(transfer, 'text/plain')
      || !!dataTransferText(transfer, 'text/html')
      || !!dataTransferText(transfer, NODE_MIME);
  }

  function hasInternalBoardClipboard() {
    return typeof _bdClipboard !== 'undefined'
      && Array.isArray(_bdClipboard)
      && _bdClipboard.length > 0;
  }

  function shouldPasteInternalBoard(transfer) {
    if (!hasInternalBoardClipboard()) return false;
    if (dataTransferText(transfer, BOARD_MIME)) return true;
    const plain = dataTransferText(transfer, 'text/plain').replace(/\r\n?/g, '\n').trim();
    if (plain && internalCopy.plainText && plain === internalCopy.plainText) return true;
    if (!transferHasContent(transfer)) return true;
    return internalCopy.writeFailed && Date.now() - internalCopy.capturedAt < 5000;
  }

  function specsFromBoardNodes(raw) {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return (Array.isArray(parsed?.nodes) ? parsed.nodes : []).slice(0, MAX_ITEMS).map(node => {
        const path = normalizePath(node?.link || node?.imageSourcePath || '');
        if (path) return specFromMeldexItem({
          path, name: node?.text || filename(path), type: node?.linkType || (node?.img ? 'image' : 'file'),
          ref: trustedRef(node?.linkRef, path) || trustedRef(node?.imgRef, path),
        });
        const text = String(node?.text || '').trim();
        return text ? { kind: 'text', text, label: text } : null;
      }).filter(Boolean);
    } catch { return []; }
  }

  async function processTransfer(transfer, point, options) {
    const boardSpecs = specsFromBoardNodes(dataTransferText(transfer, BOARD_MIME));
    if (boardSpecs.length) {
      return {
        handled: true,
        ids: addCardSpecs(boardSpecs, point, { reason: 'paste-board-nodes' }),
        kind: 'board',
      };
    }
    if (shouldPasteInternalBoard(transfer) && typeof bdPaste === 'function') {
      bdPaste();
      return { handled: true, ids: [...(bd.selected || [])], kind: 'board' };
    }
    let meldexNodes = parseMeldexNodes(dataTransferText(transfer, NODE_MIME));
    const dnd = dndApi();
    if (meldexNodes.length && dnd?.preserveMediaItem) {
      const snapshot = { path: bd.path, openSeq: Number(bd._openSeq) || 0 };
      const clear = meldexNodes.some(spec => spec.kind === 'image' || spec.linkType === 'video')
        ? showIntakeCards(meldexNodes.map(spec => spec.label), point, meldexNodes.every(spec => spec.kind === 'image'))
        : () => {};
      try {
        meldexNodes = await Promise.all(meldexNodes.map(async spec => {
          const type = spec.kind === 'image' ? 'image' : spec.linkType;
          if ((type !== 'image' && type !== 'video') || /^https?:/i.test(spec.path)) return spec;
          const preserved = await dnd.preserveMediaItem({
            path: spec.path,
            name: spec.label || filename(spec.path),
            type,
          });
          // コピー先のパスと一致する参照番号だけを引き継ぐ。
          const imported = specFromMeldexItem(spec.ref && preserved ? { ...preserved, ref: spec.ref } : preserved);
          if (imported) imported.preservedMedia = preserved?.preservedMedia === true;
          return imported;
        }));
      } finally { clear(); }
      if (!boardSnapshotIsCurrent(snapshot)) return { handled: false, ids: [], kind: '' };
    }
    if (meldexNodes.length) {
      return {
        handled: true,
        ids: addCardSpecs(meldexNodes, point, { reason: 'paste-meldex-items' }),
        kind: 'meldex-items',
      };
    }
    const meldexText = dataTransferText(transfer, TEXT_MIME);
    if (meldexText) {
      try {
        const parsed = JSON.parse(meldexText);
        const text = String(parsed?.text || '').trim();
        if (text) {
          return {
            handled: true,
            ids: addCardSpecs([{ kind: 'text', text, label: text }], point, { reason: 'paste-meldex-text' }),
            kind: 'text',
          };
        }
      } catch {}
    }
    const files = dataTransferFiles(transfer);
    if (files.length) {
      const filtered = options?.imagesOnly ? files.filter(isImageFile) : files;
      if (filtered.length) {
        return {
          handled: true,
          ids: await addFiles(filtered, point, { reason: 'paste-files' }),
          kind: 'files',
        };
      }
    }
    const dropUris = options?.browserDrop ? dataTransferText(transfer, 'text/uri-list')
      .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')) : [];
    const draggedUrl = dropUris.length === 1
      ? meldexPathFromUrl(dropUris[0]) || safeExternalUrl(dropUris[0]) : '';
    const htmlSpecs = specsFromHtml(dataTransferText(transfer, 'text/html'), draggedUrl);
    const filteredHtml = options?.imagesOnly
      ? htmlSpecs.filter(spec => spec.kind === 'image')
      : htmlSpecs;
    if (filteredHtml.length) {
      return {
        handled: true,
        ids: addCardSpecs(filteredHtml, point, { reason: 'paste-html' }),
        kind: 'html',
      };
    }
    const uriSpecs = dataTransferText(transfer, 'text/uri-list')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
      .map(plainLineSpec)
      .filter(spec => spec && (!options?.imagesOnly || spec.kind === 'image'));
    if (uriSpecs.length) {
      return {
        handled: true,
        ids: addCardSpecs(uriSpecs, point, { reason: 'paste-links' }),
        kind: 'links',
      };
    }
    const plainSpecs = specsFromPlainText(dataTransferText(transfer, 'text/plain'));
    const filteredPlain = options?.imagesOnly
      ? plainSpecs.filter(spec => spec.kind === 'image')
      : plainSpecs;
    if (filteredPlain.length) {
      return {
        handled: true,
        ids: addCardSpecs(filteredPlain, point, { reason: 'paste-text' }),
        kind: filteredPlain.every(spec => spec.kind === 'link') ? 'links' : 'text',
      };
    }
    return { handled: false, ids: [], kind: '' };
  }

  async function handlePasteEvent(event) {
    if (!event || !canPasteOnBoard(event.target)) return false;
    event.preventDefault();
    event.stopPropagation();
    const result = await processTransfer(event.clipboardData, pastePoint(), {});
    if (!result.handled && typeof showStatus === 'function') {
      showStatus('貼り付けられる内容がクリップボードにありません', true);
    }
    return result.handled;
  }

  async function clipboardItemsTransfer(items) {
    const data = new Map();
    const files = [];
    for (const item of items || []) {
      for (const type of item.types || []) {
        const blob = await item.getType(type);
        if (type === 'text/plain' || type === 'text/html' || type === 'text/uri-list' || type === NODE_MIME || type === BOARD_MIME) {
          data.set(type, await blob.text());
        } else {
          const extension = (type.split('/')[1] || 'bin')
            .replace('jpeg', 'jpg')
            .replace(/[^a-z0-9.+-]/gi, '-')
            .slice(0, 32);
          const name = `clipboard-${files.length + 1}.${extension}`;
          files.push(typeof File === 'function' ? new File([blob], name, { type }) : blob);
        }
      }
    }
    return {
      types: [...data.keys(), ...(files.length ? ['Files'] : [])],
      files,
      items: [],
      getData(type) { return data.get(type) || ''; },
    };
  }

  async function requestPaste(options) {
    if (!canPasteOnBoard(document.activeElement)) return false;
    const point = pastePoint(options?.point);
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        const transfer = await clipboardItemsTransfer(items);
        const result = await processTransfer(transfer, point, options || {});
        if (result.handled) return true;
      }
      if (navigator.clipboard?.readText && options?.imagesOnly !== true) {
        const text = await navigator.clipboard.readText();
        const transfer = {
          types: text ? ['text/plain'] : [],
          files: [],
          items: [],
          getData(type) { return type === 'text/plain' ? text : ''; },
        };
        const result = await processTransfer(transfer, point, options || {});
        if (result.handled) return true;
      }
      if (typeof showStatus === 'function') showStatus('貼り付けられる内容がクリップボードにありません', true);
    } catch (error) {
      if (typeof showStatus === 'function') {
        showStatus('クリップボードを読み取れません。ボード上でCtrl+Vを押してください', true);
      }
    }
    return false;
  }

  function boardCopyPlainText(nodes) {
    return (Array.isArray(nodes) ? nodes : [])
      .map(node => String(node?.text || node?.link || node?.imageSourcePath || '').trim())
      .filter(Boolean)
      .join('\n');
  }

  function captureBoardCopy(nodes) {
    const plainText = boardCopyPlainText(nodes);
    internalCopy = { plainText, capturedAt: Date.now(), writeFailed: false };
    if (!plainText || !navigator.clipboard?.writeText) {
      internalCopy.writeFailed = true;
      return Promise.resolve(false);
    }
    return navigator.clipboard.writeText(plainText)
      .then(() => true)
      .catch(() => {
        internalCopy.writeFailed = true;
        return false;
      });
  }

  function setEntityDragData(transfer, dbPath, entityName, entityPath) {
    if (!transfer || !entityName) return null;
    const path = entityPath || (typeof _entityPath === 'function'
      ? _entityPath(dbPath, entityName)
      : `${normalizePath(dbPath).replace(/\/$/, '')}/${entityName}`);
    const payload = { name: String(entityName), path: normalizePath(path), type: 'entity' };
    transfer.setData('text/plain', payload.name);
    transfer.setData(NODE_MIME, JSON.stringify(payload));
    dndApi()?.beginCrossWindowDrag?.(transfer, payload, 'node');
    return payload;
  }

  function setBoardNodesDragData(transfer, nodes) {
    if (!transfer || !Array.isArray(nodes) || !nodes.length || nodes.length > MAX_ITEMS) return null;
    const payload = { nodes: nodes.slice() };
    transfer.setData(BOARD_MIME, JSON.stringify(payload));
    if (!dataTransferText(transfer, 'text/plain')) transfer.setData('text/plain', boardCopyPlainText(payload.nodes));
    dndApi()?.beginCrossWindowDrag?.(transfer, payload, 'board-nodes');
    return payload;
  }

  function visible(element) {
    return !!element && element.isConnected && !element.hidden && element.getClientRects?.().length > 0;
  }

  function currentPaneRoot(target) {
    return target?.closest?.('.gb-pane')
      || document.querySelector('.gb-pane.active')
      || document.getElementById(typeof GBLayout !== 'undefined' ? GBLayout.activePane : '')
      || document;
  }

  function clipboardItemsFromUi(event) {
    const target = event.target?.nodeType === 1 ? event.target : document.activeElement;
    const outlinerNode = target?.closest?.('.tree-node');
    if (outlinerNode && typeof treeSelection !== 'undefined') {
      return treeSelection.getNodeData()
        .filter(item => item?.path && !item._isRoot)
        .map(item => ({ name: item.name || filename(item.path), path: item.path, type: item.type || 'file' }));
    }
    if (typeof state !== 'undefined' && state?.view === 'folder') {
      const root = currentPaneRoot(target);
      const items = [...root.querySelectorAll('.fv-item.selected')].filter(visible).map(element => ({
        name: element.dataset.itemName || element.querySelector('.fv-name')?.textContent || filename(element.dataset.path),
        path: element.dataset.path || '',
        type: element.dataset.itemType || 'file',
      })).filter(item => item.path);
      if (items.length) return items;
    }
    if (typeof state !== 'undefined' && state?.view === 'database') {
      const root = currentPaneRoot(target);
      const selected = [...root.querySelectorAll('[data-meldex-entity-path]')]
        .filter(element => visible(element) && (
          element === target
          || element.contains(target)
          || element.classList.contains('selected')
          || element.classList.contains('row-selected')
          || element.getAttribute('aria-selected') === 'true'
        ));
      const items = selected.map(element => ({
        name: element.dataset.entityName || element.dataset.entity || filename(element.dataset.meldexEntityPath),
        path: element.dataset.meldexEntityPath,
        type: 'entity',
      })).filter(item => item.path);
      if (items.length) return items;
    }
    const pathElement = target?.closest?.('[data-path]');
    if (pathElement?.dataset?.path) {
      return [{
        name: pathElement.dataset.itemName || pathElement.textContent?.trim() || filename(pathElement.dataset.path),
        path: pathElement.dataset.path,
        type: pathElement.dataset.itemType || pathElement.dataset.type || 'file',
      }];
    }
    return [];
  }

  function handleCopyEvent(event) {
    if (event.defaultPrevented || isEditableTarget(event.target)) return;
    const selection = String(global.getSelection?.()?.toString() || '').trim();
    if (selection) {
      internalCopy = { plainText: '', capturedAt: 0, writeFailed: false };
      return;
    }
    const items = clipboardItemsFromUi(event).slice(0, MAX_ITEMS);
    if (!items.length || !event.clipboardData) return;
    const payload = items.length === 1 ? items[0] : { items };
    event.preventDefault();
    event.clipboardData.setData(NODE_MIME, JSON.stringify(payload));
    event.clipboardData.setData('text/plain', items.map(item => item.name || item.path).join('\n'));
    internalCopy = { plainText: '', capturedAt: 0, writeFailed: false };
    if (typeof showStatus === 'function') {
      showStatus(items.length > 1 ? `${items.length}件をコピーしました` : '項目をコピーしました');
    }
  }

  function install() {
    document.addEventListener('paste', event => {
      handlePasteEvent(event).catch(error => {
        console.error('[board-transfer] paste failed:', error);
        if (typeof showStatus === 'function') showStatus('貼り付けに失敗しました', true);
      });
    }, true);
    document.addEventListener('copy', handleCopyEvent, true);
    document.addEventListener('pointerdown', event => {
      const canvas = event.target?.closest?.('#bd-canvas,[data-bd-role="canvas"]');
      if (!canvas) return;
      const saved = pointerPoints.get(event);
      pointerPoints.delete(event);
      lastBoardPoint = saved && saved.canvas === canvas && saved.path === bd.path && saved.seq === bd._openSeq
        && saved.zoom === bd.zoom && saved.rotation === bd.rotation && saved.panX === bd.panX && saved.panY === bd.panY
        ? saved.point : bdScreenToWorld(event.clientX, event.clientY, canvas);
    }, { passive: true });
  }

  // 同じ押下の間だけ、選択でパネルやハンドルが変わる前の座標を引き継ぐ。
  // 伝播を止めた入力では貼り付け位置を更新しない。
  const pointerPoints = new WeakMap();
  function preparePastePoint(event, canvas, point) {
    pointerPoints.set(event, { canvas, point, path: bd.path, seq: bd._openSeq,
      zoom: bd.zoom, rotation: bd.rotation, panX: bd.panX, panY: bd.panY });
  }

  global.MeldexBoardTransfer = {
    NODE_MIME,
    BOARD_MIME,
    addCardSpecs,
    addFiles,
    captureBoardCopy,
    handlePasteEvent,
    processTransfer,
    paintTaskLink,
    preparePastePoint,
    requestPaste,
    setEntityDragData,
    setBoardNodesDragData,
    _test: {
      parseMeldexNodes,
      specsFromHtml,
      specsFromPlainText,
      specFromMeldexItem,
      specsFromBoardNodes,
    },
  };

  if (typeof document !== 'undefined') install();
})(window);
