/* ビュー管理・ギャラリー・カンバン・タイムライン — gb-database.js から分離 */

/* ==============================
   複数ビュー管理
   ============================== */
function getSavedViews(dbPath) { return getDbViewConfig(dbPath).savedViews || []; }
function setSavedViews(dbPath, views, options = {}) {
  const c = getDbViewConfig(dbPath);
  c.savedViews = views;
  const label = options.historyLabel || options.label || '';
  saveDbViewConfig(dbPath, c, {
    historyLabel: label,
    historyDetail: options.detail || '',
    skipHistory: options.skipHistory === true || !label,
  });
}
function getCurrentViewIdx(dbPath) {
  const cfg = getDbViewConfig(dbPath);
  const views = Array.isArray(cfg.savedViews) ? cfg.savedViews : [];
  const idx = Number.isInteger(cfg.currentViewIdx) ? cfg.currentViewIdx : -1;
  if (idx >= 0 && idx < views.length) return idx;
  return views.length ? 0 : -1;
}
function setCurrentViewIdx(dbPath, idx, options = {}) {
  const c = getDbViewConfig(dbPath);
  c.currentViewIdx = idx;
  const label = options.historyLabel || options.label || '';
  saveDbViewConfig(dbPath, c, {
    historyLabel: label,
    historyDetail: options.detail || '',
    skipHistory: options.skipHistory === true || !label,
    skipBackend: options.skipBackend === true,
  });
}

const VIEW_TYPES = [
  {mode:'pivot', icon:'table', label:'テーブル'},
  {mode:'tree', icon:'listTree', label:'ツリー'},
  {mode:'gallery', icon:'layoutGrid', label:'ギャラリー'},
  {mode:'blog', icon:'fileText', label:'フィード'},
  {mode:'kanban', icon:'columns', label:'カンバン'},
  {mode:'calendar', icon:'calendar', label:'カレンダー'},
  {mode:'timeline', icon:'clock', label:'タイムライン'},
  {mode:'gantt', icon:'ganttChart', label:'ガント'},
  {mode:'chart', icon:'barChart2', label:'チャート'},
  {mode:'graph', icon:'gitBranch', label:'グラフ'},
  {mode:'form', icon:'clipboardList', label:'フォーム'},
];

function startSavedViewInlineRename(tab, idx, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const views = getSavedViews(dbPath);
  const view = views[idx];
  if (!tab || !view) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = view.name;
  input.style.cssText = 'width:80px;font-size:12px;padding:1px 4px;background:var(--bg);color:var(--fg);border:1px solid var(--accent);border-radius:2px;';
  tab.innerHTML = '';
  tab.appendChild(input);
  input.focus();
  input.select();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const nv = input.value.trim() || view.name;
    const views2 = getSavedViews(dbPath);
    if (views2[idx]) {
      views2[idx].name = nv;
      setSavedViews(dbPath, views2, { label: 'シート表示: ビュー名変更', detail: nv });
    }
    renderDbViewTabs(ctx);
  };
  if (typeof attachInlineBlurCommit === 'function') attachInlineBlurCommit(input, finish);
  else input.addEventListener('blur', finish);
  input.addEventListener('keydown', (ke) => {
    if (ke.key === 'Enter' && !ke.isComposing && ke.keyCode !== 229) input.blur();
    if (ke.key === 'Escape') { input.value = view.name; input.blur(); }
  });
}

function _getViewAddMenuGroups(isCalendarCapable) {
  const groupModes = [
    ['pivot', 'tree', 'gallery', 'blog', 'kanban'],
    ['calendar', 'timeline', 'gantt'],
    ['chart', 'graph'],
    ['form'],
  ];
  return groupModes.map(group => group
    .map(mode => VIEW_TYPES.find(vt => vt.mode === mode))
    .filter(vt => vt && (isCalendarCapable || vt.mode !== 'calendar')));
}

function _appendDbViewSelectOption(select, value, label, selected) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  option.selected = !!selected;
  select.appendChild(option);
}

function _renderDbViewSelect(select, ctx, views, curIdx) {
  if (!select) return;
  select.innerHTML = '';
  const dbPath = ctx.dbPath || state.currentDbPath;
  const e2eScope = String(ctx?.paneId || ctx?.id || dbPath || 'main').replace(/[^\w-]/g, '_');
  select.dataset.e2eId = `db-view-select-${e2eScope}`;
  (views || []).forEach((v, i) => {
    const label = String(v?.name || '').trim() || 'ビュー ' + (i + 1);
    _appendDbViewSelectOption(select, 'saved:' + i, label, curIdx === i);
  });
  if (!views || views.length === 0) {
    _appendDbViewSelectOption(select, '', 'ビューなし', true);
    select.disabled = true;
  } else {
    select.disabled = false;
  }
  select.onchange = () => {
    const value = select.value || '';
    if (value.startsWith('saved:')) {
      const idx = parseInt(value.slice('saved:'.length), 10);
      if (!Number.isNaN(idx)) loadSavedView(idx, ctx);
      return;
    }
  };
}

// タブ行（#db-view-tabs）とツールバー（#tb-db / #sheet-db-toolbar）はDOM上の親子関係を持たない
// 兄弟要素のため、tabs.closest() では見つからない。メイン版・スタンドアロン版のどちらか
// 存在する方のツールバー右側コンテナを直接探す（1画面に片方しか存在しない）。
// ツールバーを持たない埋め込み表示（ctx.embedded）では null を返し、呼び出し側はタブ行への
// 代替配置をせず非表示にする。
function _dbViewToolbarActionHost(tabs, ctx) {
  if (ctx?.embedded) return null;
  return document.querySelector('#tb-db .db-toolbar-actions-right')
    || document.querySelector('#sheet-db-toolbar .db-toolbar-actions-right')
    || null;
}

// タブ行を描き直すたびに右側の操作ボタンを作り直すと、押した瞬間（別のパネルから押して操作対象が
// 切り替わる時）にボタンが差し替わり、クリックが届かなかった（サブパネルのシート、2026-12-01）。
// 同じ表示先・同じシートの同じボタンは作り直さずに使い回し、押した時の処理だけ最新にする。
function _prepareDbViewToolbarActions(tabs, ctx) {
  const host = _dbViewToolbarActionHost(tabs, ctx);
  document.querySelectorAll('.db-toolbar-actions-right [data-db-view-toolbar-action="1"]').forEach(el => {
    if (el.parentElement !== host) el.remove();
  });
  if (host) host._dbViewToolbarKeep = new Set();
  return host;
}

// 既に同じ鍵のボタンがあればそれを返す（無ければ作って末尾へ置く）。押した時の処理は onPress を差し替える。
function _dbViewToolbarActionButton(host, key, build, onPress) {
  let btn = Array.from(host.querySelectorAll(':scope > [data-db-view-toolbar-action="1"]'))
    .find(el => el.dataset.dbViewToolbarKey === key);
  if (!btn) {
    btn = build();
    _markDbViewToolbarAction(btn);
    btn.dataset.dbViewToolbarKey = key;
    btn.addEventListener('click', event => btn._dbViewToolbarPress?.(event));
    host.appendChild(btn);
  }
  btn._dbViewToolbarPress = onPress;
  host._dbViewToolbarKeep?.add(btn);
  return btn;
}

// 今回の描画で使わなかった古いボタンだけを外す。
function _finishDbViewToolbarActions(host) {
  if (!host) return;
  const keep = host._dbViewToolbarKeep || new Set();
  host.querySelectorAll(':scope > [data-db-view-toolbar-action="1"]').forEach(el => {
    if (!keep.has(el)) el.remove();
  });
  host._dbViewToolbarKeep = null;
}

function _markDbViewToolbarAction(btn) {
  btn.dataset.dbViewToolbarAction = '1';
  btn.classList.add('db-view-toolbar-action');
  return btn;
}

function _bindDbViewTabsWheelScroll(tabs) {
  if (!tabs || tabs.dataset.dbWheelScrollBound === '1') return;
  tabs.dataset.dbWheelScrollBound = '1';
  tabs.addEventListener('wheel', (e) => {
    if (tabs.scrollWidth <= tabs.clientWidth) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!delta) return;
    tabs.scrollLeft += delta;
    e.preventDefault();
  }, { passive: false });
}

// ビュー（index=fromIdx）を取り除いた後の並びで toIdx の位置へ移し、表示中のビューを追従させて保存する。
// 並べ替えのドラッグ操作とドロップ位置の表示は共通部品 MeldexViewTabs.bindReorder（UI共通ルール 4.0）。
function _moveDbSavedView(dbPath, fromIdx, toIdx, ctx) {
  const views = getSavedViews(dbPath);
  if (!Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= views.length) return false;
  const insertIdx = Math.max(0, Math.min(Number(toIdx) || 0, views.length - 1));
  if (insertIdx === fromIdx) return false;
  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  const moved = views.splice(fromIdx, 1)[0];
  if (!moved) return false;
  views.splice(insertIdx, 0, moved);
  setSavedViews(dbPath, views, { skipHistory: true });
  let ci = getCurrentViewIdx(dbPath);
  if (ci === fromIdx) ci = insertIdx;
  else if (fromIdx < ci && insertIdx >= ci) ci--;
  else if (fromIdx > ci && insertIdx <= ci) ci++;
  setCurrentViewIdx(dbPath, ci, { skipHistory: true });
  if (ctx) {
    ctx.currentViewIdx = ci;
    ctx.currentViewId = String(views[ci]?.id || '');
  }
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュー並び替え', before, captureDbViewConfigHistory(dbPath));
  }
  return true;
}

// 保存済みビューの既定アイコン（ビュー種別）。利用者が選んだアイコンは view.icon に保存する。
function _dbSavedViewDefaultIcon(view) {
  return VIEW_TYPES.find(vt => vt.mode === (view?.viewMode || 'pivot'))?.icon || 'table';
}

function _dbSavedViewIconHtml(view, size = 12) {
  if (typeof MeldexViewTabs !== 'undefined' && typeof MeldexViewTabs.renderIcon === 'function') {
    return MeldexViewTabs.renderIcon(view?.icon, _dbSavedViewDefaultIcon(view), size);
  }
  return lucide(_dbSavedViewDefaultIcon(view), size);
}

