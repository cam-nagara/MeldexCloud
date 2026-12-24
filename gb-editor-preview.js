/* ==============================
   gb-editor-preview.js: ノート linked preview helper

   gb-editor.js から linked preview とメディアクリック補助を分離。
   ノート本体の編集ロジックと preview 連携を切り離す。
   ============================== */

function _fileIcon(ext) {
  if (['jpg','jpeg','png','gif','webp','svg','bmp','avif','ico'].includes(ext)) return 'image';
  if (['mp4','mov','avi','webm'].includes(ext)) return 'clapperboard';
  if (['mp3','wav','ogg','flac'].includes(ext)) return 'audio';
  if (ext === 'md') return 'fileText';
  if (ext === 'json') return 'db';
  if (ext === 'board') return 'board';
  if (ext === 'pdf') return 'fileText';
  return 'file';
}

function _formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

let _linkedPreviewSeq = 0;

function _updateLinkedPreview(filePath, preloadedData) {
  const seq = ++_linkedPreviewSeq;
  const pane = document.getElementById('gb-preview-pane');
  if (!pane || !pane.closest('.gb-pane-content')) return;
  const ext = filePath.split('.').pop().toLowerCase();
  const fileName = filePath.split(/[/\\]/).pop();
  const imgExts = ['jpg','jpeg','png','gif','webp','svg','bmp','ico','avif'];
  if (imgExts.includes(ext)) {
    const url = (typeof API_BASE !== 'undefined' ? API_BASE : '') + '/file-raw?path=' + encodeURIComponent(filePath);
    pane.innerHTML = `<span class="meldex-content-image-host" data-meldex-image-host><img data-meldex-content-image src="${url}" style="max-width:100%;max-height:100%;object-fit:contain;border-radius:4px;" alt="preview"></span>
      <div style="margin-top:8px;font-size:12px;color:var(--fg2);word-break:break-all;">${esc(fileName)}</div>`;
    window.MeldexImageLoading?.trackAll?.(pane);
  } else {
    const dataPromise = preloadedData ? Promise.resolve(preloadedData) : fetch(API_BASE + '/file?path=' + encodeURIComponent(filePath)).then(r => r.ok ? r.json() : Promise.reject());
    dataPromise.then(data => {
      if (seq !== _linkedPreviewSeq) return;
      const text = data.content || '';
      if (ext === 'json' && text.startsWith('{')) {
        try {
          const json = JSON.parse(text);
          if (json.rows && json.title !== undefined) {
            const totalRows = Array.isArray(json.rows) ? json.rows.length : 0;
            const rows = (json.rows || []).slice(0, 20);
            let html = `<div style="font-size:13px;font-weight:bold;margin-bottom:8px;color:var(--fg);display:flex;align-items:center;gap:4px;">${lucide('fileText',14)} ${esc(json.title || fileName)}</div>`;
            html += `<div style="font-size:11px;color:var(--fg2);margin-bottom:6px;">${totalRows}行のシナリオ</div>`;
            html += '<div style="font-size:12px;max-height:80%;overflow:auto;">';
            rows.forEach(r => {
              html += `<div style="padding:2px 0;border-bottom:1px solid var(--border);display:flex;gap:4px;">`;
              const roleName = r.character || r.role || '';
              if (roleName) html += `<span style="color:var(--accent);font-weight:bold;min-width:60px;">${esc(roleName)}</span>`;
              html += `<span style="color:var(--fg);">${esc((r.text || '').split('\n')[0].slice(0, 60))}</span></div>`;
            });
            html += '</div>';
            pane.innerHTML = html;
            return;
          }
        } catch {}
      }
      const preview = text.substring(0, 500);
      pane.innerHTML = `<div style="font-size:13px;font-weight:bold;margin-bottom:8px;color:var(--fg);display:flex;align-items:center;gap:4px;">${lucide(_fileIcon(ext),14)} ${esc(fileName)}</div>
        <pre style="font-size:12px;color:var(--fg2);white-space:pre-wrap;word-break:break-all;max-height:80%;overflow:auto;">${esc(preview)}</pre>`;
    }).catch(() => {
      if (seq !== _linkedPreviewSeq) return;
      pane.innerHTML = `<div style="color:var(--fg2);font-size:13px;">${esc(fileName)}</div>`;
    });
  }
}

