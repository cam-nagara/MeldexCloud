/* gb-text-selection-format.js: selection-triggered rich text format popup */
(function () {
  'use strict';

  const POPUP_CLASS = 'gb-text-selection-fmt';
  const ALLOWED_EDITABLES = [
    '#page-content',
    '#entity-freetext',
    '#dp-editable',
    '#board-note-editable',
    '.sn2-text[contenteditable="true"]',
    '.value-rich-editor[contenteditable="true"]',
    '.bd-node.bd-editing .bd-text[contenteditable="true"]',
    '.bd-conn-label[contenteditable="true"]',
  ].join(',');
  const FIELDS = [
    'textColor', 'fontSize', 'fontFamily',
    'bold', 'italic', 'textStrokeColor', 'textStrokeWidth',
    'bgColor', 'leftAccent', 'underline', 'accentColor',
  ];

  let _timer = null;
  let _savedRange = null;
  let _savedRoot = null;
  let _suppressUntil = 0;
  // 編集の開始時にプログラムで全選択した範囲。利用者が選び直すまでは書式ツールを出さない。
  let _ignoredRange = null;

  function _sameRange(a, b) {
    return !!(a && b
      && a.startContainer === b.startContainer && a.startOffset === b.startOffset
      && a.endContainer === b.endContainer && a.endOffset === b.endOffset);
  }

  function ignoreCurrentSelection() {
    const sel = window.getSelection?.();
    _ignoredRange = sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : null;
    clearTimeout(_timer);
    _closeSelectionPopup();
  }

  function _closeSelectionPopup() {
    document.querySelectorAll('.' + POPUP_CLASS).forEach(el => el.remove());
  }

  function _isCloudMobileEditingUiActive() {
    return !!window.MeldexCloudMobile?.isMobileEditingUiEnabled?.()
      || document.body?.dataset?.cloudMobileEditingUi === '1';
  }

  function _nodeElement(node) {
    if (!node) return null;
    return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  }

  function _isTransparentColor(value) {
    const raw = String(value || '').trim().toLowerCase().replace(/\s+/g, '');
    return !raw
      || raw === 'transparent'
      || raw === 'rgba(0,0,0,0)'
      || raw === 'rgba(0,0,0,0.0)';
  }

  function _allowedRootFromRange(range) {
    const root = _nodeElement(range.commonAncestorContainer)?.closest?.(ALLOWED_EDITABLES);
    if (!root || root.getAttribute('contenteditable') === 'false') return null;
    return root;
  }

  function _rangeRect(range) {
    const rects = Array.from(range.getClientRects()).filter(r => r.width || r.height);
    if (rects.length) return rects[0];
    const rect = range.getBoundingClientRect();
    return rect && (rect.width || rect.height) ? rect : null;
  }

  function _rangeAvoidRect(range) {
    const rects = Array.from(range.getClientRects()).filter(r => r.width || r.height);
    if (!rects.length) return _rangeRect(range);
    return rects.reduce((acc, r) => ({
      left: Math.min(acc.left, r.left),
      top: Math.min(acc.top, r.top),
      right: Math.max(acc.right, r.right),
      bottom: Math.max(acc.bottom, r.bottom),
      width: Math.max(acc.right, r.right) - Math.min(acc.left, r.left),
      height: Math.max(acc.bottom, r.bottom) - Math.min(acc.top, r.top),
    }), {
      left: rects[0].left,
      top: rects[0].top,
      right: rects[0].right,
      bottom: rects[0].bottom,
      width: rects[0].width,
      height: rects[0].height,
    });
  }

  function _restoreSelection() {
    if (!_savedRange || !_savedRoot?.isConnected) return false;
    const sel = window.getSelection();
    if (!sel) return false;
    // preventScroll を付けないと、選択を戻すたびに本文がスクロールしてしまう
    try { _savedRoot.focus?.({ preventScroll: true }); } catch { _savedRoot.focus?.(); }
    sel.removeAllRanges();
    sel.addRange(_savedRange.cloneRange());
    return true;
  }

  function _rangeIntersectsNode(range, node) {
    try {
      return !!(range && node && range.intersectsNode(node));
    } catch {
      return false;
    }
  }

  function _elementHasSelectedText(range, el) {
    if (!el || !_rangeIntersectsNode(range, el)) return false;
    return !!String(el.textContent || '').trim();
  }

  function _firstSelectedTextElement(range, root) {
    const startEl = _nodeElement(range.startContainer);
    if (range.startContainer?.nodeType === Node.TEXT_NODE && String(range.startContainer.textContent || '').trim()) {
      return startEl;
    }
    if (range.startContainer?.nodeType === Node.ELEMENT_NODE) {
      const child = range.startContainer.childNodes?.[range.startOffset] || null;
      const childEl = _nodeElement(child);
      if (childEl && root?.contains?.(childEl) && _elementHasSelectedText(range, childEl)) return childEl;
    }
    const walkerRoot = (startEl && root?.contains?.(startEl)) ? startEl : (_nodeElement(range.commonAncestorContainer) || root);
    if (!walkerRoot) return startEl || root;
    const walker = document.createTreeWalker(walkerRoot, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!String(node.textContent || '').trim()) return NodeFilter.FILTER_REJECT;
        if (!_rangeIntersectsNode(range, node)) return NodeFilter.FILTER_REJECT;
        const el = _nodeElement(node);
        return el && root?.contains?.(el) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const textNode = walker.nextNode();
    return _nodeElement(textNode) || startEl || root;
  }

  function _styleElementForRange(range) {
    const root = _allowedRootFromRange(range) || _savedRoot;
    const el = _firstSelectedTextElement(range, root);
    if (el && root?.contains?.(el)) return el;
    return _nodeElement(range.startContainer) || root;
  }

  function _computedValues(range) {
    const el = _styleElementForRange(range);
    const cs = el ? getComputedStyle(el) : null;
    const bg = cs?.backgroundColor || '';
    return {
      textColor: cs?.color || '',
      bgColor: _isTransparentColor(bg) ? '' : bg,
      fontWeight: parseInt(cs?.fontWeight || '400', 10) >= 600 ? 'bold' : '',
      fontStyle: cs?.fontStyle === 'italic' ? 'italic' : '',
      fontSize: parseInt(cs?.fontSize || '', 10) || '',
      fontFamily: typeof normalizeFontFamilyValue === 'function'
        ? normalizeFontFamilyValue(cs?.fontFamily || '')
        : (cs?.fontFamily || ''),
      textStrokeColor: cs?.webkitTextStrokeColor || '',
      textStrokeWidth: parseFloat(cs?.webkitTextStrokeWidth || '') || 0,
      leftAccent: false,
      underline: String(cs?.textDecorationLine || '').includes('underline'),
      accentColor: cs?.textDecorationColor || cs?.color || '',
    };
  }

  function _computedStyleFor(el) {
    try {
      return el && typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    } catch {
      return null;
    }
  }

  function _rootTextColor() {
    return _computedStyleFor(_savedRoot)?.color || 'var(--fg)';
  }

  function _rootFontSize() {
    return _computedStyleFor(_savedRoot)?.fontSize || '';
  }

  function _rootFontFamily() {
    const value = _computedStyleFor(_savedRoot)?.fontFamily || '';
    return typeof normalizeFontFamilyValue === 'function' ? normalizeFontFamilyValue(value) : value;
  }

  function _clearBackgroundColor() {
    const candidates = typeof document === 'undefined'
      ? [_savedRoot]
      : [_savedRoot, document.body, document.documentElement];
    for (const el of candidates) {
      const bg = _computedStyleFor(el)?.backgroundColor || '';
      if (!_isTransparentColor(bg)) return bg;
    }
    return 'var(--bg)';
  }

  function _stylePatch(prop, value) {
    if (prop === 'textColor') return { color: value || _rootTextColor() };
    if (prop === 'bgColor') return { backgroundColor: _isTransparentColor(value) ? _clearBackgroundColor() : value };
    if (prop === 'fontWeight') return { fontWeight: value === 'bold' ? 'bold' : 'normal' };
    if (prop === 'fontStyle') return { fontStyle: value === 'italic' ? 'italic' : 'normal' };
    if (prop === 'fontSize') return { fontSize: value ? value + 'px' : _rootFontSize() };
    if (prop === 'fontFamily') return { fontFamily: value || _rootFontFamily() };
    if (prop === 'textStrokeColor') return { webkitTextStrokeColor: value || 'transparent', paintOrder: value ? 'stroke fill' : '' };
    if (prop === 'textStrokeWidth') return { webkitTextStrokeWidth: value ? value + 'px' : '0px', paintOrder: value ? 'stroke fill' : '' };
    if (prop === 'underline') return { textDecoration: value ? 'underline' : 'none', textDecorationLine: value ? 'underline' : 'none' };
    if (prop === 'accentColor') {
      return {
        textDecorationColor: value || 'currentColor',
        borderLeftColor: value || 'currentColor',
      };
    }
    if (prop === 'leftAccent') {
      return {
        borderLeft: value ? '3px solid var(--accent)' : '0 solid transparent',
        paddingLeft: value ? '6px' : '0',
      };
    }
    return {};
  }

  function _captureUndoBeforeFormat(root) {
    if (!root) return;
    const scriptText = root.closest?.('.sn2-text[contenteditable="true"]');
    if (scriptText && typeof getActiveScriptNoteComponent === 'function') {
      const ed = getActiveScriptNoteComponent()?._editor;
      if (typeof ed?._pushUndo === 'function') {
        ed._pushUndo('書式設定変更');
        return;
      }
    }
    if (root.closest?.('.bd-node.bd-editing, .bd-conn-label[contenteditable="true"]') && typeof bdPushUndo === 'function') {
      bdPushUndo();
      return;
    }
    if (typeof _pushCustomUndo === 'function' && root.contentEditable === 'true') {
      _pushCustomUndo(root);
    }
  }

  function _clearStylePatch(styleProp) {
    if (styleProp === 'backgroundColor') return _stylePatch('bgColor', '');
    if (styleProp === 'color') return _stylePatch('textColor', '');
    if (styleProp === 'fontWeight') return _stylePatch('fontWeight', '');
    if (styleProp === 'fontStyle') return _stylePatch('fontStyle', '');
    if (styleProp === 'fontSize') return _stylePatch('fontSize', '');
    if (styleProp === 'fontFamily') return _stylePatch('fontFamily', '');
    if (styleProp === 'webkitTextStrokeColor') return _stylePatch('textStrokeColor', '');
    if (styleProp === 'webkitTextStrokeWidth') return _stylePatch('textStrokeWidth', '');
    if (styleProp === 'textDecorationLine') return _stylePatch('underline', false);
    return { [styleProp]: '' };
  }

  function _wrapSelectionWithStyle(patch) {
    if (!_restoreSelection()) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    _captureUndoBeforeFormat(_savedRoot);
    // Palette adjustments must replace the selected format rather than layer opaque backgrounds.
    const current = range.startContainer;
    if (current === range.endContainer && current.nodeType === 1 && current.tagName === 'SPAN'
        && range.startOffset === 0 && range.endOffset === current.childNodes.length
        && !current.className && !current.dataset.ruby) {
      Object.assign(current.style, patch);
      _savedRange = range.cloneRange();
      _savedRoot?.dispatchEvent?.(new Event('input', { bubbles: true }));
      return;
    }
    const span = document.createElement('span');
    Object.assign(span.style, patch);
    try {
      range.surroundContents(span);
    } catch {
      const contents = range.extractContents();
      span.appendChild(contents);
      range.insertNode(span);
    }
    sel.removeAllRanges();
    const nextRange = document.createRange();
    nextRange.selectNodeContents(span);
    sel.addRange(nextRange);
    _savedRange = nextRange.cloneRange();
    _savedRoot?.dispatchEvent?.(new Event('input', { bubbles: true }));
  }

  function _clearSelectionStyle(styleProp) {
    _wrapSelectionWithStyle(_clearStylePatch(styleProp));
  }

  // 計画書2026-08-04版§2.4: 専用のクリップボード行(旧 _selectionClipboardRow)は
  // 廃止し、gb-format-popup.js 共通の footerActions オプション（コピー/切り取り/
  // 貼り付け/閉じるを最下段1行へ右寄せ配置）へ統合した。呼び出し箇所は
  // _openForSelection() 内の openFormatPopup() 呼び出しを参照。

  function _focusSavedRoot() {
    const root = _savedRoot;
    if (!root?.isConnected) return;
    const doFocus = () => {
      // 遅延実行の間に別のポップアップ等がフォーカスを取った場合は奪い返さない
      const ae = document.activeElement;
      if (ae && ae !== document.body && ae !== root && !root.contains(ae)) return;
      try { root.focus({ preventScroll: true }); } catch { try { root.focus(); } catch {} }
    };
    doFocus();
    requestAnimationFrame(doFocus);
  }

  async function _runClipboardCommand(command) {
    if (!_restoreSelection()) return;
    const root = _savedRoot;
    if (command === 'cut' || command === 'paste') _captureUndoBeforeFormat(root);
    let changed = command === 'cut' || command === 'paste';
    try {
      if (command === 'paste') {
        let text = '';
        try {
          if (navigator.clipboard?.readText) text = await navigator.clipboard.readText();
        } catch {}
        if (text) document.execCommand('insertText', false, text);
        else document.execCommand('paste');
      } else {
        document.execCommand(command);
      }
    } catch (err) {
      changed = false;
      if (typeof showStatus === 'function') showStatus(labelForClipboardCommand(command) + 'できませんでした', true);
    } finally {
      const sel = window.getSelection();
      if (sel?.rangeCount) _savedRange = sel.getRangeAt(0).cloneRange();
      if (changed) root?.dispatchEvent?.(new Event('input', { bubbles: true }));
      _suppressUntil = Date.now() + 250;
    }
  }

  function labelForClipboardCommand(command) {
    if (command === 'copy') return 'コピー';
    if (command === 'cut') return '切り取り';
    if (command === 'paste') return '貼り付け';
    return '操作';
  }

  function _openForSelection(opts = {}) {
    const force = !!opts.force;
    if (_isCloudMobileEditingUiActive()) {
      _closeSelectionPopup();
      return;
    }
    if (!force && Date.now() < _suppressUntil) return;
    if (force) _suppressUntil = 0;
    // ポップアップ内の入力欄（ルビ等）を操作中は、selectionchange で閉じ直さない
    if (!force) {
      const openPopup = document.querySelector('.' + POPUP_CLASS);
      if (openPopup && openPopup.contains(document.activeElement)) return;
    }
    if (typeof openFormatPopup !== 'function') return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) {
      _closeSelectionPopup();
      return;
    }
    const range = sel.getRangeAt(0);
    if (_ignoredRange) {
      if (_sameRange(range, _ignoredRange)) {
        _closeSelectionPopup();
        return;
      }
      _ignoredRange = null;
    }
    const root = _allowedRootFromRange(range);
    const rect = root ? _rangeRect(range) : null;
    if (!root || !rect) {
      _closeSelectionPopup();
      return;
    }
    // 同じ選択のまま開いているなら作り直さない。作り直すと中の入力欄が毎回新しくなり、
    // ホバー中のスピンボタンが点滅し続ける（入力欄への値の設定でも選択変更の通知が届くため）。
    if (!force && root === _savedRoot && _sameRange(range, _savedRange)
        && document.querySelector('.' + POPUP_CLASS)?.isConnected) return;
    _savedRoot = root;
    _savedRange = range.cloneRange();
    const anchor = { getBoundingClientRect: () => rect };
    // 縦書きでは「水平/垂直」の読み替え（gb-format-popup.js の ALIGN_*_VERTICAL）を有効にし、
    // ポップアップも下ではなく左へ開く（下だと本文の続きを隠すため）。
    const verticalWriting = !!(window.MeldexNoteWritingMode && window.MeldexNoteWritingMode.isVertical(root));
    const popup = openFormatPopup(anchor, {
      fields: FIELDS,
      values: _computedValues(range),
      className: POPUP_CLASS,
      closeOnOutside: true,
      avoidRect: _rangeAvoidRect(range),
      focusTarget: root,
      verticalWriting,
      prefer: verticalWriting ? 'left' : undefined,
      // 計画書2026-08-04版§2.4: コピー/切り取り/貼り付け/閉じるは共通の footerActions
      // へ統合する（専用のクリップボード行は作らない）。閉じるは既存のEscapeハンドラと
      // 同じ後始末（パレット→書式ポップアップを閉じ、選択元へフォーカスを戻す）に揃える。
      footerActions: {
        commands: ['copy', 'cut', 'paste'],
        onCommand: (command) => { void _runClipboardCommand(command); },
        onClose: () => {
          if (typeof closeAllPalettePopups === 'function') closeAllPalettePopups();
          if (typeof closeAllFormatPopups === 'function') closeAllFormatPopups();
          else _closeSelectionPopup();
          _suppressUntil = Date.now() + 250;
          _focusSavedRoot();
        },
      },
      onChange(prop, value) {
        const normalized = prop === 'bold' ? 'fontWeight'
          : prop === 'italic' ? 'fontStyle'
          : prop;
        if (normalized === 'bgColor' && _isTransparentColor(value)) {
          _clearSelectionStyle('backgroundColor');
          return;
        }
        _wrapSelectionWithStyle(_stylePatch(normalized, value));
      },
    });
    popup?.setAttribute?.('role', 'dialog');
    popup?.setAttribute?.('aria-label', '選択範囲の書式設定');
  }

  function _schedule() {
    clearTimeout(_timer);
    _timer = setTimeout(_openForSelection, 90);
  }

  document.addEventListener('selectionchange', (ev) => {
    // 書式ポップアップ・色パレットの中の入力欄が出す通知では開き直さない。
    const source = ev.target?.nodeType === 1 ? ev.target : null;
    if (source?.closest?.('.gb-fmt-popup, .gb-palette-popup')) return;
    _schedule();
  });
  // Escape は共通ポップアップの汎用ハンドラより先（登録順）に受けて、編集中セルへ
  // フォーカスを戻して閉じる（ルビ入力欄などフォーカスがポップアップ内にある場合の復帰経路）
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!document.querySelector('.' + POPUP_CLASS)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (typeof closeAllPalettePopups === 'function') closeAllPalettePopups();
    if (typeof closeAllFormatPopups === 'function') closeAllFormatPopups();
    else _closeSelectionPopup();
    _suppressUntil = Date.now() + 250;
    _focusSavedRoot();
  }, true);
  // ポップアップ内にフォーカスがある間だけ Tab / Shift+Tab を内部循環させる。
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    const popup = document.querySelector('.' + POPUP_CLASS);
    if (!popup) return;
    if (!popup.contains(document.activeElement)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (typeof gbCyclePopupFocus === 'function') gbCyclePopupFocus(popup, ev.shiftKey);
  }, true);
  document.addEventListener('mouseup', _schedule, true);
  document.addEventListener('keyup', (ev) => {
    const key = String(ev?.key || '');
    if (key.startsWith('Arrow') || key === 'Shift' || key === 'Home' || key === 'End') _schedule();
  }, true);
  document.addEventListener('pointerdown', (ev) => {
    _ignoredRange = null;
    if (ev.target?.closest?.('.gb-fmt-popup, .gb-palette-popup')) _suppressUntil = Date.now() + 800;
  }, true);
  // 利用者のキー操作（Shift+矢印・Ctrl+A など）で選び直した時は、同じ範囲でも書式ツールを出す。
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Shift' || ev.shiftKey || ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 'a')) {
      _ignoredRange = null;
      _schedule();
    }
  }, true);
  document.addEventListener('contextmenu', () => {
    _suppressUntil = Date.now() + 800;
    clearTimeout(_timer);
    _closeSelectionPopup();
  }, true);

  function _contextSelectionText(target) {
    const input = target?.closest?.('textarea,input[type="text"],input[type="search"],input[type="url"],input[type="email"]');
    if (input && typeof input.selectionStart === 'number' && input.selectionEnd > input.selectionStart) {
      return String(input.value || '').slice(input.selectionStart, input.selectionEnd).trim();
    }
    const sel = window.getSelection?.();
    const text = String(sel?.toString?.() || '').trim();
    if (!text || !sel?.rangeCount) return '';
    const range = sel.getRangeAt(0);
    return _rangeIntersectsNode(range, target) ? text : '';
  }

  function _contextImageUrl(target) {
    const img = target?.closest?.('img');
    if (img?.currentSrc || img?.src) {
      try { return new URL(img.currentSrc || img.src, location.href).href; } catch { return img.currentSrc || img.src || ''; }
    }
    const el = _nodeElement(target);
    const bg = _computedStyleFor(el)?.backgroundImage || '';
    const match = bg.match(/url\(["']?(.+?)["']?\)/);
    if (!match) return '';
    try { return new URL(match[1], location.href).href; } catch { return match[1] || ''; }
  }

  function _openGoogleUrl(url) {
    const win = window.open(url, '_blank', 'noopener');
    if (win) win.opener = null;
  }

  function _restoreGoogleContextFocus(target) {
    const focusTarget = target?.closest?.('[contenteditable="true"], textarea, input, button, [tabindex]');
    if (!focusTarget?.isConnected || typeof focusTarget.focus !== 'function') return;
    try { focusTarget.focus({ preventScroll: true }); } catch { try { focusTarget.focus(); } catch {} }
  }

  function _googleContextItems(menu) {
    return Array.from(menu?.querySelectorAll?.('.gb-context-menu-item:not(:disabled)') || [])
      .filter(item => {
        if (!(item instanceof HTMLElement) || item.classList.contains('disabled')) return false;
        const rect = item.getBoundingClientRect();
        const style = getComputedStyle(item);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
  }

  function _focusGoogleContextItem(menu, direction) {
    const items = _googleContextItems(menu);
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    const next = direction === 'first'
      ? 0
      : direction === 'last'
        ? items.length - 1
        : (Math.max(0, current) + direction + items.length) % items.length;
    items[next]?.focus?.();
  }

  function _openSelectionAi(root, range, translate) {
    const original = range.toString();
    const snapshot = root.innerHTML;
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    const startOffset = range.startOffset;
    const endOffset = range.endOffset;
    const body = document.createElement('div');
    body.style.cssText = 'display:grid;gap:8px;min-width:0;';
    body.innerHTML = `
      <label class="gb-label" for="selection-ai-cli">使用するCLI</label>
      <select class="gb-input" id="selection-ai-cli">
        <option value="codex">Codex CLI</option><option value="claude_code">Claude Code</option>
        <option value="antigravity_cli">Antigravity CLI</option>
      </select>
      <label class="gb-label" for="selection-ai-instruction">指示</label>
      <textarea class="gb-textarea" id="selection-ai-instruction" rows="2" maxlength="2000"></textarea>
      <button type="button" class="gb-btn gb-btn-primary" data-ai-generate>案を生成</button>
      <p data-ai-status role="status" aria-live="polite"></p>
      <label class="gb-label" for="selection-ai-result" hidden>生成結果</label>
      <textarea class="gb-textarea" id="selection-ai-result" rows="8" hidden></textarea>
    `;
    const select = body.querySelector('select');
    const instruction = body.querySelector('#selection-ai-instruction');
    const result = body.querySelector('#selection-ai-result');
    const status = body.querySelector('[data-ai-status]');
    const generate = body.querySelector('[data-ai-generate]');
    generate.style.justifySelf = 'start';
    const footer = document.createElement('div');
    footer.className = 'gb-field-row';
    footer.style.flexWrap = 'wrap';
    const actions = ['選択範囲を置き換え', '選択範囲の下に追記'].map(label => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'gb-btn';
      button.textContent = label;
      button.disabled = true;
      return button;
    });
    footer.append(...actions);
    const controller = new AbortController();
    const modal = window.GBUI.createModal({
      id: 'selection-ai-edit', title: translate ? '日本語に翻訳' : 'AIで文章を編集',
      body, footer, initialFocus: instruction, returnFocus: root,
      onClose: () => controller.abort(),
    });
    const preferred = document.getElementById('chat-provider')?.value;
    if ([...select.options].some(option => option.value === preferred)) select.value = preferred;
    instruction.value = translate ? '日本語に翻訳してください。' : '';
    const syncActions = () => actions.forEach(button => { button.disabled = !result.value.trim() || generate.disabled; });
    function clearResult() {
      result.value = '';
      result.hidden = true;
      body.querySelector('label[for="selection-ai-result"]').hidden = true;
      status.textContent = '';
      syncActions();
    }
    instruction.addEventListener('input', clearResult);
    select.addEventListener('change', clearResult);
    result.addEventListener('input', syncActions);
    generate.addEventListener('click', async () => {
      if (!instruction.value.trim()) { instruction.focus(); return; }
      clearResult();
      generate.disabled = true;
      instruction.disabled = true;
      select.disabled = true;
      syncActions();
      status.textContent = 'CLIで生成中…';
      try {
        const response = await apiPost('/cli-chat/edit-selection',
          { provider: select.value, text: original, instruction: instruction.value },
          { signal: controller.signal, silentError: true, timeoutMs: 130000 });
        result.value = String(response?.text || '');
        result.hidden = !result.value;
        body.querySelector('label[for="selection-ai-result"]').hidden = result.hidden;
        status.textContent = result.value ? '' : '生成結果を取得できませんでした。';
      } catch (error) {
        if (!controller.signal.aborted) status.textContent = error.message;
      } finally {
        generate.disabled = false;
        instruction.disabled = false;
        select.disabled = false;
        syncActions();
      }
    });
    actions.forEach((button, index) => button.addEventListener('click', () => {
      if (!root.isConnected || !root.isContentEditable || root.innerHTML !== snapshot
          || !root.contains(startNode) || !root.contains(endNode)
          || range.startContainer !== startNode || range.endContainer !== endNode
          || range.startOffset !== startOffset || range.endOffset !== endOffset || range.toString() !== original) {
        status.textContent = '編集中の文章が変わりました。結果をコピーするか、範囲を選び直してください。';
        return;
      }
      const insertion = range.cloneRange();
      if (index) {
        const block = _nodeElement(endNode)?.closest('p,div,li,blockquote,h1,h2,h3,h4,h5,h6');
        if (block && block !== root && root.contains(block) && range.intersectsNode(block)) insertion.selectNodeContents(block);
        insertion.collapse(false);
      }
      const fragment = document.createDocumentFragment();
      const lines = ((index ? '\n' : '') + result.value).split(/\r?\n/);
      lines.forEach((line, lineIndex) => {
        if (lineIndex) fragment.appendChild(document.createElement('br'));
        fragment.appendChild(document.createTextNode(line));
      });
      const end = fragment.lastChild;
      modal.close('submit', { animate: false });
      _captureUndoBeforeFormat(root);
      insertion.deleteContents();
      insertion.insertNode(fragment);
      insertion.setStartAfter(end);
      insertion.collapse(true);
      root.focus({ preventScroll: true });
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(insertion);
      root.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
    }));
    _closeSelectionPopup();
    modal.open();
  }

  function _googleContextActions(ev) {
    const target = ev?.target;
    const text = _contextSelectionText(target);
    const imageUrl = _contextImageUrl(target);
    const actions = [];
    if (text) {
      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const root = range && _allowedRootFromRange(range);
      if (root?.isContentEditable && _rangeIntersectsNode(range, target)
          && window.MeldexCliUsageUi?.isDesktopCliSurface?.()) {
        const savedRange = range.cloneRange();
        actions.push(
          { type: 'ai', label: '日本語に翻訳…', icon: 'languages', run: () => _openSelectionAi(root, savedRange, true) },
          { type: 'ai', label: 'AIで文章を編集…', icon: 'sparkles', run: () => _openSelectionAi(root, savedRange, false) },
        );
      }
      actions.push({
        label: 'Googleで検索',
        icon: 'search',
        run: () => _openGoogleUrl('https://www.google.com/search?q=' + encodeURIComponent(text)),
      });
    }
    if (imageUrl) {
      actions.push({
        label: 'Googleで画像検索',
        icon: 'scanSearch',
        // 端末内の画像の場所は外へ渡さない（判定はビューワーと共通）。
        run: () => _openGoogleUrl(window.MeldexResourceUrl.imageSearchUrl(imageUrl)),
      });
    }
    return actions;
  }

  function _appendGoogleContextItems(menu, actions) {
    if (!menu || menu.querySelector?.('[data-gb-google-context="1"]')) return;
    const existing = new Set([...menu.querySelectorAll('[role="menuitem"], button')]
      .map(item => (item.getAttribute('aria-label') || item.textContent || '').trim()));
    actions = actions.filter(action => !existing.has(action.label));
    if (!actions.length) return;
    if (menu.childElementCount) {
      const sep = document.createElement('div');
      sep.className = 'gb-context-menu-sep';
      sep.dataset.gbGoogleContext = '1';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    actions.forEach(action => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'gb-context-menu-item';
      item.dataset.gbGoogleContext = '1';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-label', action.label);
      if (typeof lucide === 'function') {
        const icon = document.createElement('span');
        icon.className = 'menu-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = lucide(action.icon, 14);
        item.appendChild(icon);
      }
      const label = document.createElement('span');
      label.className = 'menu-label';
      label.textContent = action.label;
      item.appendChild(label);
      item.addEventListener('click', (clickEv) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
        if (typeof menu._gbGoogleContextClose === 'function') menu._gbGoogleContextClose(false);
        else document.querySelectorAll('.gb-context-menu').forEach(el => {
          el._meldexContextMenuCleanup?.();
          el.remove();
        });
        action.run();
      });
      menu.appendChild(item);
    });
  }

  function _showGoogleContextMenu(ev, actions) {
    document.querySelectorAll('.gb-google-context-menu').forEach(el => {
      if (typeof el._gbGoogleContextClose === 'function') el._gbGoogleContextClose(false);
      else el.remove();
    });
    if (typeof closeColHeaderMenu === 'function') closeColHeaderMenu();
    if (typeof closeAllDropdowns === 'function') closeAllDropdowns();
    const sourceTarget = ev?.target;
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu gb-google-context-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '選択範囲の操作');
    _appendGoogleContextItems(menu, actions);
    const cleanup = { pointer: null, key: null };
    const close = (restoreFocus = true) => {
      menu.remove();
      if (cleanup.pointer) document.removeEventListener('pointerdown', cleanup.pointer);
      if (cleanup.key) menu.removeEventListener('keydown', cleanup.key);
      if (restoreFocus) _restoreGoogleContextFocus(sourceTarget);
    };
    menu._gbGoogleContextClose = close;
    document.body.appendChild(menu);
    if (typeof positionPopup === 'function') {
      positionPopup(menu, { left: ev.clientX, right: ev.clientX, top: ev.clientY, bottom: ev.clientY });
    } else {
      const z = typeof _getZoom === 'function' ? _getZoom() : 1;
      menu.style.position = 'fixed';
      menu.style.left = (ev.clientX / z) + 'px';
      menu.style.top = (ev.clientY / z) + 'px';
      if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
    }
    setTimeout(() => {
      cleanup.pointer = (downEv) => {
        if (!menu.contains(downEv.target)) {
          close(true);
        }
      };
      cleanup.key = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          close(true);
          return;
        }
        if (keyEv.key === 'ArrowDown') {
          keyEv.preventDefault();
          _focusGoogleContextItem(menu, 1);
        } else if (keyEv.key === 'ArrowUp') {
          keyEv.preventDefault();
          _focusGoogleContextItem(menu, -1);
        } else if (keyEv.key === 'Home') {
          keyEv.preventDefault();
          _focusGoogleContextItem(menu, 'first');
        } else if (keyEv.key === 'End') {
          keyEv.preventDefault();
          _focusGoogleContextItem(menu, 'last');
        }
      };
      document.addEventListener('pointerdown', cleanup.pointer);
      menu.addEventListener('keydown', cleanup.key);
      _focusGoogleContextItem(menu, 'first');
    }, 0);
  }

  document.addEventListener('contextmenu', (ev) => {
    const actions = _googleContextActions(ev);
    if (!actions.length) return;
    if (ev.defaultPrevented) {
      setTimeout(() => {
        const menus = Array.from(document.querySelectorAll('.gb-context-menu'))
          .filter(menu => !menu.classList.contains('gb-google-context-menu') && menu.isConnected);
        if (menus.length) _appendGoogleContextItems(menus[menus.length - 1], actions);
        else if (actions.some(action => action.type === 'ai')) _showGoogleContextMenu(ev, actions);
      }, 0);
      return;
    }
    ev.preventDefault();
    _showGoogleContextMenu(ev, actions);
  });

  window.GBTextSelectionFormat = {
    openForSelection: _openForSelection,
    close: _closeSelectionPopup,
    ignoreCurrentSelection,
    suppressFor(milliseconds = 1000) {
      _suppressUntil = Math.max(_suppressUntil, Date.now() + Math.max(0, Number(milliseconds) || 0));
      clearTimeout(_timer);
      _closeSelectionPopup();
    },
  };
})();