// ビューのアイコンを変える（spec='' で既定に戻す）。ビュー表示設定の保存・取り消し履歴に載せる。
function setDbSavedViewIcon(idx, spec, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  if (!dbPath) return false;
  const cfg = getDbViewConfig(dbPath);
  const view = (cfg.savedViews || [])[idx];
  if (!view) return false;
  const next = typeof MeldexViewTabs !== 'undefined' && typeof MeldexViewTabs.normalizeIconSpec === 'function'
    ? MeldexViewTabs.normalizeIconSpec(spec) : String(spec || '').trim();
  if ((view.icon || '') === next) return false;
  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  if (next) view.icon = next;
  else delete view.icon;
  saveDbViewConfig(dbPath, cfg, { skipHistory: true });
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, 'シート表示: ビューのアイコン変更', before, captureDbViewConfigHistory(dbPath));
  }
  renderDbViewTabs(ctx);
  return true;
}

function _syncDbToolbarFilterButtonIcon() {
  const btn = document.getElementById('btn-filter');
  if (!btn || btn.dataset.dbFilterLucideReady === '1' || typeof lucide !== 'function') return;
  const badge = btn.querySelector('#filter-badge');
  btn.innerHTML = lucide('filter', 16);
  if (badge) btn.appendChild(badge);
  btn.dataset.dbFilterLucideReady = '1';
}

function _defaultDbSavedViewName(viewMode, index = 0) {
  const mode = _normalizeDbViewModeValue(viewMode || 'pivot');
  const base = VIEW_TYPES.find(vt => vt.mode === mode)?.label || 'ビュー';
  return index > 0 ? base + ' ' + (index + 1) : base;
}

// ビュータブの単/ダブルクリック判定用。ビュー選択でタブが同期再描画されるため
// native dblclick が発火しない。クリック間隔を追跡して文字列部分の二度押しを判定する。
let _lastViewTabClick = null;
function renderDbViewTabs(ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  if (!dbPath) return;
  const views = getSavedViews(dbPath);
  const cfg = getDbViewConfig(dbPath);
  const curIdx = typeof _getCurrentDbViewIndexFromConfig === 'function'
    ? _getCurrentDbViewIndexFromConfig(cfg, { ctx })
    : (Number.isInteger(ctx?.currentViewIdx) ? ctx.currentViewIdx : getCurrentViewIdx(dbPath));
  const tabs = _paneEl(ctx, '.db-view-tabs') || (!ctx ? document.getElementById('db-view-tabs') : null);
  const select = _paneEl(ctx, '.db-view-select') || (!ctx ? document.getElementById('db-view-select') : null);
  _renderDbViewSelect(select, ctx, views, curIdx);
  if (!tabs) {
    console.warn('[Meldex] シートビュータブの表示先が見つからないため、タブ描画をスキップしました。', { dbPath });
    return;
  }
  tabs.innerHTML = '';
  _bindDbViewTabsWheelScroll(tabs);
  _syncDbToolbarFilterButtonIcon();
  const actionHost = _prepareDbViewToolbarActions(tabs, ctx);
  const e2eScope = String(ctx?.paneId || ctx?.id || dbPath || 'main').replace(/[^\w-]/g, '_');
  const calendarInfo = typeof _getCalendarIntegrationInfo === 'function'
    ? _getCalendarIntegrationInfo(dbPath, ctx.pivotData || state.pivotData, ctx)
    : { kind: !!(ctx.pivotData?.calendar_db || state.dbMetadata?.calendar_mapping) ? 'calendar-db' : 'none' };
  const isCalendarCapable = calendarInfo.kind !== 'none';

  // ビュー（D&D対応 + ダブルクリックでリネーム + ホバーで...ボタン）
  views.forEach((v, i) => {
    const tab = document.createElement('button');
    tab.className = 'view-tab' + (curIdx === i ? ' active' : '');
    tab.dataset.e2eId = `db-saved-view-${e2eScope}-${i}`;
    tab.style.position = 'relative';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'view-tab-label';
    labelSpan.innerHTML = _dbSavedViewIconHtml(v, 12) + ' ' + esc(v.name);
    tab.appendChild(labelSpan);
    // ホバー時の「...」ボタン
    const moreBtn = document.createElement('span');
    moreBtn.className = 'view-tab-more';
    moreBtn.dataset.e2eId = `db-saved-view-more-${e2eScope}-${i}`;
    moreBtn.innerHTML = lucide('chevronDown', 14);
    moreBtn.style.cssText = 'margin-left:4px;opacity:0;padding:0 2px;border-radius:2px;cursor:pointer;display:inline-flex;align-items:center;transition:opacity 0.1s;';
    moreBtn.title = 'ビュー操作';
    moreBtn.addEventListener('mouseenter', () => { moreBtn.style.background = 'var(--bg4)'; });
    moreBtn.addEventListener('mouseleave', () => { moreBtn.style.background = ''; });
    moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showViewTabMenu(e, i, true, ctx); });
    tab.appendChild(moreBtn);
    tab.addEventListener('mouseenter', () => { moreBtn.style.opacity = '1'; });
    tab.addEventListener('mouseleave', () => { moreBtn.style.opacity = '0'; });
    // 単クリックはビュー選択。文字列部分（.view-tab-label）のダブルクリックはビュー名の
    // インラインリネーム。ビュー選択でタブが同期再描画され native dblclick が発火しないため、
    // クリック間隔をモジュール変数で追跡して二度押しを判定する（「…」ボタンやタブ余白では発火しない）。
    tab.addEventListener('click', (e) => {
      if (e.target === moreBtn || moreBtn.contains(e.target)) return;
      const onLabel = (e.target === labelSpan || labelSpan.contains(e.target));
      if (onLabel) {
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const paneKey = String(ctx?.paneId || ctx?.id || 'main');
        const last = _lastViewTabClick;
        if (last && last.paneKey === paneKey && last.dbPath === dbPath && last.idx === i && (now - last.t) < 450) {
          _lastViewTabClick = null;
          startSavedViewInlineRename(tab, i, ctx);
          return;
        }
        _lastViewTabClick = { paneKey, dbPath, idx: i, t: now };
      }
      loadSavedView(i, ctx);
    });
    tab.oncontextmenu = (e) => { e.preventDefault(); showViewTabMenu(e, i, false, ctx); };
    if (typeof addLongPressHandler === 'function') {
      addLongPressHandler(tab, (e) => showViewTabMenu(e, i, false, ctx));
    }

    // D&D: タブ順序入れ替え（ドラッグ操作とドロップ位置の表示はタブ列全体で共通部品が受ける）
    tab.draggable = true;

    tabs.appendChild(tab);
  });

  // 並べ替えの受け手はタブ列（再描画しても同じ要素）に一度だけ付け、毎回このペインの状態へ差し替える。
  if (typeof MeldexViewTabs !== 'undefined' && typeof MeldexViewTabs.bindReorder === 'function') {
    MeldexViewTabs.bindReorder(tabs, {
      itemSelector: ':scope > .view-tab',
      dataType: 'text/x-view-idx',
      onMove: (fromIdx, toIdx) => {
        if (_moveDbSavedView(dbPath, fromIdx, toIdx, ctx)) renderDbViewTabs(ctx);
      },
    });
  }

  // + ボタン（ビュータイプ選択ドロップダウン付き）
  const addBtn = document.createElement('button');
  addBtn.className = 'view-tab-add tb-icon-btn';
  _markDbViewToolbarAction(addBtn);
  addBtn.dataset.e2eId = `db-view-add-${e2eScope}`;
  addBtn.innerHTML = lucide('plus', 16);
  addBtn.title = 'ビューを追加';
  addBtn.addEventListener('click', (e) => {
    if (typeof closeColHeaderMenu === 'function') closeColHeaderMenu();
    e.preventDefault();
    e.stopPropagation();
    const menu = document.createElement('div');
    menu.className = 'gb-context-menu';
    _getViewAddMenuGroups(isCalendarCapable).forEach((group, groupIndex, groups) => {
      group.forEach(vt => {
        const item = document.createElement('div');
        item.className = 'gb-context-menu-item';
        item.innerHTML = lucide(vt.icon, 14) + ' ' + vt.label + ' ビューを追加';
        item.addEventListener('click', (ev) => { menu.remove(); doSaveViewWithTypeDirect(vt.mode, vt.label, { ctx, event: ev }); });
        menu.appendChild(item);
      });
      if (group.length > 0 && groups.slice(groupIndex + 1).some(next => next.length > 0)) {
        const sep = document.createElement('div');
        sep.className = 'gb-context-menu-sep';
        menu.appendChild(sep);
      }
    });
    const rect = addBtn.getBoundingClientRect();
    { const z = _getZoom(); menu.style.left = (rect.left / z) + 'px'; menu.style.top = (rect.bottom / z + 2) + 'px'; }
    document.body.appendChild(menu);
    clampPopupToViewport(menu);
    setTimeout(() => {
      const closer = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('pointerdown', closer); } };
      document.addEventListener('pointerdown', closer);
    }, 0);
  });
  tabs.appendChild(addBtn);

  // 「シートテンプレート」「シート設定」はビュータブ行から外し、メイン版/スタンドアロン版
  // それぞれのシートツールバー右側（#tb-db / #sheet-db-toolbar の .db-toolbar-actions-right）へ
  // 配置する。ツールバーを持たない埋め込み表示（actionHost が null）では、タブ行への
  // 代替配置をせずどちらも表示しない。
  if (actionHost) {
    const keyBase = `${e2eScope}:${String(dbPath || '')}`;
    if (typeof _isMobileSheetViewport === 'function' && _isMobileSheetViewport()) {
      const stickyOn = typeof _getMobileSheetHeaderSticky === 'function' && _getMobileSheetHeaderSticky(dbPath);
      const stickyBtn = _dbViewToolbarActionButton(actionHost, `sticky:${keyBase}`, () => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tb-icon-btn';
        btn.dataset.e2eId = `db-mobile-header-sticky-${e2eScope}`;
        btn.dataset.mobileSheetHeaderSticky = '1';
        btn.dataset.dbPath = String(dbPath || '');
        btn.innerHTML = lucide('pin', 16);
        btn.setAttribute('aria-label', 'スマホで見出し行を固定');
        return btn;
      }, () => toggleMobileSheetHeaderSticky(dbPath, ctx));
      if (stickyBtn.getAttribute('aria-pressed') !== String(stickyOn)) stickyBtn.setAttribute('aria-pressed', String(stickyOn));
      const stickyTitle = stickyOn ? '見出し行の固定を解除（スマホ）' : '見出し行を固定（スマホ）';
      if (stickyBtn.title !== stickyTitle) stickyBtn.title = stickyTitle;
    }
    // テンプレートボタン
    if (typeof showTemplateGalleryModal === 'function') {
      _dbViewToolbarActionButton(actionHost, `template:${keyBase}`, () => {
        const tmplBtn = document.createElement('button');
        tmplBtn.className = 'tb-icon-btn';
        _markDbViewToolbarAction(tmplBtn);
        tmplBtn.dataset.e2eId = `db-template-${e2eScope}`;
        tmplBtn.innerHTML = lucide('layoutTemplate', 16);
        tmplBtn.title = 'シートテンプレート';
        tmplBtn.setAttribute('aria-label', 'シートテンプレート');
        return tmplBtn;
      }, () => showTemplateGalleryModal(dbPath));
    }

    // DB設定ボタン（ギアアイコン）
    _dbViewToolbarActionButton(actionHost, `settings:${keyBase}`, () => {
      const gearBtn = document.createElement('button');
      gearBtn.className = 'tb-icon-btn';
      _markDbViewToolbarAction(gearBtn);
      gearBtn.dataset.e2eId = `db-settings-${e2eScope}`;
      gearBtn.innerHTML = lucide('settings', 16);
      gearBtn.title = 'シート設定';
      gearBtn.setAttribute('aria-label', 'シート設定');
      return gearBtn;
    }, () => _showDbConfigModal(dbPath, ctx));
  }
  _finishDbViewToolbarActions(actionHost);
}

