/* gb-llm-operation-bridge.js: LLMからMeldex UIを安全に操作するためのクライアント側ブリッジ */
(function () {
  'use strict';

  const CLIENT_TOOL_NAMES = new Set([
    'llm_list_ui_controls', 'llm_ui_action', 'configure_form_view', 'configure_sheet_view_filters', 'history_restore_confirm', 'auto_workflow_confirm', 'document_workflow_confirm', 'search_manual', 'read_manual',
  ]);
  const CONTROL_SELECTOR = [
    '[data-action]',
    '[data-onchange]',
    '[data-oninput]',
    '[onclick]',
    'a[href]',
    'button',
    'input',
    'select',
    'textarea',
    'summary',
    '[contenteditable="true"]',
    '[tabindex]',
    '[role="button"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="radio"]',
    '[role="option"]',
    '[role="tab"]',
  ].join(',');
  const PATH_DATA_KEYS = [
    'path',
    'targetPath',
    'filePath',
    'folderPath',
    'itemPath',
    'dbPath',
    'sourcePath',
    'versionPath',
    'scenarioPath',
    'boardPath',
    'entityPath',
  ];
  let _nextControlId = 1;

  function _truncate(text, max = 120) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > max ? value.slice(0, max - 1) + '...' : value;
  }

  function _cssEscape(value) {
    return MeldexEscape.cssIdent(value);
  }

  function _attrValue(value) {
    return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function _uniqueSelector(selector, element) {
    if (!selector || !element) return '';
    try {
      const found = document.querySelectorAll(selector);
      return found.length === 1 && found[0] === element ? selector : '';
    } catch {
      return '';
    }
  }

  function _stableSelector(element) {
    if (!element || element.nodeType !== 1) return '';
    const id = element.getAttribute('id');
    if (id) {
      const selector = '#' + _cssEscape(id);
      if (_uniqueSelector(selector, element)) return selector;
    }
    const e2e = element.getAttribute('data-e2e-id') || element.getAttribute('data-testid');
    if (e2e) {
      const selector = `[data-e2e-id="${_attrValue(e2e)}"],[data-testid="${_attrValue(e2e)}"]`;
      try {
        const found = Array.from(document.querySelectorAll(selector));
        if (found.length === 1 && found[0] === element) return selector;
      } catch {}
    }
    const action = element.getAttribute('data-action');
    if (action) {
      const selector = `[data-action="${_attrValue(action)}"]`;
      if (_uniqueSelector(selector, element)) return selector;
    }
    const name = element.getAttribute('name');
    if (name) {
      const selector = `${element.tagName.toLowerCase()}[name="${_attrValue(name)}"]`;
      if (_uniqueSelector(selector, element)) return selector;
    }
    if (!element.dataset.llmOpId) {
      element.dataset.llmOpId = 'llm-op-' + _nextControlId++;
    }
    return `[data-llm-op-id="${_attrValue(element.dataset.llmOpId)}"]`;
  }

  function _isVisible(element) {
    if (!element || !document.documentElement.contains(element)) return false;
    if (element.closest('#legacy-views,.gb-legacy-snapshot-host,[data-gb-snapshot="true"],[aria-hidden="true"],[inert]')) return false;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function _labelFromAssociatedLabel(element) {
    const id = element?.getAttribute?.('id');
    if (!id) return '';
    try {
      const label = document.querySelector(`label[for="${_attrValue(id)}"]`);
      return _truncate(label?.textContent || '');
    } catch {
      return '';
    }
  }

  function _elementLabel(element) {
    if (!element) return '';
    const attrs = ['aria-label', 'title', 'data-e2e-label', 'data-label', 'placeholder', 'name', 'value'];
    for (const attr of attrs) {
      const value = _truncate(element.getAttribute(attr) || '');
      if (value) return value;
    }
    const associated = _labelFromAssociatedLabel(element);
    if (associated) return associated;
    const text = _truncate(element.textContent || '');
    if (text) return text;
    const action = _truncate(element.getAttribute('data-action') || element.getAttribute('data-onchange') || element.getAttribute('data-oninput') || '');
    if (action) return action;
    return element.getAttribute('id') || element.tagName.toLowerCase();
  }

  function _controlPrivacyHaystack(element) {
    if (!element) return '';
    return [
      element.id,
      element.className,
      element.getAttribute?.('name'),
      element.getAttribute?.('aria-label'),
      element.getAttribute?.('title'),
      element.getAttribute?.('placeholder'),
      element.getAttribute?.('data-e2e-id'),
      _elementLabel(element),
    ].join(' ').toLowerCase();
  }

  function _isSensitiveControl(element) {
    const tag = element?.tagName?.toLowerCase?.() || '';
    const type = _controlKind(element);
    if (tag === 'textarea' || element?.isContentEditable) return true;
    if (type === 'password' || type === 'hidden' || type === 'file') return true;
    const haystack = _controlPrivacyHaystack(element);
    return /api|key|token|secret|password|authorization|credential|passphrase|本文|内容|プロンプト|添付|ファイル名|パス/.test(haystack);
  }

  function _controlPublicValue(element) {
    const tag = element.tagName.toLowerCase();
    const type = _controlKind(element);
    if (tag === 'input' && ['checkbox', 'radio'].includes(type)) return element.checked;
    if (tag === 'input' && ['range', 'number', 'color', 'date', 'time', 'datetime-local', 'month'].includes(type)) return String(element.value ?? '');
    if (tag === 'select') return _controlValue(element);
    if (_isSensitiveControl(element)) return _controlValue(element) ? '[送信しません]' : '';
    if ('value' in element && String(element.value || '')) return '[入力済み]';
    return '';
  }

  function _controlKind(element) {
    const tag = element.tagName.toLowerCase();
    if (tag === 'input') return (element.getAttribute('type') || 'text').toLowerCase();
    if (tag === 'select' || tag === 'textarea' || tag === 'button') return tag;
    if (element.isContentEditable) return 'contenteditable';
    return element.getAttribute('role') || tag;
  }

  function _operationsFor(element) {
    const tag = element.tagName.toLowerCase();
    const type = _controlKind(element);
    const ops = new Set();
    if (tag === 'select') ops.add('set_value');
    if (tag === 'textarea' || _isPlainTextEditableForLlm(element)) ops.add('set_value');
    if (tag === 'input') {
      if (['checkbox', 'radio'].includes(type)) {
        ops.add('set_checked');
        ops.add('toggle');
      } else {
        ops.add('set_value');
      }
    }
    if (element.hasAttribute('data-action') || element.hasAttribute('onclick') || tag === 'button' || tag === 'a' || tag === 'summary' || ['button', 'menuitem', 'tab', 'option'].includes(type)) ops.add('click');
    if (['checkbox', 'switch', 'radio'].includes(element.getAttribute('role') || '')) {
      ops.add('set_checked');
      ops.add('toggle');
    }
    ops.add('focus');
    return Array.from(ops);
  }

  function _controlValue(element) {
    const tag = element.tagName.toLowerCase();
    const type = _controlKind(element);
    if (tag === 'select' && element.multiple) {
      return Array.from(element.selectedOptions || []).map(option => option.value);
    }
    if (tag === 'input' && ['checkbox', 'radio'].includes(type)) return element.checked;
    if ('value' in element) return String(element.value ?? '');
    if (element.isContentEditable) return element.textContent || '';
    return '';
  }

  function _describeControl(element) {
    const selector = _stableSelector(element);
    const tag = element.tagName.toLowerCase();
    const type = _controlKind(element);
    return {
      id: element.dataset.llmOpId || element.id || '',
      selector,
      label: _elementLabel(element),
      tag,
      type,
      role: element.getAttribute('role') || '',
      value: _controlPublicValue(element),
      valueRedacted: _controlPublicValue(element) === '[送信しません]' || _controlPublicValue(element) === '[入力済み]',
      checked: typeof element.checked === 'boolean' ? element.checked : undefined,
      disabled: !!(element.disabled || element.getAttribute('aria-disabled') === 'true'),
      visible: _isVisible(element),
      action: element.getAttribute('data-action') || '',
      operations: _operationsFor(element),
      path: _firstPathForElement(element),
    };
  }

  function _matchesQuery(descriptor, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      descriptor.label,
      descriptor.selector,
      descriptor.type,
      descriptor.role,
      descriptor.action,
      descriptor.path,
      String(descriptor.value || ''),
    ].join(' ').toLowerCase();
    return haystack.includes(q);
  }

  function _toBool(value, fallback = false) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const text = String(value ?? '').trim().toLowerCase();
    if (!text) return fallback;
    if (['1', 'true', 'yes', 'on', 'checked', '有効'].includes(text)) return true;
    if (['0', 'false', 'no', 'off', 'unchecked', '無効'].includes(text)) return false;
    return fallback;
  }

  function listControls(options = {}) {
    const includeHidden = _toBool(options.include_hidden ?? options.includeHidden, false);
    const query = options.query || '';
    const limit = Math.max(1, Math.min(300, Number(options.limit || 120) || 120));
    const seen = new Set();
    const controls = [];
    for (const element of Array.from(document.querySelectorAll(CONTROL_SELECTOR))) {
      if (!element || seen.has(element)) continue;
      seen.add(element);
      if (!includeHidden && !_isVisible(element)) continue;
      const descriptor = _describeControl(element);
      if (!_matchesQuery(descriptor, query)) continue;
      controls.push(descriptor);
      if (controls.length >= limit) break;
    }
    return { ok: true, count: controls.length, controls };
  }

  function _resolveElement(selectorOrId) {
    const raw = String(selectorOrId || '').trim();
    if (!raw) return null;
    const selectors = [];
    if (raw.startsWith('#') || raw.startsWith('.') || raw.startsWith('[') || raw.includes(' ') || raw.includes('>') || raw.includes(':')) {
      selectors.push(raw);
    }
    selectors.push(`[data-llm-op-id="${_attrValue(raw)}"]`);
    selectors.push('#' + _cssEscape(raw));
    selectors.push(`[data-e2e-id="${_attrValue(raw)}"]`);
    selectors.push(`[data-testid="${_attrValue(raw)}"]`);
    for (const selector of selectors) {
      try {
        const element = document.querySelector(selector);
        if (element) return element;
      } catch {}
    }
    const q = raw.toLowerCase();
    return Array.from(document.querySelectorAll(CONTROL_SELECTOR)).find(element => {
      if (!_isVisible(element)) return false;
      const label = _elementLabel(element).toLowerCase();
      return label && label.includes(q);
    }) || null;
  }

  function _normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  }

  function _candidatePathsFromDataset(element) {
    const paths = [];
    let node = element;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 8) {
      for (const key of PATH_DATA_KEYS) {
        const value = node.dataset?.[key];
        if (value) paths.push(value);
      }
      node = node.parentElement;
    }
    return paths;
  }

  function _candidatePathsFromArgs(args) {
    const paths = [];
    for (const key of PATH_DATA_KEYS) {
      const value = args?.[key];
      if (value) paths.push(value);
    }
    if (args?.path) paths.push(args.path);
    return paths;
  }

  function _firstPathForElement(element) {
    return _normalizePath(_candidatePathsFromDataset(element)[0] || '');
  }

  function _requireUnlocked(element, args) {
    if (typeof isItemLocked !== 'function') return;
    const paths = [..._candidatePathsFromArgs(args), ..._candidatePathsFromDataset(element)]
      .map(_normalizePath)
      .filter(Boolean);
    const lockedPath = [...new Set(paths)].find(path => {
      try { return isItemLocked(path); } catch { return false; }
    });
    if (!lockedPath) return;
    const reason = typeof getItemLockReason === 'function' ? getItemLockReason(lockedPath) : '';
    throw new Error(reason ? `編集ロック中のため操作できません（${lockedPath}: ${reason}）` : `編集ロック中のため操作できません（${lockedPath}）`);
  }

  function _requirePathUnlocked(path) {
    if (typeof isItemLocked !== 'function') return;
    const normalized = _normalizePath(path);
    if (!normalized) return;
    let locked = false;
    try { locked = isItemLocked(normalized); } catch { locked = false; }
    if (!locked) return;
    const reason = typeof getItemLockReason === 'function' ? getItemLockReason(normalized) : '';
    throw new Error(reason ? `編集ロック中のため操作できません（${normalized}: ${reason}）` : `編集ロック中のため操作できません（${normalized}）`);
  }

  function _captureLocalStorageAll() {
    const keys = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key) keys.push(key);
      }
    } catch {}
    const storage = {};
    keys.sort().forEach(key => {
      try { storage[key] = localStorage.getItem(key); } catch { storage[key] = null; }
    });
    return { keys, storage };
  }

  function _storageChangedKeys(before, after) {
    const keys = new Set([...(before?.keys || []), ...(after?.keys || [])]);
    return Array.from(keys).filter(key => (before?.storage || {})[key] !== (after?.storage || {})[key]);
  }

  function _storageForKeys(snapshot, keys) {
    const storage = {};
    keys.forEach(key => {
      storage[key] = Object.prototype.hasOwnProperty.call(snapshot?.storage || {}, key)
        ? snapshot.storage[key]
        : null;
    });
    return { keys: keys.slice(), storage };
  }

  function _captureControlState(element) {
    if (!element) return null;
    return {
      selector: _stableSelector(element),
      value: _controlValue(element),
      checked: typeof element.checked === 'boolean' ? element.checked : undefined,
      ariaChecked: element.getAttribute('aria-checked'),
      text: element.isContentEditable ? element.textContent || '' : undefined,
      html: element.isContentEditable ? element.innerHTML || '' : undefined,
    };
  }

  function _dispatchInputEvents(element) {
    if (!element) return;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function _applyControlState(snapshot) {
    if (!snapshot?.selector) return;
    const element = _resolveElement(snapshot.selector);
    if (!element) return;
    const tag = element.tagName.toLowerCase();
    if (typeof snapshot.checked === 'boolean' && 'checked' in element) {
      element.checked = snapshot.checked;
    }
    if (snapshot.ariaChecked !== null && snapshot.ariaChecked !== undefined) {
      element.setAttribute('aria-checked', snapshot.ariaChecked);
    }
    if (element.isContentEditable && typeof snapshot.html === 'string') {
      element.innerHTML = snapshot.html;
    } else if (element.isContentEditable && typeof snapshot.text === 'string') {
      element.textContent = snapshot.text;
    } else if (tag === 'select' && Array.isArray(snapshot.value)) {
      Array.from(element.options || []).forEach(option => {
        option.selected = snapshot.value.includes(option.value);
      });
    } else if ('value' in element && typeof snapshot.value !== 'boolean') {
      element.value = String(snapshot.value ?? '');
    }
    _dispatchInputEvents(element);
  }

  function _afterRestore(keys) {
    try {
      window.dispatchEvent(new CustomEvent('meldex-llm-operation-restored', { detail: { keys: keys || [] } }));
    } catch {}
    if (typeof renderHistoryList === 'function') renderHistoryList();
    if (typeof renderHistoryPanel === 'function') renderHistoryPanel();
    _refreshDbViewAfterBridgeRestore(keys);
  }

  function _refreshDbViewAfterBridgeRestore(keys) {
    if (!Array.isArray(keys) || !keys.some(key => String(key || '').startsWith('dbViewConfig:'))) return;
    try {
      if (typeof renderDbViewTabs === 'function') renderDbViewTabs();
      if (typeof renderDbFormView === 'function') renderDbFormView();
      if (typeof renderDbTable === 'function') renderDbTable();
    } catch {}
  }

  function _restoreOperationSnapshot(snapshot) {
    const keys = snapshot?.localStorage?.keys || [];
    window.__meldexSuppressLocalStorageSettingsHistory = Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) + 1;
    try {
      if (keys.length && typeof restoreLocalStorageSettings === 'function') {
        restoreLocalStorageSettings(snapshot.localStorage, restoredKeys => _afterRestore(restoredKeys));
      } else if (snapshot?.localStorage?.storage) {
        keys.forEach(key => {
          const value = snapshot.localStorage.storage[key];
          if (value === null || value === undefined) localStorage.removeItem(key);
          else localStorage.setItem(key, value);
        });
        _afterRestore(keys);
      }
      _applyControlState(snapshot?.control);
    } finally {
      window.__meldexSuppressLocalStorageSettingsHistory = Math.max(0, Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) - 1);
    }
  }

  function _snapshotChanged(before, after, changedKeys) {
    if (changedKeys.length) return true;
    try {
      return JSON.stringify(before?.control || null) !== JSON.stringify(after?.control || null);
    } catch {
      return true;
    }
  }

  function _pushOperationHistory(label, before, after, changedKeys, detail) {
    if (typeof historyPush !== 'function') return false;
    if (!_snapshotChanged(before, after, changedKeys)) return false;
    const beforeSnapshot = {
      localStorage: _storageForKeys(before.localStorage, changedKeys),
      control: before.control,
    };
    const afterSnapshot = {
      localStorage: _storageForKeys(after.localStorage, changedKeys),
      control: after.control,
    };
    const scope = (typeof _historyActiveScope !== 'undefined') ? _historyActiveScope : '';
    historyPush(
      label || 'LLM操作',
      () => _restoreOperationSnapshot(beforeSnapshot),
      () => _restoreOperationSnapshot(afterSnapshot),
      scope,
      detail || ''
    );
    return true;
  }

  function _nextFrame() {
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  }

  async function _withSuppressedSettingsHistory(fn) {
    window.__meldexSuppressLocalStorageSettingsHistory = Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) + 1;
    try {
      return await fn();
    } finally {
      window.__meldexSuppressLocalStorageSettingsHistory = Math.max(0, Number(window.__meldexSuppressLocalStorageSettingsHistory || 0) - 1);
    }
  }

  function _setSelectValue(element, rawValue) {
    const value = String(rawValue ?? '');
    const optionByValue = Array.from(element.options || []).find(option => option.value === value);
    const optionByText = Array.from(element.options || []).find(option => (option.textContent || '').trim() === value);
    element.value = (optionByValue || optionByText)?.value ?? value;
  }

  function _performDomAction(element, args) {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'click') {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return;
    }
    if (action === 'contextmenu') {
      const rect = element.getBoundingClientRect();
      element.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + Math.min(12, Math.max(1, rect.width / 2)),
        clientY: rect.top + Math.min(12, Math.max(1, rect.height / 2)),
      }));
      return;
    }
    if (action === 'focus') {
      element.focus();
      return;
    }
    if (action === 'set_checked' || action === 'toggle') {
      const next = action === 'toggle'
        ? !(element.checked || element.getAttribute('aria-checked') === 'true')
        : _toBool(args.checked ?? args.value, true);
      if ('checked' in element) element.checked = next;
      element.setAttribute('aria-checked', next ? 'true' : 'false');
      _dispatchInputEvents(element);
      return;
    }
    if (action === 'set_value' || action === 'select' || action === 'input_text') {
      if (element.tagName.toLowerCase() === 'select') _setSelectValue(element, args.value);
      else if (element.isContentEditable && _isPlainTextEditableForLlm(element)) element.textContent = String(args.value ?? '');
      else if (element.isContentEditable) throw new Error('本文やリッチテキスト欄はLLM操作で直接書き換えられません');
      else if ('value' in element) element.value = String(args.value ?? '');
      else element.textContent = String(args.value ?? '');
      _dispatchInputEvents(element);
      return;
    }
    throw new Error('未対応のUI操作です: ' + (args.action || ''));
  }

  async function uiAction(args = {}) {
    const selector = args.selector || args.id || args.label || '';
    const element = _resolveElement(selector);
    if (!element) throw new Error('UI要素が見つかりません: ' + selector);
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') throw new Error('UI要素が無効です: ' + _elementLabel(element));
    _requireUnlocked(element, args);

    const before = {
      localStorage: _captureLocalStorageAll(),
      control: _captureControlState(element),
    };
    const descriptor = _describeControl(element);
    await _withSuppressedSettingsHistory(async () => {
      _performDomAction(element, args);
      await _nextFrame();
      await _nextFrame();
    });
    const after = {
      localStorage: _captureLocalStorageAll(),
      control: _captureControlState(_resolveElement(descriptor.selector) || element),
    };
    const changedKeys = _storageChangedKeys(before.localStorage, after.localStorage);
    const historyPushed = _pushOperationHistory(
      'LLM操作: ' + (descriptor.label || descriptor.selector),
      before,
      after,
      changedKeys,
      `${args.action || ''} ${descriptor.selector || ''}`.trim()
    );
    const result = {
      ok: true,
      action: args.action || '',
      selector: descriptor.selector,
      label: descriptor.label,
      value: _controlPublicValue(_resolveElement(descriptor.selector) || element),
      history: historyPushed,
      changed_keys: changedKeys,
      visible: _isVisible(_resolveElement(descriptor.selector) || element),
    };
    if (typeof showStatus === 'function') showStatus(historyPushed ? 'LLM操作を実行しました（Undo可能）' : 'LLM操作を実行しました');
    return result;
  }

  function _stringArray(value) {
    if (Array.isArray(value)) return value.map(v => String(v || '').trim()).filter(Boolean);
    if (typeof value === 'string') return value.split(/[,、\n]/).map(v => v.trim()).filter(Boolean);
    return [];
  }

  function _plainStringMap(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result = {};
    Object.keys(value).forEach(key => {
      const k = String(key || '').trim();
      if (!k) return;
      result[k] = String(value[key] ?? '');
    });
    return result;
  }

  function _isPlainTextEditableForLlm(element) {
    if (!element?.isContentEditable) return false;
    return element.id === 'chat-rich-input' || element.dataset?.llmPlainText === 'true';
  }

  async function _loadPropertyTypesForForm(dbPath) {
    try {
      if (typeof state !== 'undefined' && state.currentDbPath === dbPath && typeof getPropertyTypes === 'function') {
        return getPropertyTypes(dbPath) || {};
      }
    } catch {}
    try {
      if (typeof apiFetch === 'function') {
        const meta = await apiFetch('/db-metadata?path=' + encodeURIComponent(dbPath));
        return meta?.property_types || {};
      }
    } catch {}
    return {};
  }

  function _dbViewConfigStorageKeyForBridge(dbPath) {
    if (typeof getDbViewConfigStorageKey === 'function') return getDbViewConfigStorageKey(dbPath);
    return 'dbViewConfig:' + (dbPath || '');
  }

  function _readDbViewConfigForBridge(dbPath) {
    if (typeof getDbViewConfig === 'function') return getDbViewConfig(dbPath) || {};
    try { return JSON.parse(localStorage.getItem(_dbViewConfigStorageKeyForBridge(dbPath)) || '{}') || {}; } catch { return {}; }
  }

  function _writeDbViewConfigForBridge(dbPath, cfg) {
    localStorage.setItem(_dbViewConfigStorageKeyForBridge(dbPath), JSON.stringify(cfg || {}));
  }

  async function configureFormView(args = {}) {
    const dbPath = _normalizePath(args.db_path || args.dbPath || args.path || '');
    if (!dbPath) throw new Error('db_path は必須です');
    _requirePathUnlocked(dbPath);
    await _ensureDbExistsForForm(dbPath);
    const fields = _stringArray(args.fields);
    if (!fields.length) throw new Error('fields は1件以上必要です');
    const required = _stringArray(args.required).filter(prop => fields.includes(prop));
    const propTypes = await _loadPropertyTypesForForm(dbPath);
    const viewName = String(args.view_name || args.viewName || 'フォーム').trim() || 'フォーム';
    const current = _readDbViewConfigForBridge(dbPath);
    const views = Array.isArray(current.savedViews) ? current.savedViews.slice() : [];
    const getViewFormConfig = (view) => view?.typeSpecific?.form?.formConfig || view?.formConfig || null;
    const existingIdx = views.findIndex(view => {
      const cfg = getViewFormConfig(view);
      return view && view.viewMode === 'form' && (view.name === viewName || cfg?.id === args.id);
    });
    const previous = existingIdx >= 0 ? views[existingIdx] : null;
    const previousForm = getViewFormConfig(previous);
    const formConfig = {
      ...(previousForm || {}),
      id: String(args.id || previousForm?.id || ('form_' + Date.now())),
      fields,
      required,
      descriptions: _plainStringMap(args.descriptions),
      placeholders: _plainStringMap(args.placeholders),
      labels: _plainStringMap(args.labels),
      submitLabel: String(args.submit_label || args.submitLabel || previousForm?.submitLabel || '送信'),
      successMessage: String(args.success_message || args.successMessage || previousForm?.successMessage || '送信しました'),
      headerTitle: String(args.title || args.headerTitle || previousForm?.headerTitle || ''),
      headerDescription: String(args.description || args.headerDescription || previousForm?.headerDescription || ''),
      mode: String(args.mode || previousForm?.mode || 'edit') === 'answer' ? 'answer' : 'edit',
    };
    const entityNameProp = String(args.entity_name_property || args.entityNameProperty || previousForm?.entityNameProp || '').trim();
    if (entityNameProp) formConfig.entityNameProp = entityNameProp;
    const normalized = typeof normalizeDbFormConfig === 'function'
      ? normalizeDbFormConfig(formConfig, fields, propTypes)
      : formConfig;

    const before = { localStorage: _captureLocalStorageAll(), control: null };
    await _withSuppressedSettingsHistory(async () => {
      const next = _readDbViewConfigForBridge(dbPath);
      const nextViews = Array.isArray(next.savedViews) ? next.savedViews.slice() : [];
      const idx = existingIdx >= 0 ? existingIdx : nextViews.length;
      const baseView = nextViews[idx]
        || (typeof _makeDbViewStateFromCurrent === 'function' ? _makeDbViewStateFromCurrent(dbPath, 'form', viewName) : {});
      if (!baseView.typeSpecific || typeof baseView.typeSpecific !== 'object' || Array.isArray(baseView.typeSpecific)) baseView.typeSpecific = {};
      if (!baseView.typeSpecific.form || typeof baseView.typeSpecific.form !== 'object' || Array.isArray(baseView.typeSpecific.form)) baseView.typeSpecific.form = {};
      baseView.name = viewName;
      baseView.viewMode = 'form';
      baseView.typeSpecific.form.formConfig = normalized;
      nextViews[idx] = baseView;
      next.savedViews = nextViews;
      next.currentViewIdx = idx;
      _writeDbViewConfigForBridge(dbPath, next);
      if (typeof state !== 'undefined' && state.currentDbPath === dbPath) {
        try {
          if (typeof showView === 'function') showView('form');
          if (typeof renderDbViewTabs === 'function') renderDbViewTabs();
          if (typeof renderDbFormView === 'function') renderDbFormView();
        } catch {}
      }
      await _nextFrame();
    });
    const after = { localStorage: _captureLocalStorageAll(), control: null };
    const changedKeys = _storageChangedKeys(before.localStorage, after.localStorage);
    const historyPushed = _pushOperationHistory('LLM操作: フォームビュー設定', before, after, changedKeys, dbPath);
    if (typeof showStatus === 'function') showStatus(historyPushed ? 'フォームビューを設定しました（Undo可能）' : 'フォームビューを設定しました');
    return {
      ok: true,
      db_path: dbPath,
      view_name: viewName,
      fields: normalized.fields || fields,
      required: normalized.required || required,
      current_view_mode: 'form',
      history: historyPushed,
      changed_keys: changedKeys,
    };
  }

  async function configureSheetViewFilters(args = {}) {
    const dbPath = _normalizePath(args.db_path || args.dbPath || args.path || '');
    if (!dbPath) throw new Error('db_path は必須です');
    _requirePathUnlocked(dbPath);
    const activePath = typeof state !== 'undefined' ? _normalizePath(state.currentDbPath || '') : '';
    const activePane = typeof _dbFindActiveTabPaneForPath === 'function' && _dbFindActiveTabPaneForPath(dbPath);
    if (activePath !== dbPath && !activePane) throw new Error('対象シートを現在の画面で開いてください');
    const operation = String(args.operation || 'set').trim().toLowerCase();
    const paneState = typeof _currentPaneState === 'function' ? (_currentPaneState() || {}) : {};
    const requestedViewId = String(args.view_id || args.viewId || '').trim();
    const options = { currentViewId: requestedViewId, ctx: paneState };
    if (options.currentViewId && paneState.currentViewId && options.currentViewId !== String(paneState.currentViewId)) throw new Error('指定した表示は現在の表示と一致しません');
    let current = typeof getCurrentDbViewConfigEntry === 'function' ? getCurrentDbViewConfigEntry(dbPath, options) : null;
    // Cloud では、Dropbox の表示設定を読み込んだ直後に通常の表示設定キャッシュが
    // まだ空のことがある。表示中のシートと保存済み設定を同じパスで照合し、指定された
    // 表示ID（なければ現在の表示番号）だけを候補にする。任意の別表示へはフォールバックしない。
    if (!current && activePath === dbPath && typeof _readDbViewConfigForBridge === 'function') {
      const bridgeConfig = _readDbViewConfigForBridge(dbPath);
      const bridgeViews = Array.isArray(bridgeConfig?.savedViews) ? bridgeConfig.savedViews : [];
      let bridgeIndex = requestedViewId
        ? bridgeViews.findIndex(view => String(view?.id || '') === requestedViewId)
        : -1;
      if (bridgeIndex < 0 && !requestedViewId && Number.isInteger(paneState.currentViewIdx)) bridgeIndex = paneState.currentViewIdx;
      if (bridgeIndex < 0 && !requestedViewId && Number.isInteger(bridgeConfig?.currentViewIdx)) bridgeIndex = bridgeConfig.currentViewIdx;
      if (bridgeIndex >= 0 && bridgeViews[bridgeIndex]) current = bridgeViews[bridgeIndex];
    }
    if (!current) throw new Error('対象シートの表示設定が見つかりません');
    if (args.view_name && String(current.name || '') !== String(args.view_name)) throw new Error('指定した表示名は現在の表示と一致しません');
    if (operation === 'read') {
      const liveCtx = typeof _currentPaneState === 'function' ? (_currentPaneState() || {}) : paneState;
      const bridgeConfig = _readDbViewConfigForBridge(dbPath);
      const bridgeViews = Array.isArray(bridgeConfig.savedViews) ? bridgeConfig.savedViews : [];
      const bridgeIndex = Number.isInteger(liveCtx.currentViewIdx) ? liveCtx.currentViewIdx : (Number.isInteger(bridgeConfig.currentViewIdx) ? bridgeConfig.currentViewIdx : 0);
      const bridgeView = bridgeViews[bridgeIndex] || {};
      const contextualFilters = typeof getAdvancedFilters === 'function' ? getAdvancedFilters(dbPath, { ...options, ctx: liveCtx }) : [];
      const apiFilters = contextualFilters.length ? contextualFilters : (typeof getAdvancedFilters === 'function' ? getAdvancedFilters(dbPath) : []);
      const currentFilters = apiFilters.length ? apiFilters : (Array.isArray(bridgeView.advancedFilters) ? bridgeView.advancedFilters : current.advancedFilters);
      return { ok: true, db_path: dbPath, view_name: current.name || '', filters: Array.isArray(currentFilters) ? currentFilters : [] };
    }
    if (operation !== 'set') throw new Error('operation は read または set を指定してください');
    const filters = Array.isArray(args.filters) ? args.filters : [];
    if (!window.MeldexDynamicViewValues?.validateAiFilterRequest) throw new Error('動的条件の判定機構が読み込まれていません');
    const normalized = filters.map(filter => {
      const request = filter && typeof filter === 'object' ? { ...filter } : {};
      const checked = window.MeldexDynamicViewValues?.validateAiFilterRequest?.(request, {
        workspaceId: String(window.MeldexWorkspaces?.getActiveId?.() || '').trim(),
      });
      if (!checked.ok) throw new Error(checked.reason || '動的条件を検証できません');
      return checked.filter;
    });
    const previousConfig = _readDbViewConfigForBridge(dbPath);
    const nextConfig = typeof structuredClone === 'function' ? structuredClone(previousConfig) : JSON.parse(JSON.stringify(previousConfig));
    const before = { localStorage: _captureLocalStorageAll(), control: null };
    const views = Array.isArray(nextConfig.savedViews) ? nextConfig.savedViews : [];
    const targetViewId = options.currentViewId || String(paneState.currentViewId || '').trim();
    let viewIndex = targetViewId ? views.findIndex(view => String(view?.id || '') === targetViewId) : -1;
    if (viewIndex < 0) viewIndex = views.findIndex(view => String(view?.name || '') === String(current.name || ''));
    if (viewIndex < 0 && Number.isInteger(paneState.currentViewIdx)) viewIndex = paneState.currentViewIdx;
    if (viewIndex < 0) viewIndex = Number.isInteger(previousConfig.currentViewIdx) ? previousConfig.currentViewIdx : 0;
    if (!views[viewIndex]) throw new Error('現在の表示を保存設定から特定できません');
    views[viewIndex].advancedFilters = normalized;
    nextConfig.savedViews = views;
    nextConfig.currentViewIdx = viewIndex;
    // 即時保存できる環境では、通常保存を先に予約してから即時保存すると、Cloudの
    // デバウンス中の要求が新しい保存を無効化し、成功した設定まで失敗扱いになる。
    // チャット操作は一度だけ即時保存し、履歴はこの処理の完了後にまとめて記録する。
    const saved = typeof saveDbViewConfigImmediate === 'function'
      ? await saveDbViewConfigImmediate(dbPath, nextConfig, { ctx: paneState, skipHistory: true }) !== false
      : (typeof saveDbViewConfig === 'function'
        ? saveDbViewConfig(dbPath, nextConfig, { historyLabel: 'チャットAI: シート表示条件', ctx: paneState }) !== false
        : false);
    if (!saved) throw new Error('表示条件を保存できませんでした');
    let backendSaved = true;
    if (typeof saveDbViewConfigImmediate === 'function' && typeof MeldexSheetViewConfigEnvironment?.put === 'function') {
      backendSaved = (await saveDbViewConfigImmediate(dbPath, getDbViewConfig(dbPath), { ctx: paneState })) !== false;
    } else if (typeof flushPendingDbViewConfigBackendSave === 'function') {
      backendSaved = (await flushPendingDbViewConfigBackendSave(dbPath)) !== false;
    }
    if (!backendSaved) {
      _writeDbViewConfigForBridge(dbPath, previousConfig);
      if (typeof _clearDbViewConfigReadMemo === 'function') _clearDbViewConfigReadMemo();
      throw new Error('表示条件を保存できませんでした。元の条件を保持しました');
    }
    if (typeof state !== 'undefined' && state.currentDbPath === dbPath) {
      try { if (typeof renderPivot === 'function') renderPivot(typeof _currentPaneState === 'function' ? _currentPaneState() : undefined); } catch {}
    }
    await _nextFrame();
    const after = { localStorage: _captureLocalStorageAll(), control: null };
    const changedKeys = _storageChangedKeys(before.localStorage, after.localStorage);
    const historyPushed = _pushOperationHistory('LLM操作: シート表示条件', before, after, changedKeys, dbPath);
    return { ok: true, saved: true, db_path: dbPath, view_name: current.name || '', filters: normalized, history: historyPushed, changed_keys: changedKeys };
  }

  function _dbFolderNotePathForBridge(dbPath) {
    const normalized = _normalizePath(dbPath);
    if (!normalized) return '';
    if (/\.md$/i.test(normalized)) return normalized;
    const name = normalized.split('/').filter(Boolean).pop() || '';
    return name ? normalized.replace(/\/+$/, '') + '/' + name + '.md' : '';
  }

  async function _ensureDbExistsForForm(dbPath) {
    if (typeof state !== 'undefined' && state.currentDbPath === dbPath) return true;
    if (typeof apiFetch !== 'function') {
      throw new Error('対象シートを開いてからフォームビューを設定してください');
    }
    const folderNote = _dbFolderNotePathForBridge(dbPath);
    if (!folderNote) throw new Error('対象シートが見つかりません');
    const meta = await apiFetch('/file-meta?path=' + encodeURIComponent(folderNote), { silentError: true }).catch(() => null);
    if (!meta) throw new Error('対象シートが見つかりません');
    return true;
  }

  async function handleClientToolRequest(payload = {}) {
    const name = String(payload.name || '').trim();
    const args = payload.args || {};
    if (!CLIENT_TOOL_NAMES.has(name)) {
      return { ok: false, error: '未知のクライアント側ツールです: ' + name };
    }
    try {
      if (window.GBMeldexManualGrounding?.isClientTool?.(name)) {
        return await window.GBMeldexManualGrounding.handleClientToolRequest(payload);
      }
      if (name === 'llm_list_ui_controls') return listControls(args);
      if (name === 'llm_ui_action') return await uiAction(args);
      if (name === 'configure_form_view') return await configureFormView(args);
      if (name === 'configure_sheet_view_filters') return await configureSheetViewFilters(args);
      if (name === 'history_restore_confirm') {
        const path = String(args.path || '');
        const version = String(args.version || '');
        const revision = String(args.expected_revision || '');
        if (!path || !version || !revision) return { ok: false, approved: false, error: '復元対象・版・現在revisionが不足しています' };
        const message = `AIから履歴版を復元しますか？\n\n対象: ${path}\n保存版: ${version}\n\n現在の内容は復元前に自動保存されます。`;
        const approved = typeof cfConfirm === 'function'
          ? await cfConfirm(message, { danger: true, okLabel: 'この版へ復元' })
          : false;
        return { ok: !!approved, approved: !!approved };
      }
      if (name === 'auto_workflow_confirm') {
        const workflow = args.workflow || {};
        const summary = JSON.stringify({
          name: workflow.name || '', input: workflow.input || {}, destination: workflow.destination || {},
        }, null, 2);
        const message = `このオートを実行しますか？\n\n${summary}\n\n保存先への登録・更新を行います。`;
        const approved = typeof cfConfirm === 'function'
          ? await cfConfirm(message, { danger: false, okLabel: 'このオートを実行' })
          : false;
        return { ok: !!approved, approved: !!approved };
      }
      if (name === 'document_workflow_confirm') {
        const source = String(args.source || '');
        const workflow = args.workflow || {};
        const renameOnly = workflow.rename_only === true;
        const destination = workflow.destination_root || workflow.output_folder || workflow.output_path || '';
        if (!source || (!destination && !(renameOnly && workflow.rename_name))) return { ok: false, approved: false, error: '原本と保存先が不足しています' };
        const message = renameOnly
          ? `このPDFの書名だけを変更しますか？\n\n原本: ${source}\n変更後: ${workflow.rename_name}\n\n確認後に一度だけ実行します。`
          : `このPDFを分類・保存しますか？\n\n原本: ${source}\n保存先: ${destination}\n\n原本の移動を含む場合は、確認後に一度だけ実行します。`;
        const approved = typeof cfConfirm === 'function'
          ? await cfConfirm(message, { danger: true, okLabel: renameOnly ? '書名を変更する' : '分類・保存する' })
          : false;
        return { ok: !!approved, approved: !!approved };
      }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    return { ok: false, error: '未実装のクライアント側ツールです: ' + name };
  }

  function promptSummary() {
    const result = listControls({ include_hidden: false, limit: 40 });
    if (!result.controls.length) return '';
    const lines = result.controls.map(control => {
      const ops = (control.operations || []).join('/');
      return `- ${control.label || control.selector} | selector=${control.selector} | type=${control.type} | ops=${ops}`;
    });
    return [
      '## 現在画面でLLM操作可能なUI候補',
      'UI操作が必要な場合は llm_list_ui_controls で候補を確認し、llm_ui_action で selector と action を指定してください。',
      ...lines,
    ].join('\n');
  }

  window.GBMeldexLlmOperations = {
    listControls,
    uiAction,
    configureFormView,
    configureSheetViewFilters,
    handleClientToolRequest,
    promptSummary,
    isClientTool(name) {
      return CLIENT_TOOL_NAMES.has(String(name || ''));
    },
  };
})();
