(function (global) {
  'use strict';

  const phoneQuery = '(max-width: 640px), (pointer: coarse) and (max-width: 960px)';
  const phone = global.matchMedia(phoneQuery);
  const mounted = new WeakMap();
  let activeSelection = null;

  function isPhone() {
    return phone.matches || document.body?.dataset.mobileNotionUi === '1';
  }

  function button(label, action, role, surface) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'gb-btn';
    el.textContent = label;
    el.dataset.rowSelectionAction = role;
    // 画面ごとに一意の安定した識別子（UI部品検査・操作台帳が同じボタンとして追えるように）。
    el.dataset.e2eId = 'mobile-row-' + (surface || 'rows') + '-' + role;
    el.addEventListener('click', action);
    return el;
  }

  function bind(root, options) {
    if (!root) return null;
    const existing = mounted.get(root);
    if (existing) return existing;
    root.dataset.mobileRowSurface = options.surface;

    const toolbar = document.createElement('div');
    toolbar.className = 'gb-mobile-row-toolbar';
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', '行の選択');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const select = button('選択', () => {
      start();
      done.focus({ preventScroll: true });
    }, 'start', options.surface);
    const menu = button('行の操作', event => {
      const anchor = menu.getBoundingClientRect();
      if (options.openSelected) openedMenu = options.openSelected(anchor, event);
      else {
        const target = selectedRows()[0];
        if (target) openedMenu = options.open(target, anchor, event);
      }
    }, 'menu', options.surface);
    const menuLabel = document.createElement('span');
    menuLabel.className = 'gb-mobile-row-menu-label';
    menuLabel.textContent = menu.textContent;
    const menuIcon = document.createElement('span');
    menuIcon.className = 'gb-mobile-row-menu-icon';
    menuIcon.setAttribute('aria-hidden', 'true');
    menuIcon.innerHTML = global.lucide?.('list', 16) || '';
    menu.replaceChildren(menuIcon, menuLabel);
    menu.setAttribute('aria-label', menuLabel.textContent);
    menu.title = menuLabel.textContent;
    menu.setAttribute('aria-haspopup', 'menu');
    const done = button('完了', () => finish(true), 'done', options.surface);
    toolbar.append(select, status, menu, done);

    let active = false;
    let openedMenu = null;
    let scope;
    let timer = 0;
    let pressed = null;
    let releasePoint = null;
    let releaseTimer = 0;
    let frame = 0;
    const observer = new MutationObserver(schedule);
    const viewVisibilityObserver = new MutationObserver(schedule);
    let observedAnchor;
    let observedViewRow;

    function selectedRows() {
      return options.rows().filter(options.checked);
    }

    function observeViewVisibility(anchor, viewRow) {
      if (anchor === observedAnchor && viewRow === observedViewRow) return;
      observedAnchor = anchor;
      observedViewRow = viewRow;
      viewVisibilityObserver.disconnect();
      if (!viewRow) return;
      for (let node = anchor; node && !node.contains(viewRow); node = node.parentElement) {
        viewVisibilityObserver.observe(node, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
      }
    }

    function refresh() {
      frame = 0;
      const anchor = options.anchor();
      // Keep the control in the view row while desktop CSS hides it.
      const viewRow = options.viewRow?.();
      observeViewVisibility(anchor, viewRow);
      const inline = !!viewRow?.getClientRects().length;
      const visible = root.isConnected && (inline ? !!anchor?.getClientRects().length : !root.hidden && !anchor?.hidden);
      toolbar.hidden = !visible;
      toolbar.classList.toggle('gb-mobile-row-toolbar-inline', inline);
      if (inline && toolbar.parentElement !== viewRow) {
        viewRow.append(toolbar);
      } else if (!inline && root.isConnected && anchor?.parentElement && toolbar.nextSibling !== anchor) {
        anchor.before(toolbar);
      }
      if (active && (!toolbar.getClientRects().length || !root.getClientRects().length || scope !== options.scope?.())) {
        finish();
        return;
      }
      select.hidden = active;
      status.hidden = menu.hidden = done.hidden = !active;
      const count = active ? options.selectedCount?.() ?? selectedRows().length : 0;
      const message = `${count}件選択中`;
      if (status.textContent !== message) status.textContent = message;
      menu.disabled = !count;
      if (active) options.render?.();
    }

    function schedule() {
      if (!frame) frame = global.requestAnimationFrame(refresh);
    }

    function start() {
      if (!active) {
        activeSelection?.finish();
        activeSelection = controller;
        scope = options.scope?.();
        active = true;
        root.dataset.mobileRowSelection = '1';
        observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-path'] });
        // A pane or editor can be hidden or detached without changing its own children.
        for (let parent = root.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          observer.observe(parent, { childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
        }
        global.addEventListener('resize', schedule);
        if (options.render) global.addEventListener('scroll', schedule, true);
        global.addEventListener('keydown', dismissMenu, true);
      }
      refresh();
    }

    function finish(restoreFocus = false) {
      if (!active) return;
      const sameScope = scope === options.scope?.();
      active = false;
      activeSelection = null;
      delete root.dataset.mobileRowSelection;
      observer.disconnect();
      global.removeEventListener('resize', schedule);
      global.removeEventListener('scroll', schedule, true);
      global.removeEventListener('keydown', dismissMenu, true);
      options.clear(sameScope);
      options.hide?.();
      closeMenu();
      refresh();
      if (restoreFocus) select.focus({ preventScroll: true });
    }

    function closeMenu() {
      if (!openedMenu?.isConnected) return;
      if (options.closeMenu) options.closeMenu();
      else if (global.MeldexContextMenuUI?.contains(openedMenu)) global.MeldexContextMenuUI.close();
      openedMenu = null;
    }

    function dismissMenu(event) {
      if (event.key !== 'Escape' || !openedMenu?.isConnected) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeMenu();
    }

    function clearRelease() {
      clearTimeout(releaseTimer);
      releasePoint = null;
      global.removeEventListener('pointerdown', clearRelease, true);
      global.removeEventListener('click', consumeRelease, true);
    }

    function consumeRelease(event) {
      if (!releasePoint || !event.detail) return;
      const { x, y } = releasePoint;
      clearRelease();
      if (Math.hypot(event.clientX - x, event.clientY - y) > 16) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function cancel() {
      clearTimeout(timer);
      timer = 0;
      pressed = null;
      global.removeEventListener('scroll', cancel, true);
    }

    root.addEventListener('pointerdown', event => {
      cancel();
      if (!isPhone() || event.pointerType === 'mouse' || event.button !== 0 || event.isPrimary === false) return;
      const row = options.hit(event);
      if (!row) return;
      pressed = { id: event.pointerId, x: event.clientX, y: event.clientY, row };
      global.addEventListener('scroll', cancel, { capture: true, passive: true });
      timer = setTimeout(() => {
        const target = pressed?.row;
        if (!target?.isConnected || !root.getClientRects().length) return cancel();
        // Reflow can put a newly visible checkbox directly under the original finger.
        releasePoint = { x: event.clientX, y: event.clientY };
        global.addEventListener('pointerdown', clearRelease, true);
        global.addEventListener('click', consumeRelease, true);
        releaseTimer = setTimeout(clearRelease, 900);
        cancel();
        start();
        options.setChecked(target, true);
        refresh();
        const rect = options.rect?.(target) || target.getBoundingClientRect();
        const left = Math.max(48, rect.left);
        openedMenu = options.open(target, { top: rect.top, bottom: rect.bottom, left, right: Math.max(left, rect.right) }, event);
      }, 520);
    }, true);
    root.addEventListener('pointermove', event => {
      if (pressed?.id === event.pointerId && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 10) cancel();
    }, true);
    for (const signal of ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture']) {
      root.addEventListener(signal, cancel, true);
    }
    root.addEventListener('contextmenu', event => {
      if (pressed || releasePoint) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    root.addEventListener('click', event => {
      if (event.target.closest?.('input[type="checkbox"]')) return;
      const row = active && options.tapGutter && options.hit(event);
      if (row) {
        event.preventDefault();
        event.stopImmediatePropagation();
        options.setChecked(row, !options.checked(row));
        refresh();
      }
    }, true);
    root.addEventListener('change', schedule);
    toolbar.addEventListener('keydown', event => {
      if (event.key === 'Escape' && active && !global.MeldexContextMenuUI?.isOpen()) {
        event.preventDefault();
        event.stopPropagation();
        finish(true);
      }
    });
    const controller = { refresh: schedule, finish };
    mounted.set(root, controller);
    schedule();
    return controller;
  }

  global.MeldexMobileRowSelection = Object.freeze({ bind, isPhone });
})(window);
