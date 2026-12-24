    menu.appendChild(item);
  }
  function addSep() {
    const s = document.createElement('div');
    s.className = 'ab-dropdown-sep';
    menu.appendChild(s);
  }

  // 新規作成 サブメニュー
  const newItem = document.createElement('div');
  newItem.className = 'ab-dropdown-item';
  newItem.innerHTML = lucide('plus', 16) + ' 新規作成' + submenuArrow();
  newItem.style.position = 'relative';
  const subMenu = document.createElement('div');
  subMenu.className = 'ab-dropdown ab-sub-menu';
  subMenu.style.cssText = 'display:none;min-width:160px;';
  [
    ['フォルダ', 'folder', 'folder'],
    ['ノート', 'page', 'page'],
    ['シート', 'db', 'database'],
    ['ボード', 'presentation', 'board'],
  ].forEach(([label, icon, type]) => {
    const si = document.createElement('div');
    si.className = 'ab-dropdown-item';
    si.innerHTML = lucide(icon, 16) + ' ' + label;
    si.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); showAddOutlinerItem(type); });
    subMenu.appendChild(si);
  });
  attachHoverSubmenu(newItem, subMenu);
  newItem.appendChild(subMenu);
  menu.appendChild(newItem);
  addSep();

  addItem('削除済みファイル', 'trash2', () => showTrashModal());
  addSep();
  addItem('設定', 'settings', () => showSettingsModal());

  document.body.appendChild(menu);
  const btn = _resolveAppBarButton(e);
  if (btn && typeof positionPopup === 'function') positionPopup(menu, btn.getBoundingClientRect());
  else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  const onPointerDown = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onClick = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onFocusIn = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') closeMenu();
  };
  menu._cleanupActivityMenu = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('keydown', onKeyDown, true);
    menu._cleanupActivityMenu = null;
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('keydown', onKeyDown, true);
}

// パネルメニュー経由はメニューを開いたペインに新規タブを追加する（C案）
// → 既に他のパネルセットに同種のタブがあっても、新しく追加できる
const _openPanelMenuItem = (type, paneId) => {
  if (type === 'outliner' && window.MeldexCloudMobile?.toggleSidebarDrawer?.()) {
    return;
  }
  if (type === 'version') {
    if (typeof addPanelMenuVersion === 'function') addPanelMenuVersion({ paneId });
  } else if (typeof addPanelMenuTool === 'function') {
    addPanelMenuTool(type, { paneId });
  }
};

function _bindPanelMenuItem(row, action) {
  let touchHandled = false;
  const run = (ev) => {
    ev?.preventDefault?.();
    ev?.stopPropagation?.();
    action();
  };
  row.addEventListener('pointerup', (ev) => {
    if (ev.pointerType === 'mouse') return;
    touchHandled = true;
    run(ev);
  });
  row.addEventListener('click', (ev) => {
    if (touchHandled) {
      touchHandled = false;
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    run(ev);
  });
}

const PANEL_MENU_SECTIONS = [{
  title: '',
  items: [
    { label: 'フォルダ', icon: 'folder', type: 'folder', open: (paneId) => _openPanelMenuItem('folder', paneId) },
    { label: 'ノート', icon: 'page', type: 'page', open: (paneId) => _openPanelMenuItem('page', paneId) },
    { label: 'シナリオ', icon: 'bookOpenText', type: 'scriptnote', open: (paneId) => _openPanelMenuItem('scriptnote', paneId) },
    { label: 'シート', icon: 'db', type: 'database', open: (paneId) => _openPanelMenuItem('database', paneId) },
    { label: 'ボード', icon: 'presentation', type: 'board', open: (paneId) => _openPanelMenuItem('board', paneId) },
    { label: 'フォーム', icon: 'clipboardList', type: 'form-app', open: (paneId) => _openPanelMenuItem('form-app', paneId) },
    { label: 'マップ', icon: 'map', type: 'map', open: (paneId) => _openPanelMenuItem('map', paneId) },
    // スケジュールは開くファイルを持たない補助ツールのため、ファイル／フォルダのタブだけを持つサブパネルには出さない。
    { label: 'スケジュール', icon: 'calendar', type: 'calendar', subpanel: false, open: (paneId) => _openPanelMenuItem('calendar', paneId) },
  ],
}];

function showPanelMenu(e, options) {
  e?.preventDefault?.();
  e?.stopPropagation?.();
  e?.stopImmediatePropagation?.();
  const existing = document.querySelector('.ab-dropdown.ab-panel-menu');
  if (existing) {
    if (typeof existing._cleanupPanelMenu === 'function') existing._cleanupPanelMenu();
    _removeAppBarDropdowns();
    return;
  }
  _removeAppBarDropdowns();
  document.querySelectorAll('.gb-context-menu').forEach(m => m.remove());

  const menu = document.createElement('div');
  menu.className = 'ab-dropdown ab-panel-menu';
  menu.style.cssText = 'position:fixed;z-index:999;min-width:240px;';
  const targetPaneId = options?.paneId || (typeof GBLayout !== 'undefined' ? GBLayout.activePane : '');
  const targetIsSubpanel = typeof GBLayout !== 'undefined'
    && GBLayout.findNode?.(GBLayout.root, targetPaneId)?.node?.meldexRole === 'subpanel-workspace';

  const closeMenu = () => {
    _removeAppBarDropdowns();
  };

  PANEL_MENU_SECTIONS.forEach((section, sectionIndex) => {
    if (sectionIndex > 0) {
      const sep = document.createElement('div');
      sep.className = 'ab-dropdown-sep';
      menu.appendChild(sep);
    }
    if (section.title) {
      const title = document.createElement('div');
      title.style.cssText = 'padding:6px 12px 4px;font-size:11px;color:var(--fg2);text-transform:uppercase;letter-spacing:0.04em;';
      title.textContent = section.title;
      menu.appendChild(title);
    }
    section.items.forEach((item) => {
      if (targetIsSubpanel && item.subpanel === false) return;
      const row = document.createElement('div');
      row.className = 'ab-dropdown-item';
      row.innerHTML = lucide(item.icon, 16) + ' ' + item.label;
      _bindPanelMenuItem(row, () => {
        closeMenu();
        item.open(targetPaneId);
      });
      menu.appendChild(row);
    });
  });

  document.body.appendChild(menu);
  const btn = _resolveAppBarButton(e);
  if (btn && typeof positionPopup === 'function') positionPopup(menu, btn.getBoundingClientRect());
  else if (typeof clampPopupToViewport === 'function') clampPopupToViewport(menu);
  const onPointerDown = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onClick = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onFocusIn = (ev) => {
    if (_isAppBarDropdownTarget(ev.target, menu, btn)) return;
    closeMenu();
  };
  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') closeMenu();
  };
  menu._cleanupPanelMenu = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('keydown', onKeyDown, true);
    menu._cleanupPanelMenu = null;
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('keydown', onKeyDown, true);
}

/* ==============================
   インポート / エクスポート メニュー
   ============================== */
function _showDropdownMenu(e, items, btnSelector) {
  const existing = document.querySelector('.ab-dropdown.ab-io-menu');
  if (existing) { existing.remove(); return; }
  const menu = document.createElement('div');
  menu.className = 'ab-dropdown ab-io-menu';
  items.forEach(item => {
    if (item === '---') {
      const s = document.createElement('div'); s.className = 'ab-dropdown-sep'; menu.appendChild(s); return;
    }
    const el = document.createElement('div');
    el.className = 'ab-dropdown-item';
    el.innerHTML = lucide(item[1], 16) + ' ' + item[0];
    el.addEventListener('click', () => { menu.remove(); item[2](); });
    menu.appendChild(el);
  });
  document.body.appendChild(menu);
  const btn = (e && e.target) ? e.target.closest('button') : document.querySelector(btnSelector);
  const rect = btn ? btn.getBoundingClientRect() : { right: window.innerWidth - 100, bottom: 40 };
  { const z = _getZoom(); menu.style.right = ((window.innerWidth - rect.right) / z) + 'px'; menu.style.top = (rect.bottom / z + 2) + 'px'; }
  requestAnimationFrame(() => {
    const z = _getZoom(); const mr = menu.getBoundingClientRect();
    if (mr.bottom > window.innerHeight) menu.style.top = ((window.innerHeight - mr.height - 4) / z) + 'px';
  });
  setTimeout(() => {
    document.addEventListener('pointerdown', function closer(ev) {
      if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('pointerdown', closer, true); }
    }, true);
  }, 0);
}