// ノートの画像は押すとその場で拡大表示する（ビューワーは右クリックメニューのメインパネル・サブパネルから）。
// 同じノートの本文にある画像を ← → で切り替える（2026-12-02）。動画・音声・ファイルの埋め込みは従来どおり。
const _NOTE_IMAGE_BODY_ROOTS = '#entity-freetext, #page-content, #dp-editable, #board-note-editable, .gb-subpanel-entity-note, .gb-preview-entity-note, .cloud-mobile-side-drawer-editable';
const _NOTE_IMAGE_SELECTOR = '.embed-media img, .meldex-content-image-host img, .x-post-media-item img';
// ![[画像]] の埋め込み（gb-note-file-embed.js）は画像をシャドウDOMの中に描く
const _NOTE_FILE_EMBED_IMAGE = '.meldex-file-embed[data-embed-kind="image"]';

// M-026: 元ファイルの参照の番号（![名前|path=…|id=id:…]）を持つ画像・動画は、開く直前に番号で今の場所を引く。
// 番号で見つからなければ書かれたパスで開く（別のファイルへ結び付けない）。番号の無い画像は照会しない。
// 表示中の画像の読み込み先（src）と保存する本文は変えない（開いただけでノートを変更済みにしない）。
async function _noteMediaOpenPath(media, path) {
  const id = media?.dataset?.refId || '';
  const ids = window.MeldexReferenceIds;
  if (!path || !ids?.isDropboxId?.(id)) return path;
  try {
    const found = await ids.resolveRef({ id, path, kind: 'file' });
    return (found?.via === 'id' || found?.via === 'cache') && found.path ? found.path : path;
  } catch (_) {
    return path;
  }
}

function _noteFileEmbedImage(host) {
  return host?.shadowRoot?.querySelector?.('img.mfe-media') || null;
}

// 押した要素（シャドウDOMの中は composedPath の先頭）から、拡大表示の対象の画像を求める
function _noteImageTarget(event) {
  const inner = event?.composedPath?.()[0] || event?.target;
  const outer = event?.target;
  let img = null;
  let host = null;
  if (inner?.tagName === 'IMG' && inner.matches?.(_NOTE_IMAGE_SELECTOR)) img = inner;
  else if (outer?.closest?.(_NOTE_FILE_EMBED_IMAGE) && inner?.tagName === 'IMG' && inner.classList?.contains('mfe-media')) {
    host = outer.closest(_NOTE_FILE_EMBED_IMAGE);
    img = inner;
  }
  if (!img) return null;
  // リンクを付けた画像（[![](画像)](URL) 等）は、押した時にリンクを開く従来の動きを残す
  if (!host && img.closest('a[href], .auto-link')) return null;
  const anchor = host || img;
  const media = host ? null : img.closest('.embed-media');
  if (media && media.querySelector('video,audio')) return null;
  const root = anchor.closest(_NOTE_IMAGE_BODY_ROOTS);
  // ノートの本文の外（シート・ボード等の別部品の中）にある画像は対象にしない
  if (!root || anchor.closest('.meldex-media-lightbox')) return null;
  // 保存先のパス: 埋め込み・画像の埋め込み・Xのポストの画像（data-path）。外部URLの画像は持たない
  const path = host ? (host.dataset.embedResolved || host.dataset.embedPath || '')
    : (media?.dataset?.path || img.closest('.x-post-media-item')?.dataset?.path || '');
  return { img, host, media, root, path };
}

function _noteImageLabel(img, host) {
  if (host) return String(host.dataset.embedResolved || host.dataset.embedPath || '').split('/').pop() || img.getAttribute('alt') || '';
  const media = img.closest('.embed-media');
  return media?.dataset?.name || img.getAttribute('alt') || '';
}

function _openNoteImageLightbox(target) {
  if (!window.MeldexMediaLightbox?.open) return false;
  const entries = [];
  target.root.querySelectorAll(_NOTE_IMAGE_SELECTOR + ', ' + _NOTE_FILE_EMBED_IMAGE).forEach(el => {
    if (el.tagName === 'IMG') {
      const media = el.closest('.embed-media');
      if (el.closest('a[href], .auto-link')) return;
      if (!(media && media.querySelector('video,audio')) && (el.currentSrc || el.src)) entries.push({ img: el, host: null });
      return;
    }
    const img = _noteFileEmbedImage(el);
    if (img && (img.currentSrc || img.src)) entries.push({ img, host: el });
  });
  const index = Math.max(0, entries.findIndex(entry => entry.img === target.img));
  return window.MeldexMediaLightbox.open({
    index,
    returnFocus: target.host || target.img,
    items: entries.map(({ img, host }) => ({ kind: 'image', src: img.currentSrc || img.src, label: _noteImageLabel(img, host) })),
  });
}

