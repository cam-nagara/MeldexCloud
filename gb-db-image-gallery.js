/* 画像プロパティ */

function parseImagePropertyValue(value) {
  if (Array.isArray(value)) return value.filter(v => v && typeof v === 'object');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(v => v && typeof v === 'object') : [];
  } catch {
    return [];
  }
}

function stringifyImagePropertyValue(items) {
  return JSON.stringify(Array.isArray(items) ? items : []);
}

// 画像列は画像に加えて動画・PDFも受け付ける（列側で accept を指定した場合はその設定を優先）
const ATTACHMENT_VIDEO_EXTS = ['mp4', 'webm', 'mov'];
const ATTACHMENT_DOCUMENT_EXTS = ['pdf'];
const ATTACHMENT_DEFAULT_ACCEPT = ['png', 'jpg', 'jpeg', 'gif', 'webp'].concat(ATTACHMENT_VIDEO_EXTS, ATTACHMENT_DOCUMENT_EXTS);

function _imagePropOptions(ptc) {
  const opts = ptc?.options || {};
  const accept = Array.isArray(opts.accept) && opts.accept.length
    ? opts.accept.map(s => String(s).toLowerCase().replace(/^\./, ''))
    : ATTACHMENT_DEFAULT_ACCEPT.slice();
  const thumbSize = Math.max(64, Math.min(1024, parseInt(opts.thumbnail_size, 10) || 256));
  return {
    maxCount: opts.max_count == null || opts.max_count === '' ? 100 : Math.max(1, parseInt(opts.max_count, 10) || 100),
    accept: accept.filter(ext => ext !== 'svg'),
    thumbSize,
    cellSize: _imagePropCellSize(ptc),
  };
}

// フィード（内部名 blog）の欄が無い旧データは、フィードがギャラリーの値を使っていた頃と同じ大きさにする
function _imagePropViewHeightRaw(opts, viewType) {
  const sizes = opts?.view_thumbnail_sizes || {};
  return sizes[viewType] ?? (viewType === 'blog' ? sizes.gallery : undefined);
}

function _imagePropCellSize(ptc, viewType) {
  const opts = ptc?.options || {};
  const thumbSize = Math.max(64, Math.min(1024, parseInt(opts.thumbnail_size, 10) || 256));
  const raw = _imagePropViewHeightRaw(opts, viewType) ?? opts.cell_height ?? opts.cell_thumbnail_size;
  return Math.max(32, Math.min(320, parseInt(raw, 10) || Math.min(96, thumbSize)));
}

// 新方式（シートフォルダ内の添付フォルダ）の実ファイルパスから表示URLを組み立てる。
// 縮小表示は共通のサムネイル生成、原寸・再生は生ファイル配信を使う。
function _attachmentUrlFromPath(path, preferThumb, thumbSize) {
  const clean = String(path || '').replace(/\\/g, '/');
  if (!clean) return '';
  if (!preferThumb) return '/api/file-raw?path=' + encodeURIComponent(clean);
  const size = Math.max(64, Math.min(1024, parseInt(thumbSize, 10) || 256));
  return '/api/thumbnail?path=' + encodeURIComponent(clean) + '&size=' + size;
}

function _imageSrc(item, preferThumb, thumbSize) {
  if (preferThumb && _attachmentKind(item) === 'video') {
    const preview = item.thumb_url || item.preview_url || item.preview_src || item.thumb;
    if (preview) {
      if (/^(https?:|data:|blob:|\/)/i.test(preview)) return preview;
      const path = String(preview).replace(/\\/g, '/');
      return path.startsWith('_media/')
        ? '/api/media/file?path=' + encodeURIComponent(path)
        : _attachmentUrlFromPath(path, true, thumbSize);
    }
  }
  // 新方式は縮小と原寸で配信先が別なので、preferThumb を厳密に守る。
  // 動画は共通サムネイルAPIが先頭付近のフレームを生成する。PDFだけは
  // 生成契約がないため生ファイル表示へ戻す。
  if (item && item.path) {
    const kind = _attachmentKind(item);
    const wantThumb = !!preferThumb && (kind === 'image' || kind === 'video');
    return _attachmentUrlFromPath(item.path, wantThumb, thumbSize);
  }
  const rel = (preferThumb && (item.thumb_url || item.thumb || item.preview_url || item.preview_src || item.preview_image_url))
    || item.url || item.src || item.thumb_url || item.thumb || item.preview_url || item.preview_src || item.preview_image_url || '';
  if (!rel) return '';
  if (/^(https?:|data:|blob:)/.test(rel)) return rel;
  if (rel.startsWith('/')) return rel;
  // Only legacy uploads live in _media. Imported src/url references can point
  // to ordinary files in any registered source root (including hidden files).
  const path = rel.replace(/\\/g, '/');
  const kind = _attachmentKind(item);
  if (path.startsWith('_media/') && (!preferThumb || kind !== 'image' || !window.MeldexRuntimeAdapter?.isDropboxMode?.())) {
    return '/api/media/file?path=' + encodeURIComponent(path);
  }
  return _attachmentUrlFromPath(path, !!preferThumb && (kind === 'image' || kind === 'video'), thumbSize);
}

// 添付の種別（image / video / pdf）。新方式は保存時に kind が付くが、
// 旧データや外部由来の値には無いので拡張子から補う。
function _attachmentKind(item) {
  const declared = String(item?.kind || item?.asset_kind || '').toLowerCase();
  if (declared === 'image' || declared === 'video' || declared === 'pdf') return declared;
  const source = String(item?.path || item?.src || item?.filename || item?.url || '');
  const ext = (source.split('?')[0].split('.').pop() || '').toLowerCase();
  if (ATTACHMENT_VIDEO_EXTS.includes(ext)) return 'video';
  if (ATTACHMENT_DOCUMENT_EXTS.includes(ext)) return 'pdf';
  return 'image';
}

function _isAcceptedAttachmentFile(file, accept) {
  if (!file) return false;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const type = String(file.type || '').toLowerCase();
  const allowed = accept.includes(ext)
    || (ext === 'jpg' && accept.includes('jpeg'))
    || (ext === 'jpeg' && accept.includes('jpg'));
  if (!allowed) return false;
  if (!type) return true;
  if (ATTACHMENT_VIDEO_EXTS.includes(ext)) return type.startsWith('video/');
  if (ATTACHMENT_DOCUMENT_EXTS.includes(ext)) return type.includes('pdf');
  return type.startsWith('image/');
}

