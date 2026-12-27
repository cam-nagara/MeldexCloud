/**
 * Meldex Editor
 * ページ/エントリ編集、リッチテキスト、マークダウン変換、自動リンク、検索
 */

// Markdownの空本文も描画後は<div></div>等になるため、CSSの:emptyだけでは
// 新規ノートを空と判定できない。メイン・サブパネル・単独版で同じ判定を共有する。
function _noteEditorHasVisibleContent(root) {
  if (!root) return false;
  const doc = root.ownerDocument || document;
  const showText = doc.defaultView?.NodeFilter?.SHOW_TEXT || 4;
  const walker = doc.createTreeWalker(root, showText);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = String(node.nodeValue || '')
      .replace(/[\u00a0\u200b-\u200d\u2060\ufeff]/g, '')
      .trim();
    if (text) return true;
  }
  return !!root.querySelector?.([
    'img', 'video', 'audio', 'iframe', 'object', 'canvas', 'svg',
    'table', 'hr', 'input', 'textarea', 'select',
    '.embed-media', '[data-note-embed]', '[data-meldex-embed]',
  ].join(','));
}

function _syncNoteEmptyPrompt(root) {
  if (!root) return false;
  const isEmpty = !_noteEditorHasVisibleContent(root);
  root.dataset.noteEmpty = isEmpty ? 'true' : 'false';
  return isEmpty;
}

window.MeldexNoteEmptyPrompt = window.MeldexNoteEmptyPrompt || {};
window.MeldexNoteEmptyPrompt.sync = _syncNoteEmptyPrompt;

// ページタイトルのインライン編集
// ページタイトル — contenteditableのblurでリネーム
let _pageTitleOld = '';
function initPageTitle(titleElement, titleOptions = {}) {
  const el = titleElement || document.getElementById('page-title');
  let oldTitle = '';
  if (!el || el._titleInit) return;
  el._titleInit = true;
  el.addEventListener('focus', () => { oldTitle = el.textContent; if (!titleOptions.onRenamed) _pageTitleOld = oldTitle; });
  el.addEventListener('blur', async () => {
    const nv = el.textContent.trim();
    const path = titleOptions.getPath?.() || state.currentPagePath;
    if (!nv) { el.textContent = oldTitle; return; }
    if (!path || nv === oldTitle) return;
    if (typeof isItemLocked === 'function' && isItemLocked(path)) { el.textContent = oldTitle; return; }
    // 通信を待たずに、フォルダツリーとタブの名前を先に変える（失敗したら戻す）
    if (typeof applyOptimisticRenameLabel === 'function') applyOptimisticRenameLabel(path, nv, 'page');
    try {
      const res = await apiPost('/outliner/rename', { old_path: path, new_name: nv, type: 'page' });
      if (!res || !res.ok) throw new Error('rename failed');
      const newPath = res.new_path || (() => {
        const dir = path.substring(0, path.lastIndexOf('/'));
        const ext = path.substring(path.lastIndexOf('.'));
        return dir + '/' + nv + ext;
      })();
      if (titleOptions.onRenamed) await titleOptions.onRenamed({ path, newPath, label: nv, result: res });
      else if (state.currentPagePath === path) _applyPageTitleRenameSuccess(el, path, newPath, nv, res.file_id);
      else if (typeof renameAppPathReferences === 'function') renameAppPathReferences(path, newPath, { label: nv, fileId: res.file_id, type: 'page' });
      const contentHost = document.getElementById("page-content");
      if (res.title_only && res.etag) renameAppPathReferences(path,newPath,{label:nv,etag:res.etag,titleOnly:true,type:"page"});
      if (typeof handleRelocateResponse === 'function') handleRelocateResponse(res);
    } catch (e) {
      if (e && e.isTimeout) {
        await _pageTitleConfirmRenameAfterTimeout(el, path, nv, { oldName: oldTitle, onRenamed: titleOptions.onRenamed });
      } else {
        // API失敗時はタイトルを元に戻す（無言で戻すとユーザーが失敗に気づけないため理由も表示）
        if (typeof applyOptimisticRenameLabel === 'function') applyOptimisticRenameLabel(path, oldTitle, 'page');
        el.textContent = oldTitle;
        const reason = (e && (e.userMessage || e.message)) ? String(e.userMessage || e.message) : '';
        showStatus(`「${oldTitle}」のリネームに失敗` + (reason ? `（${reason}）` : ''), true);
      }
    }
  });
  // Enter で確定して入力を終える（日本語変換中の Enter は変換の確定なので除外）
  el.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
  });
  // 貼り付けは常にプレーンテキストとして挿入する（他所からの太字・斜体・フォント等の書式を持ち込ませない）
  el.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const text = cd.getData('text/plain');
    if (text) {
      e.preventDefault();
      document.execCommand('insertText', false, text);
    }
  });
  // ドラッグ&ドロップ等、paste以外の経路で書式付き要素が紛れ込んだ場合の保険。
  // ルビ表示用の [data-ruby] 要素は、本文からコピーされて紛れ込むことがあるため対象外にする。
  el.addEventListener('input', () => {
    if (!el.querySelector('*:not(br):not([data-ruby])')) return;
    const text = el.textContent;
    el.textContent = text;
    const range = document.createRange();
    const sel = window.getSelection();
    if (el.firstChild) {
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  });
}

// ノートタイトルのリネーム成功時の反映（通常成功時とタイムアウト事後確認成功時で共通）
function _applyPageTitleRenameSuccess(el, oldPath, newPath, nv, fileId, options) {
  // 自動保存タイマーをキャンセル（旧パスへの保存を防止）
  if (oldPath !== newPath) clearTimeout(window._noteAutoSaveTimer);
  state.currentPagePath = newPath;
  document.getElementById('page-content').dataset.path = newPath;
  window.MeldexFileLockBadge?.apply?.(el, newPath);
  if (!options?.skipStatus) showStatus('リネーム: ' + _pageTitleOld + ' → ' + nv);
  _pageTitleOld = nv;
  // フォルダツリーのノードを直接更新（loadOutlinerによる全再構築を避ける）
  if (typeof _renameTreeNode === 'function') _renameTreeNode(oldPath, newPath, nv, fileId);
  if (typeof renameAppPathReferences === 'function') {
    renameAppPathReferences(oldPath, newPath, { label: nv, fileId, type: 'page' });
  }
}

// リネームAPIタイムアウト時の事後確認。フォルダツリー側（gb-outliner）の共通ヘルパーを再利用する
async function _pageTitleConfirmRenameAfterTimeout(el, path, nv, titleOptions = {}) {
  const oldName = titleOptions.oldName ?? _pageTitleOld;
  const progress = window.MeldexOperationProgress?.begin?.({
    kind: 'rename-confirmation',
    label: 'リネーム結果を確認しています',
    mode: 'indeterminate',
    origin: el,
    showImmediately: true,
    showInTray: true,
    priority: 60,
  });
  if (!progress) showStatus('リネームに時間がかかっています。結果を確認中…');
  try {
  const canConfirm = typeof _outlinerFetchFolderListingForConfirm === 'function'
    && typeof _outlinerFindRenamedItem === 'function';
  if (canConfirm) {
    const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
    const contextNodeEl = typeof _findTreeNodeByPath === 'function' ? _findTreeNodeByPath(path) : null;
    const delays = typeof _outlinerPostTimeoutConfirmDelays === 'function'
      ? _outlinerPostTimeoutConfirmDelays()
      : (typeof OUTLINER_POST_TIMEOUT_CONFIRM_DELAYS_MS !== 'undefined'
        ? OUTLINER_POST_TIMEOUT_CONFIRM_DELAYS_MS : [2000, 4000, 8000, 16000]);
    for (const delay of delays) {
      await new Promise(r => setTimeout(r, delay));
      const items = await _outlinerFetchFolderListingForConfirm(parentPath, contextNodeEl);
      const found = _outlinerFindRenamedItem(items, oldName, nv, path);
      if (found) {
        if (titleOptions.onRenamed) {
          await titleOptions.onRenamed({ path, newPath: found.path, label: nv, result: found });
        } else if (state.currentPagePath === path) {
          _applyPageTitleRenameSuccess(el, path, found.path, nv, found.file_id, { skipStatus: !!progress });
        } else {
          // 確認中に別のノートへ移動していた場合はエディタ状態（現在パス・タイトル・
          // 自動保存先）を触らず、ツリーと参照の更新だけ行う
          if (typeof _renameTreeNode === 'function') _renameTreeNode(path, found.path, nv, found.file_id);
          if (typeof renameAppPathReferences === 'function') {
            renameAppPathReferences(path, found.path, { label: nv, fileId: found.file_id, type: 'page' });
          }
          if (!progress) showStatus('リネーム: ' + oldName + ' → ' + nv);
        }
        progress?.succeed?.({ summary: 'リネーム: ' + oldName + ' → ' + nv });
        return;
      }
    }
  }
  // 確認中に別のノートへ移動していた場合、el は別ノートのタイトルを表示しているため戻さない
  if (state.currentPagePath === path) el.textContent = oldName;
  const message = `「${oldName}」のリネームに失敗（結果を確認できませんでした）`;
  if (progress) progress.fail({ error: message });
  else showStatus(message, true);
  } catch (error) {
    const message = `「${oldName}」のリネーム結果を確認できませんでした: ${error?.message || error}`;
    if (progress) progress.fail({ error: message });
    else showStatus(message, true);
  }
}
function startPageTitleEdit(el) { el.focus(); }

// ノートのファイルアイコン変更UIは廃止済み。旧データ互換のため参照先だけ残す。
function openPageIconPicker() {}
function _setPageIcon() {}
function _savePageIcon() {}
function _loadPageIcon() {}


function flushPendingEditorAutosave() {
  const pending = [];
  if (window._noteAutoSaveTimer) {
    clearTimeout(window._noteAutoSaveTimer);
    window._noteAutoSaveTimer = null;
    // window._noteAutoSaveTimer 自体は単一のグローバル変数だが、実際に保留中の
    // 予約は「最後に pc.oninput がスケジュールしたpc要素」を指す。独立した描画先
    // （サブパネル等）が最後に編集していた場合、決め打ちの#page-contentではなく
    // そちらをflushしないと、保留中の編集が保存されないまま消える
    // （ボードのリンクカード計画 Phase B-2）。
    const pc = window._pendingNoteAutoSavePc || document.getElementById('page-content');
    window._pendingNoteAutoSavePc = null;
    const currentPath = pc?.dataset?.path;
    if (currentPath && pc.dataset.loadFailed !== '1') {
      // 工程1: タブ/パネル切替・終了前flushの実処理は、2秒自動保存タイマーの
      // コールバックと共通の _runNoteAutoSave() へ集約し、保存コーディネーター
      // 経由のsingle-flight/coalesceへ合流させる（新規の競合保存を起こさない）。
      pending.push(_runNoteAutoSave(pc));
    }
  }
  if (window._ftAutoSaveTimer) {
    clearTimeout(window._ftAutoSaveTimer);
    window._ftAutoSaveTimer = null;
    const ft = document.getElementById('entity-freetext');
    const ep = ft?.dataset?.entityPath;
    if (ep && ft.textContent.trim() !== '自由記述エリア（クリックして編集）') {
      // 工程2-C項目5: flush(タブ/パネル切替・終了前)も自動保存/blurと同じ
      // 保存コーディネーター経由の共有関数（gb-editor.part02.part01.js）を使う
      // （従来は生apiPutでetag/entry_revisionを一切送らない別実装だった）。
      const md = htmlToMd(ft.innerHTML || '');
      const req = _saveEntityFreeText(ft, ep, md, { reason: 'entity-freetext-flush' });
      pending.push(req);
      req.catch(() => { showStatus('自由記述の自動保存に失敗しました', true); });
    }
  }
  return pending.length ? Promise.allSettled(pending) : Promise.resolve([]);
}

// ============================================================
// ノート編集面の変更追跡（2026-12-18 入力の軽量化）
//
// 以前は、1文字ごとに本文全体を文字列へ書き出し（元に戻す用に3回）、下書き・自動保存・保存後の
// 照合のたびに本文全体を複製してMarkdownへ変換していた。文書が長いほど1文字の処理が重くなる。
//
// ここでは編集面（ノート本文の要素）ごとに1つだけ変更を見張り、本文直下の段落ごとに
// 「HTMLの文字列」と「Markdownの断片」を覚える。変わった段落だけを作り直し、残りは再利用する。
// 見張る対象は編集面の要素だけで、画面全体は見張らない（編集面が捨てられれば一緒に消える）。
//
// - html(pc): pc.innerHTML と同じ文字列を返す（段落ごとの文字列の連結）。
// - markdownBody(pc): 本文のMarkdown（設定欄を除く）を返す。全体変換と同じ結果になる。
// - applyHtml(pc, html): 指定のHTMLと違う段落だけを差し替える（元に戻す・やり直し用）。
// - 見出しの直後の行に印（data-note-after-heading）を付ける。見出し直後の空行を隠すCSSが、
//   段落の追加・削除のたびに本文全体の見た目を計算し直さずに済むようにするため。
// ============================================================
const MeldexNoteDomTracker = (() => {
  const states = new WeakMap();
  const headingWatchers = new WeakMap();
  const stats = { blockConversions: 0, wholeConversions: 0, htmlJoins: 0, partialApplies: 0, mismatches: 0 };
  const AFTER_HEADING = 'data-note-after-heading';
  const HEADINGS = 'h1,h2,h3,h4,h5,h6';
  const MARKDOWN_NEUTRAL_ATTRIBUTES = new Set([AFTER_HEADING, 'data-theme-palette-target', 'data-theme-palette-index']);
  const isHeading = node => node?.nodeType === 1 && /^H[1-6]$/.test(node.tagName);
  // 見出しごとの表示用の囲み。保存内容では中身だけが意味を持つので、中の段落を1つずつ扱う。
  const isContainer = node => node?.nodeType === 1 && node.tagName === 'SECTION' && node.classList.contains('heading-section');
  const escapeText = text => text.replace(/[&<>\u00A0]/g, ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&nbsp;'));

  function refreshAfterHeading(node) {
    if (!node || node.nodeType !== 1 || node.tagName !== 'DIV') return;
    const want = isHeading(node.previousElementSibling);
    if (want !== node.hasAttribute(AFTER_HEADING)) {
      if (want) node.setAttribute(AFTER_HEADING, '1'); else node.removeAttribute(AFTER_HEADING);
    }
  }
  function nextElement(node) {
    while (node && node.nodeType !== 1) node = node.nextSibling;
    return node;
  }
  function markAfterHeadingsWithin(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('[' + AFTER_HEADING + ']').forEach(refreshAfterHeading);
    root.querySelectorAll(HEADINGS).forEach(heading => refreshAfterHeading(heading.nextElementSibling));
  }
  function maintainAfterHeading(records) {
    for (const record of records) {
      if (record.type !== 'childList') continue;
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        refreshAfterHeading(node);
        if (isHeading(node)) refreshAfterHeading(node.nextElementSibling);
        else if (node.firstElementChild) markAfterHeadingsWithin(node);
      }
      refreshAfterHeading(nextElement(record.nextSibling));
    }
  }
  // 自由記述欄など、段落ごとの再利用は要らないが同じCSSを使う面用。子の追加・削除だけを見る。
  function watchHeadingBlanks(root) {
    if (!root || root.nodeType !== 1 || typeof MutationObserver !== 'function') return;
    if (states.has(root) || headingWatchers.has(root)) return;
    const observer = new MutationObserver(maintainAfterHeading);
    observer.observe(root, { subtree: true, childList: true });
    headingWatchers.set(root, observer);
    markAfterHeadingsWithin(root);
  }

  function attach(pc) {
    if (!pc || pc.nodeType !== 1 || typeof MutationObserver !== 'function' || typeof pc.querySelectorAll !== 'function') return null;
    let s = states.get(pc);
    if (s) return s;
    const plain = headingWatchers.get(pc);
    if (plain) { plain.disconnect(); headingWatchers.delete(pc); }
    s = { pc, version: 1, cache: new WeakMap(), observer: null,
      snap: null, snapVersion: 0, md: '', mdVersion: 0 };
    s.observer = new MutationObserver(records => consume(s, records));
    s.observer.observe(pc, { subtree: true, childList: true, characterData: true, attributes: true });
    states.set(pc, s);
    markAfterHeadingsWithin(pc);
    flush(s);
    return s;
  }
  function consume(s, records) {
    let changed = false;
    const cache = s.cache, pc = s.pc;
    for (const record of records) {
      const target = record.target;
      // 編集面そのものの属性（保存済みの版、パス、縦書き等）は本文の文字列に含まれない。
      if (record.type === 'attributes' && target === pc) continue;
      changed = true;
      if (record.type === 'childList') {
        for (const node of record.addedNodes) cache.delete(node);
        for (const node of record.removedNodes) cache.delete(node);
      }
      // 見た目だけの印（配色の番号、見出し直後の印）は保存内容に出ない。HTMLの控えだけ捨て、
      // Markdownの断片は残す（開いた直後に配色の印が全見出しへ付いても、全見出しを変換し直さない）。
      if (record.type === 'attributes' && MARKDOWN_NEUTRAL_ATTRIBUTES.has(record.attributeName)) {
        for (let node = target; node && node !== pc; node = node.parentNode) {
          const entry = cache.get(node);
          if (entry) { entry.html = null; entry.open = null; }
        }
        continue;
      }
      for (let node = target; node && node !== pc; node = node.parentNode) cache.delete(node);
    }
    if (changed) s.version += 1;
    maintainAfterHeading(records);
  }
  function flush(s) {
    // 印の付け外しも変更として届くので、落ち着くまで読む（2周目は何も起きない）。
    for (let guard = 0; guard < 4; guard += 1) {
      const records = s.observer.takeRecords();
      if (!records.length) break;
      consume(s, records);
    }
  }
  function entryOf(s, node) {
    let entry = s.cache.get(node);
    if (!entry) { entry = {}; s.cache.set(node, entry); }
    return entry;
  }
  function openTag(s, section) {
    const entry = entryOf(s, section);
    if (entry.open == null) {
      const shell = section.cloneNode(false).outerHTML;
      entry.open = shell.endsWith('</section>') ? shell.slice(0, -'</section>'.length) : null;
    }
    return entry.open;
  }
  // 直下の1ノード分のHTML。innerHTML の該当部分と同じ文字列。扱えないノードは null。
  function nodeHtml(s, node) {
    if (node.nodeType === 1) {
      const entry = entryOf(s, node);
      if (entry.html != null) return entry.html;
      if (isContainer(node)) {
        const open = openTag(s, node);
        const inner = open == null ? null : childrenHtml(s, node);
        if (inner == null) return (entry.html = node.outerHTML);
        return (entry.html = open + inner + '</section>');
      }
      return (entry.html = node.outerHTML);
    }
    if (node.nodeType === 3) return escapeText(node.data);
    if (node.nodeType === 8) return '<!--' + node.data + '-->';
    return null;
  }
  function childrenHtml(s, parent) {
    const parts = [];
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      const part = nodeHtml(s, node);
      if (part == null) return null;
      parts.push(part);
    }
    return parts.join('');
  }
  function verifying() { return typeof window !== 'undefined' && window.__meldexNoteTrackerVerify === true; }
  // 現在の内容の控え。直下のノードごとの文字列を並べただけで、全体の連結は html() を読んだ時に初めて行う
  // （1文字ごとに全体の文字列を作らない）。同じ内容の間は同じ控えを返す。
  function snapshot(pc) {
    const s = states.get(pc);
    if (!s) return null;
    flush(s);
    if (s.snapVersion === s.version && s.snap) return s.snap;
    const parts = [];
    let elementsOnly = true, usable = true;
    for (let node = pc.firstChild; node; node = node.nextSibling) {
      const part = nodeHtml(s, node);
      if (part == null) { usable = false; break; }
      if (node.nodeType !== 1) elementsOnly = false;
      parts.push(part);
    }
    let joined = usable ? null : pc.innerHTML;
    const snap = {
      parts: usable ? parts : null,
      elementsOnly: usable && elementsOnly,
      html() {
        if (joined == null) { joined = parts.join(''); stats.htmlJoins += 1; }
        return joined;
      },
    };
    if (verifying() && snap.html() !== pc.innerHTML) { stats.mismatches += 1; joined = pc.innerHTML; snap.parts = null; snap.elementsOnly = false; }
    s.snap = snap;
    s.snapVersion = s.version;
    return snap;
  }
  // 2つの控えが同じ内容か。true/false が確かな時だけ返し、文字列を比べないと分からない時は null。
  function sameSnapshot(a, b) {
    if (!a || !b) return null;
    if (a === b) return true;
    if (!a.parts || !b.parts) return null;
    let equal = a.parts.length === b.parts.length;
    for (let index = 0; equal && index < a.parts.length; index += 1) equal = a.parts[index] === b.parts[index];
    if (equal) return true;
    // 直下が要素だけなら、並びが違えば連結した文字列も必ず違う。
    return a.elementsOnly && b.elementsOnly ? false : null;
  }
  function html(pc) {
    const snap = snapshot(pc);
    return snap ? snap.html() : pc.innerHTML;
  }

  // 段落1つ分のMarkdown断片（全体変換の後処理をかける前の形）。
  function blockMarkdown(s, node, flags) {
    if (node.nodeType === 3) {
      // 改行コードとNULはHTMLの読み直しで形が変わる。まれなので全体変換へ任せる。
      return /[\r\u0000]/.test(node.data) ? null : node.data;
    }
    if (node.nodeType === 8) return '';
    if (node.nodeType !== 1) return null;
    if (isContainer(node)) {
      let out = '';
      for (let child = node.firstChild; child; child = child.nextSibling) {
        const part = blockMarkdown(s, child, flags);
        if (part == null) return null;
        out += part;
      }
      return out;
    }
    const entry = entryOf(s, node);
    if (entry.md != null) return entry.md;
    let source = entry.html != null ? entry.html : (entry.html = node.outerHTML);
    let cacheable = true;
    if (source.includes('meldex-note-embed')) {
      // 埋め込みブロックの保存内容は画面の外に持つ状態から作るので、毎回作り直す。
      const wrapper = document.createElement('div');
      wrapper.appendChild(node.cloneNode(true));
      const clone = window.MeldexNoteEmbedBlock?.cloneForMarkdown?.(wrapper) || wrapper;
      unwrapSearchHighlights(clone);
      source = clone.innerHTML;
      cacheable = false;
      flags.volatile = true;
    } else if (source.includes('file-search-highlight')) {
      const wrapper = document.createElement('div');
      wrapper.appendChild(node.cloneNode(true));
      unwrapSearchHighlights(wrapper);
      source = wrapper.innerHTML;
    }
    stats.blockConversions += 1;
    const md = htmlToMd(source, 'raw');
    if (cacheable) entry.md = md;
    return md;
  }
  function unwrapSearchHighlights(root) {
    root.querySelectorAll('mark.file-search-highlight').forEach(mark => mark.replaceWith(...mark.childNodes));
  }
  function wholeMarkdownBody(pc) {
    stats.wholeConversions += 1;
    const clone = window.MeldexNoteEmbedBlock?.cloneForMarkdown?.(pc) || pc.cloneNode(true);
    unwrapSearchHighlights(clone);
    clone.normalize();
    return htmlToMd(clone.innerHTML || '');
  }
  // 本文のMarkdown（設定欄を除く）。同じ内容なら変換し直さず、変わった段落だけ変換する。
  function markdownBody(pc) {
    const s = attach(pc);
    if (!s || typeof htmlToMd !== 'function') return null;
    flush(s);
    if (s.mdVersion === s.version) return s.md;
    let md = null;
    const first = pc.firstChild;
    // 先頭が行番号の印だけの時は、全体変換が本文全体へ印を付ける。まれなので全体変換へ任せる。
    if (!(first && first.nodeType === 1 && first.classList.contains('_nl-id'))) {
      const flags = { volatile: false };
      const parts = [];
      let present = false;
      let node = first;
      for (; node; node = node.nextSibling) {
        const part = blockMarkdown(s, node, flags);
        if (part == null) break;
        if (node.nodeType !== 3 || node.data) present = true;
        parts.push(part);
      }
      if (!node) {
        md = present ? htmlToMd(parts.join(''), 'finish') : '';
        if (verifying()) {
          const whole = wholeMarkdownBody(pc);
          if (whole !== md) { stats.mismatches += 1; md = whole; }
        }
        if (flags.volatile) return md;
      }
    }
    if (md == null) md = wholeMarkdownBody(pc);
    s.md = md;
    s.mdVersion = s.version;
    return md;
  }

  // 指定のHTMLと違う部分の段落だけを差し替える。差し替え後に全体が一致した時だけ true。
  function applyHtml(pc, target) {
    const s = states.get(pc);
    if (!s || typeof target !== 'string' || target.includes('meldex-note-embed')) return false;
    flush(s);
    if (pc.querySelector('.meldex-note-embed')) return false;
    if (!applyInto(s, pc, target)) return false;
    flush(s);
    const now = childrenHtml(s, pc);
    if (now !== target) return false;
    stats.partialApplies += 1;
    return true;
  }
  function applyInto(s, parent, target) {
    const nodes = [], parts = [];
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      const part = nodeHtml(s, node);
      if (part == null) return false;
      nodes.push(node); parts.push(part);
    }
    let start = 0, from = 0;
    while (start < nodes.length && target.startsWith(parts[start], from)) { from += parts[start].length; start += 1; }
    let end = nodes.length, to = target.length;
    while (end > start && to - parts[end - 1].length >= from && target.startsWith(parts[end - 1], to - parts[end - 1].length)) {
      to -= parts[end - 1].length; end -= 1;
    }
    // 文字だけのノードは隣とつながって読み直されるので、境目に残さない。
    while (start > 0 && nodes[start - 1].nodeType !== 1) { start -= 1; from -= parts[start].length; }
    while (end < nodes.length && nodes[end].nodeType !== 1) { to += parts[end].length; end += 1; }
    const middle = target.slice(from, to);
    if (start === end && !middle) return true;
    if (end - start === 1 && isContainer(nodes[start])) {
      const open = openTag(s, nodes[start]);
      if (open != null && middle.length >= open.length + 10 && middle.startsWith(open) && middle.endsWith('</section>')) {
        return applyInto(s, nodes[start], middle.slice(open.length, middle.length - '</section>'.length));
      }
    }
    const holder = document.createElement('div');
    holder.innerHTML = middle;
    const fragment = document.createDocumentFragment();
    while (holder.firstChild) fragment.appendChild(holder.firstChild);
    const reference = end < nodes.length ? nodes[end] : null;
    for (let index = start; index < end; index += 1) parent.removeChild(nodes[index]);
    parent.insertBefore(fragment, reference);
    return true;
  }
  function version(pc) {
    const s = states.get(pc);
    if (!s) return null;
    flush(s);
    return s.version;
  }
  return { attach, html, snapshot, sameSnapshot, markdownBody, applyHtml, version, watchHeadingBlanks, stats,
    isTracked: pc => states.has(pc), AFTER_HEADING };
})();
window.MeldexNoteDomTracker = MeldexNoteDomTracker;