function renderDbNoViewsGuide(ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  ctx.viewMode = 'pivot';
  if (!ctx.embedded && dbPath === state.currentDbPath) state.view = 'pivot';
  if (typeof showView === 'function') showView('pivot', ctx);
  const container = typeof _dbViewSurfaceEl === 'function'
    ? _dbViewSurfaceEl(ctx, '.pivot-view', 'pivot-view')
    : (_paneEl(ctx, '.pivot-view') || document.getElementById('pivot-view'));
  if (!container) return;
  // 表の要素（#pivot-table 等）は消さずに隠す。消すと「ビューを追加」の後の表の描画先が無くなり、
  // 案内が残ったまま「シート表示領域を準備できませんでした」になっていた（2026-11-20 網羅テストで発見）。
  container.querySelectorAll(':scope > .db-no-views-guide').forEach(el => el.remove());
  Array.from(container.children).forEach(child => {
    if (child.dataset.dbNoViewsHidden !== '1') {
      child.dataset.dbNoViewsHidden = '1';
      child.dataset.dbNoViewsPrevDisplay = child.style.display || '';
    }
    child.style.display = 'none';
  });
  const guide = document.createElement('div');
  guide.className = 'db-no-views-guide';
  guide.style.cssText = 'min-height:260px;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;color:var(--fg2);';
  const title = document.createElement('div');
  title.style.cssText = 'font-size:18px;font-weight:600;color:var(--fg);';
  title.textContent = 'ビューがありません';
  const desc = document.createElement('div');
  desc.style.cssText = 'font-size:13px;';
  desc.textContent = '+ボタンでビューを追加してください';
  const add = document.createElement('button');
  add.className = 'gb-btn primary';
  add.dataset.e2eId = _dbE2eId(ctx, 'empty-view-add', dbPath);
  add.style.cssText = 'display:inline-flex;align-items:center;gap:6px;padding:8px 14px;';
  add.innerHTML = lucide('plus', 16) + ' ビューを追加';
  add.addEventListener('click', (ev) => doSaveViewWithTypeDirect('pivot', 'テーブル', { ctx, event: ev }));
  guide.appendChild(title);
  guide.appendChild(desc);
  guide.appendChild(add);
  container.appendChild(guide);
}

// ビューが追加された後、ビューが無い時の案内を外し、隠していた表を戻す（renderPivot の先頭で呼ぶ）。
function clearDbNoViewsGuide(ctx) {
  const container = typeof _dbViewSurfaceEl === 'function'
    ? _dbViewSurfaceEl(ctx, '.pivot-view', 'pivot-view')
    : (_paneEl(ctx, '.pivot-view') || document.getElementById('pivot-view'));
  if (!container || !container.querySelector(':scope > .db-no-views-guide')) return;
  container.querySelectorAll(':scope > .db-no-views-guide').forEach(el => el.remove());
  container.querySelectorAll(':scope > [data-db-no-views-hidden="1"]').forEach(child => {
    child.style.display = child.dataset.dbNoViewsPrevDisplay || '';
    delete child.dataset.dbNoViewsHidden;
    delete child.dataset.dbNoViewsPrevDisplay;
  });
}

/* ==============================
   DB設定モーダル
   ============================== */
function _setDbCalendarMappingFallbackOnViews(cfg, mapping) {
  const views = Array.isArray(cfg?.savedViews) ? cfg.savedViews : [];
  views.forEach(view => {
    if (!view || typeof view !== 'object') return;
    if (typeof _ensureDbViewTypeSpecific === 'function') _ensureDbViewTypeSpecific(view, cfg);
    if (!view.typeSpecific || typeof view.typeSpecific !== 'object' || Array.isArray(view.typeSpecific)) view.typeSpecific = {};
    if (!view.typeSpecific.calendar || typeof view.typeSpecific.calendar !== 'object' || Array.isArray(view.typeSpecific.calendar)) view.typeSpecific.calendar = {};
    view.typeSpecific.calendar.mapping = mapping ? _cloneDbViewObject(mapping) : {};
  });
  if (cfg && Object.prototype.hasOwnProperty.call(cfg, 'calendarMapping')) delete cfg.calendarMapping;
}

