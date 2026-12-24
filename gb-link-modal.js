/* gb-link-modal.js — リンク挿入モーダル
 * Ctrl+K / コンテキストメニュー「リンクを挿入...」で表示される
 * フォルダツリー (既存の #sidebar を一時的にモーダル内に埋め込み) + 外部URL入力のUI
 */
const MeldexLinkModal = (() => {
  let _overlay = null;
  let _dialogApi = null;
  let _savedRange = null;
  let _callback = null;
  // サイドバーを一時的にモーダルへ移動するため、元の親 / 次兄弟 / display を記録
  let _sidebarOrigParent = null;
  let _sidebarEl = null;
  let _sidebarOrigNextSibling = null;
  let _sidebarOrigDisplay = null;
  let _sidebarClickHandler = null;
  let _focusReturnTarget = null;

  function _inferTypeFromPath(path) {
    const lower = String(path || '').toLowerCase();
    const packageType = globalThis.MeldexDocumentPackage?.browseTypeForPath?.(lower);
    if (packageType) return packageType;
    if (lower.endsWith('.mel-scenario') || lower.endsWith('.scriptnote.json')) return 'scriptnote';
    if (lower.endsWith('.mel-sheet')) return 'database';
    if (lower.endsWith('.mel-timer') || lower.endsWith('.timer.json')) return 'unsupported';
    if (lower.endsWith('.mel-board') || lower.endsWith('.board.json') || lower.endsWith('.canvas.json')) return 'board';
    if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/.test(lower)) return 'image';
    if (/\.(mp4|webm|mov|mkv)$/.test(lower)) return 'video';
    if (/\.(mp3|wav|ogg|m4a|flac)$/.test(lower)) return 'audio';
    if (/\.pdf$/.test(lower)) return 'pdf';
    if (/\.mel-map$/.test(lower)) return 'map';
    if (/\.html?$/.test(lower)) return 'html';
    if (/\.csv$/.test(lower)) return 'csv';
    return 'page';
  }

  function _onSidebarClickCapture(e) {
    // サイドバー内のファイル行クリックを捕捉してリンク挿入に流す。
    // フォルダ / データベース行や、展開トグル / ホバーボタン / セクションヘッダー
    // / 検索入力欄などは除外し、通常動作 (展開・メニュー・セクション折りたたみ) を維持する。
    if (e.target?.closest?.(
      '.tree-toggle, .tree-hover-btn, .tree-hover-btns, ' +
      '.sidebar-section-btn, .sidebar-section-header, .sidebar-section-toggle, ' +
      'input, select, textarea, button'
    )) return;

    const row = e.target?.closest?.('.tree-node-row, .fav-item, .sidebar-item');
    if (!row) return;

    // createTreeNodeFromBrowse は親 `.tree-node` に `_nodeData = item` を保持している。
    // item.type で folder / database を直接判定できる。
    const nodeEl = row.closest('.tree-node');
    const data = nodeEl?._nodeData || null;
    let path = '';
    let type = '';
    let name = '';
    if (data) {
      if (data.type === 'folder' || data.type === 'database') return; // 展開・ナビは通常動作
      path = data.path || '';
      type = data.type || '';
      name = data.name || '';
    } else {
      // fav-item / sidebar-item など _nodeData を持たない行: data-path + 拡張子から推定
      const pathHost = row.closest('[data-path],[data-file-path]') || null;
      path = pathHost?.dataset?.path || pathHost?.dataset?.filePath || '';
      name = path.split('/').pop() || path;
      type = _inferTypeFromPath(path);
    }
    if (!path) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (typeof showStatus === 'function') showStatus('リンクにできるファイルを選択してください', true);
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    e.stopPropagation();

    insertFileLink({ name, path, type: type || _inferTypeFromPath(path) }).catch(error => {
      if (typeof showStatus === 'function') showStatus(error.userMessage || error.message || 'リンクを挿入できませんでした', true);
    });
  }

  function _moveSidebarInto(container) {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return false;
    // ダイアログを閉じると外枠ごと文書から外れるので、戻す時は id で探さずこの要素そのものを戻す。
    _sidebarEl = sidebar;
    _sidebarOrigParent = sidebar.parentNode;
    _sidebarOrigNextSibling = sidebar.nextSibling;
    _sidebarOrigDisplay = sidebar.style.display;
    // モーダル内で表示し、モーダル高さに追従するようスタイルを一時変更
    sidebar.style.display = 'flex';
    sidebar.dataset.linkModalHost = '1';
    container.appendChild(sidebar);
    // クリック捕捉リスナー (キャプチャ位相) を付与
    _sidebarClickHandler = _onSidebarClickCapture;
    sidebar.addEventListener('click', _sidebarClickHandler, true);
    return true;
  }

  function _restoreSidebar() {
    // ダイアログの外枠は onClose より先に文書から外れる（gb-ui.js _finishClose）。その時フォルダツリーは
    // 外枠の中にあって getElementById では見つからず、戻されないまま画面から消えていた（M-014 第3段階 links で発見）。
    const sidebar = _sidebarEl || document.getElementById('sidebar');
    _sidebarEl = null;
    if (!sidebar || !_sidebarOrigParent) return;
    if (_sidebarClickHandler) {
      sidebar.removeEventListener('click', _sidebarClickHandler, true);
      _sidebarClickHandler = null;
    }
    // 元の位置に戻す
    if (_sidebarOrigNextSibling && _sidebarOrigNextSibling.parentNode === _sidebarOrigParent) {
      _sidebarOrigParent.insertBefore(sidebar, _sidebarOrigNextSibling);
    } else {
      _sidebarOrigParent.appendChild(sidebar);
    }
    sidebar.style.display = _sidebarOrigDisplay ?? '';
    delete sidebar.dataset.linkModalHost;
    _sidebarOrigParent = null;
    _sidebarOrigNextSibling = null;
    _sidebarOrigDisplay = null;
  }

  // 工程11: リンク挿入モーダル「このノートの見出し」セクション用ヘルパー。
  // savedRange の位置から、現在編集中のノート（またはエントリ自由記述等の
  // 同種contenteditableホスト）を特定する。ノート本体に限らず、見出し
  // (h1〜h6) を含む contenteditable ホストであれば汎用的に対応する。
  function _resolveHeadingHost(range) {
    if (!range) return null;
    const node = range.commonAncestorContainer || range.startContainer;
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== 'function') return null;
    return el.closest('[contenteditable="true"]');
  }

  // host内の見出し(h1〜h6)を文書順に列挙し、階層（祖先見出しの経路）と
  // 同名見出しの重複件数を付与する。同名見出しの区別（項目2）に使う。
  function _collectHeadingCandidates(host) {
    const headings = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    const stack = [];
    const list = headings.map((el, index) => {
      const level = Number(el.tagName.slice(1));
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      const ancestorPath = stack.map(item => item.text);
      const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const text = rawText || '(無題の見出し)';
      stack.push({ level, text });
      return { el, level, text, index, ancestorPath };
    });
    const totalByText = new Map();
    list.forEach(item => totalByText.set(item.text, (totalByText.get(item.text) || 0) + 1));
    list.forEach(item => { item.duplicateCount = totalByText.get(item.text) || 1; });
    return list;
  }

  // 見出し直後の最初の非見出しブロックから短い抜粋を作る（周辺情報での区別用）。
  function _headingSurroundingSnippet(el) {
    let node = el?.nextElementSibling;
    let guard = 0;
    while (node && guard < 6) {
      guard++;
      if (/^H[1-6]$/.test(node.tagName)) break; // 次の見出しに到達したら打ち切り
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text.length > 24 ? text.slice(0, 24) + '…' : text;
      node = node.nextElementSibling;
    }
    return '';
  }

  // 同名見出しがある場合だけ、階層（祖先見出し）+ 周辺本文の抜粋を返す。
  function _headingDisambiguationText(candidate) {
    if (!candidate || candidate.duplicateCount <= 1) return '';
    const parts = [];
    if (candidate.ancestorPath.length) parts.push(candidate.ancestorPath.join(' > '));
    const snippet = _headingSurroundingSnippet(candidate.el);
    if (snippet) parts.push(snippet);
    if (!parts.length) parts.push('同名の見出しが複数あります');
    return parts.join(' ・ ');
  }

  function show(savedRange, callback) {
    if (_dialogApi?.isOpen?.()) close('replace');
    _savedRange = savedRange;
    _callback = callback || null;
    _focusReturnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const bodyNodes = [];

    // フォルダツリー（既存 #sidebar を埋め込み）
    const treeWrap = document.createElement('div');
    treeWrap.className = 'link-modal-tree';
    treeWrap.dataset.e2eId = 'link-insert-modal-tree';
    bodyNodes.push(treeWrap);

    // このノートの見出し（工程11: 見出しリンク作成導線）。
    // savedRange が実際に見出しを持つ編集ホスト内にある時だけ表示する。
    // board/canvas 等（savedRange なしでコールバック経由の呼び出し）や
    // 見出しの無いノートでは、空セクションを出さずそのまま省略する。
    const headingHost = _resolveHeadingHost(savedRange);
    const headingCandidates = headingHost ? _collectHeadingCandidates(headingHost) : [];
    if (headingCandidates.length > 0) {
      const headingsWrap = document.createElement('div');
      headingsWrap.className = 'link-modal-headings';
      headingsWrap.dataset.e2eId = 'link-insert-modal-headings';
      const headingsLabel = document.createElement('div');
      headingsLabel.className = 'link-modal-headings-label';
      headingsLabel.textContent = 'このノートの見出し';
      headingsWrap.appendChild(headingsLabel);
      headingCandidates.forEach(candidate => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'link-modal-heading-item';
        item.dataset.e2eId = 'link-insert-modal-heading-item';
        item.dataset.headingIndex = String(candidate.index);
        item.style.paddingLeft = (10 + (candidate.level - 1) * 12) + 'px';
        const levelBadge = document.createElement('span');
        levelBadge.className = 'link-modal-heading-level';
        levelBadge.textContent = 'H' + candidate.level;
        const textSpan = document.createElement('span');
        textSpan.className = 'link-modal-heading-text';
        textSpan.textContent = candidate.text;
        item.append(levelBadge, textSpan);
        const extra = _headingDisambiguationText(candidate);
        if (extra) {
          const extraSpan = document.createElement('span');
          extraSpan.className = 'link-modal-heading-extra';
          extraSpan.textContent = extra;
          item.appendChild(extraSpan);
          item.title = `${candidate.text}（${extra}）`;
        } else {
          item.title = candidate.text;
        }
        item.addEventListener('click', () => insertHeadingLink(candidate));
        headingsWrap.appendChild(item);
      });
      bodyNodes.push(headingsWrap);
    }

    // URL入力欄
    const urlWrap = document.createElement('div');
    urlWrap.className = 'link-modal-url-row';
    urlWrap.dataset.e2eId = 'link-insert-modal-url-row';
    const urlLabel = document.createElement('label');
    urlLabel.className = 'link-modal-url-label';
    urlLabel.htmlFor = 'link-insert-modal-url';
    urlLabel.textContent = 'URL:';
    const urlInput = document.createElement('input');
    urlInput.id = 'link-insert-modal-url';
    urlInput.className = 'gb-input link-modal-url-input';
    urlInput.dataset.e2eId = 'link-insert-modal-url-input';
    urlInput.type = 'text';
    urlInput.placeholder = 'https://...';
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); if (urlInput.value.trim()) insertUrlLink(urlInput.value.trim()); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    urlWrap.appendChild(urlLabel);
    urlWrap.appendChild(urlInput);
    bodyNodes.push(urlWrap);

    // ボタン
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gb-btn gb-btn-sm link-modal-cancel';
    cancelBtn.dataset.e2eId = 'link-insert-modal-cancel';
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.addEventListener('click', close);
    const insertUrlBtn = document.createElement('button');
    insertUrlBtn.type = 'button';
    insertUrlBtn.className = 'gb-btn gb-btn-sm gb-btn-primary link-modal-insert-url';
    insertUrlBtn.dataset.e2eId = 'link-insert-modal-insert-url';
    insertUrlBtn.textContent = 'URLを挿入';
    insertUrlBtn.addEventListener('click', () => {
      if (urlInput.value.trim()) insertUrlLink(urlInput.value.trim());
    });
    _dialogApi = window.GBUI.createModal({
      id: 'link-insert-modal',
      titleId: 'link-insert-modal-title',
      title: 'リンクを挿入',
      body: bodyNodes,
      footer: [cancelBtn, insertUrlBtn],
      variant: 'standard',
      extraClass: 'link-modal',
      geometryKey: 'link-insert-modal',
      initialFocus: urlInput,
      returnFocus: _focusReturnTarget,
      closeLabel: '閉じる',
      onClose: _completeClose,
    });
    const { overlay, modal, header, body, footer } = _dialogApi;
    _overlay = overlay;
    overlay.classList.add('link-modal-overlay');
    overlay.dataset.e2eId = 'link-insert-modal-overlay';
    modal.dataset.e2eId = 'link-insert-modal';
    header.classList.add('link-modal-header');
    header.dataset.e2eId = 'link-insert-modal-header';
    body.classList.add('link-modal-body');
    body.dataset.e2eId = 'link-insert-modal-body';
    footer.classList.add('link-modal-actions');
    footer.dataset.e2eId = 'link-insert-modal-actions';
    const closeBtn = header.querySelector('.gb-modal-close');
    if (closeBtn) {
      closeBtn.classList.add('link-modal-close');
      closeBtn.dataset.e2eId = 'link-insert-modal-close';
    }
    _dialogApi.open();

    // 既存サイドバーをモーダル内に移動
    _moveSidebarInto(treeWrap);
    document.body.dataset.linkModalOpen = '1';
  }

  function _normalizeSafeUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return null;
    let candidate = raw;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
      if (!/^[^\s/@]+\.[^\s/]{2,}([/?#].*)?$/i.test(candidate)) return null;
      candidate = 'https://' + candidate;
    }
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) return null;
      return candidate;
    } catch {
      return null;
    }
  }

  function _urlLabel(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'mailto:' || parsed.protocol === 'tel:') return url;
      return parsed.hostname + parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return url;
    }
  }

  function _createUrlLinkHtml(url, label) {
    const text = label || _urlLabel(url);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent2);">${esc(text)}</a> `;
  }

  async function insertFileLink(item) {
    if (_callback) {
      _callback({ type: 'file', name: item.name, path: item.path, fileType: item.type });
      close();
      return;
    }
    const range = _savedRange?.cloneRange?.();
    const host = _resolveHeadingHost(range);
    const owner = host?.closest?.('[data-path],[data-entity-path]') || host;
    const dialog = _dialogApi;
    const path = owner?.dataset?.path || owner?.dataset?.entityPath;
    if (host && path && typeof apiFetch === 'function') {
      const lock = await apiFetch('/file-lock/check?path=' + encodeURIComponent(path), { silentError:true });
      if (lock.locked) throw new Error('編集ロック中のためリンクを挿入できません: ' + (lock.lock_reason || lock.entry?.lock_reason || 'ロックを解除してから操作してください'));
      if (lock.verification?.ok === false && !lock.verification.skipped) throw new Error('編集ロックの署名を確認できないためリンクを挿入できません');
    }
    if (host && typeof ViewLock !== 'undefined' && typeof _getActiveViewLockInfo === 'function') {
      const info = _getActiveViewLockInfo();
      if (info && !await ViewLock.guardAction(info.viewKey, info.kind)) return;
    }
    if (host && (!host.isConnected || !host.isContentEditable || owner?.contentEditable === 'false' || _dialogApi !== dialog
        || (owner.dataset.path || owner.dataset.entityPath) !== path)) return;
    if (range) {
      host?.focus();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const selectedText = window.getSelection()?.toString() || item.name;
    // insertHTML はブラウザがspanの独自属性を落とし、リンクを色付きの文字へ変えてしまう。
    // フォルダからのドロップと同じ挿入を使い、参照先と取り消しを保つ。
    if (host && typeof MeldexDnD.insertNodeAtEditableRange === 'function') {
      if (typeof _pushCustomUndo === 'function') _pushCustomUndo(host);
      if (MeldexDnD.insertNodeAtEditableRange(host, { ...item, name:selectedText }, range)) { close(); return; }
    }
    const html = MeldexDnD.createAutoLinkHtml(selectedText, item.path, item.type);
    document.execCommand('insertHTML', false, html);
    close();
  }

  // 工程11: 見出しを選択した時の同一ノート内リンク挿入。
  // アンカーIDは getOrAssignStableHeadingAnchorId（gb-editor側）で確保する
  // 既存の安定IDを使う。テキストスラグには依存しないため、見出し名変更・
  // 重複見出しの増減・保存/再読込があってもリンク先を見失わない。
  function insertHeadingLink(candidate) {
    const headingEl = candidate?.el;
    if (!headingEl) return;
    const anchorId = typeof getOrAssignStableHeadingAnchorId === 'function'
      ? getOrAssignStableHeadingAnchorId(headingEl)
      : (headingEl.dataset?.noteHeadingId || headingEl.id || '');
    if (!anchorId) {
      if (typeof showStatus === 'function') showStatus('見出しへのリンクを作成できませんでした', true);
      return;
    }
    const label = candidate.text || headingEl.textContent || '';
    if (_callback) {
      _callback({ type: 'heading', anchorId, label });
      close();
      return;
    }
    if (_savedRange) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(_savedRange);
    }
    const selectedText = window.getSelection()?.toString() || label;
    const html = `<a href="#${esc(anchorId)}" class="note-anchor-link" data-note-anchor="${esc(anchorId)}" data-e2e-id="note-anchor-link" style="color:var(--accent);text-decoration:underline;cursor:pointer;">${esc(selectedText)}</a> `;
    document.execCommand('insertHTML', false, html);
    close();
  }

  function insertUrlLink(url) {
    const safeUrl = _normalizeSafeUrl(url);
    if (!safeUrl) {
      showStatus('安全なURLを入力してください', true);
      return;
    }
    if (_callback) {
      _callback({ type: 'url', url: safeUrl });
      close();
      return;
    }
    if (_savedRange) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(_savedRange);
    }
    const selectedText = window.getSelection()?.toString() || _urlLabel(safeUrl);
    document.execCommand('insertHTML', false, _createUrlLinkHtml(safeUrl, selectedText));
    close();
  }

  function _completeClose() {
    _restoreSidebar();
    _overlay = null;
    _dialogApi = null;
    delete document.body.dataset.linkModalOpen;
    _savedRange = null;
    _callback = null;
    _focusReturnTarget = null;
  }

  function close(reason = 'programmatic') {
    if (_dialogApi?.isOpen?.()) return _dialogApi.close(reason);
    _completeClose();
    return false;
  }

  return { show, close };
})();

function showLinkInsertModal(savedRange, callback) {
  MeldexLinkModal.show(savedRange, callback);
}