/* ==============================
   ルートフォルダ全体検索
   ============================== */
/* ==============================
   フォルダツリー ファイル名検索
   ============================== */
const MeldexUnifiedSearch = (() => {
  const STORAGE_KEY = 'meldex-search-scopes-v1';
  const LEGACY_KEY = 'search-scopes';
  const TAG_CONDITION_KEY = 'meldex-search-tag-condition-v1';
  const defaults = { name: true, content: true, clip: false, tags: false, memo: false };
  const labels = { name: '名前', content: 'ファイル内文字列', clip: '画像の内容', tags: 'タグ', memo: 'メモ' };

  // 検索側のタグ条件（複数タグ・厳密照合・すべて/どれか）。3つの検索入口
  // （フォルダツリー上部・フォルダ表示の検索欄・コマンドパレット）は同じ
  // MeldexUnifiedSearch を経由するため、この状態も共有する（1-A）。
  // フィルタ側の filterTags（フォルダ表示専用・フォルダ内実在タグのみ）とは
  // 別物。検索文字列には混ぜず、正式なタグ条件として扱う（1-C, 2-F）。
  function readTagCondition() {
    try {
      const raw = JSON.parse(localStorage.getItem(TAG_CONDITION_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        const tagIds = Array.isArray(raw.tagIds) ? raw.tagIds.map(String).filter(Boolean) : [];
        const tagMode = raw.tagMode === 'any' ? 'any' : 'all';
        return { tagIds, tagMode };
      }
    } catch {}
    return { tagIds: [], tagMode: 'all' };
  }

  function writeTagCondition(value, save) {
    const next = {
      tagIds: Array.isArray(value?.tagIds) ? [...new Set(value.tagIds.map(String).filter(Boolean))] : [],
      tagMode: value?.tagMode === 'any' ? 'any' : 'all',
    };
    if (typeof save === 'function') {
      if (!save(TAG_CONDITION_KEY, next)) return false;
    } else {
      try { localStorage.setItem(TAG_CONDITION_KEY, JSON.stringify(next)); } catch {}
    }
    window.dispatchEvent(new CustomEvent('meldex:search-tag-condition-changed', { detail: next }));
    return next;
  }

  function available(key) {
    if (key !== 'clip') return true;
    // Cloud静的版にはテキスト埋め込みを生成するローカルCLIPモデルがない。
    // 設定値自体は端末間で壊さず保持し、Cloudでは操作を見せず検索要求から除く。
    return !(window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      || document.body?.dataset?.cloudMode === 'dropbox'
      || document.body?.dataset?.cloudMode === 'browser');
  }

  function read() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_KEY) || 'null'); } catch {}
    const next = { ...defaults };
    if (raw && typeof raw === 'object') Object.keys(next).forEach(key => { if (key in raw) next[key] = !!raw[key]; });
    if (!Object.values(next).some(Boolean)) next.name = true;
    return next;
  }

  function write(value, save) {
    const next = { ...defaults, ...(value || {}) };
    if (!Object.values(next).some(Boolean)) next.name = true;
    if (typeof save === 'function') {
      if (!save(STORAGE_KEY, next)) return false;
    } else localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('meldex:search-scopes-changed', { detail: next }));
    return next;
  }

  function active() { return Object.entries(read()).filter(([key, enabled]) => enabled && available(key)).map(([key]) => key); }

  function request(path, options) {
    const isBrowserCloud = window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      || document.body?.dataset?.cloudMode === 'dropbox'
      || document.body?.dataset?.cloudMode === 'browser';
    if (isBrowserCloud && window.MeldexDataAccess?.requestJson) {
      return window.MeldexDataAccess.requestJson(path, options || {});
    }
    if (typeof apiFetch === 'function') return apiFetch(path, options);
    return Promise.resolve({ results: [], scopes: active(), unavailable: [] });
  }

  async function search(query, options = {}) {
    const q = String(query || '').trim();
    const tagCondition = readTagCondition();
    // 文字列が空でも、タグ条件だけが入っていれば検索を通す（2-F）。
    if (!q && !tagCondition.tagIds.length) return { results: [], scopes: active(), unavailable: [] };
    const enabled = active();
    const scopes = Array.isArray(options.scopes) ? enabled.filter(scope => options.scopes.includes(scope)) : enabled;
    if (!scopes.length) return { results: [], scopes: [], unavailable: [] };
    const params = new URLSearchParams({ q, scopes: scopes.join(','), limit: String(options.limit || 50) });
    if (options.namePreview === true) params.set('name_preview', '1');
    if (options.path) params.set('path', options.path);
    if (tagCondition.tagIds.length) {
      params.set('tag_ids', tagCondition.tagIds.join(','));
      params.set('tag_mode', tagCondition.tagMode);
    }
    return request('/search-unified?' + params.toString(), { silentError: true });
  }

  // Japanese retrieval remains available for multilingual local models.
  // Show the pending real-model evaluation status without translating or
  // sending the query outside the PC.
  const NON_ASCII_RE = /[^\x00-\x7F]/;

  // 検索対象「画像の内容」が使えない理由・日本語クエリの注意を、3つの検索UI
  // （コマンドパレット・フォルダツリー検索・フォルダパネル検索）で共通に出す
  // ためのヒント文言。data は search() の戻り値（unavailable[] を含む）。
  // data が無くても、非ASCIIクエリの注意だけは即時に出せる。
  function describeHints(data, query) {
    const hints = [];
    const q = String(query || '');
    if (q && active().includes('clip') && NON_ASCII_RE.test(q)) {
      hints.push('日本語の画像検索精度は実モデル検証待ちです。検索結果を原本で確認してください。');
    }
    const clipIssue = (data?.unavailable || []).find(item => item?.source === 'clip' && item.message);
    if (clipIssue) hints.push(String(clipIssue.message));
    return hints;
  }

  // ヒント文言をDOM要素へ反映する（無ければ非表示）。3つの検索UIはそれぞれ
  // DOM構造が異なるため、要素の生成・配置は呼び出し側が行い、ここでは
  // 表示内容の更新だけを共通化する。
  function updateHint(el, data, query) {
    const hints = describeHints(data, query);
    if (el) {
      el.textContent = hints.join(' ／ ');
      el.style.display = hints.length ? '' : 'none';
    }
    return hints;
  }

  function show(anchor, options = {}) {
    const existing = document.querySelector('.meldex-search-scope-popup');
    if (existing?._searchScopeAnchor === anchor) { existing._removeSearchScope(); return null; }
    document.querySelectorAll('.meldex-search-scope-popup').forEach(node => node._removeSearchScope?.() || node.remove());
    const popup = document.createElement('div');
    popup.className = 'meldex-search-scope-popup';
    popup.dataset.e2eId = 'search-scope-popup';
    popup.style.cssText = 'position:fixed;z-index:1300;min-width:210px;padding:8px;background:var(--bg2);color:var(--fg);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.24);';
    const state = read();
    Object.entries(labels).forEach(([key, label]) => {
      if (!available(key)) return;
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px;cursor:pointer;';
      const input = document.createElement('input');
      input.type = 'checkbox'; input.checked = state[key]; input.dataset.searchScope = key;
      input.addEventListener('change', () => {
        const saved = write({ ...read(), [key]: input.checked }, options.save) || read();
        popup.querySelectorAll('[data-search-scope]').forEach(box => { box.checked = !!saved[box.dataset.searchScope]; });
      });
      row.append(input, document.createTextNode(label)); popup.appendChild(row);
    });
    const divider = document.createElement('div');
    divider.className = 'gb-context-menu-sep';
    divider.setAttribute('role', 'separator');
    popup.appendChild(divider);
    const entityRow = document.createElement('label');
    entityRow.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px;cursor:pointer;';
    const entityInput = document.createElement('input');
    entityInput.type = 'checkbox';
    entityInput.checked = typeof _getTreeSearchIncludeEntities === 'function'
      ? _getTreeSearchIncludeEntities()
      : localStorage.getItem('tree-search-include-entities') === 'true';
    entityInput.dataset.e2eId = 'search-scope-include-entities';
    entityInput.addEventListener('change', () => {
      if (typeof setTreeSearchIncludeEntities === 'function') setTreeSearchIncludeEntities(entityInput.checked);
    });
    entityRow.append(entityInput, document.createTextNode('エントリも検索'));
    popup.appendChild(entityRow);
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'gb-btn gb-btn-sm gb-btn-icon'; close.title = '閉じる';
    close.setAttribute('aria-label', '検索対象設定を閉じる'); close.innerHTML = typeof lucide === 'function' ? lucide('x', 14) : '×';
    const remove = () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', escape, true); popup.remove(); };
    popup._removeSearchScope = remove;
    popup._searchScopeAnchor = anchor;
    const outside = event => { if (!popup.contains(event.target) && !anchor?.contains(event.target)) remove(); };
    const escape = event => { if (event.key === 'Escape') remove(); };
    close.style.cssText = 'display:block;margin:6px 4px 0 auto;'; close.addEventListener('click', remove);
    popup.appendChild(close); document.body.appendChild(popup);
    if (anchor?.getBoundingClientRect && typeof positionPopup === 'function') positionPopup(popup, anchor.getBoundingClientRect());
    else if (anchor?.getBoundingClientRect) { const rect = anchor.getBoundingClientRect(); popup.style.left = rect.left + 'px'; popup.style.top = (rect.bottom + 4) + 'px'; }
    setTimeout(() => { document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', escape, true); }, 0);
    return popup;
  }

  function button(anchorParent, options = {}) {
    if (!anchorParent || anchorParent.querySelector?.('[data-search-scope-trigger]')) return null;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.dataset.searchScopeTrigger = 'true'; btn.dataset.e2eId = options.e2eId || 'search-scope-trigger';
    btn.className = options.className || 'gb-btn gb-btn-sm gb-btn-icon'; btn.title = '検索対象'; btn.setAttribute('aria-label', '検索対象を設定');
    btn.innerHTML = typeof lucide === 'function' ? lucide('slidersHorizontal', 14) : '⚙';
    btn.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); show(btn, options); });
    if (options.afterElement?.parentElement === anchorParent) options.afterElement.insertAdjacentElement('afterend', btn);
    else anchorParent.appendChild(btn);
    return btn;
  }

  const TAG_BUTTON_OWNER_KEY = 'unified-search';

  // 検索欄の横に置く、タグ選択フロートパネルを開くボタン（2-D）。フォルダツリー
  // 上部・フォルダ表示の検索欄・コマンドパレットの3か所で同じ見た目・同じ状態を使う。
  function tagButton(anchorParent, options = {}) {
    if (!anchorParent || anchorParent.querySelector?.('[data-search-tag-trigger]')) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.searchTagTrigger = 'true';
    btn.dataset.e2eId = options.e2eId || 'search-tag-trigger';
    btn.className = options.className || 'gb-btn gb-btn-sm gb-btn-icon';
    btn.title = 'タグで絞り込み';
    btn.setAttribute('aria-label', '検索に使うタグを選ぶ');

    const syncBadge = () => {
      const cond = readTagCondition();
      btn.replaceChildren();
      const iconSpan = document.createElement('span');
      iconSpan.className = 'gb-search-tag-trigger-icon';
      iconSpan.innerHTML = typeof lucide === 'function' ? lucide('listTree', 14) : '🏷';
      btn.appendChild(iconSpan);
      if (cond.tagIds.length) {
        const badge = document.createElement('span');
        badge.className = 'gb-search-tag-trigger-badge';
        badge.textContent = String(cond.tagIds.length);
        btn.appendChild(badge);
      }
      window.GBTagPickerPanel?.syncTriggerButton?.(btn, TAG_BUTTON_OWNER_KEY);
    };
    syncBadge();
    window.addEventListener('meldex:search-tag-condition-changed', syncBadge);

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!window.GBTagPickerPanel?.toggle) return;
      const cond = readTagCondition();
      window.GBTagPickerPanel.toggle({
        ownerKey: TAG_BUTTON_OWNER_KEY,
        headerLabel: '検索に使うタグ',
        sourceFolder: typeof options.sourceFolder === 'function' ? (options.sourceFolder() || '') : String(options.sourceFolder || ''),
        tagIds: cond.tagIds,
        matchMode: cond.tagMode,
        anchor: btn,
        closeOnOutside: true,
        onChange: (tagIds, mode) => {
          if (writeTagCondition({ tagIds, tagMode: mode }, options.save) === false) return false;
          if (typeof options.onChange === 'function') options.onChange(tagIds, mode);
        },
      });
    });
    if (options.afterElement?.parentElement === anchorParent) options.afterElement.insertAdjacentElement('afterend', btn);
    else anchorParent.appendChild(btn);
    return btn;
  }

  return {
    STORAGE_KEY, defaults, read, write, active, available, search, show, button,
    TAG_CONDITION_KEY, readTagCondition, writeTagCondition, tagButton,
    describeHints, updateHint,
  };
})();
window.MeldexUnifiedSearch = MeldexUnifiedSearch;