async function _showDbConfigModal(dbPath, ctx) {
  const cfg = getDbViewConfig(dbPath);
  const localCtx = ctx || _currentPaneState();
  let pivotData = localCtx?.dbPath === dbPath ? localCtx.pivotData : null;
  if (!pivotData && state.currentDbPath === dbPath) pivotData = state.pivotData;
  if (!pivotData) {
    try {
      pivotData = await apiFetch('/pivot?path=' + encodeURIComponent(dbPath));
    } catch (error) {
      pivotData = null;
      console.warn('[Meldex] シート設定の列一覧を読み込めませんでした', error);
      if (typeof showStatus === 'function') {
        showStatus('シートの列一覧を読み込めませんでした。設定画面の列の選択肢が空になります: ' + (error?.message || error), true);
      }
    }
  }
  let dbMetadata = localCtx?.dbPath === dbPath ? localCtx.dbMetadata : null;
  if (!dbMetadata && state.currentDbPath === dbPath) dbMetadata = state.dbMetadata;
  if (!dbMetadata && typeof _getDbMetadataCached === 'function') {
    dbMetadata = await _getDbMetadataCached(dbPath, true);
  }
  if (!dbMetadata) dbMetadata = { property_types: null, calendar_mapping: null };
  const props = pivotData ? pivotData.properties : [];

  const activeView = typeof getCurrentDbViewConfigEntry === 'function'
    ? getCurrentDbViewConfigEntry(dbPath, { ctx: localCtx })
    : null;
  const showFooter = activeView ? activeView.showFooter === true : false;
  const thumbnailSize = activeView?.thumbnailSize || 'small';
  const statusOn = typeof getStatusEnabled === 'function' ? getStatusEnabled(dbPath) : cfg.statusEnabled === true;
  const defaultPanel = cfg.defaultPanel === 'float' || cfg.defaultPanel === 'sidebar'
      ? 'right-sidebar'
      : (cfg.defaultPanel || 'right-sidebar');
  // リンク列のリンクを押した時の開き先。未設定のシートはトピックの開き方に従う（2026-12-02）
  // ''（トピックの開き方と同じ）は値を保存せず、後でトピックの開き方を変えてもリンクが追従する
  const linkOpenPanel = cfg.linkOpenPanel === 'main' || cfg.linkOpenPanel === 'right-sidebar' ? cfg.linkOpenPanel : '';

  if (!globalThis.GBUI?.createModal) throw new Error('シート設定を初期化できませんでした');
  const existingDialog = document.querySelector('[data-e2e-id="db-config-dialog"]');
  if (existingDialog) { existingDialog.focus(); return existingDialog.closest('.gb-modal-overlay')?._dbConfigApi || null; }
  const content = document.createElement('div');
  content.className = 'db-config-modal-body';
  content.innerHTML = `
      <div class="field">
        <div class="gb-check-help-row">
          <label class="gb-check dbcfg-check-row"><input id="dbcfg-status-enabled" type="checkbox" aria-controls="dbcfg-status-editor" aria-expanded="${statusOn}"${statusOn ? ' checked' : ''}> ステータス機能</label>
          ${fieldHelp('OFFではステータスマークを表示せず、ロールアップもステータスで絞り込みません。保存済みのステータスは保持され、ONに戻すと再び使えます', { e2eId: 'dbcfg-status-help' })}
        </div>
        <div id="dbcfg-status-editor" class="dbcfg-section-content"${statusOn ? '' : ' hidden'}>
          <label>ステータス一覧</label>
          <div id="dbcfg-status-list"></div>
          <button type="button" id="dbcfg-add-status" class="gb-btn gb-btn-sm">${lucide('plus', 14)} ステータス追加</button>
        </div>
      </div>
      <div class="field dbcfg-display-settings">
        <label>表示設定</label>
        <div class="dbcfg-section-content">
        <div class="dbcfg-display-grid">
          <label class="gb-check dbcfg-check-row"><input id="dbcfg-show-footer" type="checkbox"${showFooter ? ' checked' : ''}> 集計行を表示</label>
          <div class="dbcfg-inline-field gb-field-select-row">
            <label for="dbcfg-thumbnail-size">画像リンクのサムネイル ${fieldHelp('テキストなどのセルに画像ファイルのパスを入力した場合のプレビューサイズです。画像列の表示サイズは、その列の列設定にある「表の画像高さ」で変更します', { e2eId: 'dbcfg-thumbnail-size-help' })}</label>
            <select id="dbcfg-thumbnail-size" class="gb-select">
              <option value="small"${thumbnailSize !== 'large' ? ' selected' : ''}>小</option>
              <option value="large"${thumbnailSize === 'large' ? ' selected' : ''}>大</option>
            </select>
          </div>
          <div class="dbcfg-inline-field gb-field-select-row">
            <label for="dbcfg-default-panel">トピックの開き方 ${fieldHelp('このシートからトピック・画像・添付ファイルを開く先を指定します', { e2eId: 'db-entry-open-mode-help' })}</label>
            <select id="dbcfg-default-panel" class="gb-select">
              <option value="main"${defaultPanel === 'main' ? ' selected' : ''}>メインパネル</option>
              <option value="right-sidebar"${defaultPanel === 'right-sidebar' ? ' selected' : ''}>サブパネル</option>
            </select>
          </div>
          <div class="dbcfg-inline-field gb-field-select-row">
            <label for="dbcfg-link-open-panel">リンクの開き方 ${fieldHelp('リンク列のリンクを押した時に、Meldex内のファイル・フォルダを開く先を指定します。Webページはブラウザで開きます。右クリックで開く先を選べます', { e2eId: 'db-link-open-mode-help' })}</label>
            <select id="dbcfg-link-open-panel" class="gb-select" data-e2e-id="db-config-link-open-panel">
              <option value=""${linkOpenPanel === '' ? ' selected' : ''}>トピックの開き方と同じ</option>
              <option value="main"${linkOpenPanel === 'main' ? ' selected' : ''}>メインパネル</option>
              <option value="right-sidebar"${linkOpenPanel === 'right-sidebar' ? ' selected' : ''}>サブパネル</option>
            </select>
          </div>
        </div>
        <div class="dbcfg-display-actions">
          <button type="button" id="dbcfg-grid-border" class="gb-btn gb-btn-sm">枠線設定...</button>
          <button type="button" id="dbcfg-conditional-color" class="gb-btn gb-btn-sm">条件付きカラー...</button>
        </div>
        </div>
      </div>
      <div class="field">
        <label>依存トピック作成時のコピー対象</label>
        <div id="dbcfg-copy-props" class="dbcfg-section-content"></div>
      </div>
      <div class="field">
        <label>添付ファイル ${fieldHelp('このシートに貼った画像・動画・PDFの置き場です。セルから外したファイルも残るため、ここで使われていないものを確認して削除できます', { e2eId: 'db-attachments-help' })}</label>
        <div class="dbcfg-display-actions dbcfg-section-content">
          <button type="button" id="dbcfg-view-files" class="gb-btn gb-btn-sm">シート内のファイルを表示</button>
          <button type="button" id="dbcfg-attachments" class="gb-btn gb-btn-sm">添付ファイルを整理...</button>
          <button type="button" id="dbcfg-migrate-media" class="gb-btn gb-btn-sm">古い画像参照を移行...</button>
        </div>
      </div>
      <div id="dbcfg-calendar-mapping-anchor"></div>`;
  const templateButton = document.createElement('button');
  templateButton.type = 'button'; templateButton.id = 'dbcfg-template'; templateButton.className = 'gb-btn gb-btn-sm'; templateButton.textContent = 'テンプレートを適用...';
  const footerSpacer = document.createElement('span');
  footerSpacer.style.flex = '1';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button'; cancelButton.id = 'dbcfg-cancel'; cancelButton.dataset.e2eId = 'dbcfg-cancel'; cancelButton.className = 'gb-btn gb-btn-sm gb-btn-quiet'; cancelButton.textContent = 'キャンセル';
  const saveButton = document.createElement('button');
  saveButton.type = 'button'; saveButton.className = 'gb-btn gb-btn-sm gb-btn-primary primary'; saveButton.id = 'dbcfg-save'; saveButton.textContent = '保存';
  let busy = false;
  let childOpen = false;
  const modalApi = globalThis.GBUI.createModal({
    id: 'db-config', title: 'シート設定', body: content,
    footer: [templateButton, footerSpacer, cancelButton, saveButton],
    variant: 'standard', geometryKey: 'db-config', minWidth: '0', initialFocus: '#dbcfg-status-enabled',
    returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : undefined,
    closeLabel: 'シート設定を閉じる', closeOnEsc: true, closeOnOverlay: true,
    onBeforeClose: reason => reason === 'saved' || reason === 'view-files' || (!busy && !childOpen),
  });
  const o = modalApi.overlay;
  o._dbConfigApi = modalApi;
  o.dataset.e2eId = 'db-config-overlay';
  modalApi.modal.dataset.e2eId = 'db-config-dialog';
  modalApi.header?.querySelector('.gb-modal-close')?.setAttribute('data-e2e-id', 'dbcfg-close');
  modalApi.modal.classList.add('db-config-modal');
  modalApi.modal.style.width = 'min(780px, calc(100vw - 24px))';
  modalApi.body.style.setProperty('overflow-x', 'hidden', 'important');
  const statusToggle = content.querySelector('#dbcfg-status-enabled');
  statusToggle.addEventListener('change', () => {
    content.querySelector('#dbcfg-status-editor').hidden = !statusToggle.checked;
    statusToggle.setAttribute('aria-expanded', String(statusToggle.checked));
  });
  cancelButton.addEventListener('click', () => modalApi.close('cancel'));

  function openChildDialog(trigger, launch) {
    if (busy || childOpen) return;
    childOpen = true;
    const before = new Set(document.querySelectorAll('.gb-modal-overlay, .modal-overlay'));
    // タッチ操作では click 前にボタンへ focus が移らないため、子モーダル自身の
    // returnFocus も確実に親側の起動ボタンを指すよう、起動前に明示しておく。
    trigger?.focus?.({ preventScroll: true });
    try { launch(); } catch (error) { childOpen = false; throw error; }
    queueMicrotask(() => {
      const child = Array.from(document.querySelectorAll('.gb-modal-overlay, .modal-overlay'))
        .reverse().find(node => node !== o && !before.has(node));
      if (!child) { childOpen = false; trigger?.focus?.({ preventScroll: true }); return; }
      const observer = new MutationObserver(() => {
        if (child.isConnected) return;
        observer.disconnect(); childOpen = false; trigger?.focus?.({ preventScroll: true });
      });
      observer.observe(child.parentNode, { childList: true }); // 画面全体ではなく、覆いの親の直下だけを見る
    });
  }

  // 添付ファイルの整理
  const attachBtn = o.querySelector('#dbcfg-attachments');
  if (attachBtn && typeof showSheetAttachmentCleanupModal === 'function') {
    attachBtn.addEventListener('click', () => openChildDialog(attachBtn, () => showSheetAttachmentCleanupModal(dbPath)));
  } else if (attachBtn) {
    attachBtn.style.display = 'none';
  }
  const viewFilesBtn = o.querySelector('#dbcfg-view-files');
  viewFilesBtn?.addEventListener('click', async () => {
    if (busy || childOpen) return;
    busy = true;
    try {
      modalApi.close('view-files');
      if (typeof showContainedFiles === 'function') {
        await showContainedFiles({ path: dbPath, name: dbPath.split(/[\\/]/).pop() || 'シート', type: 'database' });
      } else {
        const result = await apiFetch('/contained-files?path=' + encodeURIComponent(dbPath) + '&type=database');
        await openFolder((dbPath.split(/[\\/]/).pop() || 'シート') + ' 内のファイル', dbPath, {
          items: Array.isArray(result?.items) ? result.items : [], skipHighlight: true,
        });
      }
    } catch (error) {
      showStatus(error?.message || 'シート内のファイルを表示できませんでした', true);
    } finally {
      busy = false;
    }
  });

  const migrateMediaBtn = o.querySelector('#dbcfg-migrate-media');
  migrateMediaBtn?.addEventListener('click', async () => {
    if (busy || childOpen) return;
    const accepted = await cfConfirm('このシートの画像列にある古い外部参照を、シートの添付ファイルへ複製して置き換えます。続行しますか？');
    if (!accepted) return;
    busy = true;
    migrateMediaBtn.disabled = true;
    let migrated = 0;
    let failed = 0;
    const changes = [];
    try {
      const data = pivotData || await apiFetch('/pivot?path=' + encodeURIComponent(dbPath));
      const propertyTypes = getPropertyTypes(dbPath, localCtx) || {};
      for (const [entityName, entity] of Object.entries(data?.entities || {})) {
        const entityPath = typeof _entityPath === 'function' ? _entityPath(dbPath, entityName, data) : `${dbPath}/${entityName}`;
        for (const [propName, values] of Object.entries(entity || {})) {
          if (!Array.isArray(values) || propertyTypes[propName]?.type !== 'image') continue;
          for (const candidate of values) {
            const oldRaw = String(candidate?.value ?? '');
            const original = parseImagePropertyValue(candidate?.value);
            let changed = false;
            const next = [];
            for (const item of original) {
              const sourcePath = String(item?.path || item?.src || '').replace(/\\/g, '/');
              const sheetPrefix = String(dbPath || '').replace(/\\/g, '/').replace(/\/+$/, '') + '/';
              if (!sourcePath || sourcePath.startsWith(sheetPrefix)) { next.push(item); continue; }
              try {
                const meta = await apiPost('/media/import-path', {
                  source_path: sourcePath, sheet_path: dbPath,
                  filename: item.filename || sourcePath.split('/').pop(), thumbnail_size: 256,
                });
                next.push({ ...item, content_hash: meta.content_hash || meta.hash, filename: meta.filename,
                  path: meta.path, kind: meta.kind || item.kind, src: meta.src, thumb: meta.thumb,
                  url: meta.url, thumb_url: meta.thumb_url, width: meta.width || item.width || null,
                  height: meta.height || item.height || null, size: meta.size || item.size || null });
                migrated += 1;
                changed = true;
              } catch (error) {
                next.push(item);
                failed += 1;
              }
            }
            if (changed) {
              const newValue = stringifyImagePropertyValue(next);
              const ref = { ...candidate, entry_path: candidate?.entry_path || entityPath, property: candidate?.property || propName };
              await _apiPutValue(ref, { new_value: newValue });
              candidate.value = newValue;
              changes.push({ ref, oldValue: oldRaw, newValue });
            }
          }
        }
      }
      const browserDataMode = window.MeldexRuntimeAdapter?.isBrowserDataMode?.() === true;
      if (migrated && !browserDataMode && typeof apiPost === 'function') await apiPost('/media/rebuild-refs', {});
      if (changes.length && typeof historyPush === 'function') {
        const histScope = typeof _dbViewConfigHistoryScope === 'function'
          ? _dbViewConfigHistoryScope(dbPath)
          : (typeof _dbScope === 'function' ? _dbScope(dbPath) : '');
        const applyValues = async useNew => {
          for (const item of changes) {
            await _apiPutValue(item.ref, { new_value: useNew ? item.newValue : item.oldValue });
          }
          if (!browserDataMode && typeof apiPost === 'function') await apiPost('/media/rebuild-refs', {});
          if (typeof selectDatabase === 'function') await selectDatabase(dbPath, localCtx, { silent: true, forceReload: true });
        };
        historyPush('シート設定: 古い画像参照を移行', () => applyValues(false), () => applyValues(true), histScope);
      }
      showStatus(failed ? `${migrated}件を移行し、${failed}件は元ファイルが見つからず残しました` : `${migrated}件の画像参照を移行しました`, failed > 0);
      if (migrated) await selectDatabase(dbPath, undefined, { silent: true, forceReload: true });
    } catch (error) {
      showStatus(error?.message || '画像参照の移行に失敗しました', true);
    } finally {
      busy = false;
      migrateMediaBtn.disabled = false;
    }
  });

  // テンプレートボタン
  const tmplBtn = templateButton;
  if (tmplBtn && typeof showTemplateGalleryModal === 'function') {
    tmplBtn.addEventListener('click', () => openChildDialog(tmplBtn, () => showTemplateGalleryModal(dbPath)));
  } else if (tmplBtn) {
    tmplBtn.style.display = 'none';
  }

  // ステータス一覧エディタ
  const statusDiv = o.querySelector('#dbcfg-status-list');
  function _createStatusRow(name, color, index = 0, statusId = '') {
    const rowKey = 'dbcfg-status-' + index;
    const row = document.createElement('div');
    row.dataset.originalStatusName = name || '';
    row.dataset.statusId = statusId || globalThis.GbDbSchemaMutation?.newId?.('status') || '';
    row.className = 'dbcfg-status-row';
    row.dataset.reorderKey = row.dataset.statusId;
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'gb-btn gb-btn-sm gb-btn-icon gb-btn-quiet dbcfg-status-drag-handle';
    handle.innerHTML = lucide('gripVertical', 14);
    _dbBindReorderHandle(handle, {
      label: name || 'ステータス', key: row.dataset.statusId, root: statusDiv, selector: '.dbcfg-status-row',
      keys: () => [...statusDiv.children].map(node => node.dataset.reorderKey),
      disabled: () => busy,
      commit: next => {
        const nodes = new Map([...statusDiv.children].map(node => [node.dataset.reorderKey, node]));
        next.forEach(key => statusDiv.appendChild(nodes.get(key)));
        handle.focus({ preventScroll: true });
      },
    });
    row.appendChild(handle);
    // カラースウォッチ（共通カラーパレット）
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'dbcfg-st-color gb-color-swatch gb-color-swatch--status';
    swatch.dataset.color = color || '#888888';
    swatch.dataset.e2eId = rowKey + '-color';
    swatch.setAttribute('aria-label', 'ステータス色 ' + (name || index + 1));
    bindColorSwatch(swatch, () => getColorSwatchValue(swatch, color || '#888888'), (nextColor) => {
      setColorSwatchValue(swatch, nextColor || '#888888');
    });
    row.appendChild(swatch);
    const nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.value = name || '';
    nameInput.placeholder = 'ステータス名';
    nameInput.className = 'gb-input dbcfg-st-name';
    nameInput.setAttribute('aria-label', 'ステータス名 ' + (name || index + 1));
    nameInput.dataset.e2eId = rowKey + '-name';
    row.appendChild(nameInput);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'gb-btn gb-btn-icon gb-btn-danger';
    delBtn.innerHTML = lucide('trash-2', 14); delBtn.title = '削除';
    delBtn.dataset.e2eId = rowKey + '-delete';
    delBtn.setAttribute('aria-label', 'ステータスを削除 ' + (name || index + 1));
    delBtn.addEventListener('click', async () => {
      if (row.dataset.originalStatusName && !await cfConfirm(`ステータス「${nameInput.value || name}」を一覧から削除しますか？`)) return;
      row.remove();
    });
    row.appendChild(delBtn);
    return { row, nameInput };
  }
  function _renderStatusEditor() {
    statusDiv.innerHTML = '';
    getStatusList(dbPath).forEach((st, index) => {
      const { row } = _createStatusRow(st.name, st.color, index, st.status_id || st.id || '');
      statusDiv.appendChild(row);
    });
  }
  _renderStatusEditor();
  o.querySelector('#dbcfg-add-status')?.addEventListener('click', () => {
    const { row, nameInput } = _createStatusRow('', '#888888', statusDiv.querySelectorAll(':scope > div').length);
    statusDiv.appendChild(row);
    nameInput.focus();
  });

  // コピー対象プロパティのチェックボックスを動的生成
  const copyPropsDiv = o.querySelector('#dbcfg-copy-props');
  const pts = getPropertyTypes(dbPath, localCtx);
  const hasSavedCopyProps = Array.isArray(cfg.dependentCopyProps);
  const currentCopy = hasSavedCopyProps ? cfg.dependentCopyProps : [];
  const defaultCopy = typeof _getDependentCopyProps === 'function' ? _getDependentCopyProps(dbPath, pts) : [];
  for (const p of props) {
    const ptc = pts[p] || {};
    if (ptc.pairWith) continue; // ペアプロパティは除外
    if (!['relation', 'multi-relation', 'select', 'multi-select', 'number'].includes(ptc.type || '')) continue;
    const checked = hasSavedCopyProps ? currentCopy.includes(p) : defaultCopy.includes(p);
    const lbl = document.createElement('label');
    lbl.className = 'gb-check dbcfg-check-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = checked; cb.dataset.prop = p;
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode(p));
    copyPropsDiv.appendChild(lbl);
  }

  if (typeof _renderCalendarMappingConfigSection === 'function') {
    const currentCalendarMapping = dbMetadata?.calendar_mapping
      || (typeof getCalendarMapping === 'function' ? getCalendarMapping(dbPath, { ctx: localCtx }) : null);
    _renderCalendarMappingConfigSection(
      o.querySelector('#dbcfg-calendar-mapping-anchor'),
      dbPath,
      props,
      pts,
      currentCalendarMapping || null
    );
  }

  o.querySelector('#dbcfg-grid-border')?.addEventListener('click', event => {
    if (typeof showGridBorderModal === 'function') openChildDialog(event.currentTarget, () => showGridBorderModal(localCtx));
  });
  const conditionalColorButton = o.querySelector('#dbcfg-conditional-color');
  conditionalColorButton?.addEventListener('click', () => {
    if (typeof showConditionalColorPickerModal === 'function') openChildDialog(conditionalColorButton, () => showConditionalColorPickerModal(dbPath, localCtx, conditionalColorButton));
  });

  saveButton.addEventListener('click', async () => {
    if (busy || childOpen) return;
    const beforeViewConfig = captureDbViewConfigHistory(dbPath);
    // 保存が手元の写しを書き換える前に、今の日付の対応づけを控える（取り消しで戻す先）。
    const calendarMappingBefore = JSON.parse(JSON.stringify(dbMetadata?.calendar_mapping ?? null));
    busy = true;
    [templateButton, cancelButton, saveButton, attachBtn, viewFilesBtn, migrateMediaBtn, o.querySelector('#dbcfg-grid-border'), conditionalColorButton]
      .filter(Boolean).forEach(button => { button.disabled = true; });
    const finishRetry = () => {
      busy = false;
      [templateButton, cancelButton, saveButton, attachBtn, o.querySelector('#dbcfg-grid-border'), conditionalColorButton]
        .filter(Boolean).forEach(button => { button.disabled = false; });
      saveButton.focus({ preventScroll: true });
    };
    const c = _cloneDbViewObject(getDbViewConfig(dbPath));
    const targetView = typeof _getCurrentDbViewConfigEntryFromConfig === 'function'
      ? _getCurrentDbViewConfigEntryFromConfig(c, { ctx: localCtx })
      : null;
    const viewSettingsTarget = targetView || c;
    viewSettingsTarget.showFooter = !!o.querySelector('#dbcfg-show-footer')?.checked;
    viewSettingsTarget.thumbnailSize = o.querySelector('#dbcfg-thumbnail-size')?.value || 'small';
    c.statusEnabled = !!o.querySelector('#dbcfg-status-enabled')?.checked;
    c.defaultPanel = o.querySelector('#dbcfg-default-panel')?.value || 'right-sidebar';
    const linkOpenValue = o.querySelector('#dbcfg-link-open-panel')?.value || '';
    if (linkOpenValue === 'main' || linkOpenValue === 'right-sidebar') c.linkOpenPanel = linkOpenValue;
    else delete c.linkOpenPanel;
    // ステータス一覧の保存
    const statusList = [];
    const statusRenameMap = new Map();
    const originalStatuses = getStatusList(dbPath);
    let statusMigration = null;
    statusDiv.querySelectorAll('div').forEach(row => {
      const name = row.querySelector('.dbcfg-st-name')?.value?.trim();
      const colorEl = row.querySelector('.dbcfg-st-color');
      const color = colorEl?.dataset?.color || '#888888';
      if (name) {
        const originalName = String(row.dataset.originalStatusName || '').trim();
        if (originalName && originalName !== name) statusRenameMap.set(originalName, name);
        statusList.push({ name, color, status_id: row.dataset.statusId || undefined });
      }
    });
    if (new Set(statusList.map(status => status.name)).size !== statusList.length) {
      showStatus('同じ名前のステータスは複数登録できません', true);
      finishRetry();
      return;
    }
    const presentOriginalNames = new Set(
      Array.from(statusDiv.querySelectorAll(':scope > div'))
        .map(row => String(row.dataset.originalStatusName || '').trim())
        .filter(Boolean)
    );
    const removedStatuses = originalStatuses
      .map(status => status.name)
      .filter(name => !presentOriginalNames.has(name) && !statusRenameMap.has(name));
    if (globalThis.GbDbSchemaMutation) {
      try {
        const migration = await globalThis.GbDbSchemaMutation.migrateStatuses({
          dbPath,
          pivotData: localCtx?.pivotData || state.pivotData,
          mapping: statusRenameMap,
          removed: removedStatuses,
        });
        statusMigration = migration;
        migration.preserved.forEach(name => {
          if (!statusList.some(status => status.name === name)) {
            const oldStatus = originalStatuses.find(status => status.name === name) || {};
            statusList.push({
              name,
              color: oldStatus.color || '#888888',
              status_id: oldStatus.status_id || oldStatus.id || globalThis.GbDbSchemaMutation.newId('status'),
            });
          }
        });
        if (migration.preserved.length) {
          showStatus('使用中のステータスは削除せず維持しました: ' + migration.preserved.join('、'));
        }
      } catch (e) {
        showStatus('ステータス値の移行に失敗: ' + (e?.message || e), true);
        finishRetry();
        return;
      }
    }
    c.statusList = statusList;
    // コピー対象プロパティの保存
    const checkedProps = [];
    copyPropsDiv.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      if (cb.checked) checkedProps.push(cb.dataset.prop);
    });
    c.dependentCopyProps = checkedProps;
    let calendarMapping = null;
    if (typeof _collectCalendarMappingConfig === 'function') {
      try {
        calendarMapping = _collectCalendarMappingConfig(o);
      } catch (e) {
        try { await statusMigration?.rollback?.(); } catch (rollbackError) {
          console.error('カレンダー連携検証失敗後のステータス値復旧に失敗:', rollbackError);
        }
        showStatus(e?.message || 'カレンダー連携設定の保存に失敗しました', true);
        finishRetry();
        return;
      }
    }
    _setDbCalendarMappingFallbackOnViews(c, calendarMapping);
    try {
      // Older debounced writes must finish before this dialog's complete settings commit.
      if (typeof flushPendingDbViewConfigBackendSave === 'function') {
        await flushPendingDbViewConfigBackendSave(dbPath);
      }
      if (globalThis.GbDbSchemaMutation) {
        await globalThis.GbDbSchemaMutation.saveMetadata(dbPath, {
          calendar_mapping: calendarMapping,
          view_config: c,
        }, localCtx);
      } else {
        await apiPut('/db-metadata?path=' + encodeURIComponent(dbPath), {
          calendar_mapping: calendarMapping,
          view_config: c,
        });
      }
      saveDbViewConfig(dbPath, c, { skipBackend: true, ctx: localCtx });
      // 日付の対応づけはシートの保存データ側にあるので、取り消し・やり直しで表示設定と一緒に戻す。
      const calendarMappingChanged = JSON.stringify(calendarMappingBefore) !== JSON.stringify(calendarMapping ?? null);
      let calendarMappingUndone = false;
      pushDbViewConfigHistory(dbPath, 'シート設定', beforeViewConfig, captureDbViewConfigHistory(dbPath), '',
        async () => {
          if (calendarMappingChanged) {
            const target = calendarMappingUndone ? (calendarMapping ?? null) : calendarMappingBefore;
            if (globalThis.GbDbSchemaMutation) await globalThis.GbDbSchemaMutation.saveMetadata(dbPath, { calendar_mapping: target }, localCtx);
            else await apiPut('/db-metadata?path=' + encodeURIComponent(dbPath), { calendar_mapping: target });
            calendarMappingUndone = !calendarMappingUndone;
            if (state.currentDbPath === dbPath && state.dbMetadata) state.dbMetadata.calendar_mapping = target;
            if (typeof _invalidateDbMetadataCache === 'function') _invalidateDbMetadataCache(dbPath);
          }
          return _renderCurrentDbView(localCtx, dbPath);
        });
      if (state.currentDbPath === dbPath && state.dbMetadata) state.dbMetadata.calendar_mapping = calendarMapping;
      if (typeof _invalidateDbMetadataCache === 'function') _invalidateDbMetadataCache(dbPath);
    } catch (e) {
      try { await statusMigration?.rollback?.(); } catch (rollbackError) {
        console.error('ステータス値のロールバックに失敗:', rollbackError);
      }
      c.statusList = originalStatuses;
      showStatus('シート設定の保存に失敗したため、ステータス変更を元に戻しました', true);
      finishRetry();
      return;
    }
    try {
      await selectDatabase(dbPath, localCtx, {
        silent: true,
        skipRecent: true,
        skipNavPush: true,
        skipSaveLastView: true,
      });
      if (typeof _ptReloadOtherDbContexts === 'function') {
        await _ptReloadOtherDbContexts(dbPath, localCtx);
      }
    } catch (error) {
      console.warn('シート設定保存後の表示更新に失敗:', error);
      modalApi.close('saved');
      showStatus('シート設定は保存しましたが、表示を更新できませんでした', true);
      return;
    }
    modalApi.close('saved');
    showStatus('シート設定を保存しました');
  });
  modalApi.open();
  return modalApi;
}

