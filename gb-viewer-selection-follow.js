/* ==============================
   gb-viewer-selection-follow.js: ビューワーと選択の追従（2026-12-01 利用者の依頼）

   1. 本体のどこかから画像をビューワーで開いた時、開く操作をした場所（フォルダパネルの項目など）が
      画面から消えてキーの受け手が無くなっていたら、表示したビューワーへキーの受け手を移す。
      以前はフォルダパネルのダブルクリックで開くと、矢印キーが本体側へ届いて何も起きず、
      「単体としてしか開かない」状態になっていた。フォルダツリー・ノートの入力欄など、
      見えている場所にキーの受け手がある時は奪わない。
   2. キーの受け手がフォルダツリー／フォルダパネルにある時、矢印キーで選択を動かすと、
      同じフォルダの画像を表示しているビューワー（メインパネル・サブパネル）も選択へ移る。
      ビューワーの中で表示を切り替えるだけで、読み込み直さない（必要最小限の再読み込み）。
      フォルダツリーの ← / → は従来どおり開閉・親へ移る操作に使い、↑ / ↓ の選択移動だけに追従する。
      フォルダパネルの右サイドバー「ビューワー」は従来どおりフォルダパネル側が切り替える。

   キーの優先: ビューワーにキーの受け手がある時はビューワーが前へ・次へを処理し、フォルダツリーは
   その表示に合わせて選択を移す（既存の現在ファイル通知）。フォルダツリー／フォルダパネルに
   キーの受け手がある時はそちらの選択移動を優先し、ビューワーが追従する。
   ============================== */
(function () {
  'use strict';

  const ARROWS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

  function isVisible(el) {
    return !!(el && el.isConnected && el.getClientRects().length);
  }

  function sceneOf(frame) {
    try { return frame.contentWindow?.MeldexViewerScene || null; } catch (_) { return null; }
  }

  // 追従させるビューワー（見えていて、右サイドバーの「ビューワー」以外のもの）。
  function followingViewerFrames() {
    return [...document.querySelectorAll('iframe')].filter(frame =>
      isVisible(frame) && !frame.closest('#gb-preview-pane') && sceneOf(frame));
  }

  // 追従で切り替えたビューワーからの現在ファイルの通知では、キーの受け手を移さない
  // （フォルダパネルの矢印キー操作を続けられるように）。
  const followedAt = new WeakMap();
  const FOLLOW_NOTICE_MS = 1000;

  function followSelection(path) {
    if (!path) return;
    followingViewerFrames().forEach(frame => {
      followedAt.set(frame, Date.now());
      try { void sceneOf(frame).goToPath?.(path); } catch (_) {}
    });
  }

  // ---- 1. 開いた直後のキーの受け手 ----
  function hostFocusIsLost() {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return true;
    if (active.tagName === 'IFRAME') return false;
    return !isVisible(active);
  }

  window.addEventListener('message', event => {
    if (event.data?.type !== 'viewer-current-file-changed') return;
    const frame = typeof _getTrustedEmbeddedMessageIframe === 'function' ? _getTrustedEmbeddedMessageIframe(event) : null;
    if (!frame || !isVisible(frame) || frame.closest('#gb-preview-pane')) return;
    if (Date.now() - (followedAt.get(frame) || 0) < FOLLOW_NOTICE_MS) return;
    // フォルダパネルを表示している間は、矢印キーはフォルダパネルの選択移動に使う（ビューワーは追従する）。
    if (typeof state !== 'undefined' && state.view === 'folder') return;
    if (!hostFocusIsLost()) return;
    try { frame.focus({ preventScroll: true }); } catch (_) {}
  });

  // ---- 2. フォルダツリー／フォルダパネルの選択移動への追従 ----
  function isTextTarget(target) {
    return !!target?.closest?.('input, textarea, select, [contenteditable="true"]');
  }

  function treeSelectedPath() {
    const node = typeof treeSelection !== 'undefined' ? treeSelection.lastClicked : null;
    const data = node?._nodeData;
    return data && data.type !== 'folder' ? String(data.path || '') : '';
  }

  function folderSelectedPath() {
    const item = typeof _folderSelected !== 'undefined' ? _folderSelected : null;
    return item && item.type !== 'folder' ? String(item.path || '') : '';
  }

  // 各部品の矢印キー処理が選択を動かした後に、その結果を読む（処理の順番に依存しない）。
  document.addEventListener('keydown', event => {
    if (!ARROWS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (isTextTarget(target)) return;
    let read = null;
    if (target?.closest?.('#tree-scroll-container')) {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      read = treeSelectedPath;
    } else if (typeof state !== 'undefined' && state.view === 'folder' && !target?.closest?.('#sidebar')) {
      read = folderSelectedPath;
    } else {
      return;
    }
    const before = read();
    setTimeout(() => {
      const after = read();
      if (after && after !== before) followSelection(after);
    }, 0);
  }, true);

  window.MeldexViewerSelectionFollow = Object.freeze({ followSelection, followingViewerFrames });
})();