let _treeSearchQuery = '';
let _treeUnifiedSearchPaths = new Set();
let _treeUnifiedSearchSeq = 0;
let _treeUnifiedSearchTimer = 0;

// 検索対象「画像の内容」が使えない理由・日本語クエリの注意を出す小さな
// テキスト行。検索バー（#sidebar-search-bar）の直後に一度だけ作る（1-A追記）。
function _ensureTreeSearchHintEl() {
  const existing = document.getElementById('tree-search-hint');
  if (existing) return existing;
  const bar = document.getElementById('sidebar-search-bar');
  if (!bar?.parentElement) return null;
  const hint = document.createElement('div');
  hint.id = 'tree-search-hint';
  hint.dataset.e2eId = 'tree-search-hint';
  hint.style.cssText = 'display:none;padding:2px 8px 6px;font-size:11px;line-height:1.4;color:var(--fg2);flex-shrink:0;';
  bar.insertAdjacentElement('afterend', hint);
  return hint;
}

function doTreeNameSearch() {
  const input = document.getElementById('sidebar-search-input');
  const q = (input?.value || '').trim().toLowerCase();
  const hasTagCondition = (MeldexUnifiedSearch.readTagCondition?.().tagIds || []).length > 0;
  const clearBtn = document.getElementById('btn-tree-search-clear');
  if (clearBtn) clearBtn.style.display = (q || hasTagCondition) ? '' : 'none';
  _treeSearchQuery = q;
  const seq = ++_treeUnifiedSearchSeq;
  _treeUnifiedSearchPaths = new Set();
  applyTreeNameSearch();
  // クエリの言語チェックだけは通信を待たず即時に出す。使えない理由は
  // 検索結果が返ってから追加で反映する。
  MeldexUnifiedSearch.updateHint?.(_ensureTreeSearchHintEl(), null, q);
  // タグ条件だけでも検索を通す（文字列は空でよい。2-F）。名前だけの検索も保存先に問い合わせ、まだ開いていない
  // フォルダの中の一致まで見つける（以前は画面に出ている行だけを探し、閉じたフォルダの中は見つからなかった:
  // 2026-11-22 M-014 フォルダツリー網羅テスト）。
  if (q || hasTagCondition) {
    clearTimeout(_treeUnifiedSearchTimer);
    const scopes = MeldexUnifiedSearch.active();
    const browserData = window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
      || ['dropbox', 'browser'].includes(document.body?.dataset?.cloudMode);
    const fastNames = q && !browserData && scopes.includes('name');
    _treeUnifiedSearchTimer = setTimeout(() => {
      if (seq !== _treeUnifiedSearchSeq) return;
      _treeUnifiedSearchTimer = 0;
      let complete = false;
      const applyResults = data => {
        if (seq !== _treeUnifiedSearchSeq) return;
        _treeUnifiedSearchPaths = new Set((data.results || []).map(item => String(item.path || '').replace(/\\/g, '/').toLowerCase()));
        applyTreeNameSearch();
        _treeExpandToUnifiedResults(seq);
        MeldexUnifiedSearch.updateHint?.(_ensureTreeSearchHintEl(), data, q);
      };
      // ローカル版では本文の検索を待たず名前の一致を出す。最終結果は従来の統一検索で確定する。
      // Dropbox側では同じ保存先の読み直しを増やさず、従来の1要求を維持する。
      const searchComplete = () => {
        if (seq !== _treeUnifiedSearchSeq) return;
        _treeUnifiedSearchTimer = 0;
        MeldexUnifiedSearch.search(q, { limit: 100 }).then(data => {
          complete = true;
          applyResults(data);
        }).catch(() => {});
      };
      if (fastNames) {
        MeldexUnifiedSearch.search(q, { limit: 100, scopes: ['name'], namePreview: true }).then(data => {
          if (!complete) applyResults(data);
        }).catch(() => {});
        // 本文検索は従来の240msまで待ち、連続入力中の重い要求を増やさない。
        _treeUnifiedSearchTimer = setTimeout(searchComplete, 140);
      } else searchComplete();
    }, fastNames || (scopes.length === 1 && scopes[0] === 'name') ? 100 : 240);
  } else {
    clearTimeout(_treeUnifiedSearchTimer);
    _treeUnifiedSearchTimer = 0;
  }
  if (typeof saveCurrentLayoutFilterState === 'function') saveCurrentLayoutFilterState();
}