/* ==============================
   エントリ名自動生成（テンプレートから）
   ============================== */
function _generateEntryName(dbPath, entityName, ctx) {
  const cfg = getDbViewConfig(dbPath);
  const template = cfg.entryNameTemplate;
  const data = (ctx && ctx.dbPath === dbPath ? ctx.pivotData : null)
    || (state.currentDbPath === dbPath ? state.pivotData : null)
    || ctx?.pivotData
    || state.pivotData;
  if (!template || !data) return null;

  const entityData = data.entities?.[entityName];
  if (!entityData) return null;

  let name = template;
  const placeholders = template.match(/\{([^}]+)\}/g) || [];
  for (const ph of placeholders) {
    const propName = ph.slice(1, -1);
    const vals = entityData[propName] || [];
    // 採用値を優先、なければ最初の値
    const adopted = vals.find(v => v.status === '採用') || vals.find(v => v.status === '掲載済み') || vals[0];
    const val = adopted ? adopted.value : '';
    name = name.split(ph).join(val);
  }
  return name.trim() || null;
}



function _makeDbViewStateFromCurrent(dbPath, viewMode, name, ctx) {
  const cfg = getDbViewConfig(dbPath);
  const activeView = typeof getCurrentDbViewConfigEntry === 'function'
    ? getCurrentDbViewConfigEntry(dbPath, { ctx })
    : null;
  const paneData = ctx?.dbPath === dbPath ? ctx.pivotData : null;
  const viewState = {
    id: typeof _newDbSavedViewId === 'function' ? _newDbSavedViewId() : ('view_' + Date.now()),
    name,
    viewMode,
    hiddenCols: _cloneDbViewArray(activeView?.hiddenCols),
    pinnedCols: _cloneDbViewArray(activeView?.pinnedCols),
    colOrder: activeView?.colOrder == null ? null : _cloneDbViewValue(activeView.colOrder, null),
    advancedFilters: _cloneDbViewArray(activeView?.advancedFilters),
    columnValueFilters: _cloneDbViewObject(activeView?.columnValueFilters),
    conditionalFormat: !!activeView?.conditionalFormat,
    conditionalColors: _cloneDbViewObject(activeView?.conditionalColors),
    filter: ctx?.filter ?? state.filter,
    sortConfig: viewMode === 'blog' ? { key: '_created', dir: 'desc' }
      : activeView?.sortConfig == null ? null : _cloneDbViewValue(activeView.sortConfig, null),
    manualOrder: activeView?.manualOrder == null ? null : _cloneDbViewValue(activeView.manualOrder, null),
    showFooter: activeView?.showFooter === true,
    entityColumnPinned: activeView?.entityColumnPinned !== false,
    countTypes: _cloneDbViewObject(activeView?.countTypes),
    colWidths: _cloneDbViewObject(activeView?.colWidths),
    thumbnailSize: activeView?.thumbnailSize || 'small',
    typeSpecific: _cloneDbViewObject(activeView?.typeSpecific),
  };
  if (typeof _ensureDbViewTypeSpecific === 'function') _ensureDbViewTypeSpecific(viewState, cfg);
  if (viewMode === 'form') {
    const rawProps = paneData?.properties || state.pivotData?.properties || [];
    const props = typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, rawProps) : rawProps;
    const propTypes = getPropertyTypes(dbPath) || {};
    const formConfig = typeof makeDefaultFormViewConfig === 'function'
      ? makeDefaultFormViewConfig(props, propTypes)
      : { fields: props, required: [], descriptions: {}, submitLabel: '送信', successMessage: '送信しました' };
    formConfig.id = 'form_' + Date.now();
    if (!viewState.typeSpecific.form) viewState.typeSpecific.form = {};
    viewState.typeSpecific.form.formConfig = formConfig;
  }
  return viewState;
}

