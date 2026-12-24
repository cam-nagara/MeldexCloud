/* Meldex accessibility helpers. */
(function() {
  'use strict';

  const ROOT = document.documentElement;
  const STORAGE = {
    highContrast: 'meldex-a11y-high-contrast',
    reducedMotion: 'meldex-a11y-reduced-motion',
    colorblindSafe: 'meldex-a11y-colorblind-safe',
    browserWarningDismissed: 'meldex-a11y-browser-warning-dismissed',
  };

  function _matches(query) {
    try { return !!window.matchMedia?.(query)?.matches; } catch { return false; }
  }

  function _storageValue(key) {
    try {
      const value = localStorage.getItem(key);
      if (value === '1') return true;
      if (value === '0') return false;
    } catch {}
    return null;
  }

  function _storageFlag(key) {
    return _storageValue(key) === true;
  }

  function _setStorageFlag(key, enabled) {
    try {
      localStorage.setItem(key, enabled ? '1' : '0');
    } catch {}
  }

  function _preferenceEnabled(name) {
    if (name === 'highContrast') {
      const stored = _storageValue(STORAGE.highContrast);
      return stored === null ? _matches('(prefers-contrast: more)') : stored;
    }
    if (name === 'reducedMotion') {
      const stored = _storageValue(STORAGE.reducedMotion);
      return stored === null ? _matches('(prefers-reduced-motion: reduce)') : stored;
    }
    if (name === 'colorblindSafe') return _storageFlag(STORAGE.colorblindSafe);
    return false;
  }

  function applyPreferences() {
    const highContrast = _preferenceEnabled('highContrast');
    const reducedMotion = _preferenceEnabled('reducedMotion');
    const colorblindSafe = _preferenceEnabled('colorblindSafe');
    ROOT.classList.toggle('meldex-high-contrast', highContrast);
    ROOT.classList.toggle('meldex-reduced-motion', reducedMotion);
    ROOT.classList.toggle('meldex-colorblind-safe', colorblindSafe);
    ROOT.dataset.a11yHighContrast = highContrast ? '1' : '0';
    ROOT.dataset.a11yReducedMotion = reducedMotion ? '1' : '0';
  }

  function setPreference(name, enabled) {
    if (name === 'highContrast') _setStorageFlag(STORAGE.highContrast, enabled);
    else if (name === 'reducedMotion') _setStorageFlag(STORAGE.reducedMotion, enabled);
    else if (name === 'colorblindSafe') _setStorageFlag(STORAGE.colorblindSafe, enabled);
    applyPreferences();
  }

  function _cssEscape(value) {
    const text = String(value ?? '');
    if (!window.MeldexEscape?.cssIdent) {
      throw new Error('MeldexEscape.cssIdent is required before accessibility initialization');
    }
    return window.MeldexEscape.cssIdent(text);
  }

  const CONTROL_LABEL_SELECTOR = 'input, select, textarea, button, [role="button"], [tabindex]';

  function _buildForLabelSet() {
    const set = new Set();
    document.querySelectorAll?.('label[for]').forEach(lbl => {
      const targetId = lbl.getAttribute('for');
      if (targetId && lbl.textContent?.trim()) set.add(targetId);
    });
    return set;
  }

  function _labelFromElement(el, forLabels) {
    const byAria = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
    if (byAria) return '';
    if (el.id) {
      if (forLabels) {
        if (forLabels.has(el.id)) return '';
      } else {
        const label = document.querySelector(`label[for="${_cssEscape(el.id)}"]`);
        if (label && label.textContent.trim()) return '';
      }
    }
    const title = el.getAttribute('title') || el.getAttribute('data-gb-native-title');
    if (title && title.trim()) return title.trim();
    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder.trim()) return placeholder.trim();
    const text = el.textContent?.trim();
    if (text) return text.replace(/\s+/g, ' ').slice(0, 80);
    const action = el.getAttribute('data-action') || '';
    if (action) return action.replace(/\(.*$/, '').replace(/^_+/, '').trim();
    return '';
  }

  function ensureControlLabels(root, sharedForLabels) {
    const scope = root || document;
    if (scope.nodeType === 1 && scope.namespaceURI === 'http://www.w3.org/2000/svg') return;
    const isSelfMatch = scope.nodeType === 1 && !!scope.matches?.(CONTROL_LABEL_SELECTOR);
    if (scope.nodeType === 1 && !isSelfMatch && scope.childElementCount === 0) return;
    const controls = [];
    if (isSelfMatch) controls.push(scope);
    if (scope.nodeType !== 1 || scope.childElementCount > 0) {
      scope.querySelectorAll?.(CONTROL_LABEL_SELECTOR).forEach(el => controls.push(el));
    }
    if (!controls.length) return;
    let forLabels = sharedForLabels || null;
    for (let i = 0; i < controls.length; i += 1) {
      const el = controls[i];
      if (el.disabled || el.hidden || el.getAttribute('aria-hidden') === 'true') continue;
      if (!forLabels && el.id && !(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'))) {
        forLabels = _buildForLabelSet();
      }
      const label = _labelFromElement(el, forLabels);
      if (label && el.getAttribute('aria-label') !== label) {
        el.setAttribute('aria-label', label);
      }
    }
  }

  function _eventElementTarget(event) {
    const rawTarget = event?.target;
    if (rawTarget instanceof Element) return rawTarget;
    if (rawTarget && rawTarget.parentElement instanceof Element) return rawTarget.parentElement;
    return null;
  }

  function _isDisabledRoleButton(el) {
    return !el
      || el.tagName === 'BUTTON'
      || el.disabled === true
      || el.hasAttribute('disabled')
      || el.getAttribute('aria-disabled') === 'true'
      || el.getAttribute('data-cloud-disabled') === '1';
  }

  let _roleButtonKeyboardInstalled = false;
  function installRoleButtonKeyboardActivation() {
    if (_roleButtonKeyboardInstalled) return;
    _roleButtonKeyboardInstalled = true;
    document.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const el = _eventElementTarget(event)?.closest('[role="button"][data-action]');
      if (_isDisabledRoleButton(el)) return;
      event.preventDefault();
      el.click();
    });
  }

  function ensureLiveRegions() {
    const status = document.getElementById('status-bar');
    if (status) {
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
    }
    const msg = document.getElementById('sb-msg');
    if (msg) {
      if (status && status.contains(msg)) {
        msg.removeAttribute('role');
        msg.removeAttribute('aria-live');
        msg.removeAttribute('aria-atomic');
      } else {
        msg.setAttribute('role', 'status');
        msg.setAttribute('aria-live', 'polite');
        msg.setAttribute('aria-atomic', 'true');
      }
    }
    const warn = document.getElementById('sb-warn');
    if (warn) {
      warn.setAttribute('role', 'alert');
      warn.setAttribute('aria-live', 'assertive');
    }
    document.querySelectorAll('#export-to-db-status, #fsb-count').forEach(el => {
      el.setAttribute('aria-live', 'polite');
      el.setAttribute('aria-atomic', 'true');
    });
  }

  const SPELLCHECK_SELECTOR = 'input, textarea, [contenteditable], [role="textbox"]';

  function _disableSpellcheckOn(el) {
    if (!el || el.nodeType !== 1) return;
    if (!el.matches?.(SPELLCHECK_SELECTOR)) return;
    if (el.getAttribute('spellcheck') !== 'false') {
      el.setAttribute('spellcheck', 'false');
    }
    if ('spellcheck' in el && el.spellcheck !== false) {
      try { el.spellcheck = false; } catch {}
    }
  }

  function disableSpellcheck(root) {
    const scope = root || document;
    if (scope.nodeType === 1 && scope.namespaceURI === 'http://www.w3.org/2000/svg') return;
    // 同じ値でも書くと文書全体の変化の監視が反応する（要素が追加されるたびに呼ばれる）ため、違う時だけ書く
    if (ROOT.getAttribute('spellcheck') !== 'false') ROOT.setAttribute('spellcheck', 'false');
    if (document.body && document.body.getAttribute('spellcheck') !== 'false') document.body.setAttribute('spellcheck', 'false');
    _disableSpellcheckOn(scope);
    if (scope.nodeType !== 1 || scope.childElementCount > 0) {
      scope.querySelectorAll?.(SPELLCHECK_SELECTOR).forEach(_disableSpellcheckOn);
    }
  }

  function _browserSupport() {
    const ua = navigator.userAgent || '';
    const rules = [
      { name: 'Chrome', pattern: /Chrome\/(\d+)/, min: 110 },
      { name: 'Edge', pattern: /Edg\/(\d+)/, min: 110 },
      { name: 'Firefox', pattern: /Firefox\/(\d+)/, min: 110 },
      { name: 'Safari', pattern: /Version\/(\d+).*Safari/, min: 16 },
    ];
    const matched = rules.find(rule => rule.pattern.test(ua));
    if (!matched) return { ok: true, known: false };
    const version = Number(ua.match(matched.pattern)?.[1] || 0);
    return { ok: version >= matched.min, known: true, name: matched.name, version, min: matched.min };
  }

  function showBrowserWarningIfNeeded() {
    const support = _browserSupport();
    if (support.ok) return;
    if (_storageFlag(STORAGE.browserWarningDismissed)) return;
    if (document.getElementById('meldex-browser-warning')) return;
    const bar = document.createElement('div');
    bar.id = 'meldex-browser-warning';
    bar.className = 'meldex-browser-warning';
    bar.setAttribute('role', 'alert');
    bar.setAttribute('aria-live', 'assertive');
    bar.textContent = `${support.name} ${support.version} は推奨環境外です。${support.name} ${support.min} 以降での利用を推奨します。`;
    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('data-e2e-id', 'browser-warning-close');
    close.setAttribute('aria-label', '推奨環境外ブラウザ警告を閉じる');
    close.textContent = '閉じる';
    close.addEventListener('click', () => {
      _setStorageFlag(STORAGE.browserWarningDismissed, true);
      bar.remove();
    });
    bar.appendChild(close);
    document.body.appendChild(bar);
  }

  function refresh(root) {
    applyPreferences();
    disableSpellcheck(root || document);
    ensureLiveRegions();
    ensureControlLabels(root || document);
    showBrowserWarningIfNeeded();
  }

  function installMutationObserver() {
    const observer = new MutationObserver(records => {
      let sharedForLabels = null;
      // 同じ要素を何度も付け替える更新（段組みの組み直し等）では、1回の通知に同じ要素が
      // 繰り返し現れる。いま画面につながっている要素を1回ずつだけ処理する。
      const seen = new Set();
      for (const record of records) {
        const added = record.addedNodes;
        if (!added || !added.length) continue;
        for (let i = 0; i < added.length; i += 1) {
          const node = added[i];
          if (node.nodeType !== 1 || node.namespaceURI === 'http://www.w3.org/2000/svg') continue;
          if (node.dataset?.bdRole === 'massive-lod-canvas') continue;
          if (seen.has(node) || !node.isConnected) continue;
          // 作る側がラベルとスペルチェック無効を付け終えたと申告した要素（シナリオの行）は調べ直さない。
          if (window.GBMutationBus?.isSettledRoot?.(node)) continue;
          seen.add(node);
          disableSpellcheck(node);
          if (!sharedForLabels && added.length > 8) sharedForLabels = _buildForLabelSet();
          ensureControlLabels(node, sharedForLabels);
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  applyPreferences();
  window.matchMedia?.('(prefers-contrast: more)')?.addEventListener?.('change', applyPreferences);
  window.matchMedia?.('(prefers-reduced-motion: reduce)')?.addEventListener?.('change', applyPreferences);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      refresh(document);
      installRoleButtonKeyboardActivation();
      installMutationObserver();
    }, { once: true });
  } else {
    refresh(document);
    installRoleButtonKeyboardActivation();
    installMutationObserver();
  }

  window.MeldexAccessibility = {
    STORAGE,
    applyPreferences,
    setPreference,
    refresh,
    ensureControlLabels,
    ensureLiveRegions,
    installRoleButtonKeyboardActivation,
    browserSupport: _browserSupport,
    isPreferenceEnabled: _preferenceEnabled,
    isReducedMotion: () => ROOT.classList.contains('meldex-reduced-motion'),
  };
})();