function clearTreeNameSearch() {
  const input = document.getElementById('sidebar-search-input');
  if (input) input.value = '';
  // タグ条件が残っている場合は、文字列だけ消してタグ条件検索を続ける
  // （doTreeNameSearch() が hasTagCondition を見て判断する。2-F）。
  doTreeNameSearch();
}

function _setSidebarSearchMode(mode) {
  const sidebar = document.getElementById('sidebar');
  const treeInput = document.getElementById('sidebar-search-input');
  const clearButton = document.getElementById('btn-tree-search-clear');
  const fullTextButton = document.getElementById('btn-vault-search');
  const fullText = mode === 'full-text';
  if (sidebar) sidebar.dataset.searchMode = fullText ? 'full-text' : 'tree-filter';
  if (treeInput) {
    treeInput.hidden = fullText;
    treeInput.setAttribute('aria-hidden', fullText ? 'true' : 'false');
  }
  if (clearButton) clearButton.hidden = fullText;
  if (fullTextButton) fullTextButton.setAttribute('aria-expanded', fullText ? 'true' : 'false');
}

function focusFolderTreeSearch() {
  const input = document.getElementById('sidebar-search-input');
  if (!input) return false;
  const sidebar = document.getElementById('sidebar');
  if (sidebar?.style.display === 'none' && typeof toggleSidebar === 'function') toggleSidebar();
  const panel = document.getElementById('search-panel');
  if (panel?.classList.contains('open')) closeSearchPanel({ restoreFocus: false });
  _setSidebarSearchMode('tree-filter');
  input.removeAttribute('readonly');
  try { input.focus({ preventScroll: true }); }
  catch (_) { input.focus(); }
  if (typeof input.select === 'function') input.select();
  return true;
}

function isFolderTreeSearchContext() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return false;
  const active = document.activeElement;
  if (active && sidebar.contains(active)) return true;
  try { return sidebar.matches(':hover'); }
  catch (_) { return false; }
}

// 保存先の一致（相対パス）と、ツリーの行のパス（ソースフォルダの絶対パスから始まることがある）を末尾で突き合わせる。
function _treeUnifiedPathMatches(path) {
  if (!_treeUnifiedSearchPaths.size) return false;
  const p = String(path || '').replace(/\\/g, '/').toLowerCase();
  if (!p) return false;
  if (_treeUnifiedSearchPaths.has(p)) return true;
  for (const r of _treeUnifiedSearchPaths) {
    if (r && p.endsWith('/' + r)) return true;
  }
  return false;
}

// 保存先で見つかった一致へ向けて、まだ開いていない祖先のフォルダを開き、読み込みを待って絞り込みをかけ直す。
function _treeExpandToUnifiedResults(seq, pass = 0) {
  if (seq !== _treeUnifiedSearchSeq || !_treeUnifiedSearchPaths.size || pass > 12) return;
  const results = Array.from(_treeUnifiedSearchPaths);
  let opened = false;
  let loading = false;
  document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node').forEach(node => {
    const d = node._nodeData;
    if (!d || !(d.type === 'folder' || d.type === 'database' || d._isRoot)) return;
    const p = String(d.path || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    if (!p) return;
    const isAncestor = results.some(r => {
      if (r.startsWith(p + '/')) return true;
      // ツリーの絶対パスの末尾が、一致の相対パスの先頭の階層と重なるか
      const parts = r.split('/');
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join('/');
        if (p === prefix || p.endsWith('/' + prefix)) return true;
      }
      return false;
    });
    if (!isAncestor) return;
    const toggle = node.querySelector(':scope > .tree-node-row .tree-toggle');
    const childrenDiv = node.querySelector(':scope > .tree-children');
    if (toggle && toggle.dataset.expanded !== 'true') { toggle.click(); opened = true; return; }
    // 開いたが子の読み込みがまだ終わっていない（終わったら絞り込みをかけ直す）
    if (childrenDiv && childrenDiv.dataset.loaded !== 'true') loading = true;
  });
  if (opened || loading) {
    setTimeout(() => {
      if (seq !== _treeUnifiedSearchSeq) return;
      applyTreeNameSearch();
      _treeExpandToUnifiedResults(seq, pass + 1);
    }, 250);
  }
}

function applyTreeNameSearch() {
  const q = _treeSearchQuery;
  const hasTagCondition = (MeldexUnifiedSearch.readTagCondition?.().tagIds || []).length > 0;
  const includeName = MeldexUnifiedSearch.read().name;
  const includeEntities = typeof _getTreeSearchIncludeEntities === 'function'
    ? _getTreeSearchIncludeEntities()
    : localStorage.getItem('tree-search-include-entities') === 'true';
  const allNodes = document.querySelectorAll('#outliner-tree .tree-node, #body-home .tree-node, #body-workspaces .tree-node');

  if (!q && !hasTagCondition) {
    // 検索クリア: グローバルフィルタのみ適用状態に戻す
    applyGlobalFilter();
    return;
  }

  // パス1: マッチするノードにフラグを立てる。文字列が空（タグ条件だけ）の
  // 場合、空文字はどの名前にも一致してしまうため名前マッチは行わず、
  // 統一検索が返したパス一致だけで判定する。
  allNodes.forEach(node => {
    const d = node._nodeData;
    const baseVisible = node.dataset.baseVisible !== '0';
    if (!d || !baseVisible) {
      node._searchMatch = false;
      return;
    }
    const nameMatch = !!(q && includeName && d.name && d.name.toLowerCase().includes(q));
    const pathMatch = _treeUnifiedPathMatches(d.path);
    // フォルダ/ルートは名前マッチのみ
    if (d.type === 'folder' || d._isRoot || d.type === 'database' || d.type === 'form-app') {
      node._searchMatch = nameMatch || pathMatch;
      return;
    }
    // エントリ: 設定次第
    if (d.type === 'entity') {
      node._searchMatch = includeEntities && (nameMatch || pathMatch);
      return;
    }
    // ファイル: 名前マッチ
    node._searchMatch = nameMatch || pathMatch;
  });

  // パス2: マッチしたノードの祖先フォルダも表示
  allNodes.forEach(node => {
    if (node._searchMatch) {
      let parent = node.parentElement?.closest('.tree-node');
      while (parent) {
        if (parent.dataset.baseVisible !== '0') parent._searchAncestor = true;
        parent = parent.parentElement?.closest('.tree-node');
      }
    }
  });

  // パス3: 表示/非表示を設定 + マッチした子を持つフォルダを展開
  allNodes.forEach(node => {
    const d = node._nodeData;
    const baseVisible = node.dataset.baseVisible !== '0';
    if (!d || !baseVisible) {
      node.style.display = 'none';
      delete node._searchMatch;
      delete node._searchAncestor;
      return;
    }
    if (node._searchMatch || node._searchAncestor) {
      node.style.display = '';
      // 祖先フォルダが閉じていれば開く
      if (node._searchAncestor && (d.type === 'folder' || d.type === 'database' || d.type === 'form-app' || d._isRoot)) {
        const toggle = node.querySelector(':scope > .tree-node-row .tree-toggle');
        const childrenDiv = node.querySelector(':scope > .tree-children');
        if (toggle && childrenDiv && toggle.dataset.expanded === 'false') {
          // まだロードされていないフォルダは展開（遅延ロード発火）
          toggle.click();
        } else if (childrenDiv) {
          childrenDiv.classList.remove('collapsed');
        }
      }
    } else {
      node.style.display = 'none';
    }
    delete node._searchMatch;
    delete node._searchAncestor;
  });
  window.GBOutlinerVirtualRender?.refreshAllFilters();
}

