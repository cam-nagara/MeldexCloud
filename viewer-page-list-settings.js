/* 目次設定ポップアップ。設定要素のIDと変更イベントはviewer-page-list.jsと共有する。 */
(function () {
  'use strict';
  const toggle = document.getElementById('viewer-pages-settings-toggle');
  const popup = document.getElementById('viewer-pages-settings-popup');
  if (!toggle || !popup) return;
  const setOpen = open => {
    popup.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? '目次の設定を閉じる' : '目次の設定を開く');
    // 設定を開いている間は、ボタンのツールチップがポップアップの上に残らないようにする。
    if (open) {
      try { window.GBTooltip?.hide?.({ suppressUntilLeave: true }); } catch (_) { /* optional */ }
      toggle.title = '';
    } else {
      toggle.title = '目次の設定';
    }
  };
  const closeOnEscape = event => {
    if (event.key !== 'Escape' || popup.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    toggle.focus();
  };
  toggle.addEventListener('keydown', closeOnEscape, true);
  // 目次内のselectからのEscapeは、viewer-page-list.jsのpane listenerより先に消費する。
  popup.addEventListener('keydown', closeOnEscape, true);
  toggle.addEventListener('click', event => { event.stopPropagation(); setOpen(popup.hidden); });
  document.getElementById('viewer-pages-close')?.addEventListener('click', () => setOpen(false));
  document.getElementById('btn-page-list')?.addEventListener('click', () => setOpen(false));
  document.addEventListener('pointerdown', event => {
    if (!popup.hidden && !popup.contains(event.target) && event.target !== toggle && !toggle.contains(event.target)) {
      // Closing through the decorative header must not clear a reading selection.
      // Real controls and the document retain their normal pointer behavior.
      if (event.target.closest?.('.viewer-pages-header')
          && !event.target.closest('button,input,select,textarea,a,[contenteditable="true"]')) {
        event.preventDefault();
        toggle.focus({preventScroll: true});
      }
      setOpen(false);
    }
  }, true);
  document.addEventListener('keydown', closeOnEscape);
})();