function _noteFrontmatterPrefix(raw) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(raw || ''));
  // 区切り線に挟まれた本文を設定欄として隠さない。設定欄はキーを持つ形に限る。
  return match && /^[^\s#][^\n]*:(?:[ \t][^\n]*|[ \t]*)$/m.test(match[1]) ? match[0] : '';
}

function _noteMarkdownFromEditor(pc) {
  if (!pc) return '';
  // 変わった段落だけを変換する。同じ内容なら変換せずに前回の結果を返す（下書き・自動保存・保存後の照合で共有）。
  let md = MeldexNoteDomTracker.markdownBody(pc);
  if (md == null) {
    const clone = window.MeldexNoteEmbedBlock?.cloneForMarkdown?.(pc) || pc.cloneNode(true);
    clone.querySelectorAll('mark.file-search-highlight').forEach(m => m.replaceWith(...m.childNodes));
    clone.normalize();
    md = htmlToMd(clone.innerHTML || '');
  }
  const fm = pc.dataset.frontmatter || '';
  if (fm) md = fm + md;
  return window.MeldexNoteSaveAdapter?.preserveLoadedMarkdown?.(pc, md) ?? md;
}

// ============================================================
// 工程3: 入力イベントの軽量化（計画書§5工程3。
// app/docs/note-editor-regression-performance-conflict-plan-2026-08-01.md）
//
// pc.oninput の同期区間は、dirty revisionの更新・軽量な行情報更新・
// ドラフト予約（debounce+最大待ち時間で1件へ集約）だけに限定する。
// 全本文Markdown変換（htmlToMd）とライブDOM正規化（normalize()）は、
// 同期区間では一切呼ばない。実際に変換が必要になった時は編集DOMのclone上で
// 行い（ハイライト除去・normalize()もclone側だけに適用）、ライブDOMの
// 選択・キャレットには一切触れない。
//
// 対象外（保存経路レーン・行種系レーンの担当）: 2秒自動保存
// （_runNoteAutoSave）・blur保存（pc.onblur）・flushPendingEditorAutosave()・
// 行頭記法フック。ここで行う軽量化はIndexedDBドラフト退避と目次表示だけに
// 閉じており、ネットワーク保存の挙動・タイミングは変更しない。
// ============================================================

const NOTE_DRAFT_DEBOUNCE_MS = 300;
const NOTE_DRAFT_MAX_WAIT_MS = 1000;

// pcは実質シングルトン要素だが、要素そのものをキーにしたWeakMapで状態を
// 持つ（将来の複数編集ホスト対応や、パス切替時の取り違え防止のため）。
const _noteDraftReservations = new WeakMap();

// 項目1: dirty revisionの更新。プロパティのインクリメントのみのO(1)処理で、
// 本文の内容には一切触れない。同時に直列化キャッシュを無効化する。
function _bumpNoteEditorRevision(pc) {
  pc._noteEditRevision = (pc._noteEditRevision || 0) + 1;
  pc._noteEditSerializeCache = null;
  return pc._noteEditRevision;
}

// 項目1: 軽量な行情報更新。現在のキャレットが属する、pc直下のブロック要素
// （見出し・段落・リスト項目等）の参照だけをO(深さ)で記録する。全行走査・
// 全文パースは行わない。
function _updateNoteEditorLineHint(pc) {
  const sel = window.getSelection && window.getSelection();
  let node = (sel && sel.rangeCount) ? sel.getRangeAt(0).startContainer : null;
  if (node && node.nodeType === 3) node = node.parentElement;
  while (node && node.parentElement && node.parentElement !== pc) node = node.parentElement;
  pc._noteLastEditedBlock = (node && node !== pc) ? node : null;
}

// 項目3: Markdown変換が必要な時に使う非破壊serializer。pc.cloneNode(true)で
// 切り離したコピー上でハイライト除去・normalize()・htmlToMd()を行うため、
// ライブ編集DOM（したがって選択・キャレット）には一切触れない。
// _noteMarkdownFromEditor（ライブDOMを直接正規化する既存関数。
// gb-note-save-adapter.js の serialize() 等、正確な現在値が必要な呼び出し元
// 向けに現状のまま残す）とは別の関数として提供する。
//
// 項目5: 直前の _bumpNoteEditorRevision 以降に編集が無い（同一revision）
// 場合は、キャッシュ済みのserialize結果を再利用し、cloneNode/normalize/
// htmlToMdを再実行しない。
function _noteMarkdownFromEditorNonDestructive(pc) {
  if (!pc) return '';
  const revision = pc._noteEditRevision || 0;
  const cache = pc._noteEditSerializeCache;
  if (cache && cache.revision === revision) return window.MeldexNoteSaveAdapter?.preserveLoadedMarkdown?.(pc, cache.md) ?? cache.md;
  // 編集面の変更追跡が使える時は、変わった段落だけの変換で済ませる（全体の複製・変換をしない）。
  const tracked = typeof MeldexNoteDomTracker !== 'undefined' ? MeldexNoteDomTracker.markdownBody(pc) : null;
  if (tracked != null) {
    const trackedMd = (pc.dataset.frontmatter || '') + tracked;
    return window.MeldexNoteSaveAdapter?.preserveLoadedMarkdown?.(pc, trackedMd) ?? trackedMd;
  }
  const clone = window.MeldexNoteEmbedBlock?.cloneForMarkdown?.(pc) || pc.cloneNode(true);
  clone.querySelectorAll('mark.file-search-highlight').forEach(m => m.replaceWith(...m.childNodes));
  clone.normalize();
  let md = htmlToMd(clone.innerHTML || '');
  const fm = pc.dataset.frontmatter || '';
  if (fm) md = fm + md;
  pc._noteEditSerializeCache = { revision, md };
  return window.MeldexNoteSaveAdapter?.preserveLoadedMarkdown?.(pc, md) ?? md;
}

// 項目6: 見出し構造の軽量シグネチャ（個数＋各見出しのタグ・文字数）。完全な
// 文字列比較ではなく変更検知の目安として使う。呼び出しは
// _maybeRefreshNoteTocAfterEdit（debounce/最大待ち時間の満了時のみ）に限定し、
// 通常文字入力のたびに呼ぶことはない。
function _noteHeadingSignature(pc) {
  const heads = pc.querySelectorAll('h1,h2,h3,h4,h5,h6');
  let sig = String(heads.length);
  for (let i = 0; i < heads.length; i++) {
    sig += '|' + heads[i].tagName + ':' + (heads[i].textContent || '').length;
  }
  return sig;
}

// 項目6: 見出し構造（個数・見出しテキスト長）が変わった時だけ
// updateNoteToc() を呼ぶ。目次が非表示、または見出し構造に変化が無ければ
// 全再構築しない。
function _maybeRefreshNoteTocAfterEdit(pc) {
  const tocEl = pc.closest('[data-editor-host],#page-view')?.querySelector('[data-editor-local-id="note-toc"],#note-toc');
  if (!tocEl || tocEl.style.display === 'none') return;
  const signature = _noteHeadingSignature(pc);
  if (pc._noteTocSignature === signature) return;
  pc._noteTocSignature = signature;
  if (typeof updateNoteToc === 'function') updateNoteToc(pc);
}

// 項目4: ドラフト退避のdebounce+最大待ち時間。連続入力は1件へ集約し、最終
// 入力から最大 NOTE_DRAFT_MAX_WAIT_MS 経過したら強制的にflushする（合格
// 基準「ドラフトは最終入力から最大1秒以内に必ず退避される」）。
function _scheduleNoteDraftReservation(pc) {
  if (!pc || !pc.dataset.path || pc.dataset.loadFailed === '1') return;
  let rec = _noteDraftReservations.get(pc);
  if (!rec) {
    rec = { timer: null, firstAt: 0 };
    _noteDraftReservations.set(pc, rec);
  }
  const now = Date.now();
  if (!rec.firstAt) rec.firstAt = now;
  clearTimeout(rec.timer);
  const elapsed = now - rec.firstAt;
  const wait = Math.max(0, Math.min(NOTE_DRAFT_DEBOUNCE_MS, NOTE_DRAFT_MAX_WAIT_MS - elapsed));
  rec.timer = setTimeout(() => _flushNoteDraftReservation(pc), wait);
}

// 項目4・7: 予約済みのドラフト退避を実行する。保留中の予約が無い場合
// （そのノートで何も編集していない場合）は何もしない —— blur・非表示化・
// 終了前・ノート切替のたびに無条件でqueueDraftを呼ぶと、未編集のノートにも
// 「未保存の編集あり」のドラフトが残ってしまうため。
// IME変換中（pc._noteComposing）は、options.ignoreComposingが無い限り何も
// せず、compositionend側からの再スケジュールに委ねる（変換確定前の中間文字列
// をドラフトへ書かない。項目7）。blur・非表示化・終了前は
// { ignoreComposing: true } を渡し、保留中の編集を取りこぼさない。
function _flushNoteDraftReservation(pc, options) {
  const ignoreComposing = !!(options && options.ignoreComposing);
  const rec = _noteDraftReservations.get(pc);
  const hadPending = !!(rec && rec.timer);
  // 修正9（IME変換セッション中のドラフト退避起点の保持）: composing中に
  // タイマーが満了しただけで実際には退避をスキップする場合（下のcomposing
  // ガードで判定）、rec.firstAtはリセットしない。従来は無条件で
  // rec.firstAt = 0 していたため、変換候補選択中の一時停止で debounce
  // タイマー(300ms)が composing中に満了するたびに起点が0へ戻り、次の
  // 入力イベントで「今」を新しい起点として再スタートしていた。IME変換に
  // 時間がかかるほど「最大1秒で必ず退避される」保証が実質失われ、
  // compositionend まで退避が繰延べされ続けていた。
  const composingBlocked = !!(pc && pc._noteComposing && !ignoreComposing);
  if (rec) {
    clearTimeout(rec.timer);
    rec.timer = null;
    if (!composingBlocked) rec.firstAt = 0;
  }
  if (!hadPending) return;
  if (!pc || pc.dataset.loadFailed === '1') return;
  const draftPath = pc.dataset.path;
  if (!draftPath) return;
  if (composingBlocked) return;
  const md = _noteMarkdownFromEditorNonDestructive(pc);
  // 手動保存が入力の退避タイマーより先に完了した場合、保存済みの本文を
  // 遅れて未保存ドラフトへ戻さない。保存後に追加入力があれば退避する。
  if (md !== (pc.dataset.lastSavedMd || '')) {
    // この関数までに入力の待ち合わせは済んでいる。ここでさらにタイマーを
    // 予約すると、再読込・終了でそのタイマーだけが捨てられ入力を失う。
    const recovery = window.MeldexDraftRecovery;
    if (typeof _rememberNoteDraftContent === 'function') _rememberNoteDraftContent(pc, draftPath, md);
    if (typeof recovery?.reserveDraft === 'function') {
      recovery.reserveDraft(draftPath, md, pc.dataset.lastSavedMd || '');
    } else {
      recovery?.queueDraft?.(draftPath, md, pc.dataset.lastSavedMd || '');
    }
  } else if (typeof _dropNoteDraftIfBaselineRestored === 'function') {
    _dropNoteDraftIfBaselineRestored(pc, draftPath);
  }
  _maybeRefreshNoteTocAfterEdit(pc);
}

function _noteSavePayload(pc, md, extra) {
  const payload = {
    content: md,
    if_match_etag: pc?.dataset?.lastSavedEtag || '',
    transport_revision: pc?.dataset?.lastSavedTransportRevision || '',
    skip_if_missing: true,
    ...(extra || {}),
  };
  if (payload.force_overwrite) delete payload.skip_if_missing;
  return payload;
}

// 工程1: 2秒自動保存タイマーのコールバックと flushPendingEditorAutosave() の
// 双方から共有される、メインパネルノートの自動保存の実処理。
// 保存コーディネーター（gb-document-save-coordinator.js）とノート用アダプター
// （gb-note-save-adapter.js）経由で送信することで、blurと同一documentKeyの
// single-flight/coalesceへ合流させ、同じ内容の2本目のPUTを発生させない
// （計画書§5工程1-2・5・6）。
// 保存完了より新しい入力は、同期済みの下書きとして削除しない。
// 編集面ごとに、まだ保存を確認していない退避済み本文を覚える（同じ面の保存成功で消す）。
const _noteDraftContents = new WeakMap();
function _rememberNoteDraftContent(pc, path, md) {
  if (!pc || !path || typeof md !== 'string') return;
  let entry = _noteDraftContents.get(pc);
  if (!entry || entry.path !== path) {
    entry = { path, contents: new Set() };
    _noteDraftContents.set(pc, entry);
  }
  entry.contents.add(md);
  // 長時間の編集でも保持量を抑える。古い本文から捨てる（下書き自体は消さない）。
  while (entry.contents.size > 20) entry.contents.delete(entry.contents.values().next().value);
}
function _takeNoteDraftContents(pc, path) {
  const entry = pc && _noteDraftContents.get(pc);
  if (!entry || entry.path !== path) return [];
  const contents = [...entry.contents];
  entry.contents.clear();
  return contents;
}