function _installTreeSearchScopeTrigger() {
  const input = document.getElementById('sidebar-search-input');
  if (!input?.parentElement) return;
  const fullTextButton = document.getElementById('btn-vault-search');
  const scopeButton = MeldexUnifiedSearch.button(input.parentElement, {
    e2eId: 'tree-search-scope-trigger',
    afterElement: fullTextButton,
    className: 'tree-search-icon-button',
  }) || input.parentElement.querySelector('[data-search-scope-trigger]');
  MeldexUnifiedSearch.tagButton?.(input.parentElement, {
    e2eId: 'tree-search-tag-trigger',
    afterElement: scopeButton,
    className: 'tree-search-icon-button',
  });
  _ensureTreeSearchHintEl();
}
queueMicrotask(_installTreeSearchScopeTrigger);
document.addEventListener('DOMContentLoaded', _installTreeSearchScopeTrigger, { once: true });
window.addEventListener('meldex:search-scopes-changed', () => {
  if (_treeSearchQuery) doTreeNameSearch();
});
window.addEventListener('meldex:search-tag-condition-changed', () => {
  doTreeNameSearch();
});

const _vaultSearchPanelUi = {
  homeParent: null,
  homeNextSibling: null,
  anchor: null,
  trigger: null,
  resizeObserver: null,
  repositionHandler: null,
  sidebarOptions: null,
};

function _rememberVaultSearchPanelHome(panel) {
  if (_vaultSearchPanelUi.homeParent || !panel?.parentNode) return;
  _vaultSearchPanelUi.homeParent = panel.parentNode;
  _vaultSearchPanelUi.homeNextSibling = panel.nextSibling;
}

function _snapshotVaultSearchSidebarOptions() {
  if (_vaultSearchPanelUi.sidebarOptions) return;
  _vaultSearchPanelUi.sidebarOptions = {
    folderOnly: !!document.getElementById('sp-folder-only')?.checked,
    replace: !!document.getElementById('sp-show-replace')?.checked,
  };
}

function _stopMainVaultSearchPanelTracking() {
  _vaultSearchPanelUi.resizeObserver?.disconnect();
  _vaultSearchPanelUi.resizeObserver = null;
  const handler = _vaultSearchPanelUi.repositionHandler;
  if (handler) {
    window.removeEventListener('resize', handler);
    window.visualViewport?.removeEventListener('resize', handler);
  }
  _vaultSearchPanelUi.repositionHandler = null;
}

function _restoreVaultSearchPanelHome(panel) {
  _stopMainVaultSearchPanelTracking();
  const parent = _vaultSearchPanelUi.homeParent;
  const next = _vaultSearchPanelUi.homeNextSibling;
  if (parent && panel.parentNode !== parent) {
    if (next?.parentNode === parent) parent.insertBefore(panel, next);
    else parent.appendChild(panel);
  }
  panel.classList.remove('search-panel-main-popup');
  delete panel.dataset.searchSurface;
  ['left', 'top', 'maxHeight', 'maxWidth', 'overflowX', 'overflowY', 'visibility'].forEach(name => {
    panel.style.removeProperty(name.replace(/[A-Z]/g, match => '-' + match.toLowerCase()));
  });
  const saved = _vaultSearchPanelUi.sidebarOptions;
  if (saved) {
    const folderOnly = document.getElementById('sp-folder-only');
    if (folderOnly) folderOnly.checked = saved.folderOnly;
    _setVaultSearchReplaceMode(saved.replace);
  }
  _vaultSearchPanelUi.sidebarOptions = null;
  _vaultSearchPanelUi.anchor = null;
  _vaultSearchPanelUi.trigger = null;
}

function _positionMainVaultSearchPanel() {
  const panel = document.getElementById('search-panel');
  const anchor = _vaultSearchPanelUi.anchor;
  if (!panel?.classList.contains('search-panel-main-popup') || !anchor?.isConnected) return;
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    closeSearchPanel({ restoreFocus: false });
    return;
  }
  const zoom = typeof _getZoom === 'function' ? _getZoom() : 1;
  const gap = 4;
  const top = rect.bottom / zoom + gap;
  panel.style.visibility = 'hidden';
  panel.style.maxWidth = Math.max(160, rect.right / zoom - gap) + 'px';
  panel.style.left = Math.max(gap, rect.right / zoom - panel.offsetWidth) + 'px';
  panel.style.top = top + 'px';
  panel.style.maxHeight = Math.max(120, window.innerHeight / zoom - top - gap) + 'px';
  panel.style.visibility = 'visible';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(panel);
}

function _startMainVaultSearchPanelTracking(anchor) {
  _stopMainVaultSearchPanelTracking();
  const reposition = () => _positionMainVaultSearchPanel();
  _vaultSearchPanelUi.repositionHandler = reposition;
  window.addEventListener('resize', reposition, { passive: true });
  window.visualViewport?.addEventListener('resize', reposition, { passive: true });
  if (typeof ResizeObserver === 'function') {
    _vaultSearchPanelUi.resizeObserver = new ResizeObserver(reposition);
    _vaultSearchPanelUi.resizeObserver.observe(anchor);
  }
}

function _openMainVaultSearchPanel(panel, options) {
  _rememberVaultSearchPanelHome(panel);
  const alreadyMain = panel.dataset.searchSurface === 'main';
  if (!alreadyMain) _snapshotVaultSearchSidebarOptions();
  _vaultSearchPanelUi.anchor = options.anchor;
  if (!alreadyMain || options.trigger) _vaultSearchPanelUi.trigger = options.trigger || null;
  document.body.appendChild(panel);
  panel.dataset.searchSurface = 'main';
  panel.classList.add('search-panel-main-popup', 'open');
  _startMainVaultSearchPanelTracking(options.anchor);
  _positionMainVaultSearchPanel();
}

function _focusVaultSearchQuery() {
  const query = document.getElementById('sp-query');
  if (!query) return;
  try { query.focus({ preventScroll: true }); }
  catch (_) { query.focus(); }
}

function openSearchPanel(options = {}) {
  const panel = document.getElementById('search-panel');
  if (!panel) return;
  _rememberVaultSearchPanelHome(panel);
  if (options.surface === 'main' && options.anchor) {
    _setSidebarSearchMode('tree-filter');
    _openMainVaultSearchPanel(panel, options);
  } else {
    _restoreVaultSearchPanelHome(panel);
    const sidebar = document.getElementById('sidebar');
    if (sidebar?.style.display === 'none') toggleSidebar();
    delete panel.dataset.searchPath;
    _setSidebarSearchMode('full-text');
    panel.classList.add('open');
  }
  _focusVaultSearchQuery();
}

function closeSearchPanel(options = {}) {
  const panel = document.getElementById('search-panel');
  if (!panel) return;
  const wasMainSurface = panel.dataset.searchSurface === 'main';
  const trigger = wasMainSurface ? _vaultSearchPanelUi.trigger : document.getElementById('btn-vault-search');
  panel.classList.remove('open');
  delete panel.dataset.searchPath;
  _restoreVaultSearchPanelHome(panel);
  if (!wasMainSurface) _setSidebarSearchMode('tree-filter');
  if (options.restoreFocus !== false && trigger?.isConnected && !trigger.disabled) trigger.focus();
}

function _setVaultSearchReplaceMode(enabled) {
  const replaceToggle = document.getElementById('sp-show-replace');
  const replaceRow = document.getElementById('sp-replace-row');
  if (replaceToggle) replaceToggle.checked = !!enabled;
  if (replaceRow) replaceRow.style.display = enabled ? 'flex' : 'none';
}

function openVaultSearchReplacePanel(scopePath, options = {}) {
  openSearchPanel(options);
  const panel = document.getElementById('search-panel');
  const path = String(scopePath || '').trim();
  if (path) panel.dataset.searchPath = path;
  else delete panel.dataset.searchPath;
  const folderOnly = document.getElementById('sp-folder-only');
  if (folderOnly) folderOnly.checked = !!path;
  _setVaultSearchReplaceMode(true);
  _focusVaultSearchQuery();
  if (options.surface === 'main') _positionMainVaultSearchPanel();
}

function _visibleFolderSearchToolbar() {
  const candidates = Array.from(document.querySelectorAll('#folder-toolbar, .folder-toolbar:not(.gb-subpanel-folder-toolbar)'));
  return candidates.find(toolbar => {
    const rect = toolbar.getBoundingClientRect();
    return toolbar.isConnected && rect.width > 0 && rect.height > 0 && getComputedStyle(toolbar).display !== 'none';
  }) || document.getElementById('folder-toolbar');
}

// 検索・置換を持たない画面から呼ばれた時の表示。ノートの検索欄へ黙って流さない。
function _toolbarSearchUnavailable(reason) {
  if (typeof showStatus === 'function') showStatus(reason || 'この画面では検索・置換を使えません', true);
  return false;
}