// 画像・動画はサムネイルを使い、PDFは種別タイルで表す。
// クリック位置の判定は .gb-image-thumb を使うので、画像と同じクラスを付ける。
function _createAttachmentThumb(item, index) {
  const kind = _attachmentKind(item);
  const label = item?.caption || item?.filename || '';
  if (kind === 'image' || kind === 'video') {
    const host = document.createElement('span');
    host.className = 'gb-image-thumb';
    host.dataset.meldexImageHost = '1';
    host.dataset.kind = kind;
    host.title = label;
    if (index != null) host.dataset.imageIndex = String(index);
    const img = document.createElement('img');
    img.className = 'gb-image-thumb-image';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.fetchPriority = 'low';
    // 読み込み判定前の img を見せると、低速時にブラウザ標準の破損アイコンと
    // alt 文言が一瞬表示される。成功時だけ実画像を表示し、失敗時は下の
    // フォールバックタイルへ置換する。
    img.style.color = 'transparent';
    img.alt = label;
    host.appendChild(img);
    const browserFiles = window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      && window.MeldexPwaFileUrl?.applyToElement;
    const loadImage = (source) => {
      if (!browserFiles || /^(https?:|data:|blob:)/i.test(source) && !window.MeldexPwaFileUrl.extractPath(source)) {
        img.src = source;
        return;
      }
      window.MeldexPwaFileUrl.applyToElement(img, source).then((info) => {
        if (!info?.url?.startsWith('blob:') && !info?.url?.startsWith('data:')) replaceFailedImage();
      });
    };
    const replaceFailedImage = () => {
      // A removed virtual row must not start another request for the original.
      // Keep the initial detached construction case until the next frame.
      if (!host.isConnected) {
        requestAnimationFrame(() => {
          if (host.isConnected) replaceFailedImage();
        });
        return;
      }
      // サムネイル生成だけが失敗した場合は、保存済みの原寸ファイルへ一度だけ
      // 切り替える。原寸も読めない時だけ中立タイルにする。
      if (kind === 'image' && img.dataset.rawFallback !== '1') {
        const rawSrc = _imageSrc(item, false);
        if (rawSrc && rawSrc !== img.getAttribute('src')) {
          img.dataset.rawFallback = '1';
          loadImage(rawSrc);
          return;
        }
      }
      const fallback = document.createElement('div');
      fallback.className = 'gb-image-thumb gb-attachment-tile gb-image-thumb-fallback';
      fallback.dataset.kind = kind;
      if (index != null) fallback.dataset.imageIndex = String(index);
      fallback.title = label;
      if (typeof lucide === 'function') fallback.innerHTML = lucide(kind === 'video' ? 'film' : 'image', 20) || '';
      const caption = document.createElement('span');
      caption.textContent = label || '画像';
      fallback.appendChild(caption);
      host.replaceWith(_setupAttachmentThumbDrag(fallback, item));
    };
    img.addEventListener('error', replaceFailedImage);
    img.addEventListener('load', () => {
      img.style.removeProperty('color');
    }, { once: true });
    // キャッシュ済みの失敗URLは src 代入直後に error が発火し得るため、
    // フォールバックの listener を登録してから読み込みを開始する。
    const startImage = () => {
      img.fetchPriority = 'high';
      loadImage(_imageSrc(item, true));
      window.MeldexImageLoading?.track?.(img, { host, label: '画像を読み込んでいます', errorMode: 'silent', allowDetached: true });
    };
    if (typeof IntersectionObserver === 'function') {
      _observeAttachmentImage(host, startImage);
    } else startImage();
    return _setupAttachmentThumbDrag(host, item);
  }
  const tile = document.createElement('div');
  tile.className = 'gb-image-thumb gb-attachment-tile';
  tile.dataset.kind = kind;
  if (index != null) tile.dataset.imageIndex = String(index);
  tile.title = label;
  if (typeof lucide === 'function') tile.innerHTML = lucide(kind === 'video' ? 'film' : 'fileText', 20) || '';
  const caption = document.createElement('span');
  caption.textContent = label;
  tile.appendChild(caption);
  return _setupAttachmentThumbDrag(tile, item);
}

// Observe hosts rather than empty img bounds. Weak entries do not retain old sheets.
const _attachmentImageStarts = new WeakMap();
const _attachmentImageTimers = new WeakMap();
let _attachmentImageObserver;
function _observeAttachmentImage(host, start) {
  if (!_attachmentImageObserver) {
    _attachmentImageObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        clearTimeout(_attachmentImageTimers.get(entry.target));
        _attachmentImageTimers.delete(entry.target);
        if (!entry.isIntersecting || !_attachmentImageStarts.has(entry.target)) continue;
        // Skip rows only passing through the viewport during a rapid scroll.
        _attachmentImageTimers.set(entry.target, setTimeout(() => {
          _attachmentImageTimers.delete(entry.target);
          if (!entry.target.isConnected) return;
          _attachmentImageObserver.unobserve(entry.target);
          const load = _attachmentImageStarts.get(entry.target);
          _attachmentImageStarts.delete(entry.target);
          load?.();
        }, 80));
      }
    }, { rootMargin: '0px' });
    new MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes) {
        if (node.nodeType !== 1 || node.isConnected) continue;
        const hosts = [...node.querySelectorAll('[data-meldex-image-host]')];
        if (node.matches('[data-meldex-image-host]')) hosts.push(node);
        for (const old of hosts) {
          clearTimeout(_attachmentImageTimers.get(old));
          _attachmentImageTimers.delete(old);
          _attachmentImageObserver.unobserve(old);
        }
      }
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const hosts = [...node.querySelectorAll('[data-meldex-image-host]')];
        if (node.matches('[data-meldex-image-host]')) hosts.push(node);
        for (const host of hosts) if (_attachmentImageStarts.has(host)) _attachmentImageObserver.observe(host);
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
  _attachmentImageStarts.set(host, start);
  _attachmentImageObserver.observe(host);
}

function _setupAttachmentThumbDrag(element, item) {
  const path = _imagePropOpenPath(item);
  if (!element || !path) return element;
  element.draggable = true;
  element.dataset.attachmentPath = path;
  element.addEventListener('dragstart', e => {
    // セル本体にも委譲 dragstart があるため、ここで止めないとサムネイル固有の
    // 添付path/typeがセル側payloadで上書きされる。
    e.stopPropagation();
    const type = _attachmentKind(item);
    const name = item?.caption || item?.filename || path.split(/[\\/]/).pop() || path;
    if (typeof MeldexDnD !== 'undefined' && MeldexDnD.writeNodePayload) {
      MeldexDnD.writeNodePayload(e.dataTransfer, { name, path, type }, 'sheet-image');
    }
  });
  return element;
}

// 添付アップロードは共通のAPI経路（apiFetch）を通らないため、編集ロックの識別子を自前で付ける。
function _attachmentUploadHeaders() {
  const locks = window.MeldexActiveLocks;
  if (!locks || !locks.header || typeof locks.token !== 'function') return undefined;
  try {
    const value = locks.token();
    return value ? { [locks.header]: value } : undefined;
  } catch {
    return undefined;
  }
}