function doSaveViewWithTypeDirect(viewMode, label, options = {}) {
  const ctx = options.ctx
    || (typeof _dbPaneContextFromEvent === 'function' ? _dbPaneContextFromEvent(options.event, { dbPath: state.currentDbPath }) : null)
    || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  const cfg = getDbViewConfig(dbPath);
  const viewState = _makeDbViewStateFromCurrent(dbPath, viewMode, label, ctx);
  const views = getSavedViews(dbPath);
  views.push(viewState);
  cfg.savedViews = views;
  saveDbViewConfig(dbPath, cfg, { skipHistory: true });
  loadSavedView(views.length - 1, ctx, { skipHistory: true });
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュー追加', before, captureDbViewConfigHistory(dbPath), label || viewMode || '');
  }
}

function _initDbViewTypeSpecific(viewMode, dbPath, pivotData) {
  const rawProps = pivotData?.properties || state.pivotData?.properties || [];
  const props = typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, rawProps) : rawProps;
  switch (viewMode) {
    case 'pivot':
      return { groupBy: null };
    case 'gallery':
    case 'blog':
      return {};
    case 'kanban':
      return { groupBy: '_status' };
    case 'calendar':
      return { mapping: {} };
    case 'timeline':
      return typeof _normalizeDbTimelineTypeSpecific === 'function'
        ? _normalizeDbTimelineTypeSpecific({})
        : { timeProp: '', endProp: '', rowProp: '_entity', scale: 'day', direction: 'horizontal', colWidths: {}, rowHeights: {}, cardProps: [] };
    case 'gantt':
      return typeof _normalizeDbTimelineTypeSpecific === 'function'
        ? _normalizeDbTimelineTypeSpecific({ rowProp: '_entity', direction: 'horizontal', progressProp: '' })
        : { timeProp: '', endProp: '', rowProp: '_entity', scale: 'day', direction: 'horizontal', colWidths: {}, rowHeights: {}, cardProps: [], progressProp: '' };
    case 'chart':
      return { chartType: 'bar', xProperty: '', yAggregation: 'count', yProperty: null, showLabels: true, showLegend: true, palette: 'single', singleColor: '' };
    case 'graph':
      return { colorProperty: '', showExternalNodes: true, layout: 'force', showLabels: true, showEdgeLabels: false };
    case 'form':
      return {
        formConfig: typeof makeDefaultFormViewConfig === 'function'
          ? makeDefaultFormViewConfig(props, getPropertyTypes(dbPath) || {})
          : { fields: props, required: [], descriptions: {}, submitLabel: '送信', successMessage: '送信しました' },
      };
    default:
      return {};
  }
}