async function _syncNoteDraftAfterSave(pc, path, savedMd, sentMd = savedMd) {
  // 新規文書へサーバーが付けた識別情報だけは、送信本文も保存済みである。
  // 別の本文や利用者の属性へ置き換わった応答では、元の下書きを削除しない。
  if (sentMd !== savedMd) {
    const prefix = !/^---\r?\n/.test(sentMd) && savedMd.endsWith(sentMd)
      ? savedMd.slice(0, savedMd.length - sentMd.length) : '';
    if (!/^---\r?\nmeldex:\r?\n(?:[ \t]+(?:metadata_version|document_id):[^\r\n]*\r?\n)+---\r?\n?$/.test(prefix)) sentMd = savedMd;
  }
  const live = () => {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    const hosts = [pc, ...(coordinator?.getParticipants?.(coordinator.documentKeyForPath(path)) || [])];
    let found = false;
    for (const host of hosts) {
      if (host?.dataset?.path !== path || host.isConnected === false) continue;
      found = true;
      const md = _noteMarkdownFromEditorNonDestructive(host);
      if (md !== savedMd) return md;
    }
    // 切替後は最新本文を確認できない。保存した本文と一致する下書きだけを
    // 同期済みにできるよう、呼び出し側へ未表示を返す。
    return found ? savedMd : null;
  };
  const current = live();
  if (current === savedMd || current === sentMd || current === null) {
    await window.MeldexDraftRecovery?.markSynced?.(path, sentMd);
    if (sentMd !== savedMd) await window.MeldexDraftRecovery?.markSynced?.(path, savedMd);
  }
  // この編集面の内容が保存済みと一致したら、同じ面が保存失敗時や保存待ちの間に
  // 退避した古い本文の下書きも不要になる。本文照合つきで消すため、別の面の
  // 新しい入力の下書きは残る（切替後で内容を確認できない時は消さない）。
  if (current === savedMd || current === sentMd) {
    const remembered = typeof _takeNoteDraftContents === 'function' ? _takeNoteDraftContents(pc, path) : [];
    for (const content of remembered) {
      if (content !== sentMd && content !== savedMd) await window.MeldexDraftRecovery?.markSynced?.(path, content);
    }
  }
  // IndexedDBの削除待ちの間にも入力できるので、完了後にもう一度照合する。
  const latest = live();
  if (latest !== null && latest !== savedMd && latest !== sentMd) {
    window.MeldexDraftRecovery?.queueDraft?.(path, latest, savedMd);
    await window.MeldexDraftRecovery?.saveDraft?.(path, latest, savedMd);
  }
}

// 本文が保存済みの内容へ戻った時（空行を入れて消した、リンクを外して戻した等）は、途中で退避した
// 下書きを消す。以前は「変更なし」で保存も下書きの削除もしなかったため、下書きが残り続け、起動の
// たびに「未保存の変更」が出ていた（2026-11-21 報告）。同じノートを別の面で編集中ならその下書きは残す。
function _dropNoteDraftIfBaselineRestored(pc, path) {
  const recovery = window.MeldexDraftRecovery;
  if (!path || typeof recovery?.markSynced !== 'function') return;
  const coordinator = window.MeldexDocumentSaveCoordinator;
  const hosts = coordinator?.getParticipants?.(coordinator.documentKeyForPath?.(path)) || [];
  for (const host of hosts) {
    if (!host || host === pc || host.dataset?.path !== path || host.isConnected === false) continue;
    if (host.dataset?.loadFailed === '1') return;
    const md = _noteMarkdownFromEditorNonDestructive(host);
    const unchanged = typeof window.MeldexNoteSaveAdapter?.isUnchanged === 'function'
      ? window.MeldexNoteSaveAdapter.isUnchanged(host, md)
      : md === (host.dataset.lastSavedMd || '');
    if (!unchanged) return;
  }
  Promise.resolve(recovery.markSynced(path)).catch(() => {});
}

// 戻り値は { outcome } で結果を返す（Ctrl+S 等、結果に応じて表示を変える
// 呼び出し元向け）。失敗時の利用者向け表示はこの関数内で済ませる。
//   saved: 保存した / unchanged: 保存が必要な変更なし / skipped: 対象外
//   load-failed: 読込失敗中のため保存しない / conflict: 競合保留中
//   missing: 保存先が見つからない / failed: 保存失敗
// gb-db-core.js 等は戻り値の ok:false を「保存失敗で中止」と解釈するため、
// ここでは ok キーを使わない（既存の画面遷移の挙動を変えない）。
async function _runNoteAutoSave(pc, expectedPath) {
  let skipHistory = arguments[2]?.skipHistory === true;
  const currentPath = pc?.dataset?.path;
  if (!currentPath) return { outcome: 'skipped' };
  if (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(currentPath)) return { outcome: 'skipped' };
  if (pc.dataset.loadFailed === '1') return { outcome: 'load-failed' };
  // 修正3（誤PUTの防止・二重防御）: 呼び出し元がタイマー設定時点のパスを
  // expectedPathとして渡している場合（2秒自動保存タイマーからの呼び出し）、
  // 発火時点の pc.dataset.path と一致しなければ何もしない。openPage()側の
  // clearTimeout漏れ・タイミングずれが万一あっても、ここが最終防波堤になる
  // （flushPendingEditorAutosave()からの直接呼び出しはexpectedPathを渡さず、
  // 従来どおり「今のcurrentPath」で保存する）。
  if (expectedPath !== undefined && expectedPath !== currentPath) return;
  let md = _noteMarkdownFromEditor(pc);
  if (!skipHistory && typeof _noteFileStyleSaveOwnsMarkdown === 'function' && _noteFileStyleSaveOwnsMarkdown(pc, md)) skipHistory = true;
  const prevSaved = pc.dataset.lastSavedMd || '';
  const prevBody = prevSaved.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const fm = pc.dataset.frontmatter || '';
  const prevFm = (prevSaved.match(/^(---\n[\s\S]*?\n---\n?)/) || [null, ''])[1] || '';
  // 工程1項目2: 内容が保存済みbaselineと完全一致するなら何もしない（PUTを発生させない）
  if (window.MeldexNoteSaveAdapter?.isUnchanged?.(pc, md) || (!md.trim() && !prevBody.trim() && fm === prevFm)) {
    _dropNoteDraftIfBaselineRestored(pc, currentPath);
    return { outcome: 'unchanged' };
  }
  const _prevSavedForDiff = prevSaved;
  const pendingHistory = skipHistory ? null : window.MeldexNoteHistory?.reserveSavedEdit?.(currentPath);
  if (typeof _rememberNoteDraftContent === 'function') _rememberNoteDraftContent(pc, currentPath, md);
  window.MeldexDraftRecovery?.queueDraft?.(currentPath, md, prevSaved);
  try {
    // フォールバック: window.MeldexNoteSaveAdapter が読み込まれていない環境
    // （単独ノート版 note-standalone.html は保存基盤3ファイル
    // gb-document-save-coordinator.js/gb-note-save-adapter.js/
    // gb-conflict-pending-banner.js を読み込まない）では、存在チェック無しの
    // 呼び出しがTypeErrorとなり自動保存が完全に壊れていた（try/catchで握り
    // つぶされ「ネットワークを確認してください」と誤表示。実際にはPUT未送信）。
    // アダプター未読込時は工程1以前と同じ直接PUT経路へフォールバックする。
    const res = window.MeldexNoteSaveAdapter
      ? await window.MeldexNoteSaveAdapter.performSave(pc, currentPath, md, { reason: 'auto' })
      : await apiPut('/file?path=' + encodeURIComponent(currentPath), _noteSavePayload(pc, md));
    // 工程2-A項目4・5: conflict-pending中はコーディネーターがネットワーク送信を
    // スキップして返す。何もサーバーへ送っていないため、baseline更新・
    // ドラフト同期完了扱いのどちらも行わない（ローカル編集とIndexedDBドラフトの
    // 継続はoninput側で既に行われている）。
    if (_noteSaveConflictPending(res)) return { outcome: 'conflict' };
    if (_handleNoteSkippedMissingSave(res, currentPath, md, pc)) return { outcome: 'missing' };
    _orphanRemovedNoteLines(_prevSavedForDiff, md, currentPath);
    // ページ切替でpc(singleton)が別ノートを指していたら書き込まない（etag汚染防止）
    if (pc.dataset.path === currentPath) {
      pc.dataset.lastSavedMd = (res && res.savedMd != null) ? res.savedMd : md;
      pc.dataset.lastSavedEtag = (res && res.etag) || '';
    }
    await _syncNoteDraftAfterSave(pc, currentPath, res?.savedMd ?? md, md);
    if (!res?.joined && !skipHistory) {
      const detail = typeof summarizeHistoryTextChange === 'function'
        ? summarizeHistoryTextChange(_prevSavedForDiff, md)
        : '内容を更新';
      const record = () => window.MeldexNoteHistory?.recordSavedEdit?.(currentPath, _prevSavedForDiff, md, detail);
      if (pendingHistory) pendingHistory.capture(record); else record();
    }
    return { outcome: 'saved' };
  } catch (error) {
    if (!_handleNoteSaveFailure(error, currentPath, md, pc)) {
      showStatus('自動保存に失敗しました。ネットワークを確認してください', true);
    }
    return { outcome: 'failed' };
  } finally {
    pendingHistory?.cancel();
  }
}

function _noteSaveSkippedMissing(res) {
  return !!(res?.missing);
}

// 工程2-A項目4: 保存コーディネーターがconflict-pending/resolving中を理由に
// ネットワーク送信をスキップした結果かどうかを判定する（res.skippedは
// 「ファイル未検出でスキップ」と共通のフラグだが、conflictPendingは
// このケース専用に付与される）。
function _noteSaveConflictPending(res) {
  return !!(res && res.conflictPending);
}

function _handleNoteSkippedMissingSave(res, path, md, pc) {
  if (!_noteSaveSkippedMissing(res)) return false;
  window.MeldexDraftRecovery?.saveDraft?.(path, md, pc?.dataset?.lastSavedMd || '');
  showStatus('ノート保存を中止しました: ファイルが見つかりません。下書きを保持しました', true);
  return true;
}

function _handleFreeTextSkippedMissingSave(res) {
  if (!_noteSaveSkippedMissing(res)) return false;
  showStatus('自由記述の保存先が見つかりません。内容は画面に保持しています', true);
  return true;
}

function _noteDir(path) {
  const value = String(path || '');
  const idx = value.lastIndexOf('/');
  return idx >= 0 ? value.slice(0, idx + 1) : '';
}

