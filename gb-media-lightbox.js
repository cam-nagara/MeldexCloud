/* gb-media-lightbox.js: 画像・動画の一時的な拡大表示（ライトボックス）。2026-12-02
 *
 * ノートの画像、シートの画像列の画像・動画を押した時に、ビューワーを開かずその場で大きく見せる。
 * 複数ある時は ← → キーと左右のボタンで切り替える。Esc・閉じるボタン・背景のクリックで閉じ、
 * 閉じたら押した要素へフォーカスを戻す。ビューワーで開くのは右クリックメニュー（呼び出し側）から。
 *
 *   MeldexMediaLightbox.open({ items: [{ src, kind: 'image' | 'video', label, fallbackSrc }], index, returnFocus })
 *   MeldexMediaLightbox.close()
 *   MeldexMediaLightbox.isOpen()
 */
(function (global) {
  'use strict';

  let active = null;

  function icon(name, size) {
    return typeof global.lucide === 'function' ? global.lucide(name, size) : '';
  }

  function applySrc(el, src) {
    if (!src) return;
    if (global.MeldexRuntimeAdapter?.isBrowserDataMode?.() && global.MeldexPwaFileUrl?.applyToElement && !/^(?:blob:|data:)/i.test(src)) {
      global.MeldexPwaFileUrl.applyToElement(el, src);
    } else {
      el.src = src;
    }
  }

  function button(className, label, iconName, e2eId) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'meldex-media-lightbox-btn ' + className;
    el.setAttribute('aria-label', label);
    el.title = label;
    el.dataset.e2eId = e2eId;
    el.innerHTML = icon(iconName, 22);
    return el;
  }

  function close() {
    if (!active) return;
    const current = active;
    active = null;
    window.removeEventListener('keydown', current.onKey, true);
    current.stage.querySelectorAll('video').forEach(video => { try { video.pause(); } catch (_) {} });
    current.root.remove();
    try { current.returnFocus?.focus?.({ preventScroll: true }); } catch (_) {}
  }

  function show(index) {
    if (!active) return;
    const { items, stage, counter, caption, prev, next } = active;
    const count = items.length;
    active.index = ((index % count) + count) % count;
    const item = items[active.index] || {};
    stage.querySelectorAll('video').forEach(video => { try { video.pause(); } catch (_) {} });
    stage.replaceChildren();
    let media;
    if (item.kind === 'video') {
      media = document.createElement('video');
      media.controls = true;
      media.autoplay = true;
      media.playsInline = true;
      media.preload = 'metadata';
      if (item.poster) media.poster = item.poster;
    } else {
      media = document.createElement('img');
      media.alt = item.label || '画像';
      media.decoding = 'async';
      let triedFallback = false;
      media.addEventListener('error', () => {
        if (triedFallback || !item.fallbackSrc || item.fallbackSrc === item.src) return;
        triedFallback = true;
        applySrc(media, item.fallbackSrc);
      });
    }
    media.className = 'meldex-media-lightbox-media';
    media.dataset.e2eId = 'media-lightbox-media';
    applySrc(media, item.src);
    stage.appendChild(media);
    caption.textContent = item.label || '';
    caption.hidden = !item.label;
    counter.textContent = count > 1 ? `${active.index + 1} / ${count}` : '';
    counter.hidden = count <= 1;
    prev.hidden = count <= 1;
    next.hidden = count <= 1;
  }

  function open(options = {}) {
    const items = (Array.isArray(options.items) ? options.items : []).filter(item => item && item.src);
    if (!items.length) return false;
    close();
    const root = document.createElement('div');
    root.className = 'meldex-media-lightbox';
    root.dataset.uiComponent = 'media-lightbox';
    root.dataset.e2eId = 'media-lightbox';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', options.ariaLabel || '画像の拡大表示');
    const stage = document.createElement('div');
    stage.className = 'meldex-media-lightbox-stage';
    const closeBtn = button('meldex-media-lightbox-close', '閉じる (Esc)', 'x', 'media-lightbox-close');
    const prev = button('meldex-media-lightbox-prev', '前へ (←)', 'chevronLeft', 'media-lightbox-prev');
    const next = button('meldex-media-lightbox-next', '次へ (→)', 'chevronRight', 'media-lightbox-next');
    const footer = document.createElement('div');
    footer.className = 'meldex-media-lightbox-footer';
    const caption = document.createElement('span');
    caption.className = 'meldex-media-lightbox-caption';
    const counter = document.createElement('span');
    counter.className = 'meldex-media-lightbox-counter';
    counter.dataset.e2eId = 'media-lightbox-counter';
    footer.append(caption, counter);
    root.append(stage, prev, next, closeBtn, footer);

    const onKey = (event) => {
      if (!active) return;
      // 表示中は後ろの画面のショートカット（取り消し・削除・保存など）へキーを渡さない。
      // 動画の再生・停止などの標準操作は既定の動作なので、伝わりを止めても効く
      event.stopImmediatePropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (active.items.length < 2) return;
        // 動画の早送り等、入力欄・動画の操作中のキーは奪わない
        if (event.target?.closest?.('input,textarea,select,[contenteditable="true"]')) return;
        event.preventDefault();
        show(active.index + (event.key === 'ArrowLeft' ? -1 : 1));
        return;
      }
      if (event.key === 'Tab') {
        // フォーカスを拡大表示の中に留める
        const focusables = [...root.querySelectorAll('button:not([hidden]), video')];
        if (!focusables.length) return;
        const at = focusables.indexOf(document.activeElement);
        const nextAt = event.shiftKey ? (at <= 0 ? focusables.length - 1 : at - 1) : (at + 1) % focusables.length;
        event.preventDefault();
        focusables[nextAt].focus();
      }
    };
    root.addEventListener('click', (event) => {
      // ダブルクリックの2回目（開いた直後のクリック）では閉じない
      if (event.detail > 1) return;
      if (event.target === root || event.target === stage) close();
    });
    root.addEventListener('contextmenu', event => event.stopPropagation());
    closeBtn.addEventListener('click', close);
    prev.addEventListener('click', (event) => { event.stopPropagation(); show(active.index - 1); });
    next.addEventListener('click', (event) => { event.stopPropagation(); show(active.index + 1); });

    active = {
      root, stage, caption, counter, prev, next, items, index: 0, onKey,
      returnFocus: options.returnFocus || document.activeElement,
    };
    // 窓の捕捉段階で受け、文書側に先に登録された捕捉のショートカットより前に処理する
    window.addEventListener('keydown', onKey, true);
    document.body.appendChild(root);
    show(Number.isFinite(Number(options.index)) ? Number(options.index) : 0);
    closeBtn.focus({ preventScroll: true });
    return true;
  }

  global.MeldexMediaLightbox = { open, close, isOpen: () => !!active };
})(window);