function _imagePropDbPathForEntity(entityPath) {
  if (typeof _dbPathFromEntityPath === 'function') return _dbPathFromEntityPath(entityPath);
  return state.currentDbPath || '';
}

function _imagePropLockMessage(entityPath, propName) {
  const dataset = globalThis.document?.body?.dataset || {};
  if (dataset.cloudQuotaBlocked === '1') {
    return 'Dropbox容量が95%を超えているため編集を停止しています';
  }
  if (dataset.cloudReadonly === '1') {
    return '閲覧専用のため変更できません';
  }
  const dbPath = _imagePropDbPathForEntity(entityPath);
  return dbPath && typeof checkColumnEditable === 'function' ? checkColumnEditable(dbPath, propName) : null;
}

async function uploadImagePropertyFiles(files, entityPath, propName, val, ptc, saveOptions = {}) {
  const writeOptions = { ...saveOptions,
    historyScope: typeof saveOptions.historyScope === 'function' ? saveOptions.historyScope() : saveOptions.historyScope };
  const options = _imagePropOptions(ptc);
  // 直前の保存に失敗していれば、保存済みの古い一覧より画面で編集中の一覧を優先する。
  const current = parseImagePropertyValue(writeOptions.galleryItems ?? val?.value);
  const accepted = Array.from(files || []).filter(file => _isAcceptedAttachmentFile(file, options.accept));
  if (!accepted.length) { showStatus('添付できるファイルがありません', true); return current; }
  const room = Math.max(0, options.maxCount - current.length);
  if (room <= 0) { showStatus('画像数の上限に達しています', true); return current; }
  const targetFiles = accepted.slice(0, room);
  if (accepted.length > room) showStatus('画像数の上限を超えた分は追加しませんでした');
  let added = 0;
  let failed = 0;
  // 添付先シートを渡すと、そのシートフォルダ内の添付フォルダへ元のファイル名のまま保存される。
  // 渡せない場合はサーバー側が従来の保存先へ退避する（後方互換）。
  const sheetPath = _imagePropDbPathForEntity(entityPath) || '';
  const createdCopies = [];
  for (const file of targetFiles) {
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('thumbnail_size', String(options.thumbSize));
      if (sheetPath) fd.append('sheet_path', sheetPath);
      // 添付はシートフォルダの中へ保存するため、開いているシート自身の編集ロックに当たる。
      // 自分のロックであることを示す識別子を付けないと、自分で開いたシートへ貼れなくなる。
      const res = await fetch(API_BASE + '/media/upload', {
        method: 'POST',
        body: fd,
        headers: _attachmentUploadHeaders(),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const meta = await res.json();
      const createdCopy = _imagePropCreatedCopy(meta);
      if (createdCopy) { createdCopies.push(createdCopy); writeOptions.trackCreatedCopy?.(createdCopy); }
      current.push({
        id: (typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : ('img_' + Date.now() + '_' + Math.random().toString(16).slice(2))),
        content_hash: meta.content_hash || meta.hash,
        filename: meta.filename || file.name,
        path: meta.path || '',
        kind: meta.kind || '',
        src: meta.src,
        thumb: meta.thumb,
        url: meta.url,
        thumb_url: meta.thumb_url,
        width: meta.width || null,
        height: meta.height || null,
        size: meta.size || file.size,
        added_at: new Date().toISOString(),
        caption: '',
      });
      added += 1;
    } catch (err) {
      failed += 1;
      console.warn('[image-property] upload failed:', err);
    }
  }
  if (added > 0) {
    const saved = await _imagePropSaveImported(entityPath, propName, val, current, writeOptions, sheetPath, createdCopies);
    if (saved === false) {
      if (failed) showStatus(`画像の変更は未保存です。取り込めなかったファイルが ${failed} 件あります`, true);
      return current;
    }
  }
  if (failed > 0) {
    const message = added > 0
      ? `一部の画像を追加できませんでした（成功 ${added} 件 / 失敗 ${failed} 件）`
      : '画像追加に失敗しました';
    showStatus(message, true);
    if (added === 0) throw new Error(message);
  }
  return current;
}

async function importImagePropertyNodes(event, entityPath, propName, val, ptc, saveOptions = {}) {
  const writeOptions = { ...saveOptions,
    historyScope: typeof saveOptions.historyScope === 'function' ? saveOptions.historyScope() : saveOptions.historyScope };
  if (typeof MeldexDnD === 'undefined' || typeof MeldexDnD.resolveDropData !== 'function') return null;
  const resolved = await MeldexDnD.resolveDropData(event, 'node');
  const payload = resolved?.payload;
  if (!payload) return null;
  const options = _imagePropOptions(ptc);
  // 直前の保存に失敗していれば、保存済みの古い一覧より画面で編集中の一覧を優先する。
  const current = parseImagePropertyValue(writeOptions.galleryItems ?? val?.value);
  // 既定の内部取込はサーバー側が対応する形式を維持する。列に許可形式が指定された
  // 場合だけ、表示名ではなくコピー元の拡張子をファイル選択と同じ規則で照合する。
  const restricted = Array.isArray(ptc?.options?.accept) && ptc.options.accept.length > 0;
  const sources = (Array.isArray(payload.items) && payload.items.length ? payload.items : [payload])
    .filter(item => item?.path && ['image', 'video', 'pdf', 'file'].includes(String(item.type || 'file').toLowerCase()));
  const candidates = restricted ? sources.filter(item =>
    _isAcceptedAttachmentFile({ name: String(item.path).split(/[\\/]/).pop() }, options.accept)) : sources;
  const room = Math.max(0, options.maxCount - current.length);
  if (!candidates.length || room <= 0) {
    MeldexDnD.failDrop?.(resolved);
    showStatus(room <= 0 ? '画像数の上限に達しています'
      : sources.length ? 'この列で許可されている形式のファイルがありません' : '画像・動画・PDFだけを追加できます', true);
    return current;
  }
  const sheetPath = _imagePropDbPathForEntity(entityPath) || '';
  const createdCopies = [];
  let added = 0;
  let failed = sources.length - candidates.length;
  for (const item of candidates.slice(0, room)) {
    try {
      const meta = await apiPost('/media/import-path', {
        source_path: item.path,
        sheet_path: sheetPath,
        filename: item.name || '',
        thumbnail_size: options.thumbSize,
      });
      const createdCopy = _imagePropCreatedCopy(meta);
      if (createdCopy) { createdCopies.push(createdCopy); writeOptions.trackCreatedCopy?.(createdCopy); }
      current.push({
        id: (typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID() : ('img_' + Date.now() + '_' + Math.random().toString(16).slice(2))),
        content_hash: meta.content_hash || meta.hash,
        filename: meta.filename || item.name || String(item.path).split(/[\\/]/).pop(),
        path: meta.path || '', kind: meta.kind || item.type || '', src: meta.src, thumb: meta.thumb,
        url: meta.url, thumb_url: meta.thumb_url, width: meta.width || null, height: meta.height || null,
        size: meta.size || null, added_at: new Date().toISOString(), caption: '',
      });
      added += 1;
    } catch (error) {
      failed += 1;
      console.warn('[image-property] internal drop failed:', error);
    }
  }
  if (added) {
    let saved;
    try {
      saved = await _imagePropSaveImported(entityPath, propName, val, current, writeOptions, sheetPath, createdCopies);
    } catch (error) {
      MeldexDnD.failDrop?.(resolved);
      throw error;
    }
    if (saved === false) {
      MeldexDnD.failDrop?.(resolved);
      if (failed) showStatus(`画像の変更は未保存です。取り込めなかったファイルが ${failed} 件あります`, true);
      return current;
    }
    MeldexDnD.completeDrop?.(resolved);
  } else {
    MeldexDnD.failDrop?.(resolved);
  }
  if (candidates.length > room) showStatus('画像数の上限を超えた分は追加しませんでした');
  if (failed) showStatus(added ? `一部を追加できませんでした（成功 ${added} 件 / 失敗 ${failed} 件）` : '画像追加に失敗しました', true);
  return current;
}

// 取り込みは「添付フォルダへ複製 → 値を保存」の順に進む。値の保存が拒否された時に片付けるのは、
// その取り込みが新しく作った複製だけ（応答の created が true のもの）。元のファイルや、
// もともと添付フォルダにあって使い回したファイルは対象にしない。
function _imagePropCreatedCopy(meta) {
  const hash = String(meta?.content_hash || meta?.hash || '');
  return meta?.created === true && meta.path && hash
    ? { path: String(meta.path), content_hash: hash, size: Number(meta.size) || 0 } : null;
}

// 保存が「書き込む前に拒否された」と確定できる失敗だけを片付けの対象にする（_apiPostValue と同じ判定）。
// 通信の切断や競合は、保存済みの可能性が残るので複製を消さない。
function _imagePropSaveRejected(error) {
  return [400, 403, 422, 423].includes(Number(error?.status)) || error?.code === 'value_target_unknown';
}

// 片付けは補助の処理。失敗しても利用者の操作（エラー表示・再試行）を壊さないよう、例外を外へ出さない。
async function _imagePropDiscardCreatedCopies(sheetPath, copies) {
  const items = (Array.isArray(copies) ? copies : []).filter(copy => copy?.path && copy.content_hash);
  if (!sheetPath || !items.length || typeof apiPost !== 'function') return;
  try {
    await apiPost('/media/discard-import', { sheet_path: sheetPath, items }, { silentError: true });
  } catch (error) {
    console.warn('[image-property] 保存できなかった取り込みの複製を片付けられませんでした:', error);
  }
}

// 値の保存を行い、拒否が確定した時だけ、この取り込みで作った複製を片付けてから失敗を伝える。
// 画像の管理ダイアログ（trackCreatedCopy を渡す側）は再試行のために複製を保持し、片付けは自分で行う。
async function _imagePropSaveImported(entityPath, propName, val, current, writeOptions, sheetPath, createdCopies) {
  if (typeof writeOptions.saveItems === 'function') return await writeOptions.saveItems(current);
  try {
    return await saveImagePropertyItems(entityPath, propName, val, current, writeOptions);
  } catch (error) {
    if (_imagePropSaveRejected(error)) await _imagePropDiscardCreatedCopies(sheetPath, createdCopies);
    throw error;
  }
}

async function saveImagePropertyItems(entityPath, propName, val, items, options = {}) {
  const newValue = stringifyImagePropertyValue(items);
  const oldValue = typeof val?.value === 'string'
    ? val.value
    : stringifyImagePropertyValue(parseImagePropertyValue(val?.value));
  const dbPath = options.dbPath || options.ctx?.dbPath || _imagePropDbPathForEntity(entityPath);
  const requestEntity = globalThis.MeldexRuntimeAdapter?.isBrowserDataMode?.() === true;
  const candidateRetry = options._candidateAddRetry || (options._candidateAddRetry = {});
  const responseOptions = { ...(requestEntity ? { _return_entity: true } : {}),
    ...(val?.entry_id ? { entry_id: val.entry_id } : {}) };
  let savedResult;
  const historyOptions = { dbPath, ctx: options.ctx, entityPath, valueProperty: propName, requestEntity,
    historyScope: typeof options.historyScope === 'function' ? options.historyScope() : options.historyScope,
    onHistoryChanged: options.onHistoryChanged };
  const isExistingValue = !!(val && val.file && (val.candidate_index != null || _imagePropNormalizePath(val.file) !== _imagePropNormalizePath(entityPath)));
  if (isExistingValue) {
    savedResult = await _apiPutValue(val, { new_value: newValue, ...responseOptions });
    if (oldValue !== newValue && typeof _dbUndoValue === 'function') {
      _dbUndoValue(`画像変更: ${propName}`, val, oldValue, newValue, undefined, undefined, historyOptions);
    }
    val.value = newValue;
  } else {
    const status = val?.status || '採用';
    let currentRef = null;
    const applyCreatedResult = result => {
      if (!result) return null;
      currentRef = {
        file: result.path || result.file || entityPath,
        entry_path: entityPath,
        property: propName,
        candidate_id: result?.candidate_id, entry_id: result?.entry_id, candidate_index: result.candidate_index,
        value: newValue,
        status,
        note: '',
      };
      if (val) {
        Object.assign(val, currentRef);
        if (result.candidate_index == null) delete val.candidate_index;
      }
      return currentRef;
    };
    savedResult = await _apiPostValue(entityPath, propName, newValue, status, '', undefined, { ...responseOptions, _candidateAddRetry: candidateRetry });
    applyCreatedResult(savedResult);
    if (currentRef && typeof historyPush === 'function') {
      const historyScope = typeof historyOptions.historyScope === 'string' ? historyOptions.historyScope
        : typeof _dbScope === 'function' ? _dbScope(dbPath) : `db:${dbPath || ''}`;
      const deleteCurrent = async () => {
        let result;
        if (currentRef.candidate_index != null) {
          result = await _apiPutValue(currentRef, { _delete: true, ...responseOptions });
        } else if (currentRef.file && _imagePropNormalizePath(currentRef.file) !== _imagePropNormalizePath(entityPath)) {
          await apiPost('/outliner/delete', { path: currentRef.file });
        }
        if (typeof historyOptions.onHistoryChanged === 'function') await historyOptions.onHistoryChanged({ property: propName, entitySnapshot: result?.entity_snapshot });
        else if (dbPath && typeof selectDatabase === 'function') await selectDatabase(dbPath, options.ctx, { silent: true });
      };
      const redoRetry = {};
      const recreate = async () => {
        const result = await _apiPostValue(entityPath, propName, newValue, status, '', undefined, { ...responseOptions, entry_id: currentRef?.entry_id || responseOptions.entry_id, _candidateAddRetry: redoRetry });
        applyCreatedResult(result);
        if (typeof historyOptions.onHistoryChanged === 'function') await historyOptions.onHistoryChanged({ property: propName, entitySnapshot: result?.entity_snapshot });
        else if (dbPath && typeof selectDatabase === 'function') await selectDatabase(dbPath, options.ctx, { silent: true });
      };
      historyPush(`画像候補追加: ${propName}`, deleteCurrent, recreate, historyScope);
    }
    if (val && currentRef) {
      val.value = newValue;
      val.property = propName;
      val.status = status;
    }
  }
  // 画像削除・GCのAPIは永続データから参照を取り直す。
  // 値の変更や履歴のたびに保存先全体を走査して、画面更新を待たせない。
  if (typeof historyOptions.onHistoryChanged === 'function') {
    try { await historyOptions.onHistoryChanged({ property: propName, entitySnapshot: savedResult?.entity_snapshot }); }
    catch (error) {
      if (typeof showStatus === 'function') showStatus('画像は保存済みですが表示を更新できません: ' + (error?.message || error), true);
    }
  } else if (typeof _refreshAfterCellEdit === 'function') _refreshAfterCellEdit(document.activeElement, entityPath, propName);
  else if (state.currentDbPath && typeof selectDatabase === 'function') selectDatabase(state.currentDbPath, undefined, { silent: true });
}

function _imagePropNormalizePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _imagePropCloneItems(items) {
  return JSON.parse(JSON.stringify(Array.isArray(items) ? items : []));
}

function _imagePropOpenPath(item) {
  // 新方式は path が実ファイルの場所そのものなので最優先で使う
  const candidates = [item?.path, item?.url, item?.src, item?.file, item?.thumb_url, item?.thumb];
  for (const raw of candidates) {
    const value = String(raw || '').trim();
    if (!value || /^(?:data:|blob:|https?:)/i.test(value)) continue;
    // Linux の実ファイルは絶対パス。URL 用の項目や /api/ の配信先とは区別する。
    if (raw === item?.path && /^\/(?![\/\\]|api\/).+/.test(value)) return value;
    if (value.startsWith('/')) {
      try {
        const parsed = new URL(value, location.origin);
        if (parsed.origin !== location.origin) continue;
        const apiPath = parsed.searchParams.get('path') || '';
        if (apiPath) return apiPath.replace(/\\/g, '/');
      } catch {}
      continue;
    }
    return value.replace(/\\/g, '/');
  }
  return '';
}

// 画像列の画像・動画を押した時は、ビューワーを開かずにその場で拡大表示する（2026-12-02）。
// 同じ値の画像・動画は ← → で切り替える。PDF・その他のファイルは従来どおりビューワー（開き先の設定どおり）で開く。
// ブラウザがそのまま表示できない画像（PSD・TIFF・HEIC・CLIP等）は、変換して表示できるビューワーで開く
const _IMAGE_PROP_NON_BROWSER_EXTS = new Set(['psd', 'psb', 'tif', 'tiff', 'heic', 'heif', 'clip', 'kra', 'xcf', 'ai', 'eps',
  'raw', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2', 'tga', 'dds', 'exr', 'hdr', 'jxl']);

function _imagePropLightboxKind(item) {
  const kind = _attachmentKind(item);
  if (kind === 'video') return kind;
  if (kind !== 'image') return '';
  const source = String(item?.path || item?.filename || item?.src || item?.url || '').split(/[?#]/)[0];
  const name = source.split(/[\\/]/).pop() || '';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return _IMAGE_PROP_NON_BROWSER_EXTS.has(ext) ? '' : 'image';
}

function _imagePropLightboxEntries(items) {
  return (Array.isArray(items) ? items : []).map(item => ({ item, kind: _imagePropLightboxKind(item) }))
    .filter(entry => entry.kind === 'image' || entry.kind === 'video');
}

function openImagePropertyItemsInLightbox(items, index, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const target = list[index] || list[0];
  if (!target || !window.MeldexMediaLightbox?.open) return false;
  const targetKind = _imagePropLightboxKind(target);
  if (targetKind !== 'image' && targetKind !== 'video') return false;
  const entries = _imagePropLightboxEntries(list);
  const at = Math.max(0, entries.findIndex(entry => entry.item === target));
  return window.MeldexMediaLightbox.open({
    index: at,
    returnFocus: options.sourceEl || null,
    items: entries.map(({ item, kind }) => kind === 'video' ? {
      kind,
      src: _imageSrc({ ...item, thumb_url: '', thumb: '', preview_url: '', preview_src: '' }, false),
      poster: _imageSrc(item, true) || '',
      label: item.caption || item.filename || '',
    } : {
      kind,
      src: _imageSrc(item, false),
      fallbackSrc: _imageSrc(item, true),
      label: item.caption || item.filename || '',
    }),
  });
}

function openImagePropertyItemFromClick(items, index, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (openImagePropertyItemsInLightbox(list, index, options)) return true;
  return openImagePropertyItemInViewer(list[index] || list[0], options);
}

// 画像列の画像の右クリック: 拡大表示、メインパネル・サブパネルのビューワーで開く
function showImagePropertyOpenMenu(event, items, index, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const item = list[index] || list[0];
  if (!item || !window.MeldexContextMenuUI?.openAt) return false;
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const kind = _imagePropLightboxKind(item);
  const source = options.sourceEl || event?.target || null;
  const canUseRightSidebar = typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.canUseRightSidebarTools !== 'function'
    || typeof GBPaneBridge.surfaceOf !== 'function'
    || GBPaneBridge.canUseRightSidebarTools(GBPaneBridge.surfaceOf(source));
  const openOptions = { ...options };
  delete openOptions.sourceEl;
  const menuItems = [];
  if (kind === 'image' || kind === 'video') {
    menuItems.push({ label: '拡大表示', icon: 'maximize2', e2eId: 'image-prop-context-lightbox',
      action: () => openImagePropertyItemsInLightbox(list, index, options) });
  }
  menuItems.push({ label: 'メインパネルで開く', icon: 'panelTop', e2eId: 'image-prop-context-open-main',
    action: () => openImagePropertyItemInViewer(item, { ...openOptions, targetPanel: 'main' }) });
  if (canUseRightSidebar) {
    menuItems.push({ label: 'サブパネルで開く', icon: 'panelRight', e2eId: 'image-prop-context-open-subpanel',
      action: () => openImagePropertyItemInViewer(item, { ...openOptions, targetPanel: 'right-sidebar' }) });
  }
  // 以前の行メニューの末尾にあった「Googleで画像検索」も残す（画像のみ）
  const shownImg = event?.target?.closest?.('img') || source?.querySelector?.('img');
  const imageUrl = kind === 'image' && shownImg ? (() => {
    try { return new URL(shownImg.currentSrc || shownImg.src, location.href).href; } catch { return ''; }
  })() : '';
  if (imageUrl) {
    menuItems.push({ type: 'separator' });
    menuItems.push({ label: 'Googleで画像検索', icon: 'scanSearch', e2eId: 'image-prop-context-google', action: () => {
      const win = window.open(window.MeldexResourceUrl.imageSearchUrl(imageUrl), '_blank', 'noopener');
      if (win) win.opener = null;
    } });
  }
  window.MeldexContextMenuUI.openAt({ x: event?.clientX || 0, y: event?.clientY || 0, ariaLabel: '画像の開き方',
    e2eId: 'image-prop-context-menu', items: menuItems });
  return true;
}

function openImagePropertyItemInViewer(item, options = {}) {
  const sheetContext = options.entityPath && options.propName ? window.MeldexViewerSheetContext?.create?.({
    item,
    entityPath: options.entityPath,
    propName: options.propName,
    ctx: options.ctx,
  }) : null;
  const sheetViewerUrl = sheetContext
    ? window.MeldexViewerSheetContext.viewerUrl(sheetContext)
    : '';
  const imagePath = _imagePropOpenPath(item);
  const dbPath = options.ctx?.dbPath || (options.entityPath ? _imagePropDbPathForEntity(options.entityPath) : '');
  if (dbPath && typeof _dbOpenConfiguredTarget === 'function') {
    const path = imagePath || sheetViewerUrl || _imageSrc(item, false);
    if (!path) return false;
    const label = item?.caption || item?.filename || path.split('/').pop() || '画像';
    const mediaType = _attachmentKind(item);
    const viewerUrl = mediaType === 'pdf' ? '' : (sheetViewerUrl || (!imagePath ? path : ''));
    const entry = imagePath
      ? { type: 'media', path, label, mediaType, ...(viewerUrl ? { viewerUrl } : {}) }
      : { type: 'media', path, label, mediaType, viewerUrl };
    _dbOpenConfiguredTarget(path, label, { ...options, dbPath, entry, linkType: entry.type });
    return true;
  }
  if (imagePath) {
    const label = item?.caption || item?.filename || imagePath.split('/').pop() || imagePath;
    const ext = (imagePath.split('.').pop() || '').toLowerCase();
    const mediaType = (typeof MeldexDnD !== 'undefined' && typeof MeldexDnD.getMediaType === 'function'
      ? MeldexDnD.getMediaType(ext)
      : null) || _attachmentKind(item);
    // シートの表示状態（スクロール位置・表示中のビュー）を戻る履歴へ積んでから画像を開く。
    // DB行ダブルクリック（_handleTbodyDblclick）と同一パターン（②タブ別ナビ履歴、2026-07-21）。
    // 履歴の対象ペインと、まだ表示中のシートDOMから直前の位置を取得する。
    // 旧split用の既定ctx（paneId='main'）へフォールバックして別履歴へ保存しない。
    if (typeof _navPushWithViewState === 'function') {
      const activePaneId = (typeof GBLayout !== 'undefined' && GBLayout.activePane) ? GBLayout.activePane : null;
      if (typeof _captureDbNavigationBeforeLeave === 'function') _captureDbNavigationBeforeLeave(activePaneId);
      else _navPushWithViewState(options.ctx || (activePaneId ? { paneId: activePaneId } : null), null);
    }
    if (typeof openMedia === 'function') {
      openMedia(label, imagePath, mediaType, sheetViewerUrl ? { viewerUrl: sheetViewerUrl } : undefined);
      return true;
    }
    if (typeof openViewer === 'function') {
      openViewer('/viewer?file=' + encodeURIComponent(imagePath));
      return true;
    }
    return false;
  }
  // URL-only（https:/data:/blob: 等でワークスペース内パスへ解決できない）場合は、
  // 戻る操作で再生できないため従来どおり openViewer 直呼びのまま履歴対象外で開く。
  const imageUrl = _imageSrc(item, false);
  if (imageUrl && typeof openViewer === 'function') {
    if (sheetViewerUrl) {
      if (typeof navPush === 'function') {
        navPush({ type: 'html', label: item?.caption || item?.filename || '画像', path: sheetViewerUrl, urlExternal: true });
      }
      openViewer(sheetViewerUrl);
    } else {
      openViewer(imageUrl);
    }
    return true;
  }
  return false;
}

function createImagePropertyValueElement(val, entityPath, propName, thumbSize, ptc, options = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'gb-image-cell';
  if (options.cardPreview) wrap.classList.add('gb-image-cell-card-preview');
  const viewType = options.viewType || options.ctx?.viewMode || (options.cardPreview ? 'timeline' : 'pivot');
  wrap.style.setProperty('--gb-image-cell-size', _imagePropCellSize(ptc, viewType) + 'px');
  const items = parseImagePropertyValue(val?.value);
  const configuredCount = typeof _normalizeDbCardImageThumbCount === 'function'
    ? _normalizeDbCardImageThumbCount(options.imagePreviewCount)
    : Math.max(1, Math.min(12, Math.round(Number(options.imagePreviewCount || 3) || 3)));
  const previewCount = Math.min(configuredCount, items.length);
  if (!items.length) {
    wrap.classList.add('gb-image-cell-empty');
    wrap.innerHTML = (typeof lucide === 'function' ? lucide('imagePlus', 16) : '') + '<span>画像をドロップ</span>';
  } else {
    const stack = document.createElement('div');
    stack.className = 'gb-image-thumb-stack';
    for (let i = 0; i < previewCount; i++) {
      stack.appendChild(_createAttachmentThumb(items[i], i));
    }
    if (items.length > previewCount) {
      const more = document.createElement('span');
      more.className = 'gb-image-more';
      more.textContent = '+' + (items.length - previewCount);
      stack.appendChild(more);
    }
    wrap.appendChild(stack);
  }
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  wrap.addEventListener('dragenter', (e) => { stop(e); wrap.classList.add('gb-cell-dropzone-active'); });
  wrap.addEventListener('dragover', (e) => { stop(e); wrap.classList.add('gb-cell-dropzone-active'); });
  wrap.addEventListener('dragleave', (e) => { e.stopPropagation(); wrap.classList.remove('gb-cell-dropzone-active'); });
  wrap.addEventListener('drop', async (e) => {
    stop(e);
    wrap.classList.remove('gb-cell-dropzone-active');
    const dbPath = _imagePropDbPathForEntity(entityPath);
    const lockMsg = _imagePropLockMessage(entityPath, propName);
    if (lockMsg) { showStatus(lockMsg); return; }
    try {
      const beforeCount = parseImagePropertyValue(val?.value).length;
      const internal = Array.from(e.dataTransfer?.types || []).includes('application/x-meldex-node');
      const updated = internal
        ? await importImagePropertyNodes(e, entityPath, propName, val, ptc, options)
        : await uploadImagePropertyFiles(e.dataTransfer.files, entityPath, propName, val, ptc, options);
      if (!updated || updated.length <= beforeCount) return;
      showStatus('画像を追加しました');
      if (dbPath && typeof options.onHistoryChanged !== 'function') selectDatabase(dbPath, options.ctx, { silent: true });
    } catch (err) {
      showStatus(err?.message || '画像追加に失敗しました', true);
    }
  });
  const thumbIndexOf = (e) => {
    const thumb = e.target?.closest?.('.gb-image-thumb');
    const idx = thumb && wrap.contains(thumb) ? parseInt(thumb.dataset.imageIndex || '0', 10) : 0;
    return Number.isFinite(idx) && items[idx] ? idx : 0;
  };
  wrap.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!items.length) return;
    if (!openImagePropertyItemFromClick(items, thumbIndexOf(e), { entityPath, propName, ctx: options.ctx, sourceEl: wrap })) {
      showStatus('画像を開けませんでした', true);
    }
  });
  // 右クリックは行のメニューではなく、画像の開き方（拡大表示・メインパネル・サブパネル）を選ぶメニュー
  wrap.addEventListener('contextmenu', (e) => {
    if (!items.length || !e.target?.closest?.('.gb-image-thumb')) return;
    showImagePropertyOpenMenu(e, items, thumbIndexOf(e), { entityPath, propName, ctx: options.ctx, sourceEl: wrap });
  });
  return wrap;
}

function showImageGalleryModal(entityPath, propName, val, ptc, modalOptions = {}) {
  const options = _imagePropOptions(ptc);
  const saveOptions = { ...modalOptions, _candidateAddRetry: {},
    historyScope: typeof modalOptions.historyScope === 'function' ? modalOptions.historyScope() : modalOptions.historyScope };
  const dbPath = saveOptions.dbPath || saveOptions.ctx?.dbPath || _imagePropDbPathForEntity(entityPath);
  let items = parseImagePropertyValue(val?.value);
  let pendingItems = null;
  // この画面の取り込みで作り、まだ一度も値として保存できていない複製。再試行に必要なので保持し、
  // 保存できた時に一覧へ無いもの・再試行を諦めて閉じた時に残っているものだけを片付ける。
  let unsavedCopies = [];
  let lastSaveRejected = false;
  const discardUnsavedCopies = (keepItems) => {
    const kept = new Set((keepItems || []).map(item => _imagePropNormalizePath(item?.path)));
    const discard = unsavedCopies.filter(copy => !kept.has(_imagePropNormalizePath(copy.path)));
    unsavedCopies = [];
    return _imagePropDiscardCreatedCopies(_imagePropDbPathForEntity(entityPath) || dbPath, discard);
  };
  const lockMsg = _imagePropLockMessage(entityPath, propName);
  const canEdit = !lockMsg;
  let busy = false;
  const returnFocus = typeof modalOptions.returnFocus === 'function'
    ? modalOptions.returnFocus
    : (modalOptions.returnFocus?.isConnected
      ? modalOptions.returnFocus
      : (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null));
  const body = document.createElement('div');
  body.className = 'gb-image-gallery-body';
  body.innerHTML = `
    <div class="gb-image-gallery-toolbar">
      <label class="gb-btn gb-btn-sm" data-e2e-id="image-gallery-add">${typeof lucide === 'function' ? lucide('imagePlus', 13) : ''} 追加<input id="gb-img-file-input" type="file" multiple accept="${esc(options.accept.map(ext => '.' + ext).join(','))}" hidden></label>
      <span class="gb-section-desc">${items.length} / ${options.maxCount}</span>
    </div>
    <div id="gb-img-gallery-list" class="gb-image-gallery-list"></div>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'image-gallery-close';
  closeBtn.textContent = '閉じる';
  const modalApi = window.GBUI.createModal({
    id: 'image-property-gallery-dialog',
    title: `${propName}の画像`,
    body,
    footer: [closeBtn],
    variant: 'standard',
    extraClass: 'gb-image-gallery-modal',
    geometryKey: 'image-property-gallery',
    initialFocus: '[data-e2e-id="image-gallery-add"]',
    returnFocus: returnFocus || undefined,
    onBeforeClose: () => {
      if (busy) {
        if (typeof showStatus === 'function') showStatus('画像を保存しています。完了後に閉じてください', true);
        return false;
      }
      if (saveOptions._candidateAddRetry.body) {
        if (typeof cfConfirm !== 'function') return false;
        return Promise.resolve(cfConfirm('保存されている可能性があります。再試行せずに編集を終了し、現在の保存内容を読み直しますか？')).then(async confirmed => {
          if (!confirmed) return false;
          setBusy(true);
          try {
            if (typeof saveOptions.onHistoryChanged === 'function') await saveOptions.onHistoryChanged({ property: propName });
            else await selectDatabase(dbPath, saveOptions.ctx, { silent: true });
            showStatus('現在の保存内容を読み直しました。保存の成否は確認してください', true);
          } catch (error) { showStatus('保存結果は未確認です。表示を更新できません: ' + (error?.userMessage || error?.message || error), true); }
          finally { setBusy(false); }
          return true;
        });
      }
      if (!pendingItems) return true;
      if (typeof cfConfirm !== 'function') return false;
      return Promise.resolve(cfConfirm('保存できていない画像の変更を破棄して閉じますか？')).then(confirmed => {
        // 再試行を諦めた時だけ、保存されなかった複製を片付ける（拒否が確定している場合に限る）。
        if (confirmed && lastSaveRejected) void discardUnsavedCopies([]);
        return !!confirmed;
      });
    },
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay');
  overlay.dataset.imageGalleryDialog = '1';
  overlay._imageGalleryModalApi = modalApi;
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'image-gallery-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('close-button'));
  modalApi.open();
  const list = overlay.querySelector('#gb-img-gallery-list');
  const fileInput = overlay.querySelector('#gb-img-file-input');
  const countEl = overlay.querySelector('.gb-section-desc');
  const saveError = GBUI.createInlineError({ message: '', onRetry: () => pendingItems && saveNextItems(pendingItems) });
  saveError.dataset.e2eId = 'image-gallery-save-error';
  list.before(saveError);
  if (fileInput) fileInput.disabled = !canEdit;
  // 保存中に再度ドロップすると、同じ旧一覧から2つの保存が並行してしまう。
  const canAdd = () => {
    const message = busy ? '画像の保存が終わってから追加してください'
      : saveOptions._candidateAddRetry.body ? '画像の保存を再試行してから追加してください'
      : lockMsg || _imagePropLockMessage(entityPath, propName);
    if (message) showStatus(message, true);
    return !message;
  };
  const setBusy = (nextBusy) => {
    busy = nextBusy === true;
    saveError.setBusy(busy);
    overlay.dataset.imageGalleryBusy = busy ? '1' : '0';
    overlay.querySelectorAll('.gb-image-gallery-card input, .gb-image-gallery-card button').forEach((control) => {
      control.disabled = busy || control.dataset.galleryDisabled === '1'
        || (!canEdit || !!saveOptions._candidateAddRetry.body) && control.title !== '開き方を選ぶ';
    });
    if (fileInput) fileInput.disabled = busy || !canEdit || !!saveOptions._candidateAddRetry.body;
    closeBtn.disabled = busy;
    if (headerClose) headerClose.disabled = busy;
  };
  const render = () => {
    if (countEl) countEl.textContent = `${items.length} / ${options.maxCount}`;
    list.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'gb-image-gallery-empty';
      empty.textContent = '画像をドロップ';
      list.appendChild(empty);
      setBusy(busy);
      return;
    }
    items.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'gb-image-gallery-card';
      const thumb = _createAttachmentThumb(item, idx);
      thumb.classList.remove('gb-image-thumb');
      thumb.classList.add('gb-image-gallery-thumb');
      card.appendChild(thumb);
      const meta = document.createElement('div');
      meta.className = 'gb-image-gallery-meta';
      const cap = document.createElement('input');
      cap.type = 'text';
      cap.value = item.caption || '';
      cap.placeholder = item.filename || 'キャプション';
      cap.disabled = !canEdit;
      cap.addEventListener('change', async () => {
        if (!canEdit) {
          cap.value = item.caption || '';
          if (lockMsg) showStatus(lockMsg, true);
          return;
        }
        const nextItems = _imagePropCloneItems(items);
        if (!nextItems[idx]) return;
        nextItems[idx].caption = cap.value;
        await saveNextItems(nextItems);
      });
      meta.appendChild(cap);
      const actions = document.createElement('div');
      actions.className = 'gb-image-gallery-actions';
      const actionBtn = (icon, title, fn, options = {}) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'gb-icon-btn';
        b.innerHTML = typeof lucide === 'function' ? lucide(icon, 14) : title;
        b.title = title;
        if (options.disabled === true) b.dataset.galleryDisabled = '1';
        b.disabled = options.disabled === true || (!canEdit && options.requiresEdit !== false);
        b.addEventListener('click', fn);
        return b;
      };
      const imagePath = _imagePropOpenPath(item);
      actions.appendChild(actionBtn('externalLink', '開き方を選ぶ', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const imageLabel = item.caption || item.filename || imagePath.split('/').pop() || '画像';
        if (typeof showLinkedOpenTargetMenu === 'function') {
          showLinkedOpenTargetMenu(ev, imagePath, imageLabel, { linkType: 'image' });
        } else if (typeof openImagePropertyItemInViewer === 'function') {
          openImagePropertyItemInViewer(item);
        }
      }, { requiresEdit: false, disabled: !imagePath }));
      actions.appendChild(actionBtn('arrowUp', '上へ', async () => {
        if (idx <= 0) return;
        const nextItems = _imagePropCloneItems(items);
        [nextItems[idx - 1], nextItems[idx]] = [nextItems[idx], nextItems[idx - 1]];
        await saveNextItems(nextItems);
      }));
      actions.appendChild(actionBtn('arrowDown', '下へ', async () => {
        if (idx >= items.length - 1) return;
        const nextItems = _imagePropCloneItems(items);
        [nextItems[idx + 1], nextItems[idx]] = [nextItems[idx], nextItems[idx + 1]];
        await saveNextItems(nextItems);
      }));
      actions.appendChild(actionBtn('trash2', '削除', async () => {
        const nextItems = _imagePropCloneItems(items);
        nextItems.splice(idx, 1);
        await saveNextItems(nextItems);
      }));
      meta.appendChild(actions);
      card.appendChild(meta);
      list.appendChild(card);
    });
    setBusy(busy);
  };
  const saveNextItems = async (nextItems) => {
    setBusy(true);
    try {
      // 成功時も拒否時も同じ一覧を残す。下書きだけ先に描画し、保存中の操作は引き続き禁止する。
      items = _imagePropCloneItems(nextItems);
      render();
      await saveImagePropertyItems(entityPath, propName, val, nextItems, saveOptions);
      pendingItems = null;
      saveError.setMessage('');
      // 保存できた一覧に入った複製は添付として確定。入らなかった複製（保存前に一覧から外したもの）は片付ける。
      if (unsavedCopies.length) void discardUnsavedCopies(nextItems);
    } catch (err) {
      lastSaveRejected = _imagePropSaveRejected(err);
      pendingItems = _imagePropCloneItems(nextItems);
      saveError.setMessage('画像を保存できませんでした。変更はこの画面に保持しています。' + (err?.message || ''));
    } finally {
      setBusy(false);
    }
    return !pendingItems;
  };
  const trackCreatedCopy = (copy) => { unsavedCopies.push(copy); };
  const addFiles = async (files) => {
    if (!canAdd()) return;
    setBusy(true);
    try {
      await uploadImagePropertyFiles(files, entityPath, propName, val, ptc, { ...saveOptions, galleryItems: items, saveItems: saveNextItems, trackCreatedCopy });
    } catch (err) {
      showStatus(err?.message || '画像追加に失敗しました', true);
    } finally {
      setBusy(false);
    }
  };
  fileInput?.addEventListener('change', async (e) => {
    await addFiles(e.target.files);
    e.target.value = '';
  });
  list.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); list.classList.add('gb-cell-dropzone-active'); });
  list.addEventListener('dragleave', (e) => { e.stopPropagation(); list.classList.remove('gb-cell-dropzone-active'); });
  list.addEventListener('drop', async (e) => {
    e.preventDefault(); e.stopPropagation(); list.classList.remove('gb-cell-dropzone-active');
    const internal = Array.from(e.dataTransfer?.types || []).includes('application/x-meldex-node');
    if (!internal) { await addFiles(e.dataTransfer.files); return; }
    if (!canAdd()) return;
    setBusy(true);
    try { await importImagePropertyNodes(e, entityPath, propName, val, ptc, { ...saveOptions, galleryItems: items, saveItems: saveNextItems, trackCreatedCopy }); }
    catch (error) { showStatus(error?.message || '画像追加に失敗しました', true); }
    finally { setBusy(false); }
  });
  render();
}