function _renderNoteConflictDiff(host, mine, other) {
  if (!host) return;
  host.textContent = '';
  const a = String(mine || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const b = String(other || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const rows = (typeof _computeDiff === 'function')
    ? _computeDiff(a, b).map(d => ({ left: d.textA || '', right: d.textB || '', same: d.type === 'equal' }))
    : Array.from({ length: Math.max(a.length, b.length) }, (_, i) => ({ left: a[i] || '', right: b[i] || '', same: (a[i] || '') === (b[i] || '') }));
  const diffCount = rows.filter(r => !r.same).length;
  const title = document.createElement('div');
  title.style.cssText = 'display:flex;justify-content:space-between;gap:12px;font-size:12px;color:var(--ui-fg-muted);margin:10px 0 6px;';
  title.innerHTML = `<span>自分の未保存編集</span><span>ファイル側の最新版</span>`;
  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;max-height:min(42vh,420px);overflow:auto;border:1px solid var(--border);border-radius:6px;background:var(--bg1,var(--bg));padding:6px;';
  const left = document.createElement('div');
  const right = document.createElement('div');
  [left, right].forEach(col => {
    col.style.cssText = 'display:flex;flex-direction:column;gap:1px;min-width:0;font:12px/1.5 var(--mono,Consolas,monospace);white-space:pre-wrap;word-break:break-word;';
  });
  rows.slice(0, 300).forEach((row, i) => {
    const leftLine = document.createElement('div');
    const rightLine = document.createElement('div');
    [leftLine, rightLine].forEach(el => {
      el.style.cssText = (row.same ? '' : 'background:color-mix(in srgb,var(--red) 16%,transparent);') + 'padding:1px 4px;border-radius:3px;';
    });
    leftLine.textContent = `${i + 1}: ${row.left || ' '}`;
    rightLine.textContent = `${i + 1}: ${row.right || ' '}`;
    left.appendChild(leftLine);
    right.appendChild(rightLine);
  });
  if (rows.length > 300) {
    [left, right].forEach(col => {
      const more = document.createElement('div');
      more.textContent = `... ${rows.length - 300} 行省略`;
      more.style.cssText = 'padding:4px;color:var(--ui-fg-muted);';
      col.appendChild(more);
    });
  }
  const summary = document.createElement('div');
  summary.textContent = diffCount ? `差分 ${diffCount} 行。どちらを残すか選んでください。` : '差分はありません。必要に応じて保存方法を選んでください。';
  summary.style.cssText = 'font-size:12px;color:var(--ui-fg-muted);margin-top:6px;';
  grid.append(left, right);
  host.append(title, grid, summary);
}

function _captureNoteReloadSnapshot(pc, path) {
  if (!pc || pc.dataset.path !== path) return null;
  const frontmatter = pc.dataset.frontmatter || '';
  const markdown = window.MeldexNoteSaveAdapter?.serialize?.(pc)
    || frontmatter + htmlToMd(pc.innerHTML || '');
  return {
    markdown,
    bodyMarkdown: frontmatter && markdown.startsWith(frontmatter)
      ? markdown.slice(frontmatter.length)
      : markdown,
    frontmatter,
    lastSavedMd: pc.dataset.lastSavedMd || '',
    lastSavedEtag: pc.dataset.lastSavedEtag || '',
    lastSavedTransportRevision: pc.dataset.lastSavedTransportRevision || '',
    loadFailed: pc.dataset.loadFailed || '',
    contentEditable: pc.contentEditable,
  };
}

function _restoreNoteReloadSnapshot(pc, path, snapshot) {
  if (!snapshot || !pc || pc.dataset.path !== path) return false;
  window.MeldexNoteEmbedBlock?.disposeWithin?.(pc);
  pc.innerHTML = mdToHtml(snapshot.bodyMarkdown, { basePath: path });
  window.MeldexNoteEmptyPrompt?.sync?.(pc);
  window.MeldexNoteEmbedBlock?.hydrate?.(pc, snapshot.markdown);
  pc.dataset.frontmatter = snapshot.frontmatter;
  pc.dataset.lastSavedMd = snapshot.lastSavedMd;
  pc.dataset.lastSavedEtag = snapshot.lastSavedEtag;
  pc.dataset.lastSavedTransportRevision = snapshot.lastSavedTransportRevision;
  pc.dataset.loadFailed = snapshot.loadFailed;
  pc.contentEditable = snapshot.contentEditable;
  return true;
}

function _showNoteConflictDialog(path, md, pc) {
  if (document.querySelector('[data-note-conflict-dialog="1"]')) return;
  // ダイアログを開いた競合世代を固定し、非同期処理の完了時に別世代の競合を
  // 誤って解除しない（計画書§5工程2-A項目8）。
  const conflictGeneration = window.MeldexNoteSaveAdapter?.getConflictGeneration?.(path);
  const conflictDocumentKey = window.MeldexNoteSaveAdapter?.documentKeyForPath?.(path) || path;
  let actionBusy = false;
  // 上書きの対象は差分で確認した版。取得後にさらに更新された場合は409で保護する。
  let comparedEtag = '';
  let comparedRevision = '';
  // 工程2-B項目8: ダイアログを閉じた時はノート本文へ固定復帰せず、競合発生前に
  // ユーザーが移ろうとしていた要素（保存コーディネーターが記録したfocusTarget）へ
  // preventScroll付きで戻す。復帰先が削除済み・無効・不可視の場合だけpcへ
  // フォールバックする（項目9）。直接呼び出し（コーディネーターに競合記録が
  // 無い経路。既存の competed E2E 等）では常にpcへフォールバックする。
  const restoreFocusTarget = () => {
    const recorded = window.MeldexNoteSaveAdapter?.getConflictFocusTarget?.(path);
    return window.MeldexNoteSaveAdapter?.isElementUsableForFocus?.(recorded)
      ? recorded : (pc?.isConnected ? pc : null);
  };
  const restoreFocus = () => {
    // 前の競合ダイアログを閉じた直後にユーザーが再確認を開いた場合、前回分の
    // 遅延focus復帰が新しいダイアログからfocusを奪わないようにする。
    if (document.querySelector('[data-note-conflict-dialog="1"]')) return;
    const target = restoreFocusTarget();
    target?.focus?.({ preventScroll: true });
  };
  // 工程2-A項目6: 「保留」とEscapeは同じconflict-pending遷移とし、ダイアログを
  // 閉じた後は「競合を保留中」の非モーダル表示だけを残す（実際に保存
  // コーディネーター側へ競合が記録されている場合のみ表示される）。
  const restoreConflictPending = () => {
    const coordinator = window.MeldexDocumentSaveCoordinator;
    const current = coordinator?.getConflict?.(conflictDocumentKey);
    // 「保留」は解決ではない。確認開始時の同じ競合がまだ残っている場合、
    // RESOLVING から CONFLICT_PENDING へ戻して、次回も確認できるようにする。
    if (current && current.generation === conflictGeneration) {
      coordinator.restoreConflict?.(conflictDocumentKey, current);
    }
    window.MeldexNoteSaveAdapter?.showConflictPendingBannerIfPending?.(path, pc);
    requestAnimationFrame(restoreFocus);
    setTimeout(restoreFocus, 260);
  };
  const description = document.createElement('div');
  description.id = 'note-conflict-desc';
  description.className = 'gb-section-desc';
  description.textContent = '現在の編集には保存されていない変更があります。どちらを残すか選んでください。';
  const diffHost = document.createElement('div');
  diffHost.id = 'note-conflict-diff';
  diffHost.dataset.conflictDiff = '1';
  diffHost.style.cssText = 'margin-top:8px;color:var(--ui-fg-muted);';
  diffHost.setAttribute('aria-live', 'polite');
  diffHost.textContent = 'ファイル側の最新版を取得しています...';
  const makeActionButton = (action, e2eId, label, primary = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gb-btn gb-btn-sm' + (primary ? ' gb-btn-primary' : '');
    button.dataset.e2eId = e2eId;
    button.dataset.conflictAction = action;
    button.textContent = label;
    return button;
  };
  const overwriteButton = makeActionButton('overwrite', 'note-conflict-overwrite', '自分の編集で上書き', true);
  overwriteButton.disabled = true;
  const reloadButton = makeActionButton('reload', 'note-conflict-reload', '相手の変更を読み込む');
  const saveAsButton = makeActionButton('save-as', 'note-conflict-save-as', '別名で保存');
  const deferButton = makeActionButton('close', 'note-conflict-close', '保留');
  let modalApi;
  modalApi = window.GBUI.createModal({
    id: 'note-conflict-dialog',
    titleId: 'note-conflict-title',
    title: '他のタブ/パネルで変更されています',
    body: [description, diffHost],
    footer: [overwriteButton, reloadButton, saveAsButton, deferButton],
    variant: 'standard',
    extraClass: 'note-conflict-dialog',
    geometryKey: 'note-conflict-dialog',
    minWidth: '0',
    initialFocus: overwriteButton,
    returnFocus: restoreFocusTarget,
    closeOnEsc: true,
    closeOnOverlay: true,
    onBeforeClose: reason => !actionBusy || ['resolved', 'auto-resolved', 'test-cleanup'].includes(reason),
    onClose: reason => {
      if (reason !== 'test-cleanup' && reason !== 'resolved' && reason !== 'auto-resolved') {
        restoreConflictPending();
      }
    },
  });
  const overlay = modalApi.overlay;
  overlay.classList.add('modal-overlay');
  overlay.dataset.noteConflictDialog = '1';
  overlay.dataset.e2eId = 'note-conflict-dialog-overlay';
  overlay.style.zIndex = '10090';
  overlay._noteConflictModalApi = modalApi;
  modalApi.modal.dataset.e2eId = 'note-conflict-dialog';
  modalApi.modal.setAttribute('aria-describedby', 'note-conflict-desc note-conflict-diff');
  modalApi.modal.style.width = 'min(1000px, calc(100vw - 24px))';
  modalApi.modal.style.minHeight = '360px';
  modalApi.footer.dataset.modalFooter = '1';
  const titleElement = modalApi.header.querySelector('.gb-modal-title');
  if (titleElement) {
    titleElement.style.setProperty('white-space', 'normal', 'important');
    titleElement.style.setProperty('overflow', 'visible', 'important');
    titleElement.style.setProperty('text-overflow', 'clip', 'important');
    titleElement.style.setProperty('word-break', 'break-word', 'important');
  }
  modalApi.header.style.height = 'auto';
  modalApi.header.style.minHeight = '48px';
  modalApi.header.style.paddingTop = '8px';
  modalApi.header.style.paddingBottom = '8px';
  const headerCloseButton = modalApi.header.querySelector('.gb-modal-close');
  if (headerCloseButton) headerCloseButton.dataset.e2eId = 'note-conflict-header-close';
  const setActionBusy = next => {
    actionBusy = !!next;
    overlay.setAttribute('aria-busy', actionBusy ? 'true' : 'false');
    overlay.querySelectorAll('[data-conflict-action]').forEach(button => { button.disabled = actionBusy; });
    overwriteButton.disabled = actionBusy || !comparedEtag;
    if (headerCloseButton) headerCloseButton.disabled = actionBusy;
  };
  const closeDialog = reason => modalApi.close(reason || 'defer');
  const stabilizeInitialFocus = () => {
    if (!overlay.isConnected || actionBusy || modalApi.modal.contains(document.activeElement)) return;
    overwriteButton.focus({ preventScroll: true });
  };
  overlay.addEventListener('click', async (event) => {
    const actionButton = event.target?.closest?.('[data-conflict-action]');
    const action = actionButton?.dataset?.conflictAction;
    if (!action) return;
    if (action === 'close') {
      closeDialog('defer');
      return;
    }
    if (actionBusy) return;
    setActionBusy(true);
    try {
      if (action === 'overwrite') {
        if (!comparedEtag) throw new Error('ファイル側の最新版を取得してから上書きしてください');
        const res = await apiPut('/file?path=' + encodeURIComponent(path), _noteSavePayload(pc, md, {
          force_overwrite: true, if_match_etag: comparedEtag, transport_revision: comparedRevision,
        }));
        if (window.MeldexNoteSaveAdapter?.getConflictGeneration?.(path) !== conflictGeneration) {
          throw new Error('競合状態が更新されたため、上書き結果を確定できません');
        }
        // ダイアログを開いた後にpc(singleton)が別ノートへ切り替わっていたら書き込まない（etag汚染防止）
        if (pc && pc.dataset.path === path) {
          pc.dataset.lastSavedMd = md;
          pc.dataset.lastSavedEtag = res.etag || '';
        }
        window.MeldexNoteSaveAdapter?.syncResolvedBaseline?.(path, pc, md, res.etag || '');
        // 工程2-A項目8: 実際に解決へ至った時だけconflict-pendingを解除する
        // （MeldexSaveSafety.clearConflictへの委譲を含む）。
        const resolved = window.MeldexNoteSaveAdapter?.resolveConflict?.(path, conflictGeneration);
        if (resolved === false) throw new Error('競合状態が更新されたため、もう一度確認してください');
        await window.MeldexDraftRecovery?.markSynced?.(path);
        showStatus('自分の編集で上書き保存しました');
      } else if (action === 'reload') {
        const discardedDraft = await window.MeldexDraftRecovery?.saveDraft?.(path, md, pc?.dataset?.lastSavedMd || '');
        const reloadSnapshot = _captureNoteReloadSnapshot(pc, path);
        const latest = await apiFetch('/file?path=' + encodeURIComponent(path));
        if (window.MeldexNoteSaveAdapter?.getConflictGeneration?.(path) !== conflictGeneration) {
          throw new Error('競合状態が更新されたため、再読込を中止しました');
        }
        const opened = await openPage(path.split('/').pop().replace(/\.md$/i, ''), path, {
          prefetchedFileData: latest,
          conflictGeneration,
          skipNavPush: true,
          skipRecent: true,
          skipAutoVersion: true,
        });
        if (!opened) {
          // 描画失敗時は、取得前のローカル表示とbaselineを戻す。ドラフトは
          // 既に退避済みで、競合状態も解除していない。
          _restoreNoteReloadSnapshot(pc, path, reloadSnapshot);
          throw new Error('最新版を読み込めませんでした');
        }
        if (pc && pc.dataset.path === path) {
          window.MeldexNoteSaveAdapter?.syncResolvedBaseline?.(
            path, pc, pc.dataset.lastSavedMd || '', pc.dataset.lastSavedEtag || '',
          );
        }
        const resolved = window.MeldexNoteSaveAdapter?.resolveConflict?.(path, conflictGeneration);
        if (resolved === false) throw new Error('競合状態が更新されたため、もう一度確認してください');
        // 修正4（ドラフト残留の防止）: 「相手の変更を読み込む」＝自分の未保存
        // 編集を破棄することをユーザーが明示した操作。直前のsaveDraft()で
        // IndexedDBに退避した破棄済み内容を、上書き分岐（923行付近）と同様に
        // markSynced()で消す。従来はここでドラフトを消しておらず、次回起動時の
        // 「未保存の編集があります」から、既に破棄したはずの古い内容を復元でき
        // てしまい、そこで「上書き保存」を選ぶと今読み込んだ最新版の上へ
        // force_overwriteされ得た。
        await window.MeldexDraftRecovery?.markSynced?.(path, md, discardedDraft?.storageKey);
        showStatus('相手の変更を読み込みました');
      } else if (action === 'save-as') {
        const fallback = _noteDir(path) + path.split('/').pop().replace(/(\.[^/.]+)?$/, '_copy$1');
        const promptPromise = cfPrompt('別名で保存', fallback);
        // 入力欄は共通の重なり順の処理（開いた時に見えている最上位の面より上へ !important で上げる）が
        // 競合ダイアログより前に出す。以前はここで固定値10100を（!importantなしで）書き直しており、
        // 上げた値を消したうえ、スマホでは画面の規則（!important）に負けて競合ダイアログの下に隠れ、
        // 名前を入力できなかった（2026-12-01）。念のため、まだ下にある時だけ競合ダイアログの上へ上げる。
        const promptOverlay = document.querySelector('[data-e2e-id="cf-prompt-overlay"]');
        if (promptOverlay) {
          const promptZ = Number.parseInt(getComputedStyle(promptOverlay).zIndex, 10) || 0;
          const conflictZ = Number.parseInt(getComputedStyle(overlay).zIndex, 10) || 0;
          if (promptZ <= conflictZ) promptOverlay.style.setProperty('z-index', String(conflictZ + 2), 'important');
        }
        const nextPath = await promptPromise;
        if (!nextPath) return;
        let targetExists = false;
        try {
          await apiFetch('/file?path=' + encodeURIComponent(nextPath) + '&metadata_only=1', { silentError: true });
          targetExists = true;
        } catch (error) {
          if (error?.status !== 404) throw error;
        }
        if (targetExists && !await cfConfirm('同名のファイルが既にあります。上書きしますか？', {
          danger: true, okLabel: '上書き', cancelLabel: 'キャンセル',
        })) return;
        const res = await apiPut('/file?path=' + encodeURIComponent(nextPath), {
          content: md,
          ...(targetExists ? { force_overwrite: true } : { create_only: true }),
        });
        if (window.MeldexNoteSaveAdapter?.getConflictGeneration?.(path) !== conflictGeneration) {
          throw new Error('元ファイルの競合状態が更新されたため、別名保存の結果を確定できません');
        }
        const savedMd = typeof res?.saved_frontmatter === 'string'
          ? res.saved_frontmatter + md.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
          : md;
        // ダイアログを開いた後にpc(singleton)が別ノートへ切り替わっていたら書き込まない（path/etag汚染防止）
        if (pc && pc.dataset.path === path) {
          pc.dataset.path = nextPath;
          if (typeof res?.saved_frontmatter === 'string') pc.dataset.frontmatter = res.saved_frontmatter;
          pc.dataset.lastSavedMd = savedMd;
          pc.dataset.lastSavedEtag = res.etag || '';
          pc.dataset.lastSavedTransportRevision = res.transport_revision || '';
          delete pc.dataset.documentKey;
          delete pc.dataset.assetId;
          delete pc.dataset.providerId;
          window.MeldexNoteSaveAdapter?.bindHostIdentity?.(pc, nextPath, res);
          window.MeldexNoteSaveAdapter?.syncResolvedBaseline?.(nextPath, pc, savedMd, res.etag || '');
          window.MeldexNoteSaveAdapter?.rememberLoadedBaseline?.(pc, savedMd);
          window.MeldexNoteSaveAdapter?.registerHost?.(pc, nextPath);
          state.currentPagePath = nextPath;
        }
        const resolved = window.MeldexNoteSaveAdapter?.resolveConflict?.(path, conflictGeneration);
        if (resolved === false) throw new Error('元ファイルの競合状態が更新されました');
        // 修正4（ドラフト残留の防止）: 内容は新パス(nextPath)へ保存成功済みの
        // ため、旧パス(path)のドラフト（あれば）はもう「未保存」ではない。
        // pc.dataset.pathの汚染チェックとは無関係に、旧パスのキーで独立して
        // 残っているドラフトを消す（新パス側は元々ドラフトを持たないため
        // 移し替えは不要）。従来はここでドラフト処理が皆無で、次回起動時の
        // 「未保存の編集があります」に旧パスの古い内容が残り続けていた。
        await window.MeldexDraftRecovery?.markSynced?.(path);
        showStatus('別名で保存しました');
      }
      closeDialog('resolved');
    } catch (error) {
      showStatus('競合処理に失敗しました: ' + (error.message || error), true);
    } finally {
      if (overlay.isConnected) setActionBusy(false);
    }
  });
  modalApi.open();
  // ノート本文側の遅延focus処理と競合しても、開いたモーダルの外へfocusが
  // 抜けた時だけ初期操作へ戻す。子プロンプト表示中（actionBusy）は介入しない。
  requestAnimationFrame(stabilizeInitialFocus);
  setTimeout(stabilizeInitialFocus, 60);
  setTimeout(stabilizeInitialFocus, 320);
  // ダイアログ自体が「競合を保留中」の代わりとなる能動的なUIなので、
  // 開いている間は非モーダル表示を隠す（既存の直接呼び出し経路では
  // 対応する保留記録が無いため常に何もしない）。
  window.MeldexNoteSaveAdapter?.hideConflictPendingBanner?.(path);
  apiFetch('/file?path=' + encodeURIComponent(path)).then(data => {
    // 「保留」または別の解決操作で閉じた後に届いた応答は無効。
    if (!overlay.isConnected || actionBusy) return;
    const remote = String(data?.content || '');
    comparedEtag = String(data?.etag || '');
    comparedRevision = data?.transport_revision || comparedEtag;
    overwriteButton.disabled = !comparedEtag;
    // 修正7（誤自動解決の防止）: 再起動/再読込後に復元された競合
    // （restorePendingConflictIfAny経由。コーディネーター側に本当の未保存内容を
    // 持たず、mdはサーバー再読込済み内容へのフォールバック値）では、正規化
    // 一致判定をスキップする。フォールバック値はほぼ常にremoteと一致するため、
    // 判定をそのまま通すと「実質何も比較せずに競合を自動解決した」ことになり、
    // 本当の未保存編集（ドラフト復元系 MeldexDraftRecovery に隔離されたまま）を
    // 確認する機会を失う。完全な統合（復元時に対応するドラフトのcontentを
    // localMdとして引き当てる）は将来課題とし、ここでは誤自動解決だけを防ぐ
    // 最小対応に留める。
    const isRestoredConflict = !!window.MeldexNoteSaveAdapter?.isRestoredConflict?.(path);
    // 工程2-A項目9: 正規化後のローカル内容とサーバー内容が一致した場合は、
    // 現在etagを取り込んで安全に自動解決する（差分表示・4アクションは出さない）。
    if (!isRestoredConflict && window.MeldexNoteSaveAdapter?.contentMatchesNormalized?.(md, remote)) {
      const resolved = window.MeldexNoteSaveAdapter.autoResolveConflictAsMatch(
        path, pc, remote, data?.etag, conflictGeneration,
      );
      if (resolved) {
        closeDialog('auto-resolved');
        showStatus('内容が一致していたため、競合を自動的に解決しました');
        return;
      }
    }
    _renderNoteConflictDiff(overlay.querySelector('[data-conflict-diff]'), md, remote);
    if (isRestoredConflict) {
      const hint = document.createElement('div');
      hint.dataset.e2eId = 'note-conflict-restored-hint';
      hint.style.cssText = 'font-size:12px;color:var(--ui-fg-muted);margin-top:8px;';
      hint.textContent = '再起動前の編集内容は「未保存の編集があります」の復元から確認できます。';
      overlay.querySelector('[data-conflict-diff]')?.insertAdjacentElement('afterend', hint);
    }
  }).catch(() => {
    const diffHost = overlay.querySelector('[data-conflict-diff]');
    if (diffHost) diffHost.textContent = 'ファイル側の最新版を取得できませんでした。必要なら「相手の変更を読み込む」で再読込してください。';
  });
}

function _handleNoteSaveFailure(error, path, md, pc) {
  if (typeof _rememberNoteDraftContent === 'function') _rememberNoteDraftContent(pc, path, md);
  window.MeldexDraftRecovery?.saveDraft?.(path, md, pc?.dataset?.lastSavedMd || '');
  if (error?.meldexCode === 'etag_conflict' || error?.status === 409) {
    // 工程2-A項目2・6・7、工程2-B項目5〜7: 409を無条件でダイアログ表示せず、
    // まず保存コーディネーターへ報告する。同じ文書が既にconflict-pending/
    // resolving中（＝この409が「保留」後の後追い再試行や、既に表示中の
    // ダイアログに由来する二重報告）ならisNew:falseが返り、ダイアログを
    // 再表示しない（同じ競合世代へ統合するだけ）。新規の競合（isNew:true）
    // だけがダイアログを開く——このisNew判定こそが「自己起因の古い応答/
    // 同一文書ID・同じ競合世代の複数409」の分類そのものである。
    const report = window.MeldexNoteSaveAdapter?.reportSaveFailureConflict?.(pc, path, md, error);
    if (!report || report.isNew) _showNoteConflictDialog(path, md, pc);
    return true;
  }
  if (error?.status === 404 || error?.meldexCode === 'file_missing' || error?.code === 'file_missing') {
    showStatus('ノート保存を中止しました: ファイルが見つかりません。下書きを保持しました', true);
    return true;
  }
  return false;
}

function _noteMarkdownFrontmatterType(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ''));
  if (!match) return '';
  const typeMatch = /^\s*type\s*:\s*([^\r\n#]+)/m.exec(match[1]);
  return typeMatch ? typeMatch[1].trim().replace(/^['"]|['"]$/g, '') : '';
}

function _notePathLooksLikeBoard(path) {
  return /\.(?:mel-board|board\.md)$/i.test(String(path || ''));
}

function _noteMarkdownIsBoard(text) {
  return _noteMarkdownFrontmatterType(text) === 'board';
}

function _schedulePageDisplayLayers(path, pc, html, isStalePageLoad) {
  const layers = window.MeldexDisplayLayers;
  // 自動リンク・自動ルビはこのノートの状態（フロントマター）で決まる。
  const autoLinksEnabled = !!layers?.isEnabled?.('autoLinks', path) || !!layers?.isEnabled?.('autoRuby', path);
  const commentsEnabled = !!layers?.isEnabled?.('comments');
  if (!autoLinksEnabled && !commentsEnabled) return;
  const initialEditRevision = pc._noteEditRevision || 0;
  const run = () => {
    if (isStalePageLoad?.()) return;
    if (document.activeElement === pc) {
      if (typeof layers?.scheduleIdle === 'function') layers.scheduleIdle(run, 900);
      else setTimeout(run, 900);
      return;
    }
    // 書式設定・ルビのポップアップを操作している間は本文を作り直さない。
    // 作り直すと保存しておいた選択範囲が無効になり、ルビの適用が黙って失敗する。
    if (document.querySelector('.gb-text-selection-fmt, .note-ruby-popup')) {
      if (typeof layers?.scheduleIdle === 'function') layers.scheduleIdle(run, 900);
      else setTimeout(run, 900);
      return;
    }
    if (autoLinksEnabled && (pc._noteEditRevision || 0) === initialEditRevision) {
      // 目次・埋め込み等が更新した現在DOMを保持したまま、テキストノードへ
      // auto-linkだけを適用する。元HTMLへの総入れ替えはhydration済みDOMを失う。
      const scroll = window.MeldexNoteRuby?.captureScroll?.(pc);
      if (typeof MeldexAutoLink !== 'undefined') {
        MeldexAutoLink.applyToDom(pc, path, { addresses: true });
      } else {
        pc.innerHTML = applyAutoLinks(html, path, { addresses: true });
      }
      window.MeldexNoteDisplaySettings?.refreshRubyNodes?.(pc);
      window.MeldexNoteEmptyPrompt?.sync?.(pc);
      window.MeldexNoteRuby?.restoreScroll?.(scroll);
    }
    if (commentsEnabled && typeof CommentBadges !== 'undefined') {
      try { CommentBadges.refreshNote(path, pc, { force: true }); } catch {}
    }
  };
  if (typeof layers?.scheduleIdle === 'function') layers.scheduleIdle(run, 900);
  else setTimeout(run, 0);
}


async function _readCloudNavigationNote(path, noteReadUrl) {
  try {
    return { path, data: await apiFetch(noteReadUrl(path)) };
  } catch (error) {
    if (Number(error?.status || error?.response?.status) !== 404) throw error;
    const storage = window.MeldexStorageAdapter;
    const provider = storage?.getProvider?.();
    const alias = window.MeldexCloudPathAlias;
    if (!provider || !alias?.resolveTarget) throw error;
    const generation = provider._folderSnapshotGeneration;
    const target = await alias.resolveTarget(provider, path);
    if (!target?.path || target.path === path || target.kind !== 'file' || !target.providerId) throw error;
    const url = noteReadUrl(target.path) + '&expected_provider_id=' + encodeURIComponent(target.providerId);
    const data = await apiFetch(url);
    if (data?.provider_id !== target.providerId || storage.getProvider?.() !== provider
        || provider._folderSnapshotGeneration !== generation) {
      throw Object.assign(new Error('移動先の実体を確認できません'), {
        status: 409, meldexCode: 'cloud_alias_identity_unproven',
      });
    }
    return { path: target.path, data };
  }
}

// ページ表示
async function openPage(label, path, opts) {
  const openOpts = opts || {};
  const isDropbox = window.MeldexRuntimeAdapter?.isDropboxMode?.() === true;
  const noteReadUrl = value => '/file?path=' + encodeURIComponent(value) + (isDropbox ? '&note_revisit=1' : '');
  const readAlias = isDropbox && !!window.MeldexCloudPathAlias?.resolveTarget
    && openOpts.allowCloudPathAlias !== false && !openOpts.skipDirtySave;
  const showOpenLoading = !openOpts.silent
    && !openOpts.skipGlobalUi
    && typeof showLoading === 'function'
    && typeof hideLoading === 'function';
  let loadingShown = false;
  let loading = null;
  let preloadedFileData = openOpts.prefetchedFileData || null;
  let pageLoadSucceeded = false;
  const pc = openOpts.containerEl || document.getElementById('page-content');
  if (!pc) return;
  // 同じ表示面へ複数の読込が重なった場合、最初の事前判定用fetch中も含めて
  // 後発呼出しを世代として識別する。従来は本文fetch直前まで世代を進めなかったため、
  // 先行描画の完了後に後発の古い応答が本文を再置換できた。
  const pageLoadSeq = (pc._openPageLoadSeq || 0) + 1;
  pc._openPageLoadSeq = pageLoadSeq;
  pc.dataset.loadPending = '1';
  const isStaleInvocation = () => pc._openPageLoadSeq !== pageLoadSeq;
  try {
    if (showOpenLoading) { loading = showLoading('ノートを読み込み中...', { key: 'note:' + path }); loadingShown = true; }
    if (!openOpts.allowBoardAsPage && typeof openBoard === 'function' && _notePathLooksLikeBoard(path)) {
      delete pc.dataset.loadPending;
      if (loadingShown) { hideLoading(loading); loadingShown = false; }
      await openBoard(label, path, openOpts);
      return;
    }
    if (readAlias && !preloadedFileData) {
      try {
        const loaded = await _readCloudNavigationNote(path, noteReadUrl);
        if (isStaleInvocation()) return false;
        // Bind editing, history and tabs only after the canonical path is known.
        path = loaded.path;
        preloadedFileData = loaded.data;
      } catch (error) {
        if (!isStaleInvocation() && typeof showStatus === 'function') {
          showStatus('ノートを開けませんでした: ' + (error?.userMessage || error?.message || String(error)), true);
        }
        return false;
      }
    }
    if (!openOpts.allowBoardAsPage && typeof openBoard === 'function' && /\.md$/i.test(String(path || ''))) {
      try {
        preloadedFileData = preloadedFileData || await apiFetch(noteReadUrl(path));
        if (isStaleInvocation()) return false;
        if (_noteMarkdownIsBoard(preloadedFileData?.content || '')) {
          delete pc.dataset.loadPending;
          if (loadingShown) { hideLoading(loading); loadingShown = false; }
          await openBoard(label, path, openOpts);
          return;
        }
      } catch {
        preloadedFileData = null;
      }
    }
    // バックリンクからローカルの別ノートを開く場合、表示切替の前に本文と
    // 現在の面の表示ロックを並行取得する。面が変わった場合は描画後にも再確認する。
    if (openOpts.fromBacklink && !isDropbox && !preloadedFileData
        && pc.dataset.path !== path && /\.mnot$/i.test(path)) {
      const pane = window.GBAnnotationSurfaces?.enabled() ? window.GBAnnotationSurfaces.target() : null;
      const active = pane?.host || document.querySelector('.gb-pane-active');
      const key = window.ViewLock?.viewKey?.(path, pane?.id || active?.id || active?.dataset?.paneId || '');
      try {
        [preloadedFileData] = await Promise.all([
          apiFetch(noteReadUrl(path)), key ? window.ViewLock.get(key) : null,
        ]);
      } catch (error) {
        if (!isStaleInvocation()) showStatus('ノートを開けませんでした: ' + (error?.userMessage || error?.message || String(error)), true);
        return false;
      }
      if (isStaleInvocation()) return false;
    }
  if (preloadedFileData?.display_title) label = preloadedFileData.display_title;
  if (!openOpts.skipStateView) state.view = 'page';
  // ボードのリンクカード計画 Phase B-2（縮小スコープ）: 独立した描画先
  // （サブパネル等、opts.containerEl）へ開く場合、メイン画面の「現在開いているページ」
  // を指すグローバル状態（state.currentPagePath・オプション対象・バージョン管理タブの
  // 追従・目次・タイトルバー）を書き換えない。それらはメイン画面専用のUI/状態であり、
  // 独立DOMには存在しないため触っても意味がなく、むしろメイン画面側を誤って
  // 別ファイル扱いにしてしまう。
  if (!openOpts.skipStateView) state.currentPagePath = path;
  if (!openOpts.skipGlobalUi) {
    // OptionTargetContext（計画書§11.1）: ノートを開いた時点で選択対象を更新する。
    // これを怠ると、フォルダパネルで一般ファイルを選んだ後にノートへ戻った際、
    // バックリンクタブが直前のファイル対象を指したままになる（逆方向の取り違え）。
    window.GBOptionTargetContext?.set({ path, kind: 'page' }, 'note-open');
  }
  if (!openOpts.skipHistoryScope && typeof historySetScope === 'function') {
    const noteScope = window.MeldexNoteHistory?.scope?.(path) || ('page:' + String(path || '').replace(/\\/g, '/'));
    historySetScope(noteScope);
  }
  if (!openOpts.skipShowView) showView('page');
  if (!openOpts.skipGlobalUi) {
    const pageTitleEl = document.getElementById('page-title');
    if (pageTitleEl) {
      pageTitleEl.textContent = label;
      pageTitleEl.contentEditable = isItemLocked(path) ? 'false' : 'true';
      window.MeldexFileLockBadge?.apply?.(pageTitleEl, path);
    }
    initPageTitle();
  }
  if (!openOpts.skipRecent) addRecent(label, path, 'page');
  if (!openOpts.skipSaveLastView) saveLastView({type:'page', label, path});
  if (!openOpts.skipNavPush) {
    const _navEntry = {type:'page', label, path};
    navPush(_navEntry);
  }
  if (!openOpts.skipAutoVersion) startAutoVersion(path, 'file');
  // 独立した描画先は module 読込時の _wireNoteEditableElement(#page-content) の対象外
  // なので、このpc自身へ同じ配線を行う（IME合成・貼り付け・縦書き等）。
  if (openOpts.containerEl && !pc._noteEditableWired) _wireNoteEditableElement(pc);
  if (openOpts.containerEl && typeof bindNoteEditorContextMenu === 'function') bindNoteEditorContextMenu(pc);
  window.MeldexNoteBlockTypes?.trackCodeCounts?.(pc);
  // 修正3（誤PUTの防止）: 旧ノート用の2秒自動保存タイマーを、pc.dataset.path
  // 書き換え（この少し下）より前にここで確実にキャンセルする。従来は
  // この後に複数回のawait（apiFetch等）を挟んだ後、792行目付近でしか
  // キャンセルしていなかった。その待ち時間中に旧タイマーが発火すると、
  // 発火時点で読まれる pc.dataset.path は既に新パスへ書き換わっている一方、
  // 送信される md はタイマー登録時（旧ノート編集時）のクロージャ内容のままの
  // ため、「新パス＋旧内容」という誤ったPUTが発生し得た（新旧のetagがたまたま
  // 一致する窓では無警告のまま別ノートへ上書きしてしまう）。792行目付近の
  // 既存clearTimeoutは二重キャンセルとして残す（安全側）。
  clearTimeout(window._noteAutoSaveTimer);
  // 工程3: ノート切替前に、直前のノート用に予約されていたドラフト退避を
  // （pc.dataset.pathが新パスへ書き換わる前に）flushする。書き換え後に
  // flushすると、直前ノートの内容が新ノートのパスへドラフト保存されて
  // しまう（誤タグ付け）。編集していなければ _flushNoteDraftReservation が
  // 何もしない（hadPendingガード）ため、未編集ノートへの余計な書き込みは
  // 起きない。あわせてIME合成フラグ・直列化キャッシュ・目次シグネチャも
  // 新しいノートへ持ち越さない。
  _flushNoteDraftReservation(pc, { ignoreComposing: true });
  // 旧ノートのDOMを後でinnerHTML置換する前に、埋め込みが登録した購読・
  // capture listener・host entryを解放する。ソースデータ自体は削除しない。
  window.MeldexNoteEmbedBlock?.disposeWithin?.(pc);
  pc._noteComposing = false;
  pc._noteEditRevision = 0;
  pc._noteEditSerializeCache = null;
  pc._noteTocSignature = undefined;
  // 読込世代はpc要素ごとに持つ（window単位の単一カウンタだと、メインとサブパネルで
  // 別々のノートを同時に開いた際、片方の読込がもう片方のカウンタ更新に巻き込まれて
  // 無関係のはずの読込が「追い越された」と誤判定され中断してしまう）。
  const isStalePageLoad = () => isStaleInvocation() || pc.dataset.path !== path;
  pc.dataset.path = path;
  pc.dataset.meldexNoteEditor = '1';
  delete pc.dataset.dropboxPreviousEditable;
  // 入力の最初の一文字まで表示ロック取得を遅らせない。読込・描画と
  // 並行して確認し、通常の編集可能状態になる前に同じガードのcacheを用意する。
  const initialViewLockInfo = !openOpts.skipGlobalUi && typeof _getActiveViewLockInfo === 'function'
    ? _getActiveViewLockInfo() : null;
  const viewLockReady = initialViewLockInfo?.viewKey
    ? window.ViewLock?.get?.(initialViewLockInfo.viewKey) : null;
  // バージョン管理タブの追従同期。_getCurrentVersionTarget() は state.view==='page' の時
  // #page-content の dataset.path を見るため、navPush() 呼び出し時点（この直前）ではまだ
  // 古いパスのままで間に合わない。dataset.path を確定させたこの時点で同期する。
  if (!openOpts.skipGlobalUi && typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.syncFollowingVersionTabs === 'function') {
    GBPaneBridge.syncFollowingVersionTabs();
  }
  // 本文と保存用の版情報がそろうまで、前の本文も新規の編集面も編集させない。
  pc.contentEditable = 'false';

  // フォルダツリーで対応するノードをハイライト
  if (!openOpts.skipHighlight) highlightOutlinerNode(path);

  let _openPageFileData = null;
  try {
    const data = preloadedFileData || await apiFetch(noteReadUrl(path));
    _openPageFileData = data;
    if (isStalePageLoad()) return;
    if (data.display_title) {
      label = data.display_title;
      if (!openOpts.skipGlobalUi) {
        const titleEl = document.getElementById("page-title");
        if (titleEl) titleEl.textContent = label;
        renameAppPathReferences(path, path, { label, type: "page" });
      }
    }
    const raw = data.content || '';
    const loadedFrontmatter = _noteFrontmatterPrefix(raw);
    if (showOpenLoading && typeof showLoadingBeforeHeavyWork === 'function') {
      await showLoadingBeforeHeavyWork(raw, '大きいノートを描画中...', { loading });
      if (isStalePageLoad()) return;
    }
    if (
      openOpts.conflictGeneration != null
      && window.MeldexNoteSaveAdapter?.getConflictGeneration?.(path) !== openOpts.conflictGeneration
    ) {
      return false;
    }
    // 非同期の重い描画待ちと競合世代の再確認が完了してからbaselineを確定する。
    // 先にdatasetだけ更新すると、待機中に別の解決操作が進んだ場合に
    // 「古いDOM＋新しいbaseline/etag」という巻き戻し可能な状態が残る。
    pc.dataset.frontmatter = loadedFrontmatter;
    // このノートの自動リンク・自動ルビの状態とルビの表示設定（フロントマター）を当てる。
    window.MeldexNoteDisplaySettings?.applyToHost?.(pc, path, pc.dataset.frontmatter);
    pc.dataset.lastSavedMd = raw;
    pc.dataset.lastSavedEtag = data.etag || '';
    // パスは表示/再取得用、asset/provider ID は保存調停用の安定IDとして分離する。
    // 名前変更・移動後も同じ文書の保存キューと保留競合を引き継ぐ。
    window.MeldexNoteSaveAdapter?.bindHostIdentity?.(pc, path, data);
    pc.dataset.loadFailed = '';
    // 工程1項目9: メインパネルのノートを文書単位arbiterへ登録する（保存は起こさない）。
    // 同一パスを詳細パネル内ノートでも開いている場合、single-flightロックと
    // baseline追従（未編集側への保存結果反映）を共有できるようにする。
    window.MeldexNoteSaveAdapter?.registerHost?.(pc, path);
    // 工程2-A項目10: 再起動/再読込後も未解決の保留競合を復元する。パネルは
    // 強制表示せず「競合を保留中」の非モーダル表示だけを再開する。
    window.MeldexNoteSaveAdapter?.restorePendingConflictIfAny?.(pc, path);
    pc.contentEditable = isItemLocked(path) ? 'false' : 'true';
    // 独立した表示面の読込では全体のタイトル更新を省くが、その面のロック理由は表示する。
    const noteView = pc.closest('#page-view, [data-editor-local-id="page-view"], .gb-subpanel-note-view');
    const localTitle = noteView?.querySelector('#page-title, [data-editor-local-id="page-title"]');
    if (localTitle) window.MeldexFileLockBadge?.apply?.(localTitle, path);
    // 本文を先に表示し、重い表示レイヤーは必要時だけ遅延適用する。
    const html = mdToHtml(raw, { basePath: path });
    pc.innerHTML = html;
    window.MeldexNoteSaveAdapter?.rememberLoadedBaseline?.(pc);
    window.MeldexNoteEmptyPrompt?.sync?.(pc);
    window.MeldexNoteToolbarBlockSelect?.syncTriggerLabel?.();
    window.MeldexNoteEmbedBlock?.hydrate?.(pc, raw);
    window.MeldexImageLoading?.trackAll?.(pc);
    _prepareEmbeddedMediaControls(pc);
    _loadPageIcon();
    if (!openOpts.skipGlobalUi && typeof CommentBadges !== 'undefined') { try { CommentBadges.refreshFileIndicator(path); } catch {} }
    _schedulePageDisplayLayers(path, pc, html, isStalePageLoad);
    await viewLockReady;
    if (isStalePageLoad()) return;
    // 描画の間に選択中の面が確定した場合も、入力時と同じview_keyを準備する。
    const readyViewLockInfo = !openOpts.skipGlobalUi && typeof _getActiveViewLockInfo === 'function'
      ? _getActiveViewLockInfo() : null;
    if (readyViewLockInfo?.viewKey && readyViewLockInfo.viewKey !== initialViewLockInfo?.viewKey) {
      await window.ViewLock?.get?.(readyViewLockInfo.viewKey);
      if (isStalePageLoad()) return;
    }
    delete pc.dataset.loadPending;
    pageLoadSucceeded = true;
    if (!openOpts.skipGlobalUi) showStatus(`ノート: ${label}`);
  } catch (e) {
    pc.innerHTML = '<span style="color:var(--fg2)">(ノートを読み込めませんでした)</span>';
    window.MeldexNoteEmptyPrompt?.sync?.(pc);
    pc.dataset.frontmatter = '';
    pc.dataset.lastSavedMd = '';
    pc.dataset.loadFailed = '1';
    delete pc.dataset.loadPending;
    pc.contentEditable = 'false';
    pageLoadSucceeded = false;
  }

  // 前回のハンドラを除去してから再登録（openPage呼び出しごとの蓄積防止）
  if (pc._autoLinkHandler) pc.removeEventListener('click', pc._autoLinkHandler);
  if (pc._autoLinkDblHandler) pc.removeEventListener('dblclick', pc._autoLinkDblHandler);
  pc._autoLinkHandler = function(e) {
    const link = e.target.closest('.auto-link');
    if (link) {
      e.preventDefault();
      onAutoLinkClick(link, e);
    }
  };
  if (pc._autoLinkDblHandler) pc.removeEventListener('dblclick', pc._autoLinkDblHandler);
  pc._autoLinkDblHandler = null;
  pc.addEventListener('click', pc._autoLinkHandler);

  // 前のタイマーをキャンセル（ページ切替時に古いパスで保存されるのを防止）
  clearTimeout(window._noteAutoSaveTimer);

  pc.onblur = async function(e) {
    clearTimeout(window._noteAutoSaveTimer); // onblur時もタイマーキャンセル
    const currentPath = this.dataset.path;
    if (!currentPath) return;
    if (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(currentPath)) return;
    if (this.dataset.loadFailed === '1') return;
    // 保存用clone上で通常Markdownと埋め込みdirectiveを直列化する。
    const md = _noteMarkdownFromEditor(this);
    // 過去に中身があったノートを全削除した場合は空のまま保存する必要がある。
    // 初回開いて何も編集していないケースだけ保存スキップ。
    const prevSaved = this.dataset.lastSavedMd || '';
    const prevBody = prevSaved.replace(/^---\n[\s\S]*?\n---\n?/, '');
    const fm = this.dataset.frontmatter || '';
    const prevFm = (prevSaved.match(/^(---\n[\s\S]*?\n---\n?)/) || [null, ''])[1] || '';
    // 工程1項目2・4: 内容が保存済みbaselineと完全一致するなら、Markdown再変換以降の
    // 処理（PUT・etag更新・履歴追加）を一切行わない。未変更の非空ノートでも
    // blurのたびにPUTが発生していた回帰の修正（計画書§5工程1-4）。
    if (window.MeldexNoteSaveAdapter?.isUnchanged?.(this, md) || (!md.trim() && !prevBody.trim() && fm === prevFm)) {
      _dropNoteDraftIfBaselineRestored(this, currentPath);
      return;
    }
    const prevMd = this.dataset.lastSavedMd || '';
    const pendingHistory = window.MeldexNoteHistory?.reserveSavedEdit?.(currentPath);
    try {
      // 工程1項目3・5: 直接apiPutを呼ばず、保存コーディネーターへ
      // reason:'blur' とフォーカス移動先（relatedTarget）を渡す。進行中の
      // 自動保存があれば同じdocumentKeyのsingle-flightへ合流し、同一内容の
      // 2本目のPUTを発生させない。
      // フォールバック: window.MeldexNoteSaveAdapter が読み込まれていない環境
      // （単独ノート版 note-standalone.html。保存基盤3ファイル未読込）では
      // 存在チェック無しの呼び出しがTypeErrorとなりblur保存が完全に壊れて
      // いたため、工程1以前と同じ直接PUT経路へフォールバックする。
      const res = window.MeldexNoteSaveAdapter
        ? await window.MeldexNoteSaveAdapter.performSave(this, currentPath, md, { reason: 'blur', focusTarget: e?.relatedTarget })
        : await apiPut('/file?path=' + encodeURIComponent(currentPath), _noteSavePayload(this, md));
      // 工程2-A項目4・5: conflict-pending中はネットワーク送信自体がスキップ
      // されている。保存成功扱いの表示・履歴追加・baseline更新を一切行わない
      // （focusInitialAction由来のblur等が、保留中に古いetagで再試行して
      // 二重の409を作ってしまう回帰の直接対策）。
      if (_noteSaveConflictPending(res)) return;
      if (_handleNoteSkippedMissingSave(res, currentPath, md, this)) return;
      _orphanRemovedNoteLines(prevMd, md, currentPath);
      // ページ切替でthis(singleton)が別ノートを指していたら書き込まない（etag汚染防止）
      if (this.dataset.path === currentPath) {
        this.dataset.lastSavedMd = (res && res.savedMd != null) ? res.savedMd : md;
        this.dataset.lastSavedEtag = (res && res.etag) || '';
      }
      await _syncNoteDraftAfterSave(this, currentPath, res?.savedMd ?? md, md);
      showStatus('ノートを保存しました', false, { passiveSave: true });
      if (!res?.joined) {
        const detail = typeof summarizeHistoryTextChange === 'function'
          ? summarizeHistoryTextChange(prevMd, md)
          : '内容を更新';
        const record = () => window.MeldexNoteHistory?.recordSavedEdit?.(currentPath, prevMd, md, detail);
        if (pendingHistory) pendingHistory.capture(record); else record();
      }
      // DOM再構築はしない（ラウンドトリップで改行消失を防止）
    } catch (saveError) {
      if (!_handleNoteSaveFailure(saveError, currentPath, md, this)) {
        showStatus('ノートの保存に失敗しました。ネットワークを確認してください', true);
      }
    } finally {
      pendingHistory?.cancel();
    }
  };

  // 自動保存: 入力後2秒で保存（dataset.pathを都度参照し、クロージャのpathは使わない）
  // 工程3: 同期区間はdirty revision更新・軽量な行情報更新・ドラフト予約だけに
  // 限定する（計画書§5工程3-1）。全本文Markdown変換・ライブDOM正規化・目次の
  // 全再構築は同期区間で行わない。実際の変換とドラフト保存・目次判定は
  // _flushNoteDraftReservation() 側（debounce+最大待ち時間の満了時）に
  // まとめて1回だけ実行する。
  pc.oninput = () => {
    if (pc.dataset.loadFailed === '1') return;
    if (typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(pc.dataset.path)) return;
    markAutoVersionDirty(pc.dataset.path, 'file');
    clearTimeout(window._noteAutoSaveTimer);
    _bumpNoteEditorRevision(pc);
    _updateNoteEditorLineHint(pc);
    _scheduleNoteDraftReservation(pc);
    // 修正3（誤PUTの防止・二重防御）: タイマー設定時点のパスを捕捉しておき、
    // 発火時に _runNoteAutoSave() 側で pc.dataset.path と照合させる。
    const scheduledPath = pc.dataset.path;
    // window._noteAutoSaveTimer は単一のグローバル変数のまま（縮小スコープ）だが、
    // 「今その予約が誰のものか」はpc単位で分かるようにしておく
    // （flushPendingEditorAutosave()参照）。
    window._pendingNoteAutoSavePc = pc;
    window._noteAutoSaveTimer = setTimeout(() => {
      // 工程1: 実処理は _runNoteAutoSave() へ集約（flushPendingEditorAutosave()と共有）。
      // 保存コーディネーター経由のsingle-flight/coalesceにより、blurと競合しない。
      window._pendingNoteAutoSavePc = null;
      window._noteAutoSaveTimer = null;
      _runNoteAutoSave(pc, scheduledPath);
    }, 2000);
  };

  // 目次を更新（フロントマター優先、なければlocalStorage設定）。独立した描画先
  // （サブパネル等）は専用の目次DOMを持たないため、メインの#note-toc/切替ボタンを
  // 触らない（触るとメイン画面が別ファイルの目次表示に切り替わってしまう）。
  if (!openOpts.skipGlobalUi) {
    const _toc = document.getElementById('note-toc');
    const _tocBtn = document.getElementById('btn-toc-toggle');
    const _fmToc = _getFrontmatterToc();
    const _tocPreferences = _noteTocCurrentPreferences();
    // 利用者がこのファイルで切り替えた状態 > frontmatter指定 > 既定非表示。
    // 旧グローバル設定は移行時に最初の1ファイルへだけ取り込まれる。
    const _showToc = typeof _tocPreferences.visible === 'boolean'
      ? _tocPreferences.visible
      : (_fmToc !== undefined ? _fmToc : false);
    if (_showToc) {
      if (_toc) _toc.style.display = '';
      if (_tocBtn) _tocBtn.classList.add('active');
    } else {
      if (_toc) _toc.style.display = 'none';
      if (_tocBtn) _tocBtn.classList.remove('active');
    }
    syncNoteTocLayout();
    if (_toc && _toc.style.display !== 'none') updateNoteToc();
  }
  // 工程3: ここで初期シグネチャを記録しておくと、開いた直後の最初の編集で
  // 見出し構造が変わっていない場合に、debounce満了時の余計な再構築（項目6）を
  // 避けられる（無くても不整合にはならない軽微な最適化）。
  pc._noteTocSignature = pc.querySelectorAll ? _noteHeadingSignature(pc) : undefined;

  // ビューワーペインにプレビュー表示（読み込み済みデータを渡して再取得を回避）
  if (!openOpts.skipGlobalUi) _updateLinkedPreview(path, _openPageFileData);
  // 詳細パネルにファイル情報を表示（メタ情報を渡して /file-meta 呼び出しを回避）
  const _fileMeta = _openPageFileData?.modified ? { created: _openPageFileData.created, modified: _openPageFileData.modified, size: _openPageFileData.size } : undefined;
  if (!openOpts.skipGlobalUi) _syncDetailPanel(label, path, 'page', { fileMeta: _fileMeta });
  } finally {
    if (!isStaleInvocation() && pc.dataset.loadPending === '1') delete pc.dataset.loadPending;
    if (!isStaleInvocation() && typeof _refreshFileThemeTargetBindings === 'function') _refreshFileThemeTargetBindings();
    if (loadingShown) {
      hideLoading(loading);
    }
  }
  return pageLoadSucceeded;
}

// ノート縦書き/横書き切替
// 実体は gb-note-writing-mode.js（組方向の正本）。ここはツールバーの data-action 契約を
// 保つための薄いラッパで、状態遷移の中身は MeldexNoteWritingMode.applyState() に集約する。
function toggleNoteVertical() {
  if (typeof MeldexNoteWritingMode === 'undefined') return;
  return MeldexNoteWritingMode.toggle();
}

const NOTE_TOC_WIDTH_KEY = 'note-toc-width';
const NOTE_TOC_FILE_STATE_KEY = 'meldex-note-toc-file-state-v1';
const NOTE_TOC_FILE_STATE_LIMIT = 500;
// 縦書きでは目次を本文の上に出すため、調整するのは幅ではなく高さになる。
// 200px は幅として妥当でも高さとしては大きすぎるので、保存先を分けて
// 組方向を切り替えるたびに片方が壊れないようにする（横書き側は既存のまま）。
const NOTE_TOC_HEIGHT_KEY = 'note-toc-height';
const NOTE_TOC_SIZE_LIMITS = {
  horizontal: { key: NOTE_TOC_WIDTH_KEY, field: 'width', def: 200, min: 140, max: 420 },
  vertical: { key: NOTE_TOC_HEIGHT_KEY, field: 'height', def: 160, min: 80, max: 360 },
};

function _noteTocFileIdentity() {
  const pc = window.GBEditorHost?.element('page-content') || document.getElementById('page-content');
  const identity = pc?.dataset?.documentKey || pc?.dataset?.assetId || pc?.dataset?.path
    || (typeof state !== 'undefined' ? state.currentPagePath : '');
  return String(identity || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function _readNoteTocFileState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOTE_TOC_FILE_STATE_KEY) || 'null');
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') return parsed;
  } catch (_) {}
  return { version: 1, legacyMigrated: false, files: {} };
}

function _writeNoteTocFileState(store) {
  try { localStorage.setItem(NOTE_TOC_FILE_STATE_KEY, JSON.stringify(store)); }
  catch (_) {
    if (typeof showStatus === 'function') showStatus('目次の表示設定を保存できませんでした。この端末の保存容量と保存権限を確認してください。今回の表示だけ切り替えています', true);
  }
}

function _noteTocCurrentPreferences() {
  const identity = _noteTocFileIdentity();
  if (!identity) return {};
  const store = _readNoteTocFileState();
  let entry = store.files[identity];
  if (!entry) {
    entry = {};
    // 旧版のアプリ全体設定は、アップグレード後に最初に開いた文書へだけ移す。
    // 以後の新規文書へ同じ値を複製すると、再び実質的な全体設定になるため行わない。
    if (!store.legacyMigrated) {
      const legacyVisible = localStorage.getItem('note-toc-visible');
      const legacyWidth = parseInt(localStorage.getItem(NOTE_TOC_WIDTH_KEY) || '', 10);
      const legacyHeight = parseInt(localStorage.getItem(NOTE_TOC_HEIGHT_KEY) || '', 10);
      if (legacyVisible !== null) entry.visible = legacyVisible === '1';
      if (Number.isFinite(legacyWidth)) entry.width = legacyWidth;
      if (Number.isFinite(legacyHeight)) entry.height = legacyHeight;
      store.legacyMigrated = true;
    }
    store.files[identity] = entry;
    _writeNoteTocFileState(store);
  }
  return { ...entry };
}

function _updateNoteTocCurrentPreferences(values) {
  const identity = _noteTocFileIdentity();
  if (!identity) return {};
  const store = _readNoteTocFileState();
  const entry = { ...(store.files[identity] || {}), ...(values || {}), updatedAt: Date.now() };
  store.version = 1;
  store.legacyMigrated = true;
  store.files[identity] = entry;
  const identities = Object.keys(store.files);
  if (identities.length > NOTE_TOC_FILE_STATE_LIMIT) {
    identities.sort((a, b) => Number(store.files[b]?.updatedAt || 0) - Number(store.files[a]?.updatedAt || 0));
    identities.slice(NOTE_TOC_FILE_STATE_LIMIT).forEach(key => { delete store.files[key]; });
  }
  _writeNoteTocFileState(store);
  return { ...entry };
}

window.MeldexNoteTocPreferences = Object.freeze({
  storageKey: NOTE_TOC_FILE_STATE_KEY,
  identity: _noteTocFileIdentity,
  getCurrent: _noteTocCurrentPreferences,
  updateCurrent: _updateNoteTocCurrentPreferences,
});

function _noteTocIsVertical() {
  return typeof MeldexNoteWritingMode !== 'undefined' && MeldexNoteWritingMode.isActive();
}

function _noteTocSizeSpec() {
  return _noteTocIsVertical() ? NOTE_TOC_SIZE_LIMITS.vertical : NOTE_TOC_SIZE_LIMITS.horizontal;
}

function _noteTocSavedSize(spec) {
  const saved = Number(_noteTocCurrentPreferences()[spec.field]);
  return Number.isFinite(saved) ? Math.max(spec.min, Math.min(spec.max, saved)) : spec.def;
}

function _applyNoteTocSize(toc, size, vertical) {
  if (vertical) {
    toc.style.width = '';
    toc.style.height = size + 'px';
  } else {
    toc.style.height = '';
    toc.style.width = size + 'px';
  }
  toc.style.flexBasis = size + 'px';
}

function syncNoteTocLayout() {
  const toc = window.GBEditorHost?.element('note-toc') || document.getElementById('note-toc');
  const handle = window.GBEditorHost?.element('note-toc-resize') || document.getElementById('note-toc-resize');
  if (!toc || !handle) return;
  const visible = toc.style.display !== 'none';
  handle.style.display = visible ? '' : 'none';
  if (!visible) return;
  const vertical = _noteTocIsVertical();
  const spec = vertical ? NOTE_TOC_SIZE_LIMITS.vertical : NOTE_TOC_SIZE_LIMITS.horizontal;
  _applyNoteTocSize(toc, _noteTocSavedSize(spec), vertical);
}

function initNoteTocResize(root = document) {
  const toc = root.querySelector('[data-editor-local-id="note-toc"],#note-toc');
  const handle = root.querySelector('[data-editor-local-id="note-toc-resize"],#note-toc-resize');
  if (!toc || !handle) return;
  if (handle.dataset.noteTocResizeInitialized) return;
  handle.dataset.noteTocResizeInitialized = '1';
  handle.setAttribute('role', 'separator');
  // 縦書き時の向き・ラベルは MeldexNoteWritingMode.applyState() が付け替える
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', '目次幅を調整');
  handle.dataset.e2eId = handle.dataset.e2eId || 'note-toc-resize';
  if (!handle.hasAttribute('tabindex')) handle.tabIndex = 0;
  const applySize = (size) => {
    const vertical = _noteTocIsVertical();
    const spec = vertical ? NOTE_TOC_SIZE_LIMITS.vertical : NOTE_TOC_SIZE_LIMITS.horizontal;
    const next = Math.max(spec.min, Math.min(spec.max, Math.round(size)));
    _applyNoteTocSize(toc, next, vertical);
    _updateNoteTocCurrentPreferences({ [spec.field]: next });
    return next;
  };
  const currentSize = () => {
    const vertical = _noteTocIsVertical();
    const spec = vertical ? NOTE_TOC_SIZE_LIMITS.vertical : NOTE_TOC_SIZE_LIMITS.horizontal;
    const inline = parseFloat((vertical ? toc.style.height : toc.style.width) || '');
    if (inline) return inline;
    const rect = toc.getBoundingClientRect();
    const z = _getZoom();
    const measured = (vertical ? rect.height : rect.width) / z;
    return measured || _noteTocSavedSize(spec);
  };
  handle.addEventListener('pointerdown', (e) => {
    if (toc.style.display === 'none') return;
    e.preventDefault();
    const vertical = _noteTocIsVertical();
    const start = vertical ? e.clientY : e.clientX;
    const startSize = currentSize();
    const z = _getZoom();
    document.body.style.cursor = vertical ? 'row-resize' : 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev) => {
      const now = vertical ? ev.clientY : ev.clientX;
      applySize(startSize + (now - start) / z);
    };
    const onUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      applySize(currentSize());
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });
  handle.addEventListener('keydown', (e) => {
    if (toc.style.display === 'none') return;
    const vertical = _noteTocIsVertical();
    const spec = vertical ? NOTE_TOC_SIZE_LIMITS.vertical : NOTE_TOC_SIZE_LIMITS.horizontal;
    const decreaseKey = vertical ? 'ArrowUp' : 'ArrowLeft';
    const increaseKey = vertical ? 'ArrowDown' : 'ArrowRight';
    const current = currentSize();
    let next = current;
    if (e.key === decreaseKey) next = current - 16;
    else if (e.key === increaseKey) next = current + 16;
    else if (e.key === 'Home') next = spec.min;
    else if (e.key === 'End') next = spec.max;
    else return;
    e.preventDefault();
    applySize(next);
  });
}

// ノート本文の共通イベント配線（ホイール縦書きスクロール・縦書き矢印キー読替・
// Ctrl+Kリンク挿入・IME合成中フラグ・blur時ドラフトflush・クリップボード貼り付け）。
// 元は document.getElementById('page-content') へ1回だけ直接 addEventListener する
// 形だったが、`this`/引数で完結しているため関数化してそのまま使い回せる
// （ボードのリンクカード計画 Phase B-2: サブパネル専用ノートDOMにも同じ配線を行う）。
function _wireNoteEditableElement(pc) {
  if (!pc || pc._noteEditableWired) return;
  pc._noteEditableWired = true;
  MeldexNoteDomTracker.attach(pc);
  pc.addEventListener('input', function(event) {
    const inputType = String(event.inputType || '');
    // 通常の追加入力で非空状態が空へ戻ることはないため、大きいノートの全文走査を避ける。
    if (this.dataset.noteEmpty !== 'false' || !inputType
        || inputType.startsWith('delete') || inputType.startsWith('history')) {
      _syncNoteEmptyPrompt(this);
    }
  });
  _syncNoteEmptyPrompt(pc);
  // 縦書きモード: マウスホイールで横スクロール
  pc.addEventListener('wheel', function(e) {
    if (e.ctrlKey) return; // Ctrl+ホイール: UIスケール変更に委譲
    if (!this.classList.contains('vertical-writing')) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      this.scrollLeft -= e.deltaY;
    }
  }, { passive: false });

  // 縦書き時のキー読み替え: 行の移動は Ctrl+↑↓ ではなく Ctrl+→← になる。
  // 縦書き(vertical-rl)では行が右から左へ進むので、右＝文書の手前（上に相当）、左＝後ろ（下に相当）。
  // シナリオ側（gb-scriptnote-editor.part02.js の「Ctrl+上下: 行入れ替え（縦書き時はCtrl+右/左）」）
  // と同じ割り当てにそろえる。ショートカット定義そのもの（gb-shortcuts.part01.js）は
  // カスタム設定との互換のため変更せず、ここで先に処理して中央ハンドラを抜けさせる。
  pc.addEventListener('keydown', function(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (typeof MeldexNoteWritingMode === 'undefined' || !MeldexNoteWritingMode.isVertical(this)) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const shortcutId = e.key === 'ArrowRight' ? 'note.moveUp' : 'note.moveDown';
      if (typeof runMeldexShortcutById === 'function' && runMeldexShortcutById(shortcutId, e)) return;
      e.preventDefault();
      if (typeof moveBlock === 'function') moveBlock(e.key === 'ArrowRight' ? 'up' : 'down');
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // 縦書きでは上下は行の移動にならないため、中央ハンドラへ渡さない
      e.preventDefault();
    }
  });

  // Ctrl+K: リンク挿入モーダル
  pc.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      const sel = window.getSelection();
      const range = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
      showLinkInsertModal(range);
    }
  });

  // 工程3項目7: IME変換中は保存用DOM整形（Markdown変換・ドラフト直列化）を
  // 走らせない。compositionend後にまとめて1回だけ処理する（既存の
  // pc.onblur・_runNoteAutoSaveの挙動自体は変更しない。ここで制御するのは
  // ドラフト予約のタイミングだけ）。
  pc.addEventListener('compositionstart', function() {
    this._noteComposing = true;
  });
  pc.addEventListener('compositionend', function() {
    this._noteComposing = false;
    _scheduleNoteDraftReservation(this);
  });

  // 工程3項目4: ドラフト退避はblur時に即時flushする。既存のpc.onblur
  // （ネットワーク保存）とは独立した経路であり、onblurプロパティの代入とは
  // 別にaddEventListenerで追加する（既存のblur処理関数自体は変更しない）。
  pc.addEventListener('blur', function() {
    _flushNoteDraftReservation(this, { ignoreComposing: true });
  });

  _wireNotePasteHandler(pc);
}