function changeViewType(idx, newType, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const cfg = getDbViewConfig(dbPath);
  const views = Array.isArray(cfg.savedViews) ? cfg.savedViews : [];
  const view = views[idx];
  if (!view) return;
  const nextType = _normalizeDbViewModeValue(newType);
  if ((view.viewMode || 'pivot') === nextType) {
    loadSavedView(idx, ctx, { skipHistory: true });
    return;
  }
  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  if (typeof _ensureDbViewTypeSpecific === 'function') _ensureDbViewTypeSpecific(view, cfg);
  if (!view.typeSpecific || typeof view.typeSpecific !== 'object' || Array.isArray(view.typeSpecific)) view.typeSpecific = {};
  if (!view.typeSpecific[nextType]) {
    view.typeSpecific[nextType] = _initDbViewTypeSpecific(nextType, dbPath, ctx.pivotData || state.pivotData);
  }
  const prevType = view.viewMode || 'pivot';
  view.viewMode = nextType;
  if (nextType === 'blog') view.sortConfig = { key: '_created', dir: 'desc' };
  cfg.savedViews = views;
  cfg.currentViewIdx = idx;
  saveDbViewConfig(dbPath, cfg, { skipHistory: true });
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    const detail = (view.name || 'ビュー') + ': ' + prevType + ' → ' + nextType;
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュータイプ変更', before, captureDbViewConfigHistory(dbPath), detail);
  }
  loadSavedView(idx, ctx, { skipHistory: true });
}

function switchDbViewMode(mode, viewIdx, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const idx = Number.isInteger(viewIdx) && viewIdx >= 0 ? viewIdx : getCurrentViewIdx(dbPath);
  if (idx >= 0) changeViewType(idx, mode, ctx);
}

function _cloneSavedViewState(view) {
  let cloned = null;
  try {
    cloned = typeof structuredClone === 'function'
      ? structuredClone(view)
      : JSON.parse(JSON.stringify(view || {}));
  } catch {
    cloned = JSON.parse(JSON.stringify(view || {}));
  }
  if (!cloned || typeof cloned !== 'object') cloned = {};
  cloned.id = typeof _newDbSavedViewId === 'function' ? _newDbSavedViewId() : ('view_' + Date.now());
  if (cloned.formConfig) {
    cloned.formConfig.id = 'form_' + Date.now();
  }
  if (cloned.typeSpecific?.form?.formConfig) {
    cloned.typeSpecific.form.formConfig.id = 'form_' + Date.now();
  }
  return cloned;
}

function _makeDuplicateSavedViewName(sourceName, views) {
  const base = String(sourceName || 'ビュー').trim() || 'ビュー';
  const existing = new Set((views || []).map(v => String(v?.name || '').trim()).filter(Boolean));
  let candidate = base + ' コピー';
  let suffix = 2;
  while (existing.has(candidate)) {
    candidate = base + ' コピー ' + suffix;
    suffix += 1;
  }
  return candidate;
}

// ビュー複製の保存。表示設定はバックエンドへ非同期に送られるため、保存の確定を待ち、
// 失敗したら理由を表示して false を返す（表示切替・履歴・完了通知は呼び出し側が成功後に行う）。
async function _saveDuplicatedDbViews(dbPath, views, ctx) {
  let saved = false;
  let saveError = null;
  try {
    if (typeof saveDbViewConfigImmediate === 'function') {
      const cfg = getDbViewConfig(dbPath);
      cfg.savedViews = views;
      saved = await saveDbViewConfigImmediate(dbPath, cfg, { skipHistory: true, ctx });
    } else {
      setSavedViews(dbPath, views, { skipHistory: true });
      saved = true;
    }
  } catch (error) {
    saveError = error;
    saved = false;
  }
  if (saved) return true;
  console.warn('[Meldex] ビューの複製を保存できませんでした', saveError);
  const reason = saveError ? ': ' + (saveError?.message || saveError) : '。保存先の空き容量や権限を確認してください';
  showStatus('ビューを複製できませんでした' + reason, true);
  return false;
}

function _dbViewSelectionGuard(ctx) {
  const stamp = () => JSON.stringify([ctx?.dbPath || '', ctx?.currentViewId || '',
    ctx?.currentViewIdx ?? -1, ctx?._dbLoadSeq || 0, ctx?.generation || 0]);
  const initial = stamp();
  return () => !ctx?.destroyed && stamp() === initial;
}

async function duplicateSavedView(idx, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const mayActivateDuplicate = _dbViewSelectionGuard(ctx);
  const views = getSavedViews(dbPath);
  const source = views[idx];
  if (!source) return;

  const defaultName = _makeDuplicateSavedViewName(source.name, views);
  const input = typeof cfPrompt === 'function'
    ? await cfPrompt('複製後のビュー名', defaultName, { okLabel: '複製' })
    : defaultName;
  if (input == null) return;
  const name = String(input).trim();
  if (!name) {
    showStatus('名前を入力してください', true);
    return;
  }

  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  const duplicate = _cloneSavedViewState(source);
  duplicate.name = name;
  const insertIdx = idx + 1;
  views.splice(insertIdx, 0, duplicate);
  if (!await _saveDuplicatedDbViews(dbPath, views, ctx)) return false;
  if (mayActivateDuplicate()) loadSavedView(insertIdx, ctx, { skipHistory: true });
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    const detail = (source.name || 'ビュー') + ' → ' + name;
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュー複製', before, captureDbViewConfigHistory(dbPath), detail);
  }
  showStatus('ビューを複製しました: ' + name);
  return true;
}

async function duplicateCurrentDbView(viewMode, label, ctx) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const mayActivateDuplicate = _dbViewSelectionGuard(ctx);
  const mode = viewMode || getCurrentViewMode(dbPath, { ctx }) || 'pivot';
  const sourceLabel = String(label || VIEW_TYPES.find(vt => vt.mode === mode)?.label || 'ビュー').trim() || 'ビュー';
  const views = getSavedViews(dbPath);
  const defaultName = _makeDuplicateSavedViewName(sourceLabel, views);
  const input = typeof cfPrompt === 'function'
    ? await cfPrompt('複製後のビュー名', defaultName, { okLabel: '複製' })
    : defaultName;
  if (input == null) return;
  const name = String(input).trim();
  if (!name) {
    showStatus('名前を入力してください', true);
    return;
  }

  const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
  const duplicate = _makeDbViewStateFromCurrent(dbPath, mode, name, ctx);
  views.push(duplicate);
  if (!await _saveDuplicatedDbViews(dbPath, views, ctx)) return false;
  if (mayActivateDuplicate()) loadSavedView(views.length - 1, ctx, { skipHistory: true });
  if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュー複製', before, captureDbViewConfigHistory(dbPath), sourceLabel + ' → ' + name);
  }
  showStatus('ビューを複製しました: ' + name);
  return true;
}

function loadSavedView(idx, ctx, options = {}) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const views = getSavedViews(dbPath);
  const v = views[idx];
  if (!v) return;

  const before = options.skipHistory ? null : (typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null);
  setCurrentViewIdx(dbPath, idx, { skipHistory: true });
  ctx.currentViewIdx = idx;
  ctx.currentViewId = String(v.id || '');
  if (Object.prototype.hasOwnProperty.call(v, 'filter') && typeof setFilter === 'function') {
    setFilter(v.filter || 'disabled', { skipReload: true, dbPath, ctx });
  }
  if (!options.skipHistory && typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
    pushDbViewConfigHistory(dbPath, 'シート表示: ビュー適用', before, captureDbViewConfigHistory(dbPath), v.name || '');
  }

  const targetView = v.viewMode === 'calendar' ? 'timeline' : (v.viewMode || 'pivot');
  ctx.viewMode = targetView;
  const targetsCurrentDb = typeof state === 'undefined'
    || !ctx?.dbPath
    || ctx.dbPath === state.currentDbPath;
  if (!ctx?.embedded && targetsCurrentDb && typeof state !== 'undefined') state.view = targetView;
  showView(targetView, ctx);
  if (typeof _renderDbViewTabsSafely === 'function') _renderDbViewTabsSafely(ctx);
  else renderDbViewTabs(ctx);
  const renderTargetView = () => {
    if (targetView === 'gallery' || targetView === 'blog') renderGallery(ctx);
    else if (targetView === 'tree' && typeof renderDbTreeView === 'function') renderDbTreeView(ctx);
    else if (targetView === 'kanban') renderKanban(ctx);
    else if (targetView === 'timeline') renderTimeline(ctx);
    else if (targetView === 'gantt' && typeof renderGantt === 'function') renderGantt(ctx);
    else if (targetView === 'chart' && typeof renderChart === 'function') renderChart(ctx);
    else if (targetView === 'graph' && typeof renderGraph === 'function') renderGraph(ctx);
    else if (targetView === 'form' && typeof renderDbFormView === 'function') renderDbFormView(ctx);
    else renderPivot(ctx);
  };
  const requiresFullColumns = !['pivot', 'gallery', 'blog'].includes(targetView)
    || (Array.isArray(v.filters) && v.filters.length > 0)
    || !!v.groupByProp
    || (v.sortConfig?.key && !['manual', '__entity__', 'name'].includes(String(v.sortConfig.key)));
  if (requiresFullColumns && ctx?.pivotData?._unhydratedCount > 0 && typeof _dbEnsureFullPivotHydrated === 'function') {
    // 連続する切替で同じ全件読込を待っていても、最後に選んだビューだけを描き直す。
    const ticket = (ctx._savedViewRenderSeq || 0) + 1;
    ctx._savedViewRenderSeq = ticket;
    const loadSeq = ctx._dbLoadSeq;
    const pivot = ctx.pivotData;
    const viewId = ctx.currentViewId;
    _dbEnsureFullPivotHydrated(ctx, dbPath).then(ok => {
      if (!ok || ctx.destroyed || ctx.dbPath !== dbPath || ctx._dbLoadSeq !== loadSeq
          || ctx.pivotData !== pivot || ctx._savedViewRenderSeq !== ticket
          || ctx.currentViewIdx !== idx || ctx.currentViewId !== viewId || ctx.viewMode !== targetView) return;
      renderTargetView();
    });
  }
  renderTargetView();
}