// 戻り値: false=開けなかった（理由は表示済み）、true=検索・置換を開いた。
function openCurrentToolbarSearchReplace(tool, options = {}) {
  const aliases = {
    note: 'page', entity: 'page',
    db: 'database', sheet: 'database', pivot: 'database', tree: 'database', gallery: 'database',
    kanban: 'database', timeline: 'database', gantt: 'database', chart: 'database', graph: 'database',
  };
  const raw = String(tool || '').toLowerCase();
  const normalized = aliases[raw] || raw;
  if (normalized === 'page') {
    if (typeof openFileSearch !== 'function' || !document.getElementById('file-search-bar')) {
      return _toolbarSearchUnavailable('この画面ではノートの検索・置換を使えません');
    }
    openFileSearch('replace');
    return true;
  }
  if (normalized === 'board') {
    if (typeof bdOpenFindBar !== 'function') return _toolbarSearchUnavailable('この画面ではボードの検索・置換を使えません');
    bdOpenFindBar('replace');
    return true;
  }
  if (normalized === 'database') {
    if (typeof openDbFindReplace !== 'function') return _toolbarSearchUnavailable('この画面ではシートの検索・置換を使えません');
    openDbFindReplace('replace');
    return true;
  }
  const unsupportedLabels = {
    calendar: 'カレンダー', media: 'メディア', image: 'メディア', video: 'メディア', audio: 'メディア', pdf: 'メディア',
    html: 'HTML', csv: 'CSV', 'form-app': 'フォーム', form: 'フォーム', map: 'マップ',
  };
  if (unsupportedLabels[normalized]) {
    return _toolbarSearchUnavailable(`${unsupportedLabels[normalized]}では検索・置換を使えません`);
  }
  if (normalized === 'scriptnote' || normalized === 'scenario') {
    const editor = typeof _sn2GetActiveEditor === 'function' ? _sn2GetActiveEditor() : null;
    const searchButton = editor?.host?.closest?.('.gb-se-root')?.querySelector?.('[data-sn-action="search"]') || null;
    if (typeof editor?._showSearchReplacePopup !== 'function') return _toolbarSearchUnavailable('この画面ではシナリオの検索・置換を使えません');
    editor._showSearchReplacePopup(searchButton);
    return true;
  }
  if (normalized === 'folder') {
    const folderPath = (typeof _folderPath !== 'undefined' && _folderPath) ? _folderPath : '';
    const toolbar = _visibleFolderSearchToolbar();
    const trigger = options.trigger || toolbar?.querySelector('button[aria-label="検索と置換"]') || null;
    openVaultSearchReplacePanel(folderPath, { surface: 'main', anchor: toolbar, trigger });
    return true;
  }
  // 種類の分からない画面はノートの検索欄へ流さない。種類の指定が無い時だけ従来どおりノート扱い。
  if (normalized) return _toolbarSearchUnavailable();
  if (!document.getElementById('file-search-bar')) return _toolbarSearchUnavailable();
  if (typeof openFileSearch === 'function') openFileSearch('replace');
  return true;
}

function _selectedSearchFolderPath() {
  const panel = document.getElementById('search-panel');
  const scopedPath = panel?.dataset?.searchPath || '';
  if (scopedPath) return scopedPath;
  if (!treeSelection.lastClicked || !treeSelection.lastClicked._nodeData) return '';
  const nd = treeSelection.lastClicked._nodeData;
  if (nd.type === 'folder' || nd.type === 'database') return nd.path || '';
  const path = String(nd.path || '').replace(/\\/g, '/');
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(0, slash) : '';
}

let _vaultSearchRequestSeq = 0;

function _vaultSearchConditionKey(includeReplacement = false) {
  const query = document.getElementById('sp-query');
  const caseOption = document.getElementById('sp-case');
  const regexOption = document.getElementById('sp-regex');
  const folderOption = document.getElementById('sp-folder-only');
  const replacement = document.getElementById('sp-replace');
  if (!query || !caseOption || !regexOption || !folderOption || (includeReplacement && !replacement)) return null;
  return JSON.stringify([query.value, caseOption.checked, regexOption.checked,
    folderOption.checked, folderOption.checked ? _selectedSearchFolderPath() : '',
    includeReplacement ? replacement.value : null]);
}

async function fetchVaultSearch(params, options) {
  const path = '/search?' + String(params);
  return typeof runBackgroundQuery === 'function'
    ? runBackgroundQuery(path, { label: '検索', cancellable: false, startOptions: options })
    : apiFetch(path, options);
}

async function doVaultSearch() {
  const seq = ++_vaultSearchRequestSeq;
  const q = document.getElementById('sp-query').value;
  if (!q) return;
  const caseSensitive = document.getElementById('sp-case').checked;
  const useRegex = document.getElementById('sp-regex').checked;
  const folderOnly = document.getElementById('sp-folder-only').checked;
  const searchPath = folderOnly ? _selectedSearchFolderPath() : '';
  const conditionKey = _vaultSearchConditionKey();

  document.getElementById('sp-status').textContent = '検索中...';
  document.getElementById('sp-results').innerHTML = '';

  try {
    const params = new URLSearchParams({ q, case: caseSensitive, regex: useRegex });
    if (searchPath) params.set('path', searchPath);
    const data = await fetchVaultSearch(params);
    if (seq !== _vaultSearchRequestSeq || conditionKey !== _vaultSearchConditionKey()) return;
    if (data.error) {
      const container = document.getElementById('sp-results');
      renderEmptyState(container, 'search', data.error, '検索語を確認してください');
      document.getElementById('sp-status').textContent = data.error;
      return;
    }
    renderSearchResults(data, q, caseSensitive, useRegex);
  } catch (e) {
    if (seq !== _vaultSearchRequestSeq || conditionKey !== _vaultSearchConditionKey()) return;
    document.getElementById('sp-status').textContent = '検索エラー';
  }
}

function renderSearchResults(data, query, caseSensitive, useRegex) {
  const results = data.results || [];
  const container = document.getElementById('sp-results');
  window.GBOutlinerThumbnails?.detachWithin?.(container);
  (container._visualThumbnailUrls || []).forEach(url => URL.revokeObjectURL(url)); container._visualThumbnailUrls = [];
  if (results.length === 0) {
    renderEmptyState(container, 'search', '見つかりませんでした', '別のキーワードで検索してください');
    document.getElementById('sp-status').textContent = '0件';
    return;
  }

  let html = '';
  results.forEach(file => {
    const visualLocation = file.visual_id ? ` data-search-result-location="${esc(encodeURIComponent(JSON.stringify(file)))}"` : '';
    const resultAttrs = `data-search-result-path="${esc(file.path)}" data-search-result-type="${esc(file.type)}"`;
    html += `<div class="sp-file" ${resultAttrs}${visualLocation}>${esc(file.name)}${file.visual_id ? ` · ${Number(file.page)}ページ（領域）` : ''} <span style="font-weight:normal;color:var(--fg2);font-size:11px;">(${file.matches.length}件)</span></div>`;
    file.matches.slice(0, 20).forEach(m => {
      const text = m.text || '';
      const highlighted = highlightMatch(text, query, caseSensitive, useRegex);
      const lineInfo = m.field ? `${m.field}:${m.line}` : `L${m.line}`;
      const location = encodeURIComponent(JSON.stringify(file.visual_id ? {...file, box: m.box || file.box} : { line: m.line || 0, field: m.field || '', col: m.col || 0, text }));
      html += `<button type="button" class="sp-match" ${resultAttrs} data-search-result-location="${esc(location)}"><span class="sp-line">${lineInfo}</span>${highlighted}</button>`;
    });
    if (file.matches.length > 20) {
      html += `<div class="sp-match" style="color:var(--fg2);font-style:italic;">...他 ${file.matches.length - 20}件</div>`;
    }
  });
  container.innerHTML = html;
  container.querySelectorAll('.sp-file').forEach((header, index) => {
    const file = results[index];
    const icon = document.createElement('span');
    icon.innerHTML = typeof _outlinerIconMarkup === 'function' ? _outlinerIconMarkup(file, 18) : '';
    icon.style.marginRight = '6px';
    header.prepend(icon);
    if (file.thumbnail_key && window.MeldexPdfVisual) {
      const img = document.createElement('img'); img.alt = '検索した画像領域'; img.style.cssText = 'width:64px;height:48px;object-fit:contain';
      const urls = container._visualThumbnailUrls || (container._visualThumbnailUrls = []);
      header.prepend(img); void window.MeldexPdfVisual.thumbnail(img, file, urls);
    } else window.GBOutlinerThumbnails?.attachToIcon?.(icon, file, 24);
  });
  _bindVaultSearchResultClicks(container);
  document.getElementById('sp-status').textContent = `${data.total}件（${results.length}ファイル）`;
}

