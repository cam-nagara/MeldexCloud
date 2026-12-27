/* Shared measured-width overflow. Original controls stay in their toolbar so
 * delegated handlers, editor selection and application state remain intact. */
(function () {
  'use strict';
  const hosts = '.gb-toolbar, header.sa-toolbar, .folder-toolbar, .gb-form-toolbar, .gb-form-app-toolbar, #se-toolbar, #sidebar-search-bar, .qm-toolbar-group, .floating-toolbar, .team-room-toolbar, .chat-cli-toolbar, .sn2-detail-toolbar, .gb-production-all-flat-toolbar, .gb-production-template-toolbar, [role="toolbar"]:not([aria-orientation="vertical"]):not([id^="cloud-mobile-"]):not(.qm-format-popup)';
  // スマホ用の各バー（cloud-mobile-*bar）は1行を横スクロールさせる設計で、中身を1つの行要素に包んでいる。
  // あふれ処理の対象にすると行要素ごと隠れて操作が消えるため対象外にする。
  const hiddenClass = 'gb-tbo-hidden';
  const registry = new Map();
  const dirtyToolbars = new Set();
  let active = null;
  let pending = false;
  let hostSequence = 0;
  const mutationToolbars = new Set();
  let mutationFramePending = false;
  const geometryIds = new WeakMap();
  let geometrySequence = 0;
  const externalClass = value => String(value || '').split(/\s+/).filter(name => name && name !== hiddenClass && name !== 'gb-toolbar-overflow-host' && name !== 'gb-tbo-title-compact' && name !== 'tb-autohide-hold').join(' ');
  // Theme/root changes invalidate the neutral-state shortcut without reading
  // layout. Their size effects are checked by the usual geometry pass.
  const ambientGeometrySignature = () => JSON.stringify([
    document.documentElement.className, document.documentElement.getAttribute('style'),
    [...document.body.classList].filter(name => name !== 'gb-command-palette-open').join(' '),
    document.body.getAttribute('style'),
  ]);
  const matches = (el, selectors) => selectors.some(selector => el.matches(selector));
  const label = el => el.getAttribute('aria-label') || el.title || el.textContent.trim() || '操作';
  const controls = el => (el.matches('button, select, input:not([type="hidden"])') ? [el]
    : Array.from(el.querySelectorAll('button, select, input:not([type="hidden"])'))).filter(control =>
      control.getClientRects().length && getComputedStyle(control).visibility !== 'hidden' &&
      !el.contains(control.closest('[role="dialog"], [role="menu"], .qm-menu, .qm-color-popover')));

  function close(restoreFocus = false) {
    if (!active) return;
    const entry = active;
    active = null;
    window.GBModalShell?.releaseLayer?.(entry.popup);
    entry.popup.remove();
    entry.popup = null;
    entry.more.setAttribute('aria-expanded', 'false');
    window.MeldexContextMenuUI?.notifyLayout?.();
    if (restoreFocus) entry.more.focus({ preventScroll: true });
  }

  function place(popup, anchor) {
    if (typeof window.positionPopup === 'function') {
      window.positionPopup(popup, anchor);
    } else {
      document.body.appendChild(popup);
      // Standalone apps have no popup helper; use layout coordinates under CSS zoom.
      const zoom = popup.getBoundingClientRect().width / popup.offsetWidth || 1;
      const box = popup.getBoundingClientRect();
      const left = Math.max(8, Math.min(anchor.right - box.width, innerWidth - box.width - 8));
      const top = anchor.bottom + 4 + box.height <= innerHeight - 8 ? anchor.bottom + 4
        : Math.max(8, anchor.top - box.height - 4);
      popup.style.left = left / zoom + 'px';
      popup.style.top = top / zoom + 'px';
    }
  }

  // 同じ見出し・同じIDでも、シートの切替で処理先の異なるボタンに入れ替わる。
  const ownsSource = (entry, source) => registry.get(entry.toolbar) === entry &&
    source.isConnected && entry.toolbar.contains(source);

  function canForward(entry, source, row) {
    // 閉じたメニューの遅延イベントで、別パネルや開き直したメニューを閉じない。
    if (active !== entry || !entry.popup.contains(row)) return false;
    if (row.isConnected && ownsSource(entry, source)) return !source.matches(':disabled');
    close();
    return false;
  }

  function activate(entry, source, row) {
    if (!canForward(entry, source, row)) return;
    const rect = row.getBoundingClientRect();
    // Make the original anchor measurable for menus opened by its click handler.
    const ancestors = [];
    for (let node = source; node && node !== entry.toolbar; node = node.parentElement) {
      ancestors.push([node, node.getAttribute('style')]);
      node.style.setProperty('display', 'inline-flex', 'important');
      node.style.setProperty('visibility', 'hidden', 'important');
    }
    const zoom = entry.toolbar.getBoundingClientRect().width / entry.toolbar.offsetWidth || 1;
    source.style.setProperty('position', 'fixed', 'important');
    source.style.setProperty('left', rect.left / zoom + 'px', 'important');
    source.style.setProperty('top', rect.top / zoom + 'px', 'important');
    source.style.setProperty('width', rect.width / zoom + 'px', 'important');
    source.style.setProperty('height', rect.height / zoom + 'px', 'important');
    close();
    try {
      if (!ownsSource(entry, source)) return;
      source.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      if (ownsSource(entry, source) && !source.matches(':disabled')) source.click();
    } finally {
      ancestors.forEach(([node, style]) => style === null ? node.removeAttribute('style') : node.setAttribute('style', style));
    }
  }

  function syncButtonState(row, source) {
    const aria = source.getAttribute('aria-pressed') ?? source.getAttribute('aria-checked');
    const pressed = aria === 'true' || (aria == null && source.classList.contains('active'));
    if (aria != null || pressed || row.hasAttribute('aria-pressed')) {
      row.setAttribute('aria-pressed', String(pressed));
    }
    row.classList.toggle('active', pressed);
  }

  function open(entry) {
    if (!ownsSource(entry, entry.more)) return;
    if (active === entry) { close(true); return; }
    close();
    // 通常の再計測は描画後。差し替え直後に開かれた場合だけ、このバーの古い参照を更新する。
    if (entry.overflow.some(item => entry.sources.get(item)?.some(source => !ownsSource(entry, source)))) {
      entry.geometrySignature = null;
      recompute(entry);
      if (entry.more.hidden) return;
    }
    const popup = document.createElement('div');
    popup.className = 'gb-context-menu gb-toolbar-overflow-popup';
    const closePopup = restoreFocus => {
      if (active === entry && entry.popup === popup) close(restoreFocus);
    };
    popup._cleanup = () => closePopup(false);
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', '隠れているツールバーの操作');
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'gb-tbo-close';
    dismiss.dataset.e2eId = entry.more.dataset.e2eId + '-close';
    dismiss.textContent = '閉じる';
    dismiss.addEventListener('click', () => closePopup(true));
    popup.appendChild(dismiss);
    entry.overflow.forEach(item => (entry.sources.get(item) || []).forEach(source => {
      if (source.hidden) return;
      const row = document.createElement(source.tagName === 'BUTTON' ? 'button' : 'label');
      row.className = 'gb-context-menu-item gb-tbo-row';
      row._gbTboSource = source;
      row.dataset.overflowSource = source.id || source.dataset.e2eId || source.dataset.noteRtCmd || source.dataset.snAction || source.dataset.bdAction || source.dataset.bdTool || source.dataset.calAction || source.dataset.calSurface || source.dataset.calSetting || source.dataset.action || '';
      row.dataset.e2eId = 'toolbar-overflow-' + (source.id || source.dataset.snAction || source.dataset.bdAction || source.dataset.bdTool || source.dataset.noteRtCmd || source.dataset.sheetAction || source.dataset.e2eId || source.dataset.calAction || source.dataset.calSurface || source.dataset.calSetting || source.dataset.action || 'control');
      const text = document.createElement('span');
      text.className = 'gb-tbo-label';
      text.textContent = label(source);
      text.title = text.textContent;
      if (source.tagName === 'BUTTON') {
        row.type = 'button';
        row.disabled = source.disabled;
        syncButtonState(row, source);
        const icon = source.querySelector('svg, .ico');
        if (icon) { const copy = icon.cloneNode(true); copy.removeAttribute('id'); row.appendChild(copy); }
        row.appendChild(text);
        row.addEventListener('mousedown', event => event.preventDefault());
        row.addEventListener('click', event => { event.stopPropagation(); activate(entry, source, row); });
      } else {
        const copy = source.cloneNode(true);
        copy.removeAttribute('id');
        copy.removeAttribute('name');
        copy.removeAttribute('style');
        copy.removeAttribute('data-action');
        copy.removeAttribute('onchange');
        copy.removeAttribute('oninput');
        copy.value = source.value;
        copy.checked = source.checked;
        for (const name of ['input', 'change']) copy.addEventListener(name, event => {
          event.stopPropagation();
          if (!canForward(entry, source, row)) return;
          source.value = copy.value;
          source.checked = copy.checked;
          source.dispatchEvent(new Event(name, { bubbles: true }));
          if (active === entry && entry.popup === popup) {
            if (!ownsSource(entry, source)) close();
            else if (name === 'change' && source.tagName === 'SELECT') close(true);
          }
        });
        row.append(text, copy);
      }
      popup.appendChild(row);
    }));
    entry.popup = popup;
    active = entry;
    entry.more.setAttribute('aria-expanded', 'true');
    place(popup, entry.more.getBoundingClientRect());
    window.MeldexContextMenuUI?.notifyLayout?.();
    popup.querySelector('.gb-tbo-row:not(:disabled)')?.focus({ preventScroll: true });
  }

  function hiddenByInlineAncestor(element) {
    // Parked legacy views use display:none on their containing view/storage.
    // Their geometry cannot affect overflow until the panel is shown again.
    for (let node = element; node?.nodeType === 1; node = node.parentElement) {
      if (node.hidden || node.style.display === 'none') return true;
    }
    return false;
  }

  function recompute(entry) {
    const { toolbar, more } = entry;
    const hadMoreFocus = document.activeElement === more;
    if (!toolbar.isConnected || hiddenByInlineAncestor(toolbar) || !toolbar.getClientRects().length) return;
    // Main toolbars, MAP, Folder and sidebar search change state without changing bar geometry.
    // Reuse only explicitly opted-in layouts; live popup state is still synced.
    const signature = entry.stableGeometry ? geometrySignature(entry) : null;
    if (signature !== null && signature === entry.geometrySignature) { syncPopup(entry); return; }
    if (toolbar.lastElementChild !== more) toolbar.appendChild(more);
    const compactTitle = toolbar.matches('.gb-toolbar-main')
      ? Array.from(toolbar.children).find(el => el.matches('.tb-file-title'))
      : null;
    if (compactTitle?.classList.contains('gb-tbo-title-compact')) compactTitle.classList.remove('gb-tbo-title-compact');
    const before = entry.overflow;
    // 付いていないクラスの削除も変更通知になり、他の監視を起こすため、付いている時だけ外す。
    Array.from(toolbar.children).forEach(el => { if (el.classList.contains(hiddenClass)) el.classList.remove(hiddenClass); });
    if (!more.hidden) more.hidden = true;
    const items = Array.from(toolbar.children).filter(el => el !== more && !el.hidden && getComputedStyle(el).display !== 'none');
    entry.sources = new Map(items.map(el => [el, controls(el)]));
    const candidates = items.filter(el => entry.sources.get(el).length && !matches(el, entry.keep) &&
      !el.matches('.tb-app-icon, .tb-file-icon, .qm-brand, .mn-tb-scroll-btn, .sa-title, .tb-title, .tb-file-title, .gb-toolbar-title, #sidebar-search-input, #folder-toolbar-up, [data-folder-toolbar-id="folder-toolbar-up"], [data-e2e-id="folder-toolbar-up"]') &&
      !el.querySelector('#titleInput, #title-input, .sa-title-input'));
    const fits = () => {
      const box = toolbar.getBoundingClientRect();
      const style = getComputedStyle(toolbar);
      const zoom = box.width / toolbar.offsetWidth || 1;
      const right = box.right - (parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth) || 0) * zoom;
      const left = box.left + (parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth) || 0) * zoom;
      return Array.from(toolbar.children).filter(el => !el.hidden && getComputedStyle(el).display !== 'none')
        .every(el => [el, ...(entry.sources.get(el) || [])].every(node => {
          const rect = node.getBoundingClientRect();
          return rect.right <= right + 1 && rect.left >= left - 1;
        }));
    };
    const removed = new Set();
    if (!fits()) {
      more.hidden = false;
      items.filter(el => el.matches('.sep, .tb-spacer')).forEach(el => el.classList.add(hiddenClass));
      // Preserve configured priority operations; otherwise collapse from the right.
      // data-toolbar-overflow-priority の付いた群れ（フォルダ表示の「追加」等）も最後まで残す。
      const keepsLonger = el => matches(el, entry.priority) || el.matches('[data-toolbar-overflow-priority]');
      candidates.sort((a, b) => Number(keepsLonger(a)) - Number(keepsLonger(b)) || items.indexOf(b) - items.indexOf(a));
      const flow = getComputedStyle(toolbar);
      if (['flex', 'inline-flex'].includes(flow.display) && flow.flexWrap === 'nowrap'
          && ['row', 'row-reverse'].includes(flow.flexDirection) && candidates.length) {
        // Hiding a longer prefix of this priority order only frees space.
        // Find the same smallest prefix without forcing a layout per button.
        let hiddenCount = 0;
        const hidePrefix = count => {
          for (let i = count; i < hiddenCount; i++) candidates[i].classList.remove(hiddenClass);
          for (let i = hiddenCount; i < count; i++) candidates[i].classList.add(hiddenClass);
          hiddenCount = count;
        };
        if (!fits()) {
          let low = 1, high = candidates.length;
          while (low < high) {
            const middle = Math.floor((low + high) / 2);
            hidePrefix(middle);
            if (fits()) high = middle;
            else low = middle + 1;
          }
          hidePrefix(low);
          candidates.slice(0, low).forEach(el => removed.add(el));
        }
      } else {
        for (const el of candidates) {
          if (fits()) break;
          el.classList.add(hiddenClass);
          removed.add(el);
        }
      }
      // Keep the 240px title contract until all movable operations have been
      // retired. Only an extremely narrow host may compact the title itself.
      if (!fits() && compactTitle) compactTitle.classList.add('gb-tbo-title-compact');
    }
    entry.overflow = items.filter(el => removed.has(el));
    if (more.hidden !== (entry.overflow.length === 0)) more.hidden = entry.overflow.length === 0;
    if (hadMoreFocus && !more.hidden) more.focus({ preventScroll: true });
    if (active === entry && (before.length !== entry.overflow.length || before.some((el, i) => el !== entry.overflow[i]))) close(true);
    entry.geometrySignature = entry.stableGeometry ? geometrySignature(entry) : null;
    entry.ambientGeometrySignature = entry.stableGeometry ? ambientGeometrySignature() : null;
    syncPopup(entry);
  }

  function geometrySignature(entry) {
    const { toolbar, more } = entry;
    const style = getComputedStyle(toolbar);
    const fixedSvg = el => el?.namespaceURI === 'http://www.w3.org/2000/svg' && el.localName === 'svg'
      && ['width', 'height'].every(name => /^\d+(?:\.\d+)?$/.test(el.getAttribute(name) || '') && Number(el.getAttribute(name)) > 0);
    // Native option data affects the toolbar only through the select's rendered
    // size. Measure that size, so fixed/clamped selectors can refresh their data
    // without invalidation while intrinsic-width changes still trigger layout.
    const nodes = [...toolbar.children].filter(el => el !== more && !el.hidden)
      .flatMap(el => [el, ...el.querySelectorAll('*')]).filter(el => !more.contains(el)
        && (!el.closest('option, optgroup') || el.closest('.' + hiddenClass))
        && !(el.namespaceURI === 'http://www.w3.org/2000/svg' && el.localName !== 'svg'
          && fixedSvg(el.parentElement?.closest?.('svg'))));
    return JSON.stringify([toolbar.clientWidth, toolbar.clientHeight, innerWidth, innerHeight,
      externalClass(toolbar.className), toolbar.getAttribute('style'), toolbar.getAttribute('data-cal-surface'),
      document.documentElement.className, document.documentElement.getAttribute('style'),
      // Palette visibility is an interaction flag with no toolbar styling.
      // Its close/action sequence must not invalidate stable folder geometry.
      String(document.body.className || '').split(/\s+/).filter(name => name && name !== 'gb-command-palette-open').join(' '),
      document.body.getAttribute('style'), style.font, style.zoom,
      entry.keep, entry.priority, nodes.map(el => {
        if (!fixedSvg(el) && !geometryIds.has(el)) geometryIds.set(el, ++geometrySequence);
        const selectBox = el.tagName === 'SELECT' ? el.getBoundingClientRect() : null;
        return [fixedSvg(el) ? 0 : geometryIds.get(el), el.tagName, externalClass(el.className?.baseVal ?? el.className),
        el.getAttribute('style'), el.hidden, el.getAttribute('width'), el.getAttribute('height'), el.getAttribute('size'), el.getAttribute('data-cal-surface'),
        selectBox ? [selectBox.width, selectBox.height] : null,
        el.matches('[data-toolbar-fixed-text], [data-toolbar-fixed-text] *') ? '' :
          [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('')]; })]);
  }

  function syncPopup(entry) {
    if (active !== entry) return;
    for (const row of entry.popup.querySelectorAll('.gb-tbo-row')) {
      const source = row._gbTboSource;
      if (!source) continue;
      if (!ownsSource(entry, source)) return close();
      const text = row.querySelector('.gb-tbo-label'), caption = label(source);
      if (text && text.textContent !== caption) { text.textContent = caption; text.title = caption; }
      if (row.tagName === 'BUTTON') {
        row.disabled = source.disabled;
        syncButtonState(row, source);
      } else {
        const copy = row.querySelector('input,select');
        if (copy && copy !== document.activeElement) { copy.value = source.value; copy.checked = source.checked; copy.disabled = source.disabled; }
      }
    }
  }

  function schedule(toolbar) {
    // 1つのバーの変更で、無関係なバーの非表示を解除して配置を測り直さない。
    // 明示的な全体更新・画面幅・フォント変更では従来どおり全てを確認する。
    if (registry.has(toolbar)) dirtyToolbars.add(toolbar);
    else registry.forEach((_, host) => dirtyToolbars.add(host));
    if (pending) return;
    pending = true;
    let inputWaitStarted = 0;
    let yieldedToHeavyLayout = false;
    const flush = () => {
      // 同時復元したシートと縦書きの境界操作中は、両方のバーでボタンを
      // 全展開して測り直さない。最終幅で同じ優先順・同じ実測を一度だけ通す。
      if (document.querySelector('.gb-split-handle.active')) {
        requestAnimationFrame(flush);
        return;
      }
      // 起動復元中の押下・クリックの直後は、その結果を先に描画する（最長300ms）。
      // 通常操作で起きた再計測は遅らせない。
      if (typeof GBLayout !== 'undefined' && GBLayout.isInputBusy?.({ startupOnly: true })) {
        inputWaitStarted = inputWaitStarted || performance.now();
        if (performance.now() - inputWaitStarted < 300) {
          requestAnimationFrame(flush);
          return;
        }
      }
      // 同じ描画で縦書きの段組み直しが済んだ直後なら、退避計算は次の描画へ1回だけ送る。
      if (!yieldedToHeavyLayout && typeof GBLayout !== 'undefined' && GBLayout.heavyLayoutThisFrame?.()
          && document.visibilityState !== 'hidden') {
        yieldedToHeavyLayout = true;
        requestAnimationFrame(() => setTimeout(flush, 0));
        return;
      }
      pending = false;
      const changed = new Set(dirtyToolbars);
      dirtyToolbars.clear();
      registry.forEach((entry, toolbar) => {
        if (!toolbar.isConnected) teardown(toolbar);
        else if (changed.has(toolbar)) recompute(entry);
      });
    };
    // Timers also run in hidden embedded panels where animation frames may pause.
    setTimeout(() => {
      if (document.documentElement.dataset.meldexDragging === '1' && typeof MeldexDnD !== 'undefined') {
        MeldexDnD.afterDrag(flush);
      } else flush();
    }, 0);
  }

  function scheduleMutation(toolbar) {
    mutationToolbars.add(toolbar);
    if (mutationFramePending) return;
    mutationFramePending = true;
    // Let changed content paint before reading toolbar bounds. Initial setup,
    // resize and explicit refresh still use the immediate timer path.
    const afterPaint = () => setTimeout(() => {
      mutationFramePending = false;
      const changed = [...mutationToolbars];
      mutationToolbars.clear();
      changed.forEach(schedule);
    }, 0);
    if (document.visibilityState === 'hidden') afterPaint();
    else requestAnimationFrame(afterPaint);
  }

  const TOOLBAR_ATTR_FILTER = ['hidden', 'style', 'class', 'disabled', 'aria-pressed', 'aria-checked', 'width', 'height', 'size', 'data-cal-surface'];
  // 文書全体のセル・カードの class/style 更新で毎フレーム発火させないため、属性監視は各 toolbar 自身に張り、
  // document.body 側は新規 toolbar 追加（childList）と祖先の表示状態属性（hidden / data-cal-surface）だけに絞る。
  const BODY_ANCESTOR_ATTR_FILTER = ['hidden', 'data-cal-surface'];

  function attachToolbarAttrObserver(entry) {
    if (!entry || entry.attrObserver || typeof MutationObserver === 'undefined') return;
    const onToolbarMutations = records => {
      let needsSchedule = false;
      for (const record of records) {
        if (record.target?.matches?.('.gb-toolbar-overflow-button')) continue;
        if (record.target?.closest?.('.gb-toolbar-overflow-popup')) continue;
        if (record.type === 'childList') {
          record.addedNodes?.forEach(scan);
          needsSchedule = true;
          continue;
        }
        if (record.attributeName === 'class' && externalClass(record.oldValue) === externalClass(record.target.className)) {
          continue;
        }
        if (record.type === 'attributes' && record.attributeName === 'disabled'
            && entry.stableGeometry && typeof entry.geometrySignature === 'string'
            && entry.ambientGeometrySignature === ambientGeometrySignature()) {
          syncPopup(entry);
        } else {
          needsSchedule = true;
        }
      }
      if (needsSchedule) scheduleMutation(entry.toolbar);
    };
    entry.attrObserver = new MutationObserver(window.GBMutationBus?.deferWhileDragging(onToolbarMutations) || onToolbarMutations);
    entry.attrObserver.observe(entry.toolbar, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: TOOLBAR_ATTR_FILTER,
    });
  }
  function setup(config, legacyOptions) {
    const opts = typeof config === 'string' || config instanceof Element ? { ...legacyOptions, toolbar: config } : config || {};
    const toolbar = typeof opts.toolbar === 'string' ? document.querySelector(opts.toolbar) : opts.toolbar;
    if (!toolbar || toolbar.matches('.gb-toolbar-app--vertical, [data-toolbar-overflow="off"]')) return null;
    if (registry.has(toolbar)) {
      const entry = registry.get(toolbar);
      entry.keep = opts.keep || entry.keep;
      entry.priority = opts.priority || entry.priority;
      if (opts.stableGeometry !== undefined) entry.stableGeometry = opts.stableGeometry;
      entry.geometrySignature = null;
      attachToolbarAttrObserver(entry);
      schedule(toolbar);
      return entry;
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'tb-icon-btn gb-toolbar-overflow-button';
    more.dataset.e2eId = 'toolbar-overflow-' + (toolbar.dataset.e2eId || toolbar.id || ('host-' + (++hostSequence)));
    const symbol = document.createElement('span');
    symbol.className = 'gb-toolbar-overflow-symbol';
    symbol.innerHTML = typeof lucide === 'function'
      ? lucide('chevronDown', 16)
      : '<svg viewBox="0 0 16 16" width="16" height="16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    symbol.setAttribute('aria-hidden', 'true');
    more.appendChild(symbol);
    more.title = '隠れている操作を表示';
    more.setAttribute('aria-label', more.title);
    more.setAttribute('aria-haspopup', 'dialog');
    more.setAttribute('aria-expanded', 'false');
    more.hidden = true;
    const entry = { toolbar, more, overflow: [], keep: opts.keep || [], priority: opts.priority || [],
      stableGeometry: opts.stableGeometry === undefined ? toolbar.matches('.gb-toolbar-main, .folder-toolbar, #sidebar-search-bar, .gb-form-app-toolbar, #tb-db') : !!opts.stableGeometry };
    registry.set(toolbar, entry);
    toolbar.classList.add('gb-toolbar-overflow-host');
    toolbar.appendChild(more);
    more.addEventListener('mousedown', event => { event.preventDefault(); window.closeAllFormatPopups?.(); });
    more.addEventListener('click', event => { event.stopPropagation(); open(entry); });
    entry.observer = new ResizeObserver(() => schedule(toolbar));
    entry.observer.observe(toolbar);
    attachToolbarAttrObserver(entry);
    schedule(toolbar);
    return entry;
  }

  function scan(root) {
    if (root.nodeType !== 1) return;
    const register = toolbar => {
      const entry = registry.get(toolbar);
      if (entry && entry.more.parentElement === toolbar && toolbar.lastElementChild === entry.more) schedule(toolbar);
      else setup(toolbar);
    };
    if (root.matches(hosts) && !root.parentElement?.closest(hosts)) register(root);
    root.querySelectorAll(hosts).forEach(toolbar => { if (!toolbar.parentElement?.closest(hosts)) register(toolbar); });
  }
  function start() {
    scan(document.body);
    const onMutations = records => {
      // A shared Escape handler can remove the popup before our keydown
      // listener runs. Release the opener and its auto-hide hold as well.
      if (active && !active.popup.isConnected) close();
      const changed = new Set();
      for (const record of records) {
        if (record.type === 'childList') {
          record.addedNodes.forEach(node => {
            if (node.nodeType === 1 && (node.matches?.(hosts) || (node.childElementCount > 0 && node.querySelector?.(hosts)))) {
              scan(node);
            }
          });
        } else if (record.type === 'attributes') {
          registry.forEach((_, toolbar) => {
            if (!toolbar.isConnected) return;
            if (record.target !== toolbar && record.target.contains?.(toolbar)) changed.add(toolbar);
          });
        }
      }
      changed.forEach(scheduleMutation);
    };
    new MutationObserver(window.GBMutationBus?.deferWhileDragging(onMutations) || onMutations).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: BODY_ANCESTOR_ATTR_FILTER,
    });
    document.addEventListener('pointerdown', event => { if (active && !active.popup.contains(event.target) && !active.more.contains(event.target)) close(); });
    document.addEventListener('keydown', event => {
      if (!active) return;
      if (event.key === 'Escape') { event.preventDefault(); close(true); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !event.target.matches('input, select')) {
        const rows = Array.from(active.popup.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)'));
        const current = rows.indexOf(document.activeElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        event.preventDefault(); rows[index]?.focus();
      }
    });
    window.addEventListener('resize', () => { close(); schedule(); });
    const fontsChanged = event => {
      const normalize = value => String(value || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
      const loaded = event?.fontfaces?.map(face => normalize(face.family));
      registry.forEach((entry, toolbar) => {
        // PDF.js loads fonts for document text as well. Those do not change
        // the toolbar; measuring every control then would delay its first paint.
        const nodes = new Set([toolbar, ...(entry.sources?.keys() || []), ...Array.from(entry.sources?.values() || []).flat()]);
        const affected = !loaded?.length || loaded.some(name => name.includes('\\')) || [...nodes].some(node => {
          const family = getComputedStyle(node).fontFamily;
          if (family.includes('\\')) return true;
          return [...family.matchAll(/"([^"]*)"|'([^']*)'|([^,]+)/g)]
            .some(match => loaded.includes(normalize(match[1] ?? match[2] ?? match[3])));
        });
        if (affected) { entry.geometrySignature = null; schedule(toolbar); }
      });
    };
    document.fonts?.addEventListener?.('loadingdone', fontsChanged);
    // 読込済みの字形は初回の実測に含まれる。無条件に fonts.ready を読むと
    // ここで配置を同期計算し、初回の実測後なら同じ幅をもう一度測ってしまう。
    // 既に進行中の読込だけ完了を待ち、これからの変更は上の通知で追う。
    if (document.fonts?.status === 'loading') document.fonts.ready.then(fontsChanged);
  }
  // あふれメニューへ退避した操作は非表示でfocusできない。ダイアログを閉じた後の
  // focus復帰先などには、見えている「隠れている操作を表示」ボタンを代わりに返す。
  function focusTarget(el) {
    if (!el?.isConnected || !el.closest?.('.' + hiddenClass) || el.getClientRects().length) return el;
    for (const [toolbar, entry] of registry) {
      if (!entry.more.hidden && toolbar.contains(el) && entry.overflow.some(item => item.contains(el))) return entry.more;
    }
    return el;
  }
  function teardown(toolbar) {
    const entry = registry.get(toolbar);
    if (!entry) return;
    if (active === entry) close();
    entry.observer.disconnect();
    entry.attrObserver?.disconnect();
    entry.more.remove();
    registry.delete(toolbar);
    Array.from(toolbar.children).forEach(el => el.classList.remove(hiddenClass));
    toolbar.classList.remove('gb-toolbar-overflow-host');
  }
  window.MeldexToolbarOverflow = { setup, refresh: schedule, close, focusTarget, teardown };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();

/* ツールバーの自動非表示（2026-11-24 利用者要望。UI共通ルール19「ツールバー」）。
 * 主要アプリの上部ツールバーは、メインメニューボタン・ファイルアイコン・ファイル名だけを常に表示し、
 * それ以外の操作はビューワーと同じく使う時だけ表示する。行は残すので本文の位置は動かない。
 * 表示する条件（CSSは gb-toolbar-overflow.css）: ツールバーへのマウス、キーボードのフォーカス、
 * ツールバーから開いたメニューやポップアップが開いている間。隠すのは条件が消えて少し経ってから。
 * 設定「ツールバーを自動で隠す」（localStorage 'meldex-toolbar-autohide' が '1' でオン。既定オフ）。 */
(function () {
  'use strict';
  if (window.MeldexToolbarAutoHide) return;
  const KEY = 'meldex-toolbar-autohide';
  const TOOLBAR = '.gb-toolbar.gb-toolbar-main:not(.gb-toolbar-viewer):not(.chat-session-toolbar):not([data-annotation-toolbar]):not(.qm-header):not([data-tb-autohide="off"])';
  const HOLD_CLASS = 'tb-autohide-hold';
  // ツールバーから開くメニュー・ポップアップ（本体へ追加されるもの）。開いている間は隠さない。
  const POPUPS = '.gb-toolbar-overflow-popup, .gb-context-menu, .tool-menu-dropdown, .sa-menu, .gb-color-palette, .gb-format-popup, [role="menu"], [role="dialog"]:not(.modal-overlay)';
  // 押した時点で既に出ていたポップアップは数えない（常時表示の一覧などで隠れなくなるのを防ぐ）。
  const held = new Map();
  let timer = 0;

  function isEnabled() {
    try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
  }
  // オフでも :has() と全子孫の組み合わせが、チャット等のDOM変更ごとに
  // 全画面のスタイル再計算を招く。専用の @media だけを休止し、オンで元に戻す。
  let autoHideMedia;
  function applyRootState() {
    const enabled = isEnabled();
    document.documentElement.dataset.toolbarAutohide = enabled ? 'on' : 'off';
    if (!autoHideMedia) {
      const link = document.querySelector('link[rel="stylesheet"][href*="gb-ui.css"]');
      try {
        const sheet = Array.from(link?.sheet?.cssRules || []).find(rule =>
          rule.href?.split('?')[0].endsWith('gb-toolbar-overflow.css'))?.styleSheet;
        const rule = Array.from(sheet?.cssRules || []).find(item =>
          item.media && item.cssRules?.length === 1 &&
          item.cssRules[0].selectorText?.startsWith(':root:not([data-toolbar-autohide='));
        if (rule) autoHideMedia = { media: rule.media, original: rule.media.mediaText };
      } catch {
        // 外部スタイル等で CSSOM を読めない場合も、従来の属性切替が効く。
        return;
      }
    }
    if (autoHideMedia) {
      const text = enabled ? autoHideMedia.original : 'not all';
      if (autoHideMedia.media.mediaText !== text) autoHideMedia.media.mediaText = text;
    }
  }
  function setEnabled(enabled) {
    try {
      if (enabled) localStorage.setItem(KEY, '1');
      else localStorage.setItem(KEY, '0');
    } catch { /* 保存できない環境でもこの画面には反映する */ }
    applyRootState();
    window.dispatchEvent(new CustomEvent('meldex:toolbar-autohide-change', { detail: { enabled: !!enabled } }));
  }
  function clearSetting() {
    try { localStorage.removeItem(KEY); } catch { /* 保存できない環境でも既定値へ戻す */ }
    applyRootState();
    window.dispatchEvent(new CustomEvent('meldex:toolbar-autohide-change', { detail: { enabled: false } }));
  }
  function visiblePopups(toolbar) {
    const found = [];
    for (const el of document.querySelectorAll(POPUPS)) {
      if (toolbar.contains(el) && !el.matches('.sa-menu')) continue;
      if (el.hidden || !el.getClientRects().length) continue;
      const style = getComputedStyle(el);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') found.push(el);
    }
    return found;
  }
  function popupOpen(toolbar, before) {
    if (toolbar.querySelector('[aria-expanded="true"]')) return true;
    return visiblePopups(toolbar).some(el => !before.includes(el));
  }
  function stillNeeded(toolbar, before) {
    if (!toolbar.isConnected) return false;
    return toolbar.matches(':hover') || popupOpen(toolbar, before);
  }
  function check() {
    timer = 0;
    for (const [toolbar, before] of [...held]) {
      if (stillNeeded(toolbar, before)) continue;
      toolbar.classList.remove(HOLD_CLASS);
      held.delete(toolbar);
    }
    if (held.size) timer = setTimeout(check, 500);
  }
  // ツールバーを押した時から、開いたメニュー等が閉じるまで表示を保つ。
  function hold(toolbar) {
    if (!toolbar || !isEnabled()) return;
    if (!held.has(toolbar)) held.set(toolbar, visiblePopups(toolbar));
    toolbar.classList.add(HOLD_CLASS);
    if (!timer) timer = setTimeout(check, 700);
  }
  function start() {
    applyRootState();
    document.addEventListener('pointerdown', event => {
      const toolbar = event.target?.closest?.(TOOLBAR);
      if (toolbar) hold(toolbar);
    }, true);
    // 共有の設定は他の画面（本体内のビューワーや別ウィンドウ）の変更にも追従する。
    window.addEventListener('storage', event => {
      if (event.key !== KEY && event.key !== null) return;
      applyRootState();
      window.dispatchEvent(new CustomEvent('meldex:toolbar-autohide-change', { detail: { enabled: isEnabled() } }));
    });
  }
  window.MeldexToolbarAutoHide = Object.freeze({ KEY, TOOLBAR, isEnabled, setEnabled, clearSetting, applyRootState, hold });
  applyRootState();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