_wireNoteEditableElement(document.getElementById('page-content'));
window.addEventListener('meldex:file-locks-updated', () => {
  document.querySelectorAll('[data-meldex-note-editor][data-path]').forEach(editor => {
    if (editor.dataset.loadFailed === '1' || editor.dataset.loadPending === '1') return;
    const blocked = typeof getItemDropboxProtectionLabel === 'function' && getItemDropboxProtectionLabel(editor.dataset.path);
    if (blocked && editor.contentEditable === 'true') {
      editor.dataset.dropboxPreviousEditable = editor.contentEditable;
      editor.contentEditable = 'false';
    } else if (!blocked && editor.dataset.dropboxPreviousEditable) {
      editor.contentEditable = editor.dataset.dropboxPreviousEditable;
      delete editor.dataset.dropboxPreviousEditable;
    }
  });
});

// 工程3項目4: 非表示化・終了前もドラフト退避を即時flushする（IndexedDBドラフト
// だけを対象にした保険。ネットワーク自動保存の終了前flush＝
// flushPendingEditorAutosave の既存のbeforeunload配線とは別経路）。
if (!document._noteDraftFlushGlobalListenersAttached) {
  document._noteDraftFlushGlobalListenersAttached = true;
  const _flushCurrentNoteDraftReservation = () => {
    const pc = document.getElementById('page-content');
    if (pc) _flushNoteDraftReservation(pc, { ignoreComposing: true });
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) _flushCurrentNoteDraftReservation();
  });
  window.addEventListener('pagehide', _flushCurrentNoteDraftReservation);
  window.addEventListener('beforeunload', _flushCurrentNoteDraftReservation);
}