function _bindVaultSearchResultClicks(container) {
  if (!container || container._vaultSearchResultClickBound) return;
  container._vaultSearchResultClickBound = true;
  container.addEventListener('click', (e) => {
    const target = e.target.closest?.('[data-search-result-path]');
    if (!target || !container.contains(target)) return;
    e.preventDefault();
    let location = null;
    try { location = JSON.parse(decodeURIComponent(target.dataset.searchResultLocation || '')); } catch {}
    openSearchResult(target.dataset.searchResultPath || '', target.dataset.searchResultType || '', location);
  });
}

function highlightMatch(text, query, caseSensitive, useRegex) {
  const source = String(text || '');
  const flags = caseSensitive ? 'g' : 'gi';
  try {
    if (useRegex) {
      const re = new RegExp(query, flags);
      let out = '';
      let lastIndex = 0;
      let match;
      while ((match = re.exec(source)) !== null) {
        const start = match.index;
        const matched = match[0] || '';
        const end = start + matched.length;
        if (end === start) {
          re.lastIndex += 1;
          continue;
        }
        out += esc(source.slice(lastIndex, start));
        out += `<span class="sp-highlight">${esc(source.slice(start, end))}</span>`;
        lastIndex = end;
      }
      return out + esc(source.slice(lastIndex));
    }
    const escaped = esc(source);
    const qEsc = esc(query);
    return escaped.replace(new RegExp(qEsc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags),
      m => `<span class="sp-highlight">${m}</span>`);
  } catch { return esc(source); }
}

function _searchResultLabel(path) {
  return String(path || '').split('/').pop()
    .replace(/\.mel-sheet$/i, '')
    .replace(/\.mel-board$/i, '')
    .replace(/\.mel-scenario$/i, '')
    .replace(/\.mel-timer$/i, '')
    .replace(/\.scriptnote\.json$/i, '')
    .replace(/\.timer\.json$/i, '')
    .replace(/\.scenario\.json$/i, '')
    .replace(/\.board\.md$/i, '')
    .replace(/\.\w+$/, '');
}

function _searchResultKind(path, type) {
  const lower = String(path || '').toLowerCase();
  if (type === 'database' || lower.endsWith('.mel-sheet')) return 'database';
  if (type === 'scriptnote' || type === 'scenario' || globalThis.MeldexDocumentPackage?.browseTypeForPath?.(lower) === 'scriptnote' || lower.endsWith('.mel-scenario') || lower.endsWith('.scriptnote.json') || lower.endsWith('.scenario.json')) return 'scriptnote';
  if (type === 'timer' || lower.endsWith('.mel-timer') || lower.endsWith('.timer.json')) return 'unsupported';
  if (type === 'csv' || lower.endsWith('.csv')) return 'csv';
  if (type === 'board' || lower.endsWith('.mel-board') || lower.endsWith('.board.md')) return 'board';
  if (type === 'database') return 'database';
  return type || 'page';
}

function openSearchResult(path, type, location = null) {
  if (location?.visual_id && window.MeldexPdfVisual) return window.MeldexPdfVisual.openResult(location);
  const _expOpts = { fromExplorer: true };
  const kind = _searchResultKind(path, type);
  const label = _searchResultLabel(path);
  if (kind === 'folder' && typeof openFolder === 'function') openFolder(label, path, _expOpts);
  else if (kind === 'image' || kind === 'video' || kind === 'audio') {
    if (typeof openMedia === 'function') openMedia(label, path, kind, _expOpts);
  }
  else if (kind === 'document' && /\.(?:pdf|epub)$/i.test(String(path || ''))) openViewer('/viewer?pdf=' + encodeURIComponent(path));
  else if (kind === 'scriptnote') { if (typeof openScenarioInScriptNote === 'function') openScenarioInScriptNote(path, label, _expOpts); }
  else if (kind === 'board') openBoard(label, path, _expOpts);
  else if (kind === 'csv' && typeof openCsvFile === 'function') openCsvFile(label, path, _expOpts);
  else if (kind === 'database' && typeof selectDatabase === 'function') selectDatabase(path, null, _expOpts);
  else openPage(label, path, _expOpts);
  const detail = { path, type: kind, query: document.getElementById('sp-query')?.value || '', match: location };
  [0, 180, 600].forEach(delay => setTimeout(() => {
    window.dispatchEvent(new CustomEvent('meldex:search-result-open', { detail }));
  }, delay));
}

let _lastRevealedSearchResult = { signature: '', at: 0 };

function _searchResultSignature(detail) {
  const match = detail?.match || {};
  return [detail?.path || '', detail?.type || '', detail?.query || '', match.field || '', match.line || 0, match.col || 0].join('\n');
}

function _searchResultText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function _revealPageSearchResult(detail) {
  if (typeof openFileSearch !== 'function' || typeof doFileSearch !== 'function') return false;
  const query = String(detail?.query || '');
  const input = document.getElementById('fsb-query');
  if (!query || !input) return false;
  openFileSearch('find');
  input.value = query;
  doFileSearch(1);
  const editable = typeof _currentFileSearchEditable === 'function' ? _currentFileSearchEditable() : null;
  const marks = Array.from(editable?.querySelectorAll?.('mark.file-search-highlight') || []);
  if (!marks.length) return false;

  const snippet = _searchResultText(detail?.match?.text);
  let index = snippet
    ? marks.findIndex(mark => _searchResultText(mark.closest('p,li,div,h1,h2,h3,h4,h5,h6,blockquote,pre')?.textContent).includes(snippet))
    : -1;
  if (index < 0) index = 0;
  marks.forEach(mark => { mark.style.outline = ''; });
  marks[index].style.outline = '2px solid var(--accent)';
  marks[index].scrollIntoView({ block: 'center', inline: 'nearest' });
  if (typeof _fileSearchIdx !== 'undefined') _fileSearchIdx = index;
  const count = document.getElementById('fsb-count');
  if (count) count.textContent = `${index + 1}/${marks.length}`;
  return true;
}

function _revealScenarioSearchResult(detail) {
  const editor = typeof _sn2GetActiveEditor === 'function' ? _sn2GetActiveEditor() : null;
  const query = String(detail?.query || '');
  if (!editor?.doc || !query || typeof editor._refreshSearchState !== 'function') return false;
  const field = String(detail?.match?.field || '');
  const rowIndex = field.startsWith('row:') ? Number(field.slice(4)) : Math.max(0, Number(detail?.match?.line || 1) - 1);
  const start = Math.max(0, Number(detail?.match?.col || 0));
  editor._searchState = { query, replace: editor._searchState?.replace || '', matches: [], index: -1 };
  const state = editor._refreshSearchState({ rowIndex, start });
  if (!state?.matches?.length) return false;
  const exactIndex = state.matches.findIndex(match => match.rowIndex === rowIndex && match.start >= start);
  if (exactIndex >= 0) state.index = exactIndex;
  const searchButton = editor.host?.closest?.('.gb-se-root')?.querySelector?.('[data-sn-action="search"]') || null;
  editor._showSearchReplacePopup?.(searchButton);
  editor._activateSearchMatch?.(state.matches[state.index]);
  return true;
}

function _revealDatabaseSearchResult(detail) {
  if (typeof openDbFindReplace !== 'function' || typeof _dbFindRun !== 'function') return false;
  const query = String(detail?.query || '');
  if (!query || !openDbFindReplace('find')) return false;
  const input = document.querySelector('.db-find-bar [data-db-find-query]');
  if (!input) return false;
  input.value = query;
  _dbFindRun(1);
  return true;
}

function _revealBoardSearchResult(detail) {
  if (typeof bdOpenFindBar !== 'function' || typeof _bdFindUpdateMatches !== 'function') return false;
  const query = String(detail?.query || '');
  if (!query) return false;
  bdOpenFindBar('find');
  const input = document.getElementById('bd-find-q');
  if (!input) return false;
  input.value = query;
  _bdFindUpdateMatches(query);
  if (typeof _bdFindShowCurrent === 'function') _bdFindShowCurrent();
  return true;
}

function revealSearchResultLocation(detail) {
  const signature = _searchResultSignature(detail);
  if (signature && signature === _lastRevealedSearchResult.signature && Date.now() - _lastRevealedSearchResult.at < 2000) return true;
  const kind = _searchResultKind(detail?.path || '', detail?.type || '');
  let revealed = false;
  if (kind === 'scriptnote') revealed = _revealScenarioSearchResult(detail);
  else if (kind === 'database' || kind === 'csv') revealed = _revealDatabaseSearchResult(detail);
  else if (kind === 'board') revealed = _revealBoardSearchResult(detail);
  else if (kind === 'page') revealed = _revealPageSearchResult(detail);
  if (revealed) _lastRevealedSearchResult = { signature, at: Date.now() };
  return revealed;
}

