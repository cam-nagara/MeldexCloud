  function _sourceRangeFromVisibleOffsets(source, offsets, allowCollapsed = false) {
    if (!offsets) return null;
    const text = String(source || '');
    const map = _mapVisibleChars(text, arguments[3] || {});
    if (!map.length) return allowCollapsed ? { start: 0, end: 0 } : null;
    if (allowCollapsed && offsets.start >= map.length && offsets.end >= map.length) {
      return { start: text.length, end: text.length };
    }
    const visibleStart = Math.max(0, Math.min(map.length - 1, offsets.start));
    const visibleEnd = Math.max(visibleStart, Math.min(map.length, offsets.end));
    if (visibleEnd === visibleStart && allowCollapsed) {
      const collapsed = visibleStart >= map.length ? text.length : map[visibleStart];
      return { start: collapsed, end: collapsed };
    }
    return {
      start: map[visibleStart],
      end: visibleEnd > visibleStart ? map[visibleEnd - 1] + 1 : map[visibleStart] + 1,
    };
  }

  function _bubbleTargetFromElement(row, selectedText, bubble) {
    const index = Number(row?.dataset?.chatMessageIndex);
    if (!Number.isInteger(index)) return null;
    const source = _messageContentString(index);
    if (!source) return null;
    if (!selectedText) return { kind: 'bubble', index, start: 0, end: source.length };
    const mapped = _sourceRangeFromVisibleOffsets(source, _selectionTextOffsetsIn(bubble), false, { renderedMarkdown: true });
    if (mapped) return { kind: 'bubble', index, start: mapped.start, end: mapped.end };
    const start = source.indexOf(selectedText);
    if (start < 0) return null;
    return { kind: 'bubble', index, start, end: start + selectedText.length };
  }

  function _openForInputSelection(event) {
    const editor = _chatRichInput();
    if (editor && (document.activeElement === editor || editor.contains(document.activeElement))) {
      const offsets = _selectionTextOffsetsIn(editor);
      if (!offsets || offsets.end <= offsets.start) return;
      const range = window.getSelection()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
      const avoidRect = _selectionAvoidRect(range, editor);
      const rect = _eventRect(event) || _selectionRect(range, editor);
      const target = _richInputTargetFromSelection(editor, rect, false);
      if (target && rect) _openPopup(target, rect, editor, avoidRect);
      return;
    }
    const input = _chatInput();
    if (!input || document.activeElement !== input) return;
    if ((input.selectionEnd || 0) <= (input.selectionStart || 0)) return;
    const avoidRect = input.getBoundingClientRect();
    const rect = _eventRect(event) || avoidRect;
    _openPopup(_inputTargetFromSelection(input, rect), rect, input, avoidRect);
  }

  function _openForBubbleSelection() {
    const target = _chatCopyTargetFromSelection();
    if (!target) return;
    const rect = _selectionRect(target.range, target.bubble);
    const avoidRect = _selectionAvoidRect(target.range, target.bubble);
    if (rect) _openCopyPopup(target, rect, avoidRect);
  }

  function _hasActiveChatFormatSelection() {
    // シート等の入力欄でキャレットを移しただけなら、非表示のチャットを探さない。
    if (document.activeElement?.id !== 'chat-input' && window.getSelection()?.isCollapsed) return false;
    const input = _chatInput();
    if (input && document.activeElement === input && (input.selectionEnd || 0) > (input.selectionStart || 0)) {
      return true;
    }
    const editor = _chatRichInput();
    if (editor) {
      const offsets = _selectionTextOffsetsIn(editor);
      if (offsets && offsets.end > offsets.start) return true;
    }
    if (_chatCopyTargetFromSelection()) return true;
    return false;
  }

  function _scheduleSelectionOpen(event) {
    // 境界のドラッグでチャットの選択は始まらない。選択そのものの変化は
    // selectionchange に任せ、幅変更直後に Selection を同期取得しない。
    if (event?.target?.closest?.('.gb-split-handle')) return;
    _rememberRichInputSelection();
    clearTimeout(_timer);
    _timer = setTimeout(() => {
      if (_isFormatPopupInteraction(event) || Date.now() < _suppressUntil) return;
      if (!_hasActiveChatFormatSelection()) {
        _closePopup();
        return;
      }
      _openForInputSelection(event);
      _openForBubbleSelection();
    }, 90);
  }

  function _handleContextMenu(event) {
    if (event.target?.closest?.('.gb-fmt-popup, .gb-palette-popup')) return;
    clearTimeout(_timer);
    const editor = event.target?.closest?.('#' + RICH_INPUT_ID);
    if (editor) {
      event.preventDefault();
      const rect = _eventRect(event);
      const target = _richInputTargetFromSelection(editor, rect, true);
      const range = window.getSelection()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
      if (target) {
        _openPopup(target, rect, editor, _selectionAvoidRect(range, editor), { inputContextMenu: true, force: true });
        _suppressUntil = Date.now() + 800;
      }
      return;
    }
    const input = event.target?.closest?.('#chat-input');
    if (input) {
      event.preventDefault();
      const rect = _eventRect(event);
      _openPopup(_inputTargetFromSelection(input, rect), rect, input, input.getBoundingClientRect(), { inputContextMenu: true, force: true });
      _suppressUntil = Date.now() + 800;
      return;
    }
    const copyTarget = _chatCopyTargetFromSelection();
    if (copyTarget && event.target?.closest?.('.chat-message-bubble')) {
      event.preventDefault();
      _openCopyPopup(copyTarget, _eventRect(event), _selectionAvoidRect(copyTarget.range, copyTarget.bubble));
    }
  }

  function _isBlankRichBlock(block) {
    return !String(block?.textContent || '').replace(/\u200b/g, '').length;
  }

  function _setCaretInRichBlock(editor, block, visibleColumn) {
    const pos = _textPositionAtVisibleOffset(block, Math.max(0, Number(visibleColumn) || 0));
    const range = document.createRange();
    range.setStart(pos.node, pos.offset);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    editor.focus();
  }

  function _handleRichInputVerticalNavigation(event, editor) {
    const key = String(event?.key || '');
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const selection = window.getSelection();
    if (!editor || !selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    if (!editor.contains(_nodeElement(range.commonAncestorContainer))) return false;
    const blocks = _richInputBlocks(editor);
    const block = _richDirectBlock(editor, range.startContainer, range.startOffset);
    const index = blocks.indexOf(block);
    const targetIndex = index + (key === 'ArrowDown' ? 1 : -1);
    if (index < 0 || targetIndex < 0 || targetIndex >= blocks.length) return false;
    const target = blocks[targetIndex];
    if (!_isBlankRichBlock(block) && !_isBlankRichBlock(target)) {
      _richVerticalColumn = null;
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    const column = Number.isFinite(_richVerticalColumn)
      ? _richVerticalColumn
      : _visibleOffsetInBlock(block, range.startContainer, range.startOffset);
    _richVerticalColumn = column;
    _setCaretInRichBlock(editor, target, column);
    return true;
  }

  function _insertSourceTextAtRichSelection(text) {
    const input = _chatInput();
    const editor = _chatRichInput();
    const source = editor ? _richInputToMarkdown(editor).replace(/\r\n?/g, '\n') : '';
    const range = editor ? _richSelectionSourceRange(editor, true, source) : null;
    if (!input || !editor || !range) return false;
    const insert = String(text || '').replace(/\r\n?/g, '\n');
    const nextSource = source.slice(0, range.start) + insert + source.slice(range.end);
    const caret = range.start + insert.length;
    _richVerticalColumn = null;
    return _applyRichInputSourceEdit(source, nextSource, range.start, range.end, caret, caret);
  }

  function _ensureRichInput() {
    const input = _chatInput();
    if (!input) return null;
    let editor = _chatRichInput();
    if (!editor) {
      editor = document.createElement('div');
      editor.id = RICH_INPUT_ID;
      editor.className = RICH_INPUT_CLASS;
      editor.contentEditable = 'true';
      editor.spellcheck = false;
      editor.setAttribute('spellcheck', 'false');
      editor.dataset.sourceInputId = input.id;
      editor.dataset.placeholder = input.getAttribute('placeholder') || 'メッセージを入力...';
      editor.setAttribute('role', 'textbox');
      editor.setAttribute('aria-multiline', 'true');
      editor.setAttribute('aria-label', 'メッセージ入力');
      editor.tabIndex = 0;
      input.classList.add(HIDDEN_INPUT_CLASS);
      input.setAttribute('aria-hidden', 'true');
      input.tabIndex = -1;
      input.insertAdjacentElement('afterend', editor);
      if (typeof _chatBindImeCompositionGuard === 'function') _chatBindImeCompositionGuard(RICH_INPUT_ID);
      _renderRichInputFromSource();
    }
    return editor;
  }

  function _chatClipboardAttachmentFiles(event) {
    const files = [];
    const seen = new Set();
    const addFile = (file) => {
      if (!file) return;
      const key = [file.name || '', file.type || '', file.size || 0, file.lastModified || 0].join('\n');
      if (seen.has(key)) return;
      seen.add(key);
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
      if (file.type?.startsWith('image/') || isPdf) files.push(file);
    };
    Array.from(event.clipboardData?.files || []).forEach(addFile);
    Array.from(event.clipboardData?.items || []).forEach((item) => {
      if (item?.kind !== 'file') return;
      try { addFile(item.getAsFile()); } catch {}
    });
    return files;
  }

  async function _handleChatClipboardAttachments(event) {
    if (typeof _chatUploadAttachment !== 'function') return false;
    const files = _chatClipboardAttachmentFiles(event);
    if (!files.length) return false;
    event.preventDefault();
    event.stopPropagation();
    let uploaded = 0;
    for (const file of files) {
      if (await _chatUploadAttachment(file)) uploaded += 1;
    }
    if (uploaded > 0 && typeof showStatus === 'function') {
      showStatus(uploaded === 1 ? 'クリップボードから添付しました' : uploaded + '件を添付しました');
    }
    return uploaded > 0;
  }

  // 入力欄の直下に文字だけが置かれた状態を、1行の要素へ包む。空の入力欄（送信直後など）へ打ち始めると、
  // ブラウザは行の要素を作らずに文字だけを置く。そのままだと行の位置を数えられず、Shift+Enter の改行が文頭へ入って
  // 続きの文字が前の行の手前へ入る。また、後ろに行の要素が続くと、直下の文字が本文から落ちる。
  // 日本語入力の変換中は触らない（変換が途切れる）。確定した時に包む。
  function _wrapLooseRichInputText(editor) {
    if (!editor || _richInputComposing || _updatingFromPlain || _updatingFromRich) return false;
    const isLine = node => node.nodeType === Node.ELEMENT_NODE && /^(DIV|P|H[1-6]|UL|OL|BLOCKQUOTE|PRE)$/.test(node.nodeName);
    const nodes = Array.from(editor.childNodes);
    if (!nodes.some(node => node.nodeType === Node.TEXT_NODE && node.textContent.length > 0)) return false;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const inside = range && editor.contains(range.startContainer) && editor.contains(range.endContainer);
    const points = inside ? [[range.startContainer, range.startOffset], [range.endContainer, range.endOffset]] : null;
    // 入力欄そのものを指す位置（子の番号）は、包んだ後に番号がずれる。指していた子で覚えておく。
    const anchors = points?.map(([node, offset]) => node === editor ? { child: nodes[offset] || null, last: nodes[offset - 1] || null } : null);
    let line = null, wrapped = false;
    for (const node of nodes) {
      if (isLine(node)) { line = null; continue; }
      if (!line) {
        line = document.createElement('div');
        line.className = 'chat-rich-input-line';
        editor.insertBefore(line, node);
      }
      line.appendChild(node);
      wrapped = true;
    }
    if (wrapped && points) {
      const resolve = ([node, offset], anchor) => {
        if (!anchor) return [node, offset];
        if (anchor.child?.parentNode) return anchor.child.parentNode === editor
          ? [editor, Array.prototype.indexOf.call(editor.childNodes, anchor.child)]
          : [anchor.child.parentNode, Array.prototype.indexOf.call(anchor.child.parentNode.childNodes, anchor.child)];
        const last = anchor.last?.parentNode;
        return last && last !== editor ? [last, last.childNodes.length] : [editor, editor.childNodes.length];
      };
      try {
        const start = resolve(points[0], anchors[0]), end = resolve(points[1], anchors[1]);
        selection.setBaseAndExtent(start[0], start[1], end[0], end[1]);
      } catch {}
    }
    return wrapped;
  }

  function _bindRichInput(editor, input) {
    if (!editor || !input || editor.dataset.chatRichBound === '1') return;
    editor.dataset.chatRichBound = '1';
    editor.addEventListener('beforeinput', (event) => {
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        _handleComposerFallbackUndo({ key: event.inputType === 'historyRedo' ? 'y' : 'z', ctrlKey: true,
          preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation() });
        return;
      }
      if (_updatingFromPlain || _updatingFromRich) return;
      if (_richInputComposing) {
        if (_composerTypingGroup?.type === 'composition') return;
        _rememberComposerEdit('composition', true);
      } else {
        _rememberComposerEdit(event.inputType || 'input', event.inputType === 'insertText');
      }
    });
    editor.addEventListener('input', () => {
      _richVerticalColumn = null;
      _wrapLooseRichInputText(editor);
      _syncPlainFromRich();
      if (_composerTypingGroup) {
        const range = _richSelectionSourceRange(editor, true, String(input.value || ''));
        _composerTypingGroup.end = range?.end;
      }
    });
    editor.addEventListener('keydown', (event) => {
      if (_handleComposerFallbackUndo(event)) return;
      if (String(event.key || '').startsWith('Arrow') || INPUT_NAVIGATION_KEYS.has(event.key)) _composerTypingGroup = null;
      if (_handleRichInputVerticalNavigation(event, editor)) return;
      if (String(event.key || '').startsWith('Arrow') || INPUT_NAVIGATION_KEYS.has(event.key)) {
        event.stopPropagation();
      }
      if (event.key !== 'Enter' && !_chatSendKeyMatches(event)) {
        if (!String(event.key || '').startsWith('Arrow')) _richVerticalColumn = null;
        return;
      }
      const source = _richInputToMarkdown(editor).replace(/\r\n?/g, '\n');
      const range = _richSelectionSourceRange(editor, true, source);
      const action = _chatComposerKeyAction(event, source, range?.start ?? source.length, range?.end ?? source.length);
      _chatConsumeComposerKey(event, action);
      if (action?.kind === 'send') {
        _syncPlainFromRich();
        if (typeof chatSend === 'function') chatSend();
      } else if (action?.kind === 'newline') {
        _setRichSelectionFromSourceRange(editor, source, action.edit.start, action.edit.end);
        _insertSourceTextAtRichSelection(action.edit.text);
      } else if (!String(event.key || '').startsWith('Arrow')) {
        _richVerticalColumn = null;
      }
    });
    editor.addEventListener('compositionstart', () => { _composerTypingGroup = null; _richInputComposing = true; });
    editor.addEventListener('compositionend', () => { _richInputComposing = false; _composerTypingGroup = null; _wrapLooseRichInputText(editor); });
    editor.addEventListener('blur', () => { _composerTypingGroup = null; });
    editor.addEventListener('pointerdown', (event) => {
      _composerTypingGroup = null;
      if (_focusEmptyRichInputAtStart(event, editor)) return;
      _richVerticalColumn = null;
    });
    editor.addEventListener('mousedown', (event) => {
      if (_focusEmptyRichInputAtStart(event, editor)) return;
      _richVerticalColumn = null;
    });
    editor.addEventListener('paste', (event) => {
      if (_chatClipboardAttachmentFiles(event).length) {
        _handleChatClipboardAttachments(event).catch(() => {
          if (typeof showStatus === 'function') showStatus('添付ファイルのアップロードに失敗しました', true);
        });
        return;
      }
      const text = event.clipboardData?.getData('text/plain');
      if (text == null) return;
      event.preventDefault();
      if (text === '') return;
      _richVerticalColumn = null;
      if (!_insertSourceTextAtRichSelection(text)) _insertPlainTextIntoRich(text);
    });
    editor.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    editor.addEventListener('drop', (event) => {
      if (typeof _chatMessageDropHandle === 'function') {
        _chatMessageDropHandle(event, 'chat-input', 'llm');
      }
    });
    input.addEventListener('input', () => {
      if (!_updatingFromRich && !_updatingFromPlain) _renderRichInputFromSource();
    });
    input.addEventListener('paste', (event) => {
      if (!_chatClipboardAttachmentFiles(event).length) return;
      _handleChatClipboardAttachments(event).catch(() => {
        if (typeof showStatus === 'function') showStatus('添付ファイルのアップロードに失敗しました', true);
      });
    });
  }

  function _install() {
    const input = _chatInput();
    const editor = _ensureRichInput();
    _bindRichInput(editor, input);
    if (input && !input.dataset.chatFormatBound) {
      input.dataset.chatFormatBound = '1';
      input.addEventListener('select', _scheduleSelectionOpen);
      input.addEventListener('mouseup', _scheduleSelectionOpen);
      input.addEventListener('keyup', (event) => {
        const key = String(event?.key || '');
        if (key.startsWith('Arrow') || key === 'Shift' || key === 'Home' || key === 'End') {
          _scheduleSelectionOpen(event);
        }
      });
    }
  }

  document.addEventListener('selectionchange', () => _scheduleSelectionOpen(), true);
  document.addEventListener('mouseup', _scheduleSelectionOpen, true);
  document.addEventListener('contextmenu', _handleContextMenu, true);
  document.addEventListener('copy', event => {
    const target = _chatCopyTargetFromSelection();
    if (!target?.text || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', target.text);
    if (typeof showStatus === 'function') showStatus('選択範囲をコピーしました');
  }, true);
  document.addEventListener('pointerdown', (event) => {
    if (event.target?.closest?.('.gb-fmt-popup, .gb-palette-popup')) _suppressUntil = Date.now() + 800;
  }, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _install);
  else _install();

  window.GBChatFormatting = {
    openForSelection: () => {
      _openForInputSelection();
      _openForBubbleSelection();
    },
    rememberSelection: _rememberRichInputSelection,
    syncInput: () => _renderRichInputFromSource(),
    focusInput: (options = {}) => {
      const editor = _chatRichInput();
      if (editor) {
        if (_isRichInputEmpty(editor)) _setRichCaretAtStart(editor);
        else if (options.atEnd) {
          const source = _richInputToMarkdown(editor);
          _setRichSelectionFromSourceRange(editor, source, source.length, source.length);
        }
        else editor.focus();
        return document.activeElement === editor;
      }
      const input = _chatInput();
      if (input?.classList.contains(HIDDEN_INPUT_CLASS)) return false;
      input?.focus?.();
      return !!input && document.activeElement === input;
    },
    visibleInputForInput: (input) => {
      const editor = _chatRichInput();
      return input && editor && input.id === 'chat-input' ? editor : input;
    },
    replaceInputSource: (text) => {
      const input = _chatInput();
      if (!input) return false;
      const source = String(input.value || ''), next = String(text || '');
      return _applyRichInputSourceEdit(source, next, source.length, source.length, next.length, next.length);
    },
    insertText: (text) => _insertSourceTextAtRichSelection(text),
    copyHistoryText: (range) => _chatCopyHistoryText(range),
    close: _closePopup,
  };
})();