function _rangeBelongsToEditable(el, range) {
  if (!el || !range) return false;
  const node = range.commonAncestorContainer;
  const root = node?.nodeType === 1 ? node : node?.parentElement;
  return !!(root && (root === el || el.contains(root)));
}

function _captureEditableSelection(el) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0).cloneRange();
  return _rangeBelongsToEditable(el, range) ? range : null;
}

function _restoreEditableRange(el, range) {
  if (!_rangeBelongsToEditable(el, range)) return false;
  try {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  } catch {
    return false;
  }
}

function _editableRangeFromPoint(el, x, y) {
  let range = null;
  if (document.caretRangeFromPoint) {
    range = document.caretRangeFromPoint(x, y);
  } else if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos) {
      range = document.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
    }
  }
  if (!_rangeBelongsToEditable(el, range)) {
    range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
  }
  const start = range.startContainer?.nodeType === 1 ? range.startContainer : range.startContainer?.parentElement;
  const island = start?.closest?.('[contenteditable="false"]');
  if (island && island !== el && el.contains(island)) {
    const rect = island.getBoundingClientRect();
    const vertical = !!globalThis.MeldexNoteWritingMode?.isVertical?.(el);
    const before = vertical ? x > rect.left + rect.width / 2 : y < rect.top + rect.height / 2;
    if (before) range.setStartBefore(island);
    else range.setStartAfter(island);
    range.collapse(true);
  }
  return range;
}

function _safeAutoLinkPasteHtml(html) {
  const tmp = document.createElement('template');
  tmp.innerHTML = html;
  const blockTags = new Set(['P', 'DIV', 'SECTION', 'ARTICLE']);
  const preservedTags = new Set(['BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'CODE',
    'UL', 'OL', 'LI', 'B', 'STRONG', 'I', 'EM', 'U', 'S']);
  const walk = (node) => {
    if (node.nodeType === 3) return esc(node.textContent || '');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    if (tag === 'BR') return '<br>';
    if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'TEMPLATE'].includes(tag)
      || node.matches('._nl-id,.callout-icon,.heading-icon')) return '';
    if (node.classList?.contains('auto-link') && node.dataset?.path) {
      const label = node.textContent || node.dataset.path;
      return `<span class="auto-link" data-path="${esc(node.dataset.path)}" style="color:var(--accent);text-decoration:underline;cursor:pointer;">${esc(label)}</span>`;
    }
    const inner = [...node.childNodes].map(walk).join('');
    if (node.classList.contains('callout-block')) {
      const type = ['info', 'warning', 'danger', 'success'].find(key => node.classList.contains('callout-' + key)) || 'info';
      const body = node.querySelector(':scope > .callout-body');
      const contents = body ? [...body.childNodes].map(walk).join('') : inner;
      return `<div class="callout-block callout-${type}" contenteditable="false"><span class="callout-icon" contenteditable="false">ⓘ</span><div class="callout-body" contenteditable="true">${contents || '<br>'}</div></div>`;
    }
    if (preservedTags.has(tag)) return `<${tag.toLowerCase()}>${inner || '<br>'}</${tag.toLowerCase()}>`;
    return blockTags.has(tag) ? `<div>${inner || '<br>'}</div>` : inner;
  };
  return [...tmp.content.childNodes].map(walk).join('');
}

function _readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (ev) => resolve(ev.target.result);
    reader.onerror = () => reject(reader.error || new Error('file read failed'));
    reader.readAsDataURL(file);
  });
}

function _insertHtmlAtEditableRange(el, range, html) {
  el.focus({ preventScroll: true });
  const restored = _restoreEditableRange(el, range);
  const before = el.innerHTML;
  document.execCommand('insertHTML', false, html);
  // ブラウザの挿入は、条件によって何もせずに終わることがある（画像の直後へ続けて貼った時など）。
  // そのままだと保存した画像が本文に入らず、利用者には何も起きないように見えるので、直接入れる。
  if (restored && el.innerHTML === before) {
    const fallback = _insertHtmlFragmentAtRange(el, range, html);
    if (fallback) return fallback;
  }
  return _captureEditableSelection(el) || range;
}

function _insertHtmlFragmentAtRange(el, range, html) {
  if (!_rangeBelongsToEditable(el, range)) return null;
  if (typeof _pushCustomUndo === 'function') _pushCustomUndo(el);
  const target = range.cloneRange();
  const startEl = target.startContainer.nodeType === 1 ? target.startContainer : target.startContainer.parentElement;
  const island = startEl?.closest?.('[contenteditable="false"]');
  if (island && island !== el && el.contains(island)) {
    target.setStartAfter(island);
    target.collapse(true);
  } else {
    target.deleteContents();
  }
  const fragment = target.createContextualFragment(html);
  const last = fragment.lastChild;
  if (!last) return null;
  target.insertNode(fragment);
  const after = document.createRange();
  after.setStartAfter(last);
  after.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(after);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return after;
}

// 貼り付け・ドロップした動画の初期サイズの上限。
// 「正方形に収めたときの一辺」が本文の行幅のこの割合に収まるようにする。
// 幅だけを基準にすると、同じ面積でも縦長の絵が横長の絵よりずっと大きく見えてしまう。
const NOTE_MEDIA_INITIAL_SIZE_RATIO = 0.6;

function _noteSetImageSize(media, size, mode) {
  const image = media.querySelector('img');
  if (!image || !Number.isInteger(size) || size < 1 || size > 4096) return;
  media.dataset.imageSize = size;
  media.dataset.imageFit = mode === 'panel' ? 'panel' : 'fixed';
  image.style.width = '';
  image.style.height = '';
  media.style.setProperty('--note-image-size', size + 'px');
}

