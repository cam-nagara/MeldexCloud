    if (document.getElementById('ann-toolbar')?.classList?.contains('visible')) return true;
    try {
      return typeof ann !== 'undefined' && !!ann?.active;
    } catch (_err) {
      return false;
    }
  }

  function _isAnnotationPhoneViewport() {
    return Math.max(0, Number(window.innerWidth) || Number(document.documentElement?.clientWidth) || 0) <= 640;
  }

  function _currentAnnotationTool() {
    const active = document.querySelector('#ann-toolbar .ann-tool.active[data-tool]');
    if (active?.dataset?.tool) return active.dataset.tool;
    try {
      if (typeof ann !== 'undefined' && ann?.tool) return ann.tool;
    } catch (_err) {
      // ann is owned by the annotation module.
    }
    return 'pen';
  }

  function _setAnnotationTool(tool) {
    if (typeof _annotationSelectTool === 'function') {
      _annotationSelectTool(tool);
      _syncAnnotationBarState();
      return true;
    }
    const button = Array.from(document.querySelectorAll('#ann-toolbar .ann-tool[data-tool]'))
      .find(el => el.dataset.tool === tool);
    if (button) {
      button.click();
    } else {
      try {
        if (typeof ann !== 'undefined') ann.tool = tool;
      } catch (_err) {}
    }
    _syncAnnotationBarState();
    return true;
  }

  function _openAnnotationMobileToolMenu(anchor, group) {
    const items = _annMobileGroupMembers(group);
    document.querySelectorAll('.ann-tool-popup').forEach(menu => menu.remove());
    const menu = document.createElement('div');
    menu.className = 'ann-tool-popup'; menu.setAttribute('role', 'menu');
    items.forEach(item => {
      const option = document.createElement('button');
      option.type = 'button'; option.className = 'ann-tool-popup-item';
      option.dataset.annSelectTool = item.tool; option.textContent = item.label;
      option.addEventListener('click', () => { _setAnnotationTool(item.tool); menu.remove(); });
      menu.appendChild(option);
    });
    document.body.appendChild(menu);
    positionPopup(menu, anchor.getBoundingClientRect(), { prefer: 'above', gap: 6 });
    menu.querySelector('button')?.focus();
  }

  function _annotationWidthInput() {
    const tool = _currentAnnotationTool();
    return document.querySelector(`[data-ann-width-tool="${tool}"]`)
      || document.querySelector('[data-ann-width-tool="pen"]');
  }

  function _stepAnnotationWidth(delta) {
    const input = _annotationWidthInput();
    if (!input) return false;
    const step = Number(input.step || 1) || 1;
    const min = Number(input.min || 1);
    const max = Number(input.max || 64);
    const current = Number(input.value || input.defaultValue || min);
    const next = Math.max(min, Math.min(max, current + (delta || 0) * step));
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  function _openAnnotationColor() {
    const swatch = document.getElementById('ann-color-swatch');
    if (!swatch) return false;
    swatch.click();
    return true;
  }

  function _toggleAnnotationVisibility() {
    if (_callGlobal('toggleOverlayVisibility')) {
      _syncAnnotationBarState();
      return true;
    }
    document.getElementById('btn-overlay-toggle')?.click?.();
    _syncAnnotationBarState();
    return true;
  }

  async function _clearAnnotationSurface(event) {
    const button = event?.currentTarget;
    if (button?.disabled) return false;
    if (typeof window.annClear !== 'function') {
      if (typeof showStatus === 'function') showStatus('アノテートを削除できませんでした', true);
      return false;
    }
    if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
    try { return await window.annClear(); }
    catch {
      if (typeof showStatus === 'function') showStatus('アノテートを削除できませんでした', true);
      return false;
    } finally {
      if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
    }
  }

  function _closeAnnotationToolbar() {
    if (document.body?.dataset) delete document.body.dataset.cloudMobileAnnotationRequested;
    return _callGlobal('closeAnnotationToolbar');
  }

  function _syncAnnotationBarState() {
    if (!_annotationBar) return;
    const tool = _currentAnnotationTool();
    _annotationBar.querySelectorAll('[data-ann-mobile-tool]').forEach((button) => {
      button.classList.toggle('active', button.dataset.annMobileTool === tool);
    });
    _annotationBar.querySelectorAll('[data-ann-mobile-group]').forEach((button) => {
      const group = button.dataset.annMobileGroup;
      const groupMembers = _annMobileGroupMembers(group);
      const isActive = groupMembers.some(member => member.tool === tool);
      button.classList.toggle('active', isActive);
      // 選択中ツールがこのグループに属する時だけアイコンを更新する。他グループの
      // ツールへ切り替わっても、直前にこのグループ内で選んでいたツールの見た目を保つ
      // （本体 gb-annotations の _annotationSelectTool と同じ設計）。
      if (isActive) _applyAnnMobileGroupIcon(button, group, groupMembers.find(member => member.tool === tool));
    });
    const visible = document.getElementById('btn-overlay-toggle')?.classList?.contains('active') !== false;
    _annotationBar.querySelector('[data-ann-mobile-visibility]')?.classList?.toggle('active', visible);
  }

  function _saveSelection() {
    const sel = window.getSelection?.();
    if (!sel || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    const editable = _editableFromNode(range.commonAncestorContainer);
    if (!editable) return false;
    _activeEditable = editable;
    _savedRange = range.cloneRange();
    try {
      if (typeof rtTarget !== 'undefined') rtTarget = editable;
      if (typeof rtSavedSelection !== 'undefined') rtSavedSelection = _savedRange.cloneRange();
    } catch (_err) {
      // rtTarget is a global lexical binding in the legacy editor bundle when available.
    }
    return true;
  }

  function _restoreSelection(saved = _savedRange) {
    const editable = _activeEditable || _getActiveEditable();
    if (!editable) return false;
    editable.focus?.({ preventScroll: true });
    if (!saved) return true;
    const rangeRoot = saved.commonAncestorContainer?.nodeType === Node.ELEMENT_NODE
      ? saved.commonAncestorContainer
      : saved.commonAncestorContainer?.parentElement;
    if (!rangeRoot?.isConnected || !editable.contains(rangeRoot)) {
      // contenteditableのtextContent/innerHTML更新後は旧RangeのnodeがDOM外になる。
      // Phone編集バーがそのRangeを復元すると選択APIが失敗し、直後の実選択も失われる。
      _savedRange = null;
      return true;
    }
    const sel = window.getSelection?.();
    if (!sel) return false;
    sel.removeAllRanges();
    sel.addRange(saved.cloneRange());
    try {
      if (typeof rtTarget !== 'undefined') rtTarget = editable;
      if (typeof rtSavedSelection !== 'undefined') rtSavedSelection = saved.cloneRange();
    } catch (_err) {
      // See _saveSelection().
    }
    return true;
  }

  function _dispatchInput() {
    const editable = _activeEditable || _getActiveEditable();
    editable?.dispatchEvent?.(new Event('input', { bubbles: true }));
  }

  function _isLegacyRichTextEditable(editable) {
    // Managed entity surfaces own native input/Undo, like their desktop bar.
    // The legacy list converter records a different block-history stack.
    if (editable?.matches?.('.meldex-entity-detail-editor')) return false;
    return !!editable?.matches?.('#page-content, #entity-freetext, #dp-editable');
  }

  function _execTextCommand(command, value, saved) {
    if (!_restoreSelection(saved)) return;
    const editable = _activeEditable || _getActiveEditable();
    if (_isLegacyRichTextEditable(editable) && typeof rtCmd === 'function') {
      rtCmd(command, value);
    } else if (command === 'bold' && editable?.matches(BOARD_BODY)
        && Number(getComputedStyle(editable).fontWeight) >= 600) {
      // カード全体の太さは本文の装飾とは独立。継承した太字を解除する span ではなく、
      // 選択部分の b だけを切り替え、同じ入力処理内でカードの太さを元に戻す。
      const weight = editable.style.getPropertyValue('font-weight');
      const priority = editable.style.getPropertyPriority('font-weight');
      editable.style.setProperty('font-weight', 'normal');
      try { document.execCommand(command, false, null); }
      finally {
        if (weight) editable.style.setProperty('font-weight', weight, priority);
        else editable.style.removeProperty('font-weight');
      }
    } else {
      document.execCommand(command, false, value || null);
    }
    _dispatchInput();
    _saveSelection();
  }

  function _formatBlock(tag) {
    _restoreSelection();
    const editable = _activeEditable || _getActiveEditable();
    if (_isLegacyRichTextEditable(editable) && typeof rtHeading === 'function' && tag !== 'P') rtHeading(tag);
    else document.execCommand('formatBlock', false, tag);
    _dispatchInput();
    _saveSelection();
  }

  // 書式を選んでいる間に別のカードや文書へ移動した場合、古い操作を確定させない。
  function _sameFormatOwner(owner, session) {
    const focused = _editableFromNode(document.activeElement);
    return owner?.isConnected && owner === _activeEditable && (!focused || focused === owner)
      && owner._bdEditSession === session && (!session || session.currentEdit())
      && (!owner.matches('.bd-text') || owner.matches(BOARD_BODY));
  }

  function _openColor(anchor, command) {
    if (typeof openColorPalette !== 'function' || !_restoreSelection()) return;
    const owner = _activeEditable, session = owner?._bdEditSession;
    const board = owner?.matches(BOARD_BODY);
    const fallback = command === 'hiliteColor' ? '#ffff88' : '#ffffff';
    let saved = _savedRange?.cloneRange(), closed = false;
    // 共通パレットはスウォッチへ自動フォーカスする。外の要素への blur は通常通り確定する。
    const keepEditing = event => {
      if (event.relatedTarget === anchor ||
          event.relatedTarget?.closest?.('.gb-palette-popup')?._bdFormatOwner === owner) {
        event.stopImmediatePropagation();
      }
    };
    openColorPalette(anchor, anchor?.dataset?.color || '', (color) => {
      if (closed || !_sameFormatOwner(owner, session)) return;
      if (board && (!saved || !owner.contains(saved.commonAncestorContainer))) return;
      const next = color || fallback;
      if (anchor?.dataset) anchor.dataset.color = next;
      _execTextCommand(command, next, saved);
      saved = _savedRange?.cloneRange();
    }, { onClose() {
      closed = true;
      if (!board) return;
      // Escape では共通パレットが onClose の後で起点ボタンへフォーカスを戻す。
      queueMicrotask(() => {
        owner.removeEventListener('blur', keepEditing, true);
        if (_sameFormatOwner(owner, session) &&
            (document.activeElement === anchor || document.activeElement === document.body)) {
          _restoreSelection(saved);
        }
      });
    }});
    if (board && !closed) {
      const popup = document.querySelector('.gb-palette-popup');
      if (popup) {
        popup._bdFormatOwner = owner;
        owner.addEventListener('blur', keepEditing, true);
      }
    }
  }

  function _normalizeSafeMobileUrl(rawUrl) {
    const input = String(rawUrl || '');
    if (/[\u0000-\u001f\u007f-\u009f]/.test(input)) return null;
    const raw = input.trim();
    if (!raw || /[\s<>"'\\]/.test(raw)) return null;
    let candidate = raw;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
      if (!/^[^\s/@]+\.[^\s/]{2,}([/?#].*)?$/i.test(candidate)) return null;
      candidate = 'https://' + candidate;
    }
    if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(candidate)) return null;
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) return null;
      return candidate;
    } catch (_err) {
      return null;
    }
  }

  function _createLink() {
    if (!_restoreSelection()) return;
    const owner = _activeEditable, session = owner?._bdEditSession;
    const url = window.prompt?.('リンク先URL');
    if (!url || !_sameFormatOwner(owner, session)) return;
    const safeUrl = _normalizeSafeMobileUrl(url);
    if (!safeUrl) {
      if (typeof showStatus === 'function') showStatus('安全なURLを入力してください', true);
      return;
    }
    _execTextCommand('createLink', safeUrl);
  }

  // ボードでは本文そのものを装飾する。ノート用のアイコン、仮の文字、別の編集欄は挿入しない。
  const BOARD_BODY = '.bd-node.bd-editing .bd-text[contenteditable="true"]';
  function _toggleBoardCallout(editable) {
    const sel = window.getSelection();
    if (!editable?.matches(BOARD_BODY) || document.activeElement !== editable || !sel?.rangeCount ||
        !editable.contains(sel.anchorNode) || !editable.contains(sel.focusNode)) return false;
    const range = sel.getRangeAt(0);
    const rows = [];
    // 初回の編集は text + br、見出し・箇条書きの操作後はブロック要素になる。
    // br 境界をブロック境界と二重に残すと、確定時の本文に余分な改行が入る。
    function collect(parent) {
      let run = [];
      const flush = br => {
        if (run.length) rows.push({nodes: run, br});
        else if (br) rows.push({nodes: [br], blank: true});
        run = [];
      };
      for (const child of parent.childNodes) {
        if (child.nodeName === 'BR') {
          flush(child);
        } else if (child.matches?.('ul,ol')) {
          flush();
          for (const item of child.children) if (item.matches('li')) collect(item);
        } else if (child.matches?.('div,p,h1,h2,h3,blockquote')) {
          flush();
          rows.push({nodes: [child], block: child, blank: !child.textContent});
        } else run.push(child);
      }
      flush();
    }
    collect(editable);
    const caret = range.startContainer;
    const touches = node => {
      if (range.collapsed && node.parentNode === caret) {
        const child = caret.childNodes[range.startOffset] || caret.lastChild;
        return child === node || (child?.nodeName === 'BR' && child.previousSibling === node);
      }
      if (!range.intersectsNode(node)) return false;
      // 行末から次行の先頭まで選択したとき、次の段落を含めない。
      if (!range.collapsed && node.contains(range.endContainer) && !range.endOffset) {
        let end = range.endContainer;
        while (end !== node && !end.previousSibling) end = end.parentNode;
        if (end === node) return false;
      }
      return true;
    };
    const selected = new Set(rows.filter(row => !row.blank && row.nodes.some(touches)));
    if (!selected.size) return false;
    const clear = [...selected].every(row => row.block?.classList.contains('callout-block'));
    if (!editable.dispatchEvent(new InputEvent('beforeinput', {bubbles:true, cancelable:true}))) return false;
    if (!editable.matches(BOARD_BODY) || document.activeElement !== editable ||
        !editable.contains(sel.anchorNode) || !editable.contains(sel.focusNode)) return false;

    // DOM 移動時に Range は親へ縮む。選択の向きと部分選択を元のテキストノードに戻す。
    const point = (node, offset) => {
      if (node.nodeType === Node.TEXT_NODE) return () => [node, offset];
      const right = node.childNodes[offset], left = node.childNodes[offset - 1];
      return () => {
        const edge = right?.isConnected ? right : left?.isConnected ? left : null;
        if (!edge) return [node, Math.min(offset, node.childNodes.length)];
        return [edge.parentNode, Array.prototype.indexOf.call(edge.parentNode.childNodes, edge) + Number(edge === left)];
      };
    };
    const anchor = point(sel.anchorNode, sel.anchorOffset), focus = point(sel.focusNode, sel.focusOffset);
    // 変換する行に接する空行は明示的な空ブロックへ。離れた段落の br は動かさない。
    const touched = new Set(selected);
    for (const [i, row] of rows.entries()) {
      if (!selected.has(row)) continue;
      for (const direction of [-1, 1]) {
        for (let j = i + direction; rows[j]?.blank && !rows[j].block; j += direction) {
          if (rows[j].nodes[0].parentNode !== row.nodes[0].parentNode) break;
          touched.add(rows[j]);
        }
      }
    }
    for (const [index, row] of rows.entries()) {
      const {nodes, block, br, blank} = row;
      const next = rows[index + 1];
      if (br && next?.nodes[0].parentNode === br.parentNode && (touched.has(row) || touched.has(next))) br.remove();
      if (!touched.has(row)) continue;
      if (block?.nodeName === 'DIV') {
        block.classList.toggle('callout-block', !clear);
        continue;
      }
      const first = nodes[0];
      const box = document.createElement('div');
      if (!blank) box.className = 'callout-block';
      first.before(box);
      // .callout-block は flex。複数の装飾断片も1行の本文として配列する。
      if (!block && nodes.length > 1) {
        const span = document.createElement('span');
        box.appendChild(span);
        span.append(...nodes);
      } else box.appendChild(first);
    }
    sel.setBaseAndExtent(...anchor(), ...focus());
    _dispatchInput();
    _saveSelection();
    return true;
  }

  function _insertCalloutFromMobile() {
    const editable = _activeEditable || _getActiveEditable();
    if (editable?.matches('.bd-text')) return _toggleBoardCallout(editable);
    _restoreSelection();
    if (typeof insertCallout === 'function') {
      insertCallout();
      _saveSelection();
      return true;
    }
    if (typeof showStatus === 'function') showStatus('コールアウトを挿入できませんでした', true);
    return false;
  }

  function _ensureMainButton() {
    if (_mainButton?.isConnected) return _mainButton;
    if (!document.body) return null;
    const existing = document.getElementById('cloud-mobile-main-button');
    if (existing) {
      _mainButton = existing;
      return _mainButton;
    }
    _mainButton = document.createElement('button');
    _mainButton.type = 'button';
    _mainButton.id = 'cloud-mobile-main-button';
    _mainButton.className = 'cloud-mobile-main-button';
    _mainButton.title = 'メニュー';
    _mainButton.setAttribute('aria-label', 'メニューを開く');
    _mainButton.appendChild(_icon('menu', 20));
    const label = document.createElement('span');
    label.className = 'cloud-mobile-label';
    label.textContent = 'メニュー';
    _mainButton.appendChild(label);
    _mainButton.hidden = true;
    _bindPressAction(_mainButton, _openMenuSheet);
    document.body.appendChild(_mainButton);
    return _mainButton;
  }

  function _stableItemId(item, index) {
    return String(item?.id || item?.type || `item-${index + 1}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || `item-${index + 1}`;
  }

  function _appendSheetSection(sheet, title, items, sectionId) {
    const section = document.createElement('section');
    section.className = 'cloud-mobile-menu-section';
    const heading = document.createElement('h3');
    heading.textContent = title;
    section.appendChild(heading);
    const grid = document.createElement('div');
    grid.className = 'cloud-mobile-menu-grid';
    items.forEach((item, index) => {
      if (!item || item.separator) return;
      const itemId = _stableItemId(item, index);
      const button = _button('cloud-mobile-menu-item', item.label, item.icon, () => {
        _closeMenuSheet();
        if (item.submenu) _openToolSubmenuSheet(item.label, item.submenu, `${sectionId || 'section'}-${itemId}`);
        else item.action?.({ trigger: _mainButton?.isConnected ? _mainButton : null });
      });
      if (item.submenu) button.setAttribute('aria-haspopup', 'dialog');
      if (item.disabled) {
        button.disabled = true;
        button.setAttribute('aria-disabled', 'true');
      }
      button.dataset.cloudMobileMenuAction = itemId;
      button.dataset.e2eId = `cloud-mobile-menu-${sectionId || 'section'}-${itemId}`;
      grid.appendChild(button);
    });
    section.appendChild(grid);
    sheet.appendChild(section);
  }

  function _openToolSubmenuSheet(titleText, items, sectionId) {
    if (!items?.length) return false;
    _closeOverflowSheet();
    _closeMenuSheet();
    _menuOverlay = document.createElement('div');
    _menuOverlay.className = 'cloud-mobile-menu-overlay';
    _fitOverlayToVisualViewport(_menuOverlay);
    _menuOverlay.setAttribute('role', 'presentation');

    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-menu-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', titleText || 'サブメニュー');
    _applySheetViewportLimit(sheet, _menuOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    title.textContent = titleText || 'メニュー';
    header.appendChild(title);
    const closeButton = _button('cloud-mobile-sheet-close', '閉じる', 'x', _closeMenuSheet);
    closeButton.dataset.cloudMobileMenuAction = 'close';
    closeButton.dataset.e2eId = 'cloud-mobile-tool-submenu-close';
    header.appendChild(closeButton);
    sheet.appendChild(header);

    _appendSheetSection(sheet, titleText || 'メニュー', items, sectionId || 'tool-submenu');
    _menuOverlay.appendChild(sheet);
    _menuOverlay.addEventListener('pointerdown', (event) => {
      if (event.target === _menuOverlay) _closeMenuSheet();
    });
    document.body.appendChild(_menuOverlay);
    return true;
  }

  function _fitOverlayToVisualViewport(overlay) {
    if (!overlay?.style) return;
    const vv = window.visualViewport;
    const heights = [
      Number(window.innerHeight || 0),
      Number(document.documentElement?.clientHeight || 0),
      Number(vv?.height || 0),
    ].filter(value => Number.isFinite(value) && value > 0);
    const viewportHeight = Math.max(1, Math.min(...(heights.length ? heights : [window.innerHeight || 1])));
    const top = Math.max(0, Math.min(Number(vv?.offsetTop || 0) || 0, viewportHeight - 1));
    const zoomRaw = getComputedStyle(document.documentElement).getPropertyValue('--meldex-ui-zoom')
      || document.documentElement.style.zoom
      || '1';
    const zoomValue = Number.parseFloat(String(zoomRaw).trim());
    const zoom = Number.isFinite(zoomValue) && zoomValue > 0 ? zoomValue : 1;
    const height = Math.max(1, (viewportHeight - top) / zoom);
    overlay.style.boxSizing = 'border-box';
    overlay.style.top = top + 'px';
    overlay.style.height = height + 'px';
    overlay.style.maxHeight = height + 'px';
    overlay.style.setProperty('--cloud-mobile-sheet-max-height', Math.max(1, height - 20) + 'px');
  }

  function _applySheetViewportLimit(sheet, overlay) {
    if (!sheet?.style) return;
    const maxHeight = overlay?.style?.getPropertyValue('--cloud-mobile-sheet-max-height') || '';
    if (!maxHeight) return;
    sheet.style.boxSizing = 'border-box';
    sheet.style.maxHeight = maxHeight;
    sheet.style.overflow = 'auto';
  }

  function _openMenuSheet() {
    if (!_isEnabled() || _hasBlockingModal()) return;
    _closeOverflowSheet();
    _closeMenuSheet();
    _menuOverlay = document.createElement('div');
    _menuOverlay.className = 'cloud-mobile-menu-overlay';
    _fitOverlayToVisualViewport(_menuOverlay);
    _menuOverlay.setAttribute('role', 'presentation');

    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-menu-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'スマホ用メニュー');
    _applySheetViewportLimit(sheet, _menuOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    title.textContent = 'メニュー';
    header.appendChild(title);
    const closeButton = _button('cloud-mobile-sheet-close', '閉じる', 'x', _closeMenuSheet);
    closeButton.dataset.cloudMobileMenuAction = 'close';
    closeButton.dataset.e2eId = 'cloud-mobile-menu-close';
    header.appendChild(closeButton);
    sheet.appendChild(header);

    const activeToolType = _activeToolType();
    const activeToolItems = _toolMenuItems(activeToolType);
    if (activeToolItems.length) _appendSheetSection(sheet, _toolMenuTitle(activeToolType), activeToolItems, `active-${activeToolType}`);
    if (LAYOUT_ITEMS.length) _appendSheetSection(sheet, 'レイアウト', LAYOUT_ITEMS, 'layout');
    _appendSheetSection(sheet, 'パネル', PANEL_ITEMS, 'panel');
    _appendSheetSection(sheet, 'ツール', _mobileWriteBlocked()
      ? TOOL_ITEMS.filter(item => item.label !== '新規作成')
      : TOOL_ITEMS, 'tool');

    _menuOverlay.appendChild(sheet);
    _menuOverlay.addEventListener('pointerdown', (event) => {
      if (event.target === _menuOverlay) _closeMenuSheet();
    });
    document.body.appendChild(_menuOverlay);
  }

  function _openToolMenuSheet(toolType) {
    if (!_isEnabled() || _hasBlockingModal()) return false;
    const toolItems = _toolMenuItems(toolType);
    if (!toolItems.length) return false;
    _closeOverflowSheet();
    _closeMenuSheet();
    _menuOverlay = document.createElement('div');
    _menuOverlay.className = 'cloud-mobile-menu-overlay';
    _fitOverlayToVisualViewport(_menuOverlay);
    _menuOverlay.setAttribute('role', 'presentation');

    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-menu-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', `${_toolMenuTitle(toolType)}メニュー`);
    _applySheetViewportLimit(sheet, _menuOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    title.textContent = _toolMenuTitle(toolType);
    header.appendChild(title);
    const closeButton = _button('cloud-mobile-sheet-close', '閉じる', 'x', _closeMenuSheet);
    closeButton.dataset.cloudMobileMenuAction = 'close';
    closeButton.dataset.e2eId = 'cloud-mobile-tool-menu-close';
    header.appendChild(closeButton);
    sheet.appendChild(header);

    _appendSheetSection(sheet, '操作', toolItems, `tool-${toolType || 'current'}`);
    _menuOverlay.appendChild(sheet);
    _menuOverlay.addEventListener('pointerdown', (event) => {
      if (event.target === _menuOverlay) _closeMenuSheet();
    });
    document.body.appendChild(_menuOverlay);
    return true;
  }

  function _closeMenuSheet() {
    _menuOverlay?.remove();
    _menuOverlay = null;
  }

  function _ensureEditBar() {
    if (_editBar || !document.body) return _editBar;
    _editBar = document.createElement('div');
    _editBar.id = 'cloud-mobile-editbar';
    _editBar.className = 'cloud-mobile-editbar';
    _editBar.setAttribute('role', 'toolbar');
    _editBar.setAttribute('aria-label', 'スマホ用書式ツールバー');
    _editBar.hidden = true;

    const row = document.createElement('div');
    row.className = 'cloud-mobile-editbar-row';
    EDITBAR_ITEMS.forEach((item) => {
      const button = _button('cloud-mobile-editbar-btn', item.label, item.icon, item.action);
      if (item.id) {
        button.dataset.cloudMobileEditbarAction = item.id;
        button.dataset.e2eId = 'cloud-mobile-editbar-' + item.id;
      }
      row.appendChild(button);
    });
    _editBar.appendChild(row);
    document.body.appendChild(_editBar);
    return _editBar;
  }

  function _ensureInputBar() {
    if (_inputBar || !document.body) return _inputBar;
    _inputBar = document.createElement('div');
    _inputBar.id = 'cloud-mobile-inputbar';
    _inputBar.className = 'cloud-mobile-inputbar';
    _inputBar.setAttribute('role', 'toolbar');
    _inputBar.setAttribute('aria-label', 'スマホ用入力ツールバー');
    _inputBar.hidden = true;
    const row = document.createElement('div');
    row.className = 'cloud-mobile-inputbar-row';
    INPUTBAR_ITEMS.forEach((item) => {
      const button = _button('cloud-mobile-inputbar-btn', item.label, item.icon, item.action);
      if (item.id) {
        button.dataset.cloudMobileInputbarAction = item.id;
        button.dataset.e2eId = 'cloud-mobile-inputbar-' + item.id;
      }
      row.appendChild(button);
    });
    _inputBar.appendChild(row);
    document.body.appendChild(_inputBar);
    return _inputBar;
  }

  function _ensureChatBar() {
    if (_chatBar || !document.body) return _chatBar;
    _chatBar = document.createElement('div');
    _chatBar.id = 'cloud-mobile-chatbar';
    _chatBar.className = 'cloud-mobile-chatbar';
    _chatBar.setAttribute('role', 'toolbar');
    _chatBar.setAttribute('aria-label', 'スマホ用チャット入力ツールバー');
    _chatBar.hidden = true;
    const row = document.createElement('div');
    row.className = 'cloud-mobile-chatbar-row';
    CHATBAR_ITEMS.forEach((item) => {
      const button = _button(item.className || 'cloud-mobile-chatbar-btn', item.label, item.icon, item.action);
      if (item.id) {
        button.dataset.cloudMobileChatbarAction = item.id;
        button.dataset.e2eId = 'cloud-mobile-chatbar-' + item.id;
      }
      row.appendChild(button);
    });
    _chatBar.appendChild(row);
    document.body.appendChild(_chatBar);
    return _chatBar;
  }

  function _ensureBoardBar() {
    if (_boardBar || !document.body) return _boardBar;
    _boardBar = document.createElement('div');
    _boardBar.id = 'cloud-mobile-boardbar';
    _boardBar.className = 'cloud-mobile-boardbar';
    _boardBar.setAttribute('role', 'toolbar');
    _boardBar.setAttribute('aria-label', 'スマホ用ボードツールバー');
    _boardBar.hidden = true;
    const row = document.createElement('div');
    row.className = 'cloud-mobile-boardbar-row';
    BOARD_ITEMS.forEach((item) => {
      const button = _button('cloud-mobile-boardbar-btn', item.label, item.icon, item.action);
      if (item.id) {
        button.dataset.cloudMobileBoardAction = item.id;
        button.dataset.e2eId = 'cloud-mobile-boardbar-' + item.id;
      }
      row.appendChild(button);
    });
    _boardBar.appendChild(row);
    document.body.appendChild(_boardBar);
    return _boardBar;
  }

  function _ensureAnnotationBar() {
    if (_annotationBar || !document.body) return _annotationBar;
    _annotationBar = document.createElement('div');
    _annotationBar.id = 'cloud-mobile-annotationbar';
    _annotationBar.className = 'cloud-mobile-annotationbar';
    _annotationBar.setAttribute('role', 'toolbar');
    _annotationBar.setAttribute('aria-label', 'スマホ用アノテートツールバー');
    _annotationBar.hidden = true;
    const row = document.createElement('div');
    row.className = 'cloud-mobile-annotationbar-row';
    ANNOTATION_ITEMS.forEach((item) => {
      const button = _button('cloud-mobile-annotationbar-btn', item.label, item.icon, item.group
        ? (event) => _openAnnotationMobileToolMenu(event.currentTarget, item.group)
        : (item.tool ? () => _setAnnotationTool(item.tool) : item.action));
      if (item.id) button.dataset.e2eId = 'cloud-mobile-annotationbar-' + item.id;
      if (item.tool) button.dataset.annMobileTool = item.tool;
      if (item.group) button.dataset.annMobileGroup = item.group;

/* === gb-cloud-mobile-editbar.part02.js === */
      if (item.id === 'visibility') button.dataset.annMobileVisibility = '1';
      row.appendChild(button);
    });
    _annotationBar.appendChild(row);
    document.body.appendChild(_annotationBar);
    _syncAnnotationBarState();
    return _annotationBar;
  }

  function _openOverflowSheet() {
    if (!_isEnabled()) return;
    _closeMenuSheet();
    _closeOverflowSheet();
    _overflowOverlay = document.createElement('div');
    _overflowOverlay.className = 'cloud-mobile-overflow-overlay';
    _fitOverlayToVisualViewport(_overflowOverlay);
    _overflowOverlay.setAttribute('role', 'presentation');
    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-overflow-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '書式メニュー');
    _applySheetViewportLimit(sheet, _overflowOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    title.textContent = '書式';
    header.appendChild(title);
    const closeButton = _button('cloud-mobile-sheet-close', '閉じる', 'x', _closeOverflowSheet);
    closeButton.dataset.cloudMobileMenuAction = 'close';
    closeButton.dataset.e2eId = 'cloud-mobile-overflow-close';
    header.appendChild(closeButton);
    sheet.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'cloud-mobile-menu-grid';
    const boardOwner = document.activeElement?.matches(BOARD_BODY) ? document.activeElement : null;
    if (boardOwner) _overflowOverlay._bdFormatOwner = boardOwner;
    const session = boardOwner?._bdEditSession;
    OVERFLOW_ITEMS.forEach((item, index) => {
      const itemId = _stableItemId(item, index);
      const button = _button('cloud-mobile-menu-item', item.label, item.icon, () => {
        _closeOverflowSheet();
        if (boardOwner && (document.activeElement !== boardOwner || !_sameFormatOwner(boardOwner, session))) return;
        if (!boardOwner && document.activeElement?.matches(BOARD_BODY)) return;
        item.action?.();
      });
      button.dataset.cloudMobileMenuAction = itemId;
      button.dataset.e2eId = `cloud-mobile-overflow-${itemId}`;
      grid.appendChild(button);
    });
    sheet.appendChild(grid);
    _overflowOverlay.appendChild(sheet);
    _overflowOverlay.addEventListener('pointerdown', (event) => {
      if (event.target !== _overflowOverlay) return;
      if (boardOwner && document.activeElement === boardOwner) event.preventDefault();
      _closeOverflowSheet();
    });
    document.body.appendChild(_overflowOverlay);
  }

  function _openNewItemSheet() {
    if (!_isEnabled()) return;
    if (_mobileWriteBlocked()) {
      if (typeof showStatus === 'function') showStatus('この保存先は閲覧のみです', true);
      return;
    }
    _closeMenuSheet();
    _closeOverflowSheet();
    _overflowOverlay = document.createElement('div');
    _overflowOverlay.className = 'cloud-mobile-overflow-overlay';
    _fitOverlayToVisualViewport(_overflowOverlay);
    _overflowOverlay.setAttribute('role', 'presentation');
    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-overflow-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '新規作成メニュー');
    _applySheetViewportLimit(sheet, _overflowOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    title.textContent = '新規作成';
    header.appendChild(title);
    const closeButton = _button('cloud-mobile-sheet-close', '閉じる', 'x', _closeOverflowSheet);
    closeButton.dataset.cloudMobileMenuAction = 'close';
    closeButton.dataset.e2eId = 'cloud-mobile-new-item-close';
    header.appendChild(closeButton);
    sheet.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'cloud-mobile-menu-grid';
    const items = window.MeldexCloudBootstrap?.filterPhase1CreateItems?.(NEW_ITEMS) || NEW_ITEMS;
    items.forEach((item, index) => {
      const itemId = _stableItemId(item, index);
      const button = _button('cloud-mobile-menu-item', item.label, item.icon, () => {
        _closeOverflowSheet();
        _createNewItemFromMobileSheet(item.type);
      });
      button.dataset.cloudMobileMenuAction = itemId;
      button.dataset.e2eId = `cloud-mobile-new-item-${itemId}`;
      grid.appendChild(button);
    });
    sheet.appendChild(grid);
    _overflowOverlay.appendChild(sheet);
    _overflowOverlay.addEventListener('pointerdown', (event) => {
      if (event.target === _overflowOverlay) _closeOverflowSheet();
    });
    document.body.appendChild(_overflowOverlay);
  }

  async function _createNewItemFromMobileSheet(type) {
    if (_mobileWriteBlocked()) {
      if (typeof showStatus === 'function') showStatus('この保存先は閲覧のみです', true);
      return;
    }
    const explorer = window.MeldexCloudMobileExplorer || null;
    const target = explorer?.currentFolderTarget?.()
      || explorer?.selectedFolderTarget?.()
      || null;
    if (target?.path && typeof addItemAt === 'function') {
      await addItemAt(target.path, type);
      if (explorer?.getMode?.() === 'list') explorer.renderCurrent?.({ force: true });
      return;
    }
    _callGlobal('showAddOutlinerItem', type);
  }

  function _openBoardOverflowSheet() {
    if (!_isEnabled()) return;
    _closeMenuSheet();
    _closeOverflowSheet();
    _overflowOverlay = document.createElement('div');
    _overflowOverlay.className = 'cloud-mobile-overflow-overlay';
    _fitOverlayToVisualViewport(_overflowOverlay);
    _overflowOverlay.setAttribute('role', 'presentation');
    const sheet = document.createElement('div');
    sheet.className = 'cloud-mobile-overflow-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'ボード操作メニュー');
    _applySheetViewportLimit(sheet, _overflowOverlay);

    const header = document.createElement('div');
    header.className = 'cloud-mobile-sheet-header';
    const title = document.createElement('strong');
    const currentBoardTitle = typeof _bdToolbarRoot === 'function'
      ? _bdToolbarRoot()?.querySelector('[data-bd-control="title"],#bd-title')?.textContent?.trim() : '';
    title.textContent = currentBoardTitle || (typeof bd !== 'undefined' && bd.label) || 'ボード';