if (typeof window !== 'undefined' && !window.__meldexSearchResultRevealBound) {
  window.__meldexSearchResultRevealBound = true;
  window.addEventListener('meldex:search-result-open', event => revealSearchResultLocation(event.detail || {}));
}

async function _prepareVaultReplaceScriptnotes(targets) {
  const normalize = path => String(path || '').replace(/\\/g, '/');
  const paths = new Set(targets.map(target => normalize(target.path)));
  const editors = new Set();
  if (typeof forEachComponent === 'function') forEachComponent(component => {
    const editor = component?._editor;
    if (editor?.doc && paths.has(normalize(editor._path))) editors.add(editor);
  });
  const prepared = [];
  for (const editor of editors) {
    if (await editor.flush() === false || editor._dirty) {
      throw new Error('シナリオの未保存の入力を確定できないため、全体置換を中止しました');
    }
    prepared.push({ editor, path: editor._path, before: editor._takeSnapshot() });
  }
  return prepared;
}

async function _refreshVaultReplaceScriptnotes(prepared) {
  const loaded = new Map();
  for (const { editor, path, before } of prepared) {
    // 置換中に別の文書へ移ったり追加入力した時は、その内容を読み直しで消さない。
    if (editor._path !== path || editor._dirty || editor._takeSnapshot() !== before) {
      showStatus('全体置換は保存しました。追加入力を保っているシナリオは、保存内容を確認してから開き直してください', true);
      continue;
    }
    if (!loaded.has(path)) loaded.set(path, await apiFetch('/file?path=' + encodeURIComponent(path), { skipBrowseCache: true }));
    const saved = loaded.get(path);
    const doc = JSON.parse(saved.content);
    if (editor.loadDoc(doc, path, saved.etag || '', null, saved, { preserveStoredRoleFlags: true }) === false) {
      throw new Error('置換したシナリオを画面へ反映できませんでした');
    }
    const after = editor._takeSnapshot();
    if (before !== after && typeof historyPush === 'function') {
      historyPush('シナリオ: 全体置換', () => editor._applySnapshot(before),
        () => editor._applySnapshot(after), editor._historyScope());
    }
  }
}

async function doVaultReplace(all) {
  const q = document.getElementById('sp-query').value;
  const r = document.getElementById('sp-replace').value;
  if (!q) return;

  const caseSensitive = document.getElementById('sp-case').checked;
  const useRegex = document.getElementById('sp-regex').checked;
  const folderOnly = document.getElementById('sp-folder-only').checked;
  const searchPath = folderOnly ? _selectedSearchFolderPath() : '';
  const conditionKey = _vaultSearchConditionKey(true);
  const requireCurrentConditions = () => {
    if (conditionKey === _vaultSearchConditionKey(true)) return true;
    const message = '検索条件が変わったため、置換を中止しました。もう一度検索してください';
    showStatus(message, true);
    const status = document.getElementById('sp-status');
    if (status) status.textContent = message;
    return false;
  };

  // まず検索して対象ファイルを取得
  const params = new URLSearchParams({ q, case: caseSensitive, regex: useRegex, full_scan: '1' });
  if (searchPath) params.set('path', searchPath);
  const data = await fetchVaultSearch(params);
  if (!requireCurrentConditions()) return;
  if (data.error) {
    document.getElementById('sp-status').textContent = data.error;
    showStatus(data.error, true);
    return;
  }
  const targets = (data.results || []).map(file => ({ path: file.path, etag: file.etag || '' }));
  if (!targets.length) {
    const statusText = '置換対象はありません';
    showStatus(statusText);
    document.getElementById('sp-status').textContent = statusText;
    return;
  }
  if (targets.some(target => !target.etag)) {
    const statusText = '置換対象の更新情報を確認できないため中止しました。もう一度検索してください';
    showStatus(statusText, true);
    document.getElementById('sp-status').textContent = statusText;
    return;
  }
  if (!await cfConfirm(`${targets.length}ファイルの${all ? '全一致箇所' : '各ファイルの最初の一致箇所'}を一括置換しますか？\n途中で失敗した場合は全ファイルを元に戻します。\n\n「${q}」→「${r}」`)) return;
  if (!requireCurrentConditions()) return;

  let result;
  let scriptnotes;
  // 全体の置換は取り消し・やり直しの対象（共通の履歴）。枠は保存の前に取り、置換できなかった時は取り除く。
  // 何も変わらなかった失敗では、それ以前に取り消した操作の「やり直し」を消さない。
  const replaceReservation = typeof historyReserve === 'function' ? historyReserve('全体置換: ' + q + ' → ' + r, '', null, { preserveRedoOnCancel: true }) : null;
  let replaceHistoryFilled = false;
  try {
    scriptnotes = await _prepareVaultReplaceScriptnotes(targets);
    if (!requireCurrentConditions()) { replaceReservation?.cancel(); return; }
    // flushで保存した場合は検索時の版が古くなるため、確定後の版で条件付き保存する。
    for (const { editor, path } of scriptnotes) {
      const target = targets.find(item => item.path === path);
      if (target && editor._lastSavedEtag) target.etag = editor._lastSavedEtag;
    }
    result = await apiPut('/replace-batch', {
      targets, search: q, replace: r, case: caseSensitive, regex: useRegex, all,
    });
    if (replaceReservation && result?.restore_id) {
      const restorePaths = (Array.isArray(result.files) ? result.files : []).map(file => file?.path).filter(Boolean);
      const restore = direction => async () => {
        const restoreScriptnotes = await _prepareVaultReplaceScriptnotes(restorePaths.map(path => ({ path, etag: '' })));
        const restored = await apiPut('/replace-batch/restore', { restore_id: result.restore_id, direction, paths: restorePaths });
        const text = `全体置換を${direction === 'undo' ? '取り消しました' : 'やり直しました'}（${restored?.file_count || 0}ファイル）`;
        showStatus(text, false);
        const statusEl = document.getElementById('sp-status');
        if (statusEl) statusEl.textContent = text;
        try { await _refreshVaultReplaceScriptnotes(restoreScriptnotes); } catch (_) {}
        _reloadViewAfterVaultReplace();
      };
      replaceReservation.fill(restore('undo'), restore('redo'), '全体置換: ' + q + ' → ' + r);
      replaceHistoryFilled = true;
    }
  } catch (error) {
    if (!replaceHistoryFilled) replaceReservation?.cancel();
    const statusText = error?.message || '一括置換に失敗しました';
    showStatus(statusText, true);
    document.getElementById('sp-status').textContent = statusText;
    return;
  }

  // 置換は入ったが控えを持てなかった時（大きすぎる等）は、やり直しの履歴は古くなるので戻さない。
  if (!replaceHistoryFilled) replaceReservation?.cancel({ changed: Number(result?.count || 0) > 0 });
  const statusText = `${result?.count || 0}箇所（${result?.file_count || 0}ファイル）を置換しました`;
  showStatus(statusText, false);
  document.getElementById('sp-status').textContent = statusText;
  await doVaultSearch(); // 結果を更新
  document.getElementById('sp-status').textContent = statusText;
  try { await _refreshVaultReplaceScriptnotes(scriptnotes); }
  catch (error) { showStatus('全体置換は保存しましたが、画面を更新できませんでした: ' + error.message, true); }

  // 開いているファイルを再読み込み（置換結果を反映）
  await _reloadViewAfterVaultReplace();
}

// 全体置換とその取り消し・やり直しの後、開いている画面へ保存先の内容を反映する。
async function _reloadViewAfterVaultReplace() {
  try {
    const lastView = JSON.parse(localStorage.getItem('lastView') || '{}');
    if (lastView.type === 'page' && lastView.path) openPage(lastView.label || '', lastView.path);
    else if (lastView.type === 'entity' && lastView.entityPath) selectEntity(lastView.entityPath);
    else if ((lastView.type === 'pivot' || lastView.type === 'database') && lastView.dbPath && typeof selectDatabase === 'function') {
      await selectDatabase(lastView.dbPath, null, { skipNavPush: true, skipRecent: true, skipAutoVersion: true });
    }
  } catch {}
}

// フォルダツリーへのファイルD&D