function _openNoteImageSizeDialog(media, button, restoreMediaControls) {
  const editor = media?.closest('[contenteditable="true"]');
  const image = media?.querySelector('img');
  if (!editor || !image || !window.GBUI?.createModal) return;
  const createField = (label, control) => {
    const field = document.createElement('label');
    field.className = 'gb-field';
    const caption = document.createElement('span');
    caption.className = 'gb-label';
    caption.textContent = label;
    field.append(caption, control);
    return field;
  };
  const size = document.createElement('input');
  size.className = 'gb-input';
  size.type = 'number';
  size.min = '1';
  size.max = '4096';
  size.required = true;
  size.value = media.dataset.imageSize || String(Math.min(4096, image.width || 256));
  const fit = document.createElement('select');
  fit.className = 'gb-select';
  fit.add(new Option('一定サイズ', 'fixed'));
  fit.add(new Option('パネルの幅に合わせる', 'panel'));
  fit.value = media.dataset.imageFit || 'fixed';
  size.disabled = fit.value === 'panel';
  fit.addEventListener('change', () => { size.disabled = fit.value === 'panel'; });
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'gb-btn gb-btn-primary';
  apply.textContent = '適用';
  apply.dataset.e2eId = 'note-image-size-apply';
  const identity = editor.dataset.path || editor.dataset.entityPath || '';
  const stillCurrent = () => media.isConnected && editor.contains(media)
    && identity === (editor.dataset.path || editor.dataset.entityPath || '');
  const dialog = window.GBUI.createModal({
    id: 'note-image-size-dialog',
    title: '画像の表示サイズ',
    body: [createField('表示方法', fit), createField('正方形の一辺 (px)', size)],
    footer: [apply],
    resizable: false,
    initialFocus: fit,
    returnFocus: button,
    onClose: () => { if (stillCurrent()) restoreMediaControls(media, { focusControls: true }); },
  });
  apply.addEventListener('click', () => {
    if (!stillCurrent()) { dialog.close(); return; }
    if (!size.reportValidity()) return;
    const pixels = size.valueAsNumber;
    const side = size.disabled && (!Number.isInteger(pixels) || pixels < 1 || pixels > 4096)
      ? Number(media.dataset.imageSize || 256)
      : pixels;
    if (Number(media.dataset.imageSize) === side && media.dataset.imageFit === fit.value) {
      dialog.close();
      return;
    }
    if (typeof _pushCustomUndo === 'function') _pushCustomUndo(editor);
    _noteSetImageSize(media, side, fit.value);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    // 適用の直後にパネル幅を変えて編集面が組み直されても、変更を保存できるようにする。
    if (window._pendingNoteAutoSavePc === editor) void flushPendingEditorAutosave();
    dialog.close();
  });
  dialog.open();
}

// 本文の「行が伸びる方向」の内寸。横書きなら内容の幅、縦書きなら内容の高さ。
function _noteEditorInlineSize(editable) {
  if (!editable || typeof editable.getBoundingClientRect !== 'function') return 0;
  const vertical = !!(window.MeldexNoteWritingMode && window.MeldexNoteWritingMode.isVertical(editable));
  let cs = null;
  try { cs = getComputedStyle(editable); } catch (_) { /* 計測不能時はパディング0扱い */ }
  const rect = editable.getBoundingClientRect();
  const z = _getZoom();
  const pad = (a, b) => (cs ? (parseFloat(cs[a]) || 0) + (parseFloat(cs[b]) || 0) : 0);
  return vertical
    ? Math.max(0, rect.height / z - pad('paddingTop', 'paddingBottom'))
    : Math.max(0, rect.width / z - pad('paddingLeft', 'paddingRight'));
}

// 挿入直後の画像を正方形に収め、動画には元の縦横比で初期サイズを与える。
function _applyInitialEmbeddedMediaSize(editable, media) {
  const el = media && media.querySelector ? media.querySelector('img, video') : null;
  if (!el || el.style.width) return; // 既に幅が決まっているもの（保存値の復元等）は触らない
  if (el.tagName === 'IMG') {
    _noteSetImageSize(media, 256, 'fixed');
    if (typeof _scopedNoteUndoState === 'function' && typeof _syncScopedNoteUndoState === 'function') {
      const scoped = _scopedNoteUndoState(editable);
      if (scoped) _syncScopedNoteUndoState(editable, scoped, scoped.kind);
    }
    return;
  }
  const apply = () => {
    if (!el.isConnected || el.style.width) return;
    const natW = el.naturalWidth || el.videoWidth || 0;
    const natH = el.naturalHeight || el.videoHeight || 0;
    if (!natW || !natH) return;
    const avail = _noteEditorInlineSize(editable);
    if (!avail) return;
    const cap = avail * NOTE_MEDIA_INITIAL_SIZE_RATIO;
    const longest = Math.max(natW, natH);
    const width = longest > cap ? natW * (cap / longest) : natW;
    el.style.width = Math.max(1, Math.round(width)) + 'px';
    el.style.height = 'auto';
    // 読込後の初期サイズは貼り付け・ドロップそのものの一部。
    // 入力通知で別の履歴を増やすと、1回の取り消しでは画像を消せなくなる。
    if (typeof _scopedNoteUndoState === 'function' && typeof _syncScopedNoteUndoState === 'function') {
      const scoped = _scopedNoteUndoState(editable);
      if (scoped) _syncScopedNoteUndoState(editable, scoped, scoped.kind);
    }
    // 幅は ![alt|w=NNN](...) として保存される（保存経路は既存のまま）
    editable.dispatchEvent(new Event('input', { bubbles: true }));
  };
  if (el.tagName === 'VIDEO') {
    if (el.readyState >= 1) apply();
    else el.addEventListener('loadedmetadata', apply, { once: true });
  } else if (el.complete && el.naturalWidth) {
    apply();
  } else {
    el.addEventListener('load', apply, { once: true });
  }
}

// 埋め込みメディアのHTMLを挿入し、読み込み完了後に初期サイズを与える。
// insertHTML は挿入ノードを返さないため、目印属性を付けてから拾う。
function _insertEmbeddedMediaHtml(el, range, innerHtml, attrs) {
  const html = `<div class="embed-media" contenteditable="false" ${attrs} data-media-init="1">${innerHtml}</div>`;
  const nextRange = _insertHtmlAtEditableRange(el, range, html);
  const insertedPaths = [];
  el.querySelectorAll('.embed-media[data-media-init]').forEach((media) => {
    delete media.dataset.mediaInit;
    if (media.dataset.path) insertedPaths.push(media.dataset.path);
    _applyInitialEmbeddedMediaSize(el, media);
    window.MeldexImageLoading?.trackAll?.(media, { host: media });
  });
  _noteFillInsertedMediaRefIds(el, insertedPaths);
  return nextRange;
}

// M-026: 挿入した画像・動画に、元ファイルの参照の番号（Dropboxの番号）を足す。保存の形は
// ![名前|path=…|id=id:…](…)（番号はパスの直後）。分からなければパスだけのまま。
// 挿入の後に1回だけ引く（デスクトップ版は端末内の写しで通信0回。Cloud版は覚えた番号なら0回、無ければ1件1回）。
// 保存の予約はしない（挿入で始まった保存か、次の保存で番号も書かれる）。開いただけのノートには使わない。
function _noteFillInsertedMediaRefIds(root, paths) {
  const ids = window.MeldexReferenceIds;
  const wanted = [...new Set((paths || []).map(path => String(path || '')).filter(Boolean))];
  if (!root?.querySelectorAll || !wanted.length || typeof ids?.lookupIds !== 'function') return Promise.resolve(0);
  const documentPath = root.dataset?.path || root.dataset?.entityPath || '';
  const loadSeq = root._openPageLoadSeq;
  return ids.lookupIds(wanted, { fetch: true }).then((found) => {
    // 引いている間に別のノートへ切り替わったら触らない（そのノートを変えたことにしない）
    if ((root.dataset?.path || root.dataset?.entityPath || '') !== documentPath || root._openPageLoadSeq !== loadSeq) return 0;
    let filled = 0;
    root.querySelectorAll('.embed-media[data-path]').forEach((media) => {
      const id = found[media.dataset.path];
      if (media.dataset.refId || !wanted.includes(media.dataset.path) || !ids.isDropboxId(id)) return;
      media.dataset.refId = id;
      filled += 1;
    });
    // 本文の直列化の控えだけを捨てる（次の保存が番号を含めて書く）
    if (filled && typeof _bumpNoteEditorRevision === 'function') _bumpNoteEditorRevision(root);
    return filled;
  }).catch(() => 0);
}

function _embeddedMediaHtmlForFile(fileName, linkUrl, kind) {
  if (kind === 'video') return `<video src="${esc(linkUrl)}" controls></video>`;
  return `<img data-meldex-image-source="${esc(linkUrl)}" alt="${esc(fileName)}">`;
}

function _insertUploadedFileAtRange(el, range, file, res) {
  const rawPath = res.path || file.name;
  const linkUrl = API_BASE + '/file-raw?path=' + encodeURIComponent(rawPath);
  const attrs = `data-path="${esc(rawPath)}" data-name="${esc(file.name)}"`;
  if (file.type.startsWith('image/') || MeldexDnD.inferNodeType(file.name) === 'image') {
    return _insertEmbeddedMediaHtml(el, range, _embeddedMediaHtmlForFile(file.name, linkUrl, 'image'), attrs);
  }
  if (file.type.startsWith('video/')) {
    return _insertEmbeddedMediaHtml(el, range, _embeddedMediaHtmlForFile(file.name, linkUrl, 'video'), `${attrs} data-type="video"`);
  }
  return _insertHtmlAtEditableRange(el, range, `<a href="${esc(linkUrl)}">${esc(file.name)}</a> `);
}

async function _insertDroppedFileAtRange(el, range, file, dir) {
  const path = el.dataset?.path || el.dataset?.entityPath;
  const generation = el._openPageLoadSeq;
  const isCurrent = () => (el.dataset?.path || el.dataset?.entityPath) === path
    && el._openPageLoadSeq === generation && el.isContentEditable;
  const [res] = await MeldexDnD.uploadFiles([file], dir, { source: 'note-drop' });
  if (!res?.ok) throw new Error(res?.error || 'ファイルを保存できませんでした');
  return isCurrent() ? _insertUploadedFileAtRange(el, range, file, res) : range;
}

// 利用者向けの失敗理由。サーバー/各処理が用意した日本語の説明だけを使い、
// 内部の英語エラー文（プログラム上の名前を含み得る）は代わりの説明へ置き換える。
function _noteUserFacingReason(error, fallback) {
  const fb = fallback || '原因を確認できませんでした';
  const raw = error?.userMessage || (typeof error === 'string' ? error : error?.message) || '';
  const text = String(raw || '').trim();
  if (!text || !/[ぁ-ゖァ-ヺ一-龯]/.test(text)) return fb;
  return text;
}

// OS由来の貼付ファイルを保存して挿入する。保存できなかった場合は、例外でも
// 応答の ok:false でも、理由つきで失敗を表示する（旧実装は ok:false を無言で無視）。
async function _pasteNoteClipboardFile(editor, pastedFile) {
  const isVideo = pastedFile.type.startsWith('video/');
  const pasteRange = _captureEditableSelection(editor);
  const currentPath = editor.dataset.path || state.currentPagePath;
  const generation = editor._openPageLoadSeq;
  const isCurrent = () => editor.dataset.path === currentPath
    && editor._openPageLoadSeq === generation && editor.isContentEditable;
  if (!currentPath) {
    showStatus('ファイルを貼り付けられませんでした: 保存先のノートが決まっていません', true);
    return false;
  }
  const dir = currentPath.substring(0, currentPath.lastIndexOf('/'));
  const pending = _showNoteIntakeCard(editor, pasteRange, pastedFile.name);
  try {
    if (!isCurrent()) return false;
    const isImage = pastedFile.type.startsWith('image/');
    const fname = pastedFile.name || ('paste-' + Date.now() + (isVideo ? '.mp4' : isImage ? '.png' : '.bin'));
    const uploadFile = pastedFile.name ? pastedFile : new File([pastedFile], fname, { type: pastedFile.type });
    const [res] = await MeldexDnD.uploadFiles([uploadFile], dir, { source: 'note-paste' });
    if (!res?.ok || !res.path) {
      showStatus('ファイルの貼り付けに失敗しました: '
        + _noteUserFacingReason(res?.error, 'ファイルを保存できませんでした'), true);
      return false;
    }
    if (!isCurrent()) return false;
    _insertUploadedFileAtRange(editor, pasteRange, uploadFile, res);
    return true;
  } catch (err) {
    console.warn('[note] 貼り付けファイルの保存に失敗しました', err);
    showStatus('ファイルの貼り付けに失敗しました: '
      + _noteUserFacingReason(err, 'ファイルを保存できませんでした'), true);
    return false;
  } finally {
    pending?.remove();
  }
}

function _showNoteIntakeCard(editor, range, name) {
  const rect = range?.getClientRects()?.[0] || editor.getBoundingClientRect();
  return window.MeldexImageLoading?.showPendingCardAt?.(name, rect.left, rect.bottom);
}

// クリップボード貼り付け: テキスト + 画像対応
// クリップボード貼り付け: テキスト + 画像/動画対応（_wireNoteEditableElement から配線）
function _wireNotePasteHandler(pc) {
  window.MeldexNoteBlockTypes?.trackCodeCounts?.(pc);
  const blockSelector = 'blockquote,h1,h2,h3,h4,h5,h6,pre,.callout-block';
  const noteBlocksMime = 'application/x-meldex-note-blocks';
  let plainPaste = false;
  pc.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') plainPaste = event.shiftKey;
  });
  pc.addEventListener('keyup', event => {
    if (event.key.toLowerCase() === 'v') plainPaste = false;
  });
  pc.addEventListener('copy', event => {
    const selection = window.getSelection();
    if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!pc.contains(range.startContainer) || !pc.contains(range.endContainer)) return;
    const fragment = document.createElement('div');
    fragment.appendChild(range.cloneContents());
    const start = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const enclosing = start?.closest(blockSelector);
    if (enclosing?.contains(range.endContainer) && pc.contains(enclosing)) {
      const row = enclosing.cloneNode(false);
      const originalBody = enclosing.querySelector('.callout-body,.quote-body,code');
      const body = originalBody?.contains(range.startContainer) && originalBody.contains(range.endContainer)
        ? originalBody.cloneNode(false) : row;
      if (body !== row) row.appendChild(body);
      body.append(...fragment.childNodes);
      fragment.appendChild(row);
    }
    if (!fragment.querySelector(blockSelector)) return;
    const html = _safeAutoLinkPasteHtml(fragment.innerHTML);
    event.preventDefault();
    event.clipboardData.setData('text/plain', selection.toString());
    event.clipboardData.setData('text/html', html);
    event.clipboardData.setData(noteBlocksMime, html);
  });
  pc.addEventListener('input', event => {
    if (event.isComposing || event.inputType !== 'insertText' || !/\s$/.test(event.data || '')) return;
    const range = window.getSelection()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
    if (range?.collapsed && pc.contains(range.startContainer)) {
      const block = _notePasteBlock(pc, range.startContainer);
      if (/[\\/]/.test(block.textContent)) _decorateNotePastedBlocks(pc, block);
    }
  });
  function _upgradeNoteFileEmbedLines(editable) {
    const api = window.MeldexNoteFileEmbed;
    if (!editable || !editable.isContentEditable || !api?.LINE_RE || !api.parseTarget) return 0;
    let count = typeof api.upgradeTextLines === 'function' ? api.upgradeTextLines(editable) : 0;
    editable.querySelectorAll('section.heading-section').forEach(sec => {
      [...sec.children].forEach(child => {
        if (child.classList?.contains('meldex-file-embed') || child.children.length > 1) return;
        const match = String(child.textContent || '').match(api.LINE_RE);
        const target = match ? api.parseTarget(match[1]) : null;
        if (!target) return;
        const host = document.createElement('div');
        host.className = 'meldex-file-embed';
        host.setAttribute('contenteditable', 'false');
        host.dataset.embedSource = match[1].trim();
        host.dataset.embedPath = target.path;
        host.dataset.embedKind = api.kindForPath ? api.kindForPath(target.path) : 'file';
        if (target.size) host.dataset.embedSize = String(target.size);
        const fallback = document.createElement('a');
        fallback.className = 'meldex-file-embed-fallback';
        fallback.setAttribute('href', target.path);
        fallback.textContent = target.path.split('/').pop() || target.path;
        host.appendChild(fallback);
        child.replaceWith(host);
        api.hydrateElement?.(host);
        count++;
      });
    });
    return count;
  }
  pc.addEventListener('paste', async function(e) {
  if (!this.isContentEditable) return;
  const cd = e.clipboardData;
  if (!cd) return;
  const textOnly = plainPaste;
  plainPaste = false;
  if (textOnly) e.stopPropagation();
  if (!textOnly && window.MeldexNoteEmbedBlock?.MIME) {
    const rawEmbedText = cd.getData('text/plain') || '';
    if (cd.getData(window.MeldexNoteEmbedBlock.MIME) || window.MeldexNoteEmbedSerializer?.parseMarkdown?.(rawEmbedText)?.[0]?.editable) {
      return;
    }
  }

  // OS由来のファイルが含まれている場合は、形式を限定せず汎用保管庫へ保存して挿入する。
  const pastedFile = !textOnly && [...cd.files][0];
  if (pastedFile) {
    if (this.dataset.standaloneFileInput === '1') return;
    e.preventDefault();
    await _pasteNoteClipboardFile(this, pastedFile);
    return;
  }

  // auto-link を含むHTMLの場合はリッチ貼り付け
  const html = textOnly ? '' : cd.getData(noteBlocksMime) || cd.getData('text/html');
  if (html && /auto-link|<blockquote\b|<h[1-6]\b|<pre\b|callout-block/i.test(html)) {
    e.preventDefault();
    const safeHtml = _safeAutoLinkPasteHtml(html);
    if (safeHtml.trim()) {
      document.execCommand('insertHTML', false, safeHtml);
      return;
    }
  }

  // テキスト: プレーンテキストとして挿入（HTML書式を除去）
  const text = cd.getData('text/plain');
  if (text) {
    e.preventDefault();
    const hasFileEmbedLine = !textOnly && !!window.MeldexNoteFileEmbed?.LINE_RE
      && text.split(/\r?\n/).some(line => window.MeldexNoteFileEmbed.LINE_RE.test(line));
    if (hasFileEmbedLine && typeof _pushCustomUndo === 'function') _pushCustomUndo(this);
    const pasteStartBlock = _notePasteBlock(this, window.getSelection()?.getRangeAt?.(0)?.startContainer);
    document.execCommand('insertText', false, text);
    if (hasFileEmbedLine && _upgradeNoteFileEmbedLines(this)) {
      this._customUndoInputPending = true;
      this.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // 貼り付けた語にも、このノートの設定どおりに自動リンク・自動ルビを付ける（2026-11-21）。
    if (!textOnly) _decorateNotePastedBlocks(this, pasteStartBlock);
    // 共有リンクだけを貼った時は、その場で動画・ポストの埋め込みを表示する（保存内容は変えない）
    if (/^\s*https?:\/\/\S+\s*$/.test(text)) {
      const editor = this;
      setTimeout(() => window.GBWebEmbeds?.decorate?.(editor), 0);
    }
  }
  });
}

// 貼り付けの範囲を含む本文のブロック（段落・見出し・リストの項目など）。本文の直下に文字がある時は本文そのもの。
function _notePasteBlock(editor, node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  if (!el || !editor.contains(el)) return editor;
  const block = el.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,td,th,div');
  return block && block !== editor && editor.contains(block) ? block : editor;
}