document.addEventListener('click', (e) => {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const target = _noteImageTarget(e);
  if (!target) return;
  if (!_openNoteImageLightbox(target)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

// 画像の右クリック: メインパネル・サブパネル（ビューワー）で開く。保存先のパスを持たない画像（外部URL）は
// 拡大表示だけ。本文の右クリックメニュー（コピー等）は画像の外で開く。
document.addEventListener('contextmenu', (e) => {
  const target = _noteImageTarget(e);
  if (!target) return;
  const path = target.path || '';
  const label = _noteImageLabel(target.img, target.host) || path.split('/').pop();
  if (!window.MeldexContextMenuUI?.openAt) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const source = target.host || target.img;
  const canUseRightSidebar = typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.canUseRightSidebarTools !== 'function'
    || typeof GBPaneBridge.surfaceOf !== 'function'
    || GBPaneBridge.canUseRightSidebarTools(GBPaneBridge.surfaceOf(source));
  const items = [{ label: '拡大表示', icon: 'maximize2', e2eId: 'note-image-context-lightbox', action: () => _openNoteImageLightbox(target) }];
  if (path && typeof openLinkedPathInMainPane === 'function') {
    const openPath = () => _noteMediaOpenPath(target.media, path);
    items.push({ label: 'メインパネルで開く', icon: 'panelTop', e2eId: 'note-image-context-open-main',
      action: async () => openLinkedPathInMainPane(await openPath(), label, { linkType: 'image' }) });
    if (canUseRightSidebar && typeof openLinkedPathInRightSidebar === 'function') {
      items.push({ label: 'サブパネルで開く', icon: 'panelRight', e2eId: 'note-image-context-open-subpanel',
        action: async () => openLinkedPathInRightSidebar(await openPath(), label, { linkType: 'image', sourceEl: source }) });
    }
    if (typeof window.revealPathInFolderTree === 'function') {
      items.push({ label: 'フォルダツリーに表示', icon: 'folderTree', e2eId: 'note-image-context-reveal-tree',
        action: async () => window.revealPathInFolderTree(await openPath()) });
    }
  }
  // 本文の右クリックにあった「Googleで画像検索」は画像のメニューにも残す
  const imageUrl = (() => { try { return new URL(target.img.currentSrc || target.img.src, location.href).href; } catch { return ''; } })();
  if (imageUrl) {
    items.push({ type: 'separator' });
    items.push({ label: 'Googleで画像検索', icon: 'scanSearch', e2eId: 'note-image-context-google',
      // 端末内の画像の場所は外へ渡さない（判定はビューワーと共通）。
      action: () => { const win = window.open(window.MeldexResourceUrl.imageSearchUrl(imageUrl), '_blank', 'noopener'); if (win) win.opener = null; } });
  }
  window.MeldexContextMenuUI.openAt({ x: e.clientX, y: e.clientY, ariaLabel: '画像のメニュー', e2eId: 'note-image-context-menu', items });
}, true);

document.addEventListener('click', async (e) => {
  const media = e.target.closest('.embed-media');
  if (!media) return;
  const path = media.dataset.refId ? await _noteMediaOpenPath(media, media.dataset.path) : media.dataset.path;
  if (path) {
    const name = media.dataset.name || path.split('/').pop();
    if (typeof openLinkedPathInRightSidebar === 'function') {
      try {
        await openLinkedPathInRightSidebar(path, name, { sourceEl: media });
      } catch (error) {
        if (typeof showStatus === 'function') showStatus(error?.message || '添付ファイルを開けませんでした', true);
      }
      return;
    }
    _updateLinkedPreview(path);
    if (typeof showDetailPanel === 'function') {
      showDetailPanel(`<div style="padding:8px;font-size:12px;color:var(--fg2);">
        <div style="font-weight:bold;font-size:13px;color:var(--fg);margin-bottom:8px;">${esc(name)}</div>
        <div>パス: ${esc(path)}</div>
      </div>`);
    }
  }
});