// ビューごとの列の表示と並び順（2026-11-18「表示列を切替」から改名・作り直し）。
// 項目を押しても閉じず、並べ替え・複数選択・非表示の列をまとめた欄を持つ。
function openDbViewColumnManager(idx, ctx, anchorEl, options = {}) {
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const allColumns = () => {
    const data = ctx.pivotData || state.pivotData || {};
    const names = [...(data.properties || [])];
    const types = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : {};
    Object.keys(types || {}).forEach(name => { if (!names.includes(name)) names.push(name); });
    const propertyNames = typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, names) : names;
    return ['__entity__', ...propertyNames];
  };
  const columnDisplayName = name => name === '__entity__'
    ? (typeof _dbEntityColumnDisplayLabel === 'function' ? _dbEntityColumnDisplayLabel(dbPath) : 'トピック名')
    : name;
  const targetView = () => (getDbViewConfig(dbPath).savedViews || [])[idx] || null;
  const getItems = () => {
    const view = targetView();
    const columns = allColumns();
    const savedOrder = Array.isArray(view?.colOrder) ? view.colOrder.filter(name => columns.includes(name)) : [];
    const order = [...new Set([...savedOrder, ...columns])];
    if (!savedOrder.includes('__entity__')) {
      order.splice(order.indexOf('__entity__'), 1);
      order.unshift('__entity__');
    }
    const hidden = new Set(view?.hiddenCols || []);
    const types = typeof getPropertyTypes === 'function' ? (getPropertyTypes(dbPath, ctx) || {}) : {};
    // 列名の前に列見出しと同じ列タイプのアイコン（トピック名の列は見出しにアイコンが無いので空欄）。
    const iconOf = name => (name === '__entity__' || typeof _dbColumnTypeIconHtml !== 'function'
      ? '' : _dbColumnTypeIconHtml(types[name], dbPath, 14));
    return order.map(name => ({ id: name, label: columnDisplayName(name), visible: !hidden.has(name), iconHtml: iconOf(name) }));
  };
  const productionSchemaLocked = typeof isProductionManagementSheetPath === 'function' && isProductionManagementSheetPath(dbPath);
  const productionWriteBlocked = typeof isProductionManagementWriteBlocked === 'function' && isProductionManagementWriteBlocked(dbPath, ctx);
  // 複製した列を、このビューの列順でも元の列のすぐ後ろへ置く（列管理は現在のビュー以外も開ける）。
  const placeAfterInView = (fromId, newId) => {
    const cfg = getDbViewConfig(dbPath);
    const target = (cfg.savedViews || [])[idx];
    if (!target || !Array.isArray(target.colOrder)) return;
    const order = target.colOrder.filter(name => name !== newId);
    const at = order.indexOf(fromId);
    if (at < 0) return;
    order.splice(at + 1, 0, newId);
    target.colOrder = order;
    saveDbViewConfig(dbPath, cfg, { skipHistory: true });
  };
  // つまみのクリックメニュー: 列の複製・列設定・削除は列見出しの「…」メニューと同じ処理・確認・取り消し。
  // 一括（2列以上を選択中）では、まとめて行える並べ替え・表示の切り替えだけを出す（部品側）。
  const getRowMenuItems = (targets) => {
    if (targets.batch) return {};
    const id = targets.ids[0];
    const settings = [{ label: '列設定を開く', icon: 'settings', e2eId: 'column-manager-open-settings',
      action: () => showDbPropertySettingsForColumn(dbPath, id, { switchTab: true, ctx }) }];
    if (id === '__entity__') return { settings };
    return {
      duplicate: !productionSchemaLocked && !productionWriteBlocked && typeof duplicateDbColumn === 'function'
        ? [{ label: '列を複製', icon: 'copy', e2eId: 'column-manager-duplicate', action: async () => {
          const created = await duplicateDbColumn(dbPath, id, ctx);
          if (!created) return;
          placeAfterInView(id, created);
          targets.refresh();
        } }]
        : [],
      settings,
      danger: !productionSchemaLocked && typeof _deleteColumn === 'function'
        ? [{ label: '列を削除', icon: 'trash2', danger: true, e2eId: 'column-manager-delete', action: async () => {
          if (await _deleteColumn(dbPath, id, ctx)) targets.refresh();
        } }]
        : [],
    };
  };
  const anchor = anchorEl
    || _paneEl(ctx, '.db-view-tabs')?.querySelectorAll('.view-tab')[idx]
    || _paneEl(ctx, '.db-view-tabs');
  return window.MeldexColumnManager?.open({
    anchor,
    initialQuery: options.initialQuery || '',
    title: '列管理',
    icon: 'columns3Cog',
    className: 'db-view-column-manager',
    e2eId: 'db-view-column-manager',
    getItems,
    getRowMenuItems,
    onChange(items, detail) {
      const cfg = getDbViewConfig(dbPath);
      const target = (cfg.savedViews || [])[idx];
      if (!target) return;
      const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
      target.hiddenCols = items.filter(item => !item.visible).map(item => item.id);
      target.colOrder = items.map(item => item.id);
      saveDbViewConfig(dbPath, cfg, { skipHistory: true });
      if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
        pushDbViewConfigHistory(dbPath, 'シート表示: 列管理', before, captureDbViewConfigHistory(dbPath), detail || '');
      }
      const activeIdx = _getCurrentDbViewIndexFromConfig(cfg, { ctx });
      if (activeIdx === idx) {
        if (typeof _renderCurrentDbView === 'function') _renderCurrentDbView(ctx, dbPath);
        else renderPivot(ctx);
      }
    },
  });
}

function showViewTabMenu(e, idx, fromMoreBtn, ctx) {
  closeColHeaderMenu();
  const menu = document.createElement('div');
  menu.className = 'gb-context-menu';
  ctx = ctx || _currentPaneState();
  const dbPath = ctx.dbPath || state.currentDbPath;
  const viewsCount = getSavedViews(dbPath).length;
  const targetTab = e?.target?.closest?.('.view-tab');
  const calendarInfo = typeof _getCalendarIntegrationInfo === 'function'
    ? _getCalendarIntegrationInfo(dbPath, ctx.pivotData || state.pivotData, ctx)
    : { kind: !!(ctx.pivotData?.calendar_db || state.dbMetadata?.calendar_mapping) ? 'calendar-db' : 'none' };
  const isCalendarCapable = calendarInfo.kind !== 'none';
  const currentView = getSavedViews(dbPath)[idx];
  const currentType = currentView?.viewMode || 'pivot';
  const allColumns = (() => {
    const data = ctx.pivotData || state.pivotData || {};
    const names = [...(data.properties || [])];
    const types = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : {};
    Object.keys(types || {}).forEach(name => { if (!names.includes(name)) names.push(name); });
    const propertyNames = typeof filterDeletedDbProperties === 'function' ? filterDeletedDbProperties(dbPath, names) : names;
    return ['__entity__', ...propertyNames];
  })();
  const columnDisplayName = name => name === '__entity__'
    ? (typeof _dbEntityColumnDisplayLabel === 'function' ? _dbEntityColumnDisplayLabel(dbPath) : 'トピック名')
    : name;

  const swapViews = (fromIdx, toIdx) => {
    const cfg = getDbViewConfig(dbPath);
    const views = cfg.savedViews || [];
    if (toIdx < 0 || toIdx >= views.length) return;
    const ci = _getCurrentDbViewIndexFromConfig(cfg, { ctx });
    const before = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(dbPath) : null;
    [views[fromIdx], views[toIdx]] = [views[toIdx], views[fromIdx]];
    // currentViewIdxも追従
    const nextIdx = ci === fromIdx ? toIdx : ci === toIdx ? fromIdx : ci;
    cfg.currentViewIdx = nextIdx;
    ctx.currentViewIdx = nextIdx;
    ctx.currentViewId = String(views[nextIdx]?.id || '');
    saveDbViewConfig(dbPath, cfg, { skipHistory: true });
    if (typeof pushDbViewConfigHistory === 'function' && typeof captureDbViewConfigHistory === 'function') {
      pushDbViewConfigHistory(dbPath, 'シート表示: ビュー並び替え', before, captureDbViewConfigHistory(dbPath));
    }
    renderDbViewTabs(ctx);
  };

  const items = [
    { label: '名前を変更', action: () => {
      setTimeout(() => {
        const tabs = _paneEl(ctx, '.db-view-tabs');
        const tab = targetTab?.isConnected ? targetTab : tabs?.querySelectorAll('.view-tab')[idx];
        startSavedViewInlineRename(tab, idx, ctx);
      }, 0);
    }},
    { label: 'このビューを複製...', action: () => duplicateSavedView(idx, ctx) },
    { label: 'アイコンを変更', e2eId: 'db-view-change-icon', action: () => {
      if (typeof MeldexViewTabs === 'undefined' || typeof MeldexViewTabs.openIconPicker !== 'function') return;
      const tabs = _paneEl(ctx, '.db-view-tabs');
      MeldexViewTabs.openIconPicker({
        anchorEl: targetTab?.isConnected ? targetTab : (tabs?.querySelectorAll('.view-tab')[idx] || null),
        current: currentView?.icon || '',
        onChange: spec => setDbSavedViewIcon(idx, spec, ctx),
      });
    }},
    { type: 'sep' },
    // 列管理専用のアイコン（列幅自動調整の columns3 と重ねない。2026-11-21）。
    { label: lucide('columns3Cog', 14) + ' 列管理', e2eId: 'db-view-column-manager', action: () => {
      openDbViewColumnManager(idx, ctx, targetTab?.isConnected ? targetTab : null);
    }},
    {