// 貼り付けた範囲（貼り付け前のブロックからキャレットのあるブロックまで）に自動リンク・自動ルビを付ける。
// キャレットの位置は目印の要素で保ち、付け終えたら戻す（自動の装飾は保存されない）。
function _decorateNotePastedBlocks(editor, startBlock) {
  const path = editor?.dataset?.path || '';
  const layers = window.MeldexDisplayLayers;
  if (!path || typeof MeldexAutoLink === 'undefined' || typeof MeldexAutoLink.applyToDom !== 'function') return;
  const st = layers?.stateFor?.(path);
  if (!st || (!st.autoLinks && !st.autoRuby)) return;
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  const caret = sel.getRangeAt(0);
  const endBlock = _notePasteBlock(editor, caret.endContainer);
  const marker = document.createElement('span');
  marker.dataset.notePasteCaret = '1';
  caret.collapse(false);
  caret.insertNode(marker);
  const blocks = [];
  if (startBlock === editor || endBlock === editor || !startBlock?.isConnected) blocks.push(editor);
  else {
    for (let node = startBlock; node; node = node.nextElementSibling) {
      blocks.push(node);
      if (node === endBlock || node.contains(endBlock)) break;
    }
    if (!blocks.includes(endBlock) && !blocks.some(b => b.contains(endBlock))) blocks.push(endBlock);
  }
  try {
    blocks.forEach(block => MeldexAutoLink.applyToDom(block, path, { addresses: true }));
    window.MeldexNoteDisplaySettings?.refreshRubyNodes?.(editor);
  } finally {
    const range = document.createRange();
    if (marker.isConnected) {
      range.setStartBefore(marker);
      range.collapse(true);
      marker.remove();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
}

// ユニバーサルD&D: ノートビューへの挿入
// 埋め込みメディア フローティングコントロール
let _activeMedia = null;

// このコントロール群は右サイドバー等の独立した本文DOM（page-content以外）にも
// 使い回す（ボードのリンクカード計画 Phase B-2）。align/delete/resize後の自動保存
// トリガーは「今操作しているメディアの本当の持ち主」へ飛ばす必要があり、
// メインの#page-content決め打ちだと別の本文で編集していても常にメインが
// dirty扱いされてしまう。
function _activeMediaOwningEditor() {
  return _activeMedia?.closest?.('[contenteditable="true"]') || document.getElementById('page-content');
}

function _prepareEmbeddedMediaForControls(media) {
  if (!media) return;
  if (!media.dataset.e2eId) media.dataset.e2eId = 'note-embedded-media';
  if (!media.hasAttribute('tabindex')) media.tabIndex = 0;
  if (!media.hasAttribute('role')) media.setAttribute('role', 'group');
  // 子要素のネイティブ画像ドラッグではなく、保存情報を持つラッパーを移動する。
  media.draggable = true;
  media.querySelectorAll?.('img, video')?.forEach((item) => { item.draggable = false; });
  if (!media.hasAttribute('aria-label')) {
    media.setAttribute('aria-label', media.dataset.name ? `埋め込みメディア: ${media.dataset.name}` : '埋め込みメディア');
  }
}

function _prepareEmbeddedMediaControls(root) {
  root?.querySelectorAll?.('.embed-media')?.forEach(_prepareEmbeddedMediaForControls);
}

(function() {
  const controls = document.getElementById('media-float-controls');
  const resizeHandle = document.getElementById('media-resize-handle');
  if (!controls || !resizeHandle) return;

  // リサイズハンドルは旧実装では右下の1個だけだった。既存の要素はそのまま右下(se)として
  // 残し（IDと「右下をドラッグすると幅が変わる」既存契約を維持するため）、残り3隅を
  // 同じクラス名で複製する。クラスをコピーするので本体版・単独アプリ版どちらの見た目にも追従する。
  const MEDIA_RESIZE_CORNERS = ['nw', 'ne', 'sw', 'se'];
  resizeHandle.dataset.mediaResizeCorner = 'se';
  const resizeHandles = { se: resizeHandle };
  for (const corner of ['nw', 'ne', 'sw']) {
    const h = document.createElement('div');
    h.id = 'media-resize-handle-' + corner;
    h.className = resizeHandle.className;
    h.dataset.mediaResizeCorner = corner;
    h.dataset.e2eId = 'note-media-resize-' + corner;
    h.setAttribute('aria-hidden', 'true');
    document.body.appendChild(h);
    resizeHandles[corner] = h;
  }
  // 旧位置計算が付けたpopup用クラスの幅制約を引き継がない。
  Object.values(resizeHandles).forEach((h) => h.classList.remove('gb-popup-surface'));
  const eachResizeHandle = (fn) => MEDIA_RESIZE_CORNERS.forEach((c) => fn(resizeHandles[c], c));

  controls.setAttribute('aria-hidden', 'true');
  eachResizeHandle((h) => h.setAttribute('aria-hidden', 'true'));
  controls.querySelectorAll('[data-media-icon]').forEach(btn => {
    const icon = btn.dataset.mediaIcon;
    if (icon && typeof lucide === 'function') btn.innerHTML = lucide(icon, 14);
  });

  let _mediaHideTimer = null;
  let _dismissedMedia = null;

  function _cancelHideMedia() {
    clearTimeout(_mediaHideTimer);
  }

  function _hideMediaControls(options = {}) {
    const restoreTarget = options.restoreFocus ? _activeMedia : null;
    controls.classList.remove('visible');
    controls.setAttribute('aria-hidden', 'true');
    eachResizeHandle((h) => { h.classList.remove('visible'); h.setAttribute('aria-hidden', 'true'); });
    if (_activeMedia) delete _activeMedia.dataset.mediaControlsActive;
    _activeMedia = null;
    if (restoreTarget?.isConnected && typeof restoreTarget.focus === 'function') {
      _dismissedMedia = restoreTarget;
      try { restoreTarget.focus({ preventScroll: true }); } catch (_) { restoreTarget.focus(); }
    }
  }

  function _scheduleHideMedia() {
    clearTimeout(_mediaHideTimer);
    _mediaHideTimer = setTimeout(() => _hideMediaControls(), 200);
  }

  function _showMediaControls(media, options = {}) {
    if (!media) return;
    _cancelHideMedia();
    _prepareEmbeddedMediaForControls(media);
    if (_activeMedia && _activeMedia !== media) delete _activeMedia.dataset.mediaControlsActive;
    _activeMedia = media;
    _activeMedia.dataset.mediaControlsActive = '1';
    _positionMediaControls(media);
    controls.setAttribute('aria-hidden', 'false');
    eachResizeHandle((h) => h.setAttribute('aria-hidden', 'false'));
    if (options.focusControls) {
      const target = controls.querySelector('.active') || controls.querySelector('button');
      try { target?.focus?.({ preventScroll: true }); } catch (_) { target?.focus?.(); }
    }
  }

  function _isMediaControlTarget(target) {
    return !!(target?.closest?.('#media-float-controls') || target?.dataset?.mediaResizeCorner);
  }

  document.addEventListener('mouseover', (e) => {
    const media = e.target.closest('.embed-media');
    if (media) {
      if (media === _dismissedMedia) return;
      _showMediaControls(media);
      return;
    }
    // コントロール/リサイズ上にいる場合は維持
    if (_isMediaControlTarget(e.target)) return;
  });

  document.addEventListener('pointerdown', (e) => {
    const media = e.target?.closest?.('.embed-media');
    if (media) {
      _dismissedMedia = null;
      _showMediaControls(media);
      return;
    }
    if (_isMediaControlTarget(e.target)) return;
    if (_activeMedia) _scheduleHideMedia();
  });

  document.addEventListener('focusin', (e) => {
    const media = e.target?.closest?.('.embed-media');
    if (!media) return;
    if (media === _dismissedMedia) return;
    _showMediaControls(media);
  });
  document.addEventListener('focusout', (e) => {
    const media = e.target?.closest?.('.embed-media');
    if (!media || media !== _dismissedMedia) return;
    queueMicrotask(() => {
      if (!media.contains(document.activeElement)) _dismissedMedia = null;
    });
  });

  document.addEventListener('keydown', (e) => {
    const media = e.target?.closest?.('.embed-media');
    if (media && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      _dismissedMedia = null;
      _showMediaControls(media, { focusControls: true });
      return;
    }
    if (e.key === 'Escape' && (_isMediaControlTarget(e.target) || media) && _activeMedia) {
      e.preventDefault();
      _hideMediaControls({ restoreFocus: true });
    }
  });

  document.addEventListener('mouseout', (e) => {
    const related = e.relatedTarget;
    if (related && (related.closest('.embed-media') || related.closest('#media-float-controls') || related.id === 'media-resize-handle')) {
      _cancelHideMedia();
      return;
    }
    if (e.target.closest('.embed-media') === _dismissedMedia) _dismissedMedia = null;
    if (e.target.closest('.embed-media') || e.target.closest('#media-float-controls') || e.target.id === 'media-resize-handle') {
      _scheduleHideMedia();
    }
  });
  controls.addEventListener('mouseenter', _cancelHideMedia);
  eachResizeHandle((h) => h.addEventListener('mouseenter', _cancelHideMedia));
  controls.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      _hideMediaControls({ restoreFocus: true });
      return;
    }
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const buttons = Array.from(controls.querySelectorAll('button'));
    const current = buttons.indexOf(document.activeElement);
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const next = buttons[(current + dir + buttons.length) % buttons.length] || buttons[0];
    next?.focus?.();
  });

  // アラインメントボタン
  controls.querySelectorAll('[data-align]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!_activeMedia) return;
      const pc = _activeMediaOwningEditor();
      if (pc && typeof _pushCustomUndo === 'function') _pushCustomUndo(pc);
      const align = btn.dataset.align;
      controls.querySelectorAll('[data-align]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      // 論理プロパティで寄せる。縦書きでは「行の先頭寄せ＝上寄せ」になる。
      _activeMedia.style.marginLeft = '';
      _activeMedia.style.marginRight = '';
      if (align === 'left') { _activeMedia.style.marginInlineStart = '0'; _activeMedia.style.marginInlineEnd = 'auto'; }
      else if (align === 'right') { _activeMedia.style.marginInlineStart = 'auto'; _activeMedia.style.marginInlineEnd = '0'; }
      else { _activeMedia.style.marginInlineStart = 'auto'; _activeMedia.style.marginInlineEnd = 'auto'; }
      if (pc) pc.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  const imageSizeButton = document.createElement('button');
  imageSizeButton.type = 'button';
  imageSizeButton.dataset.mediaAction = 'image-size';
  imageSizeButton.dataset.e2eId = 'note-image-size';
  imageSizeButton.title = '画像の表示サイズ';
  imageSizeButton.setAttribute('aria-label', imageSizeButton.title);
  imageSizeButton.innerHTML = lucide('maximize2', 14);
  controls.querySelector('[data-media-action="delete"]').before(imageSizeButton);
  imageSizeButton.addEventListener('click', () => {
    _openNoteImageSizeDialog(_activeMedia, imageSizeButton, _showMediaControls);
  });

  // 削除ボタン
  controls.querySelector('[data-media-action="delete"]').addEventListener('click', async () => {
    const media = _activeMedia;
    if (!media) return;
    // remove()/_hideMediaControls() の前に持ち主を確定させる（後では_activeMediaが
    // nullになり、media自体もDOMから外れてclosest()が使えなくなるため）。
    const owningEditor = media.closest?.('[contenteditable="true"]') || document.getElementById('page-content');
    controls.classList.remove('visible');
    controls.setAttribute('aria-hidden', 'true');
    eachResizeHandle((h) => { h.classList.remove('visible'); h.setAttribute('aria-hidden', 'true'); });
    const ok = typeof cfConfirm === 'function'
      ? await cfConfirm('この埋め込みメディアを削除しますか？', { danger: true, okLabel: '削除' })
      : confirm('この埋め込みメディアを削除しますか？');
    if (!ok) {
      if (media.isConnected) _showMediaControls(media, { focusControls: true });
      return;
    }
    if (!media.isConnected) {
      _hideMediaControls();
      return;
    }
    if (owningEditor && typeof _pushCustomUndo === 'function') _pushCustomUndo(owningEditor);
    media.remove();
    _hideMediaControls();
    if (owningEditor) owningEditor.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // リサイズハンドル（四隅共通）
  // 隅ごとに符号を変えるので、どの角からでも「外へ引けば拡大／内へ引けば縮小」になる。
  eachResizeHandle((handleEl, corner) => {
    handleEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (!_activeMedia) return;
      const img = _activeMedia.querySelector('img, video');
      if (!img) return;
      const signX = corner.includes('e') ? 1 : -1;
      const signY = corner.includes('s') ? 1 : -1;
      // getBoundingClientRect / clientX は表示倍率が掛かった物理値、offsetWidth は論理値。
      // 旧実装は論理値へ物理差分をそのまま足しており、倍率100%以外でずれていた。
      const z = _getZoom();
      const startX = e.clientX, startY = e.clientY;
      const startW = img.offsetWidth, startH = img.offsetHeight;
      const aspect = startH > 0 ? startW / startH : 1;
      const media = _activeMedia;
      const owningEditor = _activeMediaOwningEditor();
      let resized = false;
      function onMove(ev) {
        if (ev.pointerId !== e.pointerId || !media.isConnected || _activeMedia !== media) return;
        const dx = signX * (ev.clientX - startX) / z;
        const dy = signY * (ev.clientY - startY) / z;
        // 縦横比を保ったまま、動きの大きい方の軸を採用する
        const delta = Math.abs(dx) >= Math.abs(dy * aspect) ? dx : dy * aspect;
        const width = Math.max(50, Math.round(startW + delta));
        if (!resized) {
          if (!delta) return;
          if (owningEditor && typeof _pushCustomUndo === 'function') _pushCustomUndo(owningEditor);
          resized = true;
        }
        if (media.dataset.imageSize) {
          _noteSetImageSize(media, Math.min(4096, width), 'fixed');
        } else {
          img.style.width = width + 'px';
          img.style.height = 'auto';
        }
        _positionMediaControls(_activeMedia);
      }
      function onUp(ev) {
        if (ev.pointerId !== e.pointerId) return;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onUp);
        // リサイズ完了 → 自動保存トリガー
        if (resized && owningEditor?.contains(media)) {
          owningEditor.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onUp);
    });
  });

  // メニューやポップアップが開いたらメディア操作を隠す。重なり順を下げるだけでは、
  // 将来 z-index が増えたときに同じ問題（ハンドルがメニューを突き抜ける）が再発する。
  const MEDIA_OVERLAY_SELECTOR = '.gb-context-menu, .gb-fmt-popup, .note-block-menu, .modal-overlay';
  document.addEventListener('pointerdown', (e) => {
    if (!_activeMedia) return;
    if (e.target?.closest?.(MEDIA_OVERLAY_SELECTOR)) _hideMediaControls();
  }, true);
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (_activeMedia && document.querySelector(MEDIA_OVERLAY_SELECTOR)) _hideMediaControls();
    }).observe(document.body, { childList: true });
  }
})();

function _positionMediaControls(media) {
  const controls = document.getElementById('media-float-controls');
  if (!controls || !media) return;
  const sizeButton = controls.querySelector('[data-media-action="image-size"]');
  if (sizeButton) sizeButton.hidden = !media.querySelector('img');
  const rect = media.getBoundingClientRect();
  const z = _getZoom();
  controls.classList.add('visible');
  const controlsWidth = controls.offsetWidth || 1;
  controls.style.left = (rect.right / z - controlsWidth - 4) + 'px';
  controls.style.top = (rect.top / z + 4) + 'px';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(controls);
  // 四隅のハンドル。メディアの外接矩形は組方向に関係なく物理矩形なので、
  // 四隅へ置くこと自体が縦書き対応を兼ねる（追加の分岐は要らない）。
  const corners = {
    nw: [rect.left, rect.top],
    ne: [rect.right, rect.top],
    sw: [rect.left, rect.bottom],
    se: [rect.right, rect.bottom],
  };
  Object.entries(corners).forEach(([corner, [x, y]]) => {
    const h = corner === 'se'
      ? document.getElementById('media-resize-handle')
      : document.getElementById('media-resize-handle-' + corner);
    if (!h) return;
    // hidden中はoffsetWidth=0、visible後は実寸になるため、旧実装は再クリック時に
    // 中心がずれていた。表示状態に依存しないCSS寸法で中心を固定する。
    h.classList.remove('gb-popup-surface');
    const half = (parseFloat(getComputedStyle(h).width) || 14) / 2;
    h.style.left = (x / z - half) + 'px';
    h.style.top = (y / z - half) + 'px';
    h.classList.add('visible');
  });
  // 現在のアラインメントを反映（旧ノートの物理マージンも読めるようにする）
  const ms = media.style;
  const start = ms.marginInlineStart || ms.marginLeft;
  const end = ms.marginInlineEnd || ms.marginRight;
  const isZero = (v) => v === '0px' || v === '0';
  controls.querySelectorAll('[data-align]').forEach(b => b.classList.remove('active'));
  if (isZero(start)) controls.querySelector('[data-align="left"]')?.classList.add('active');
  else if (isZero(end)) controls.querySelector('[data-align="right"]')?.classList.add('active');
  else controls.querySelector('[data-align="center"]')?.classList.add('active');
}

const NOTE_EMBEDDED_MEDIA_MIME = 'application/x-meldex-note-media';
let _draggedEmbeddedMedia = null;

function _isEditableBlockParent(editable, parent) {
  if (!parent || !editable) return false;
  if (parent === editable) return true;
  return parent.tagName === 'SECTION'
    && parent.classList.contains('heading-section')
    && editable.contains(parent);
}

function _topLevelEditableChild(editable, node) {
  let current = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  while (current?.parentElement && !_isEditableBlockParent(editable, current.parentElement)) {
    current = current.parentElement;
  }
  return _isEditableBlockParent(editable, current?.parentElement) ? current : null;
}

function _embeddedMediaDropBefore(editable, block, event) {
  const rect = block?.getBoundingClientRect?.();
  if (!rect) return true;
  let writingMode = '';
  try { writingMode = getComputedStyle(editable).writingMode || ''; } catch (_) { /* horizontal fallback */ }
  if (writingMode.startsWith('vertical')) {
    const midpoint = rect.left + rect.width / 2;
    return writingMode === 'vertical-lr' ? event.clientX < midpoint : event.clientX > midpoint;
  }
  return event.clientY < rect.top + rect.height / 2;
}

function _moveEmbeddedMediaAtDrop(editable, media, event, range) {
  if (!editable || !media?.isConnected || !editable.isContentEditable) return false;
  const sourceEditor = media.closest?.('[contenteditable="true"]');
  if (!sourceEditor) return false;
  const sourceParent = media.parentElement;
  const eventBlock = _topLevelEditableChild(editable, event.target);
  const rangeNode = range?.startContainer || range?.commonAncestorContainer;
  const block = eventBlock || _topLevelEditableChild(editable, rangeNode);
  if (block) {
    const sourceBlock = _topLevelEditableChild(sourceEditor, media);
    if (block === media || block === sourceBlock) return false;
  }
  if (typeof _pushCustomUndo === 'function') {
    _pushCustomUndo(sourceEditor);
    if (editable !== sourceEditor) _pushCustomUndo(editable);
  }
  if (block && block.parentElement) {
    block.parentElement.insertBefore(media, _embeddedMediaDropBefore(editable, block, event) ? block : block.nextSibling);
  } else {
    editable.appendChild(media);
  }
  // 旧Markdown由来の空行ラッパーだけを掃除し、文字を持つ行は残す。
  if (sourceParent && sourceParent !== sourceEditor
      && !(sourceParent.tagName === 'SECTION' && sourceParent.classList.contains('heading-section'))
      && sourceParent.isConnected
      && !sourceParent.textContent?.trim() && !sourceParent.querySelector('img,video,audio,.embed-media')) {
    sourceParent.remove();
  }
  _prepareEmbeddedMediaForControls(media);
  sourceEditor.dispatchEvent(new Event('input', { bubbles: true }));
  if (editable !== sourceEditor) editable.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

// 埋め込みメディアのダブルクリックでビューワーを開く
function _embeddedMediaType(media) {
  const tag = media?.querySelector('video,audio')?.tagName;
  if (tag === 'VIDEO') return 'video';
  if (tag === 'AUDIO') return 'audio';
  const ext = String(media?.dataset?.path || '').split('.').pop().toLowerCase();
  if (['mp4','mov','avi','webm'].includes(ext)) return 'video';
  if (['mp3','wav','ogg','flac'].includes(ext)) return 'audio';
  return 'image';
}

document.addEventListener('dblclick', (e) => {
  const media = e.target.closest('.embed-media');
  // 画像は押した時点で拡大表示を開く（ビューワーは右クリックメニューから）。ダブルクリックで開くのは動画・音声だけ
  if (media && media.dataset.path && _embeddedMediaType(media) !== 'image') {
    openMedia(media.dataset.name || '', media.dataset.path, _embeddedMediaType(media));
  }
});

function setupEditableDropHandler(el) {
  if (!el || el.dataset.meldexDropHandlerInstalled === '1') return;
  el.dataset.meldexDropHandlerInstalled = '1';
  el.addEventListener('dragover', (e) => {
    const types = Array.from(e.dataTransfer.types);
    if (MeldexDnD.isPanelDnD(types, e.ctrlKey) || !el.isContentEditable) {
      MeldexDnD.hideDropCaret(el);
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    if (types.includes(NOTE_EMBEDDED_MEDIA_MIME)) e.dataTransfer.dropEffect = 'move';
    else if (e.dataTransfer.effectAllowed !== 'move') e.dataTransfer.dropEffect = 'copy';
    // キャレット位置にドロップラインを表示
