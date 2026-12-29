/**
 * Meldex Right Panel
 * チャット（LLM/チーム）、アノテート、付箋、ヒストリー、カレンダータブ
 */

/* ==============================
   右パネル制御（3カラム）
   ============================== */
function toggleRightPanel() {
  const panel = document.getElementById('right-panel');
  const handle = document.getElementById('right-resize-handle');
  const isOpen = panel.classList.contains('open');
  if (isOpen) {
    saveSplitContent();
    panel.classList.remove('open');
    handle.classList.remove('visible');
    _updateRabActiveState(null);
  } else {
    panel.classList.add('open');
    handle.classList.add('visible');
    const savedW = localStorage.getItem('right-panel-width');
    if (savedW) panel.style.width = savedW + 'px';
    if (_pendingRpTargetHeaderSync) {
      _pendingRpTargetHeaderSync = false;
      _syncLegacyRightPanelTargetHeaders();
    }
    window.MeldexTagManagement?.flushDeferredTargetSync?.();
    window._flushDeferredFileInfoPanel?.();
  }
}

function _normalizeRightPanelTabName(tabName) {
  return tabName === 'sticky' ? 'annotation' : tabName;
}

let _lastRpAnnotationCurrentTarget = '';
// 一覧は無制限のpayloadを一度に受け取らない。サーバーのoffsetと組み合わせて
// PDF全ページ・全状態でも段階取得する（編集APIの取得契約は変更しない）。
// API上限までのカード安全な投影は1往復にして、通常の大量一覧の待ち時間を
// 増やさない。10,000件を超える場合だけoffsetで追加取得する。
const _RP_ANNOTATION_LIST_PAGE_SIZE = 10000;
const _RP_ANNOTATION_LIST_QUERY = 'limit=' + _RP_ANNOTATION_LIST_PAGE_SIZE;

async function _fetchRpAnnotationRows(target, { pages = false, requestOptions = {} } = {}) {
  const rows = [];
  const seenIds = new Set();
  for (let offset = 0; ; offset += _RP_ANNOTATION_LIST_PAGE_SIZE) {
    const params = `${_RP_ANNOTATION_LIST_QUERY}&offset=${offset}`
      + '&summary=1'
      + (pages ? '&pages=1' : '')
      + (target ? '&target=' + encodeURIComponent(target) : '');
    const page = await apiFetch('/annotations?' + params, requestOptions) || [];
    const fresh = page.filter(row => {
      const key = row?.id ? `id:${row.id}` : `row:${JSON.stringify(row)}`;
      if (seenIds.has(key)) return false;
      seenIds.add(key); return true;
    });
    rows.push(...fresh);
    // Browser fixtures and older providers may ignore pagination and return their
    // complete result. Treat that as one complete response instead of looping.
    if (page.length < _RP_ANNOTATION_LIST_PAGE_SIZE || fresh.length === 0) break;
  }
  return rows;
}

function _isRpAnnotationConcreteTarget(value) {
  const target = String(value || '').trim();
  if (!target) return false;
  return !['unknown', 'undefined', 'null', 'viewer'].includes(target.toLowerCase());
}

function _rememberRpAnnotationCurrentTarget(target) {
  const nextTarget = String(target || '').trim();
  if (!_isRpAnnotationConcreteTarget(nextTarget)) return '';
  _lastRpAnnotationCurrentTarget = nextTarget;
  const panel = document.getElementById('rp-annotation');
  const search = document.getElementById('rp-ann-search');
  if (panel) panel.dataset.currentTarget = nextTarget;
  if (search) search.dataset.currentTarget = nextTarget;
  return nextTarget;
}

function _resolveRpAnnotationCurrentTarget() {
  const panel = document.getElementById('rp-annotation');
  const search = document.getElementById('rp-ann-search');
  const embeddedFrame = window._meldexEmbeddedViewerFrame;
  if (embeddedFrame && (!embeddedFrame.isConnected || !embeddedFrame.getClientRects?.().length)) {
    // 閉じたフォルダ埋込みPDFの前回対象を、次のフォルダ/タブ解決へ持ち越さない。
    window._meldexEmbeddedViewerFrame = null;
    window._meldexEmbeddedViewerFilePath = '';
    window._meldexEmbeddedViewerPaneId = '';
    _lastRpAnnotationCurrentTarget = '';
    if (panel) delete panel.dataset.currentTarget;
    if (search) delete search.dataset.currentTarget;
  }
  const targetFilter = _readRpAnnotationTargetFilter(search);
  const candidates = [
    (typeof GBPaneBridge !== 'undefined' && typeof GBPaneBridge.getCurrentAnnotationTarget === 'function')
      ? GBPaneBridge.getCurrentAnnotationTarget()
      : '',
    (typeof getAnnotationTarget === 'function') ? getAnnotationTarget() : '',
    targetFilter?.targetPath,
    search?.dataset?.currentTarget,
    panel?.dataset?.currentTarget,
    _lastRpAnnotationCurrentTarget,
  ];
  for (const candidate of candidates) {
    if (_isRpAnnotationConcreteTarget(candidate)) {
      if (targetFilter?.targetPath && !_rpAnnotationPathsMatch(targetFilter.targetPath, candidate) && search) delete search.dataset.targetFilter;
      return _rememberRpAnnotationCurrentTarget(candidate);
    }
  }
  return '';
}

let _pendingRpTargetHeaderSync = false;

function _isRightPanelOpenOrDetached() {
  const rightPanel = document.getElementById('right-panel');
  // 単体テスト等で #right-panel が無い環境では即時同期し、実画面で閉じている間だけ保留する。
  if (!rightPanel) return true;
  // 電話幅では一覧を電話用の右サイドバーへ移して見せる。そちらが開いていれば見えている扱いにする
  // （保留のままになり、注釈が並んでいるのに「ファイルが選択されていません」と出ていた）。
  return rightPanel.classList.contains('open') || !!document.querySelector('#mn-right-drawer.open');
}

function _syncLegacyRightPanelTargetHeaders() {
  if (!_isRightPanelOpenOrDetached()) {
    _pendingRpTargetHeaderSync = true;
    return;
  }
  _pendingRpTargetHeaderSync = false;
  const targetContext = window.GBOptionTargetContext?.get?.();
  const editor = window.GBEditorHost?.get();
  const headerCaption = window.GBEditorHost ? (editor?.surface === 'subpanel' ? '対象 サブ' : '対象 メイン') : '対象';
  const annotation = document.getElementById('rp-annotation');
  const scope = document.getElementById('rp-ann-scope')?.value || 'current';
  let annotationContext = null, annotationOptions;
  // 対象・可視性をまとめて読み終えてから、各見出しを書き換える。
  if (scope === 'all') annotationOptions = { scopeLabel: '全ファイル', caption: headerCaption };
  else {
    const path = _resolveRpAnnotationCurrentTarget();
    // 保存用のファイル名と画面のノート名は別。開いているタブの表示名で揃える。
    annotationContext = path ? { targets: [{ path, kind: 'file', label: _rpAnnotationFileLabel({ target_path: path }) }] } : targetContext;
    const surface = window.GBAnnotationSurfaces?.target();
    const surfaceCaption = surface ? (surface.id === 'gb-subpanel-inner-pane' || surface.host.closest('#gb-subpanel-content') ? '対象 サブ' : '対象 メイン') : undefined;
    // PDFは全ページを一覧にするので、見出しにはページを出さない（カードに各ページを出す）
    const pdfPage = _rpAnnotationWholePdfListing(path) ? '' : /\.pdf#page=(\d+)$/i.exec(path)?.[1];
    annotationOptions = { caption: pdfPage ? `${surfaceCaption || '対象'} ・ ${pdfPage}ページ` : (surfaceCaption || headerCaption) };
  }
  window.GBOptionTargetContext?.renderHeader?.(document.getElementById('rp-detail'), targetContext, { caption: headerCaption });
  window.GBOptionTargetContext?.renderHeader?.(document.getElementById('rp-tags'), targetContext, { caption: headerCaption });
  window.GBOptionTargetContext?.renderHeader?.(document.getElementById('rp-history'), targetContext, { caption: headerCaption });
  window.GBOptionTargetContext?.renderHeader?.(annotation, annotationContext, annotationOptions);
}

document.addEventListener('meldex:option-target-changed', _syncLegacyRightPanelTargetHeaders);
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _syncLegacyRightPanelTargetHeaders, { once: true });
} else {
  _syncLegacyRightPanelTargetHeaders();
}

// サブパネル内では、右サイドバー補助操作（オプション/ビューワー/
// バージョン管理/チャット/タイマー/ヒストリー/アノテート/タグ/サブパネル）を使用できない。
// source は明示的な呼び出し元（DOM要素／paneId）。省略時はフォーカス位置で判定する。
function _rightSidebarToolAllowed(tabName, source) {
  if (typeof GBPaneBridge === 'undefined' || typeof GBPaneBridge.guardRightSidebarTool !== 'function') return true;
  return GBPaneBridge.guardRightSidebarTool(tabName, source);
}

function openRightPanelTab(tabName, source) {
  if (tabName === 'subpanel' && window.GBIndependentSubpanel) return window.GBIndependentSubpanel.open();
  tabName = _normalizeRightPanelTabName(tabName);
  if (!_rightSidebarToolAllowed(tabName, source)) return;
  const panel = document.getElementById('right-panel');
  const handle = document.getElementById('right-resize-handle');
  // パネルを開く
  if (!panel.classList.contains('open')) {
    panel.classList.add('open');
    handle.classList.add('visible');
    const savedW = localStorage.getItem('right-panel-width');
    if (savedW) panel.style.width = savedW + 'px';
    if (_pendingRpTargetHeaderSync) {
      _pendingRpTargetHeaderSync = false;
      _syncLegacyRightPanelTargetHeaders();
    }
  }
  // source は既にこの呼び出しで判定済みなので、内部呼び出しにもそのまま引き継ぐ
  // （引き継がないと switchRightTab 側がフォーカス位置で独自に再判定してしまう）。
  switchRightTab(tabName, source);
  if (tabName === 'tags') window.MeldexTagManagement?.flushDeferredTargetSync?.();
  _updateRabActiveState(tabName);
}

// 右アクティブバーからのトグル: 同じタブなら閉じる、違うタブなら開く
function toggleRightPanelTab(tabName, source) {
  if (tabName === 'subpanel' && window.GBIndependentSubpanel) return window.GBIndependentSubpanel.toggle();
  tabName = _normalizeRightPanelTabName(tabName);
  if (!_rightSidebarToolAllowed(tabName, source)) return;
  const panel = document.getElementById('right-panel');
  const handle = document.getElementById('right-resize-handle');
  const isOpen = panel.classList.contains('open');
  // 現在アクティブなタブを取得
  const activeTab = document.querySelector('.rp-tab.active')?.dataset.rpTab;
  if (isOpen && activeTab === tabName) {
    // 同じタブが開いている → 閉じる
    panel.classList.remove('open');
    handle.classList.remove('visible');
    _updateRabActiveState(null);
  } else {
    // 開く or 別タブに切替
    if (!isOpen) {
      panel.classList.add('open');
      handle.classList.add('visible');
      const savedW = localStorage.getItem('right-panel-width');
      if (savedW) panel.style.width = savedW + 'px';
    }
    // source は既にこの呼び出しで判定済みなので、内部呼び出しにもそのまま引き継ぐ。
    switchRightTab(tabName, source);
    _updateRabActiveState(tabName);
  }
}

// 右アクティブバーのボタンのactive状態を更新
function _updateRabActiveState(activeTab) {
  document.querySelectorAll('#activity-bar-right button').forEach(btn => {
    btn.classList.remove('active');
    btn.setAttribute('aria-pressed', 'false');
  });
  const target = activeTab ? document.getElementById('rab-' + activeTab) : null;
  if (target) {
    target.classList.add('active');
    target.setAttribute('aria-pressed', 'true');
  }
}

function switchRightTab(tabName, source) {
  if (tabName === 'sticky') tabName = 'annotation';
  if (!_rightSidebarToolAllowed(tabName, source)) return;
  // タブ切り替え
  document.querySelectorAll('.rp-tab').forEach(t => {
    const active = t.dataset.rpTab === tabName;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('.rp-content').forEach(c => {
    c.classList.toggle('active', c.id === 'rp-' + tabName);
  });
  if (tabName === 'detail') window._flushDeferredFileInfoPanel?.();
  // タブ固有の初期化
  if (tabName === 'chat') {
    // チャットモジュール未ロード時は静かに離脱（ReferenceError 防止）
    if (typeof _chatState === 'undefined' || typeof updateChatModels !== 'function' || typeof switchChatMode !== 'function') {
      return;
    }
    const savedProvider = localStorage.getItem('chat-provider');
    const savedModel = localStorage.getItem('chat-model');
    if (savedProvider) { _chatState.provider = savedProvider; if (typeof _safeSetValue === 'function') _safeSetValue('chat-provider', savedProvider); }
    updateChatModels();
    if (savedModel) {
      const modelSel = document.getElementById('chat-model');
      // モデルがリストに存在する場合のみ復元
      if (modelSel && [...modelSel.options].some(o => o.value === savedModel)) {
        _chatState.model = savedModel; modelSel.value = savedModel;
      }
    }
    const restoring = typeof GBChatRestore !== 'undefined' && typeof GBChatRestore.restoreOnOpen === 'function'
      ? GBChatRestore.restoreOnOpen()
      : false;
    if (!restoring && !(typeof GBChatRestore !== 'undefined' && typeof GBChatRestore.isRestoreSuspended === 'function' && GBChatRestore.isRestoreSuspended())) {
      switchChatMode(localStorage.getItem('chat-mode') || _chatMode || 'team');
    }
    if (typeof _chatRevealLatest === 'function') _chatRevealLatest(_chatMode);
    apiFetch('/chat/config').then(async cfg => {
      const p = _chatState.provider;
      const info = cfg.providers?.[p];
      const localConfigured = await window.MeldexLlmKeys?.hasProvider?.(p).catch(() => false);
      if (info && !info.configured && !localConfigured && typeof chatAddSystem === 'function') {
        chatAddSystem('APIキーが未設定です。設定ダイアログからAPIキーを入力してください。');
      }
      if (typeof _chatRefreshApiKeyState === 'function') _chatRefreshApiKeyState().catch(() => {});
    }).catch(() => {});
  } else if (tabName === 'calendar') {
    // Phase C: CalendarComponentを直接マウント
    const rpCal = document.getElementById('rp-calendar');
    if (rpCal && !rpCal._calComponent) {
      const CalendarCtor = window.CalendarComponent || (typeof CalendarComponent !== 'undefined' ? CalendarComponent : null);
      if (!CalendarCtor) return;
      const comp = new CalendarCtor('rp-calendar', 'rp-cal-tab');
      comp.create();
      comp.mount(rpCal);
      comp.activate();
      rpCal._calComponent = comp;
    } else if (rpCal?._calComponent) {
      rpCal._calComponent.activate();
    }
  } else if (tabName === 'annotation') {
    loadRpAnnotationList();
  } else if (tabName === 'tags') {
    const tagsPanel = document.getElementById('rp-tags');
    if (tagsPanel && typeof renderTagManagementTab === 'function') renderTagManagementTab(tagsPanel);
  } else if (tabName === 'history') {
    renderHistoryList();
  } else if (tabName === 'detail') {
    const rpDetail = document.getElementById('rp-detail');
    if (rpDetail && typeof _ensureDetailTabShell === 'function') _ensureDetailTabShell(rpDetail);
  }
  _syncLegacyRightPanelTargetHeaders();
}

// 右パネル: アノテート一覧（コメントはスレッド形式、他タイプは従来の簡易リスト）
// Phase 2e-i: コメントを target_kind + target_ref でグルーピングし、解決/削除を操作可能に
let _rpAnnotationListRevision = 0;
let _rpAnnotationListController = null;
let _rpAnnotationListSnapshot = null;
async function loadRpAnnotationList(options = {}) {
  const revision = ++_rpAnnotationListRevision;
  const list = document.getElementById('rp-ann-list');
  if (!list) return;
  _rpAnnotationListController?.abort();
  const controller = new AbortController();
  _rpAnnotationListController = controller;
  const requestOptions = { foreground: list.getClientRects().length > 0, signal: controller.signal };
  list._rpAnnotationObserver?.disconnect();
  list._rpAnnotationObserver = null;
  list._rpAnnotationImageObserver?.disconnect();
  list._rpAnnotationImageObserver = null;
  list.dataset.annotationTotal = '0';
  list.innerHTML = '<div style="padding:12px;text-align:center;color:var(--fg2);font-size:12px;">読み込み中...</div>';
  const viewMode = document.getElementById('rp-ann-view')?.value || localStorage.getItem('rp-ann-view-mode') || 'preview';
  const sortMode = document.getElementById('rp-ann-sort')?.value || localStorage.getItem('rp-ann-sort-mode') || 'modified-desc';
  const typeFilter = _rpNormalizeAnnotationTypeTab(document.getElementById('rp-ann-type')?.value || '');
  _syncRpAnnotationTypeTabs(typeFilter);
  const scopeFilter = document.getElementById('rp-ann-scope')?.value || 'current';
  _syncLegacyRightPanelTargetHeaders();
  const statusFilter = document.getElementById('rp-ann-status')?.value || 'open';
  const userFilter = document.getElementById('rp-ann-user')?.value || '';
  const dateFrom = document.getElementById('rp-ann-date-from')?.value || '';
  const dateTo = document.getElementById('rp-ann-date-to')?.value || '';
  const searchEl = document.getElementById('rp-ann-search');
  const searchQuery = searchEl?.value?.toLowerCase() || '';
  for (const [label, active] of [
    ['アノテートの表示と並び順', viewMode !== 'preview' || sortMode !== 'modified-desc'],
    ['アノテートの絞り込み', !!(typeFilter || scopeFilter !== 'current' || statusFilter !== 'open' || userFilter || dateFrom || dateTo)],
  ]) {
    const button = document.querySelector(`[data-annotation-toolbar] button[aria-label="${label}"]`);
    button?.classList.toggle('active', active); button?.setAttribute('aria-pressed', String(active));
  }
  const currentTarget = scopeFilter === 'current' ? _resolveRpAnnotationCurrentTarget() : '';
  let targetFilter = _readRpAnnotationTargetFilter(searchEl);
  // PDFはページごとに保存している。本体（デスクトップ）では「現在のファイル」をPDF全体（全ページ）で一覧にする。
  const wholePdf = scopeFilter === 'current' && _rpAnnotationWholePdfListing(currentTarget);
  const listTarget = wholePdf ? _rpAnnotationPdfBase(currentTarget) : currentTarget;
  const currentTargetCandidates = scopeFilter === 'current' ? _rpAnnotationCurrentTargetCandidates(listTarget) : [];
  const snapshotKey = JSON.stringify([scopeFilter, currentTargetCandidates]);
  const generation = typeof _gbAppApiFetchCacheGeneration === 'number' ? _gbAppApiFetchCacheGeneration : -1;
  const snapshot = options.reuseItems && _rpAnnotationListSnapshot?.key === snapshotKey &&
    _rpAnnotationListSnapshot.generation === generation ? _rpAnnotationListSnapshot : null;
  if (!snapshot) _rpAnnotationListSnapshot = null;
  if (scopeFilter === 'current' && !currentTarget) {
    _renderRpAnnotationEmptyState(list, {
      unresolved: true,
      scope: scopeFilter,
      status: statusFilter,
      type: typeFilter,
    });
    return;
  }
  if (scopeFilter === 'current' && currentTarget && !targetFilter?.targetPath) {
    targetFilter = { targetPath: listTarget, targetPathCandidates: currentTargetCandidates, wholePdf };
  }
  try {
    let items = [];
    if (snapshot) {
      items = snapshot.items;
    } else if (scopeFilter === 'current' && currentTargetCandidates.length) {
      const byId = new Map();
      // Desktop resolves locator aliases in one read; browser providers retain
      // their existing per-locator fallback for older saved annotations.
      const queries = window.MeldexRuntimeAdapter?.isBrowserDataMode?.()
        ? currentTargetCandidates : currentTargetCandidates.slice(0, 1);
      const pages = await Promise.all(queries.map(candidate =>
        _fetchRpAnnotationRows(candidate, { pages: wholePdf, requestOptions })));
      for (const rows of pages) {
        (rows || []).forEach(row => {
          if (row?.id && !byId.has(row.id)) byId.set(row.id, row);
        });
      }
      items = [...byId.values()];
    } else {
      items = await _fetchRpAnnotationRows('', { requestOptions });
    }
    if (revision !== _rpAnnotationListRevision) return;
    const norm = snapshot ? items : (items || []).map(_normalizeAnnotationRow);
    _rpAnnotationListSnapshot = { key: snapshotKey, generation, items: norm };
    _populateRpAnnotationUsers(norm, userFilter);
    // 状態フィルタ
    let filtered = norm.filter(a => {
      if (statusFilter === 'open') return !a.deleted && !a.orphan && !a.resolved;
      if (statusFilter === 'resolved') return !a.deleted && !!a.resolved && !a.orphan;
      if (statusFilter === 'orphan') return !a.deleted && !!a.orphan;
      if (statusFilter === 'deleted') return !!a.deleted;
      return true;
    });
    if (typeFilter) {
      filtered = filtered.filter(a => _rpAnnotationMatchesTypeTab(a, typeFilter));
    }
    if (userFilter) {
      filtered = filtered.filter(a => String(a.user || '') === userFilter);
    }
    if (dateFrom || dateTo) {
      const fromMs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : Number.NEGATIVE_INFINITY;
      const toMs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY;
      filtered = filtered.filter(a => {
        const timestamp = new Date(a.modified_at || a.created_at || '').getTime();
        return Number.isFinite(timestamp) && timestamp >= fromMs && timestamp <= toMs;
      });
    }
    if (targetFilter) {
      filtered = filtered.filter(a => _rpAnnotationMatchesTargetFilter(a, targetFilter));
    }
    // 検索
    if (searchQuery) {
      filtered = filtered.filter(a => MeldexSearchField.matches([a.body, a.data?.text, _stripRpAnnotationHtml(a.data?.html || ''),
        a.target_path, a.target_ref?.file, _rpAnnotationFileLabel(a), a.target_snapshot, a.user].filter(Boolean).join('\n'), searchQuery));
    }
    _sortRpAnnotations(filtered, sortMode);
    if (filtered.length === 0) {
      _renderRpAnnotationEmptyState(list, {
        target: currentTarget,
        scope: scopeFilter,
        status: statusFilter,
        type: typeFilter,
        query: searchQuery,
      });
      return;
    }
    list.innerHTML = '';
    if (viewMode === 'list') _renderRpAnnotationListView(list, filtered);
    else _renderRpAnnotationPreviewView(list, filtered);
  } catch (e) {
    if (revision !== _rpAnnotationListRevision) return;
    list.innerHTML = '<div style="padding:12px;color:var(--red);font-size:12px;">読み込み失敗</div>';
  }
}

function _readRpAnnotationTargetFilter(searchEl) {
  const raw = searchEl?.dataset?.targetFilter || '';
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function _rpNormalizeAnnotationPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function _rpSameAnnotationPath(a, b) {
  const left = _rpNormalizeAnnotationPath(a);
  const right = _rpNormalizeAnnotationPath(b);
  if (!left || !right) return false;
  return left === right;
}

function _rpAnnotationPathsMatch(a, b) {
  const isAbsolute = path => /^(?:[a-z]:\/|\/)/i.test(_rpNormalizeAnnotationPath(path));
  if (isAbsolute(a) && isAbsolute(b)) return _rpSameAnnotationPath(a, b);
  const left = new Set(_rpAnnotationTargetCandidates(a).map(_rpNormalizeAnnotationPath));
  return _rpAnnotationTargetCandidates(b).some(path => left.has(_rpNormalizeAnnotationPath(path)));
}

function _rpAnnotationTargetCandidates(target) {
  const raw = _rpNormalizeAnnotationPath(target);
  if (!raw) return [];
  const candidates = [raw];
  const hasExactCandidate = (value) => {
    const normalized = _rpNormalizeAnnotationPath(value);
    return candidates.some(item => _rpNormalizeAnnotationPath(item) === normalized);
  };
  const roots = [];
  try {
    if (typeof _homeFolderPath !== 'undefined' && _homeFolderPath) roots.push(_homeFolderPath);
  } catch {}
  try {
    if (typeof state !== 'undefined' && state?.vaultPath) roots.push(state.vaultPath);
  } catch {}
  for (const rootValue of roots) {
    const root = _rpNormalizeAnnotationPath(rootValue);
    if (!root || raw === root || !raw.startsWith(root + '/')) continue;
    const relative = raw.slice(root.length + 1);
    if (relative && !hasExactCandidate(relative)) {
      candidates.push(relative);
    }
  }
  return candidates;
}

function _rpIsCalendarPanelTarget(target) {
  const value = String(target || '').trim().toLowerCase();
  return value === 'calendar:panel' || value === '_calendar';
}

function _rpCalendarTargetCandidates() {
  const candidates = new Set(['_calendar']);
  document.querySelectorAll('.gb-cal-content .gb-cal-day-event[data-event-id], .gb-cal-content .gb-cal-clock-event-slice[data-event-id]').forEach(el => {
    const cid = String(el?.dataset?.calendarId || '').trim();
    if (cid) candidates.add(cid);
  });
  return [...candidates];
}

function _rpAnnotationPdfBase(path) {
  return String(path || '').replace(/(\.pdf)#page=\d+$/i, '$1');
}

function _rpAnnotationWholePdfListing(target) {
  return /\.pdf(?:#page=\d+)?$/i.test(String(target || '')) && !window.MeldexRuntimeAdapter?.isBrowserDataMode?.();
}

function _rpAnnotationCurrentTargetCandidates(currentTarget) {
  if (_rpIsCalendarPanelTarget(currentTarget)) return _rpCalendarTargetCandidates();
  return _rpAnnotationTargetCandidates(currentTarget);
}

function _rpTargetContainerFilter(kind, ref) {
  if (kind === 'note_line' || kind === 'scriptnote_line') return { kind, id: ref?.lineId || '' };
  if (kind === 'board_card') return { kind, id: ref?.cardId || '' };
  if (kind === 'board_line') return { kind, id: ref?.lineId || '' };
  if (kind === 'sheet_cell') return { kind, entryId: ref?.entryId || '', colId: ref?.colId || '' };
  // トピック全体を対象にした時は、そのトピックのセル内の選択範囲コメントも含める
  if (kind === 'sheet_entry') return { kind: 'sheet_cell', entryId: ref?.entryId || '' };
  if (kind === 'calendar_event') return { kind, id: ref?.eventId || ref?.id || '' };
  return null;
}

function _rpRefMatches(filterRef, actualRef) {
  if (!filterRef || !actualRef) return false;
  return Object.entries(filterRef).every(([key, value]) => {
    if (key === 'file') return true;
    if (value == null || value === '') return true;
    return String(actualRef[key] || '') === String(value);
  });
}

function _rpAnnotationMatchesTargetFilter(annotation, filter) {
  if (Array.isArray(filter.annotationIds) && !filter.annotationIds.includes(annotation.id)) return false;
  const ref = annotation.target_ref || {};
  const rawTargetPath = ref.file || annotation.target_path || '';
  const targetPath = filter.wholePdf ? _rpAnnotationPdfBase(rawTargetPath) : rawTargetPath;
  const targetCandidates = Array.isArray(filter.targetPathCandidates) && filter.targetPathCandidates.length
    ? filter.targetPathCandidates
    : (filter.targetPath ? [filter.targetPath] : []);
  if (targetCandidates.length && !targetCandidates.some(candidate => _rpSameAnnotationPath(targetPath, candidate))) return false;
  if (!filter.targetKind) return true;
  if (annotation.target_kind === filter.targetKind) {
    return _rpRefMatches(filter.targetRef, ref);
  }
  if (annotation.target_kind === 'text_range' && ref.container) {
    const containerFilter = _rpTargetContainerFilter(filter.targetKind, filter.targetRef || {});
    return _rpRefMatches(containerFilter, ref.container);
  }
  return false;
}

function _renderRpAnnotationEmptyState(list, options = {}) {
  if (!list) return;
  list.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.style.cssText = 'padding:12px;color:var(--fg2);font-size:12px;display:flex;flex-direction:column;gap:8px;line-height:1.6;';
  const title = document.createElement('div');
  title.style.cssText = 'color:var(--fg);font-weight:600;';
  title.textContent = options.unresolved ? '現在の対象を特定できません' : '該当するアノテートがありません';
  wrap.appendChild(title);

  const detail = document.createElement('div');
  const targetText = options.target ? options.target : '未特定';
  const statusText = ({
    open: '未解決',
    resolved: '解決済み',
    orphan: '孤児',
    deleted: '削除済み',
    all: 'すべて',
  })[options.status || 'open'] || (options.status || '未解決');
  const typeText = options.type ? _rpAnnotationTypeTabLabel(options.type) : 'すべて';
  detail.textContent = `現在対象: ${targetText} / スコープ: ${options.scope || 'current'} / 状態: ${statusText} / 種類: ${typeText}`;
  wrap.appendChild(detail);
  if (options.query) {
    const query = document.createElement('div');
    query.textContent = `検索語: ${options.query}`;
    wrap.appendChild(query);
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rp-ann-empty-all-btn';
  btn.textContent = '全ファイル・全状態で表示';
  btn.setAttribute('aria-label', '全ファイル・全状態で表示');
  btn.dataset.e2eId = 'rp-ann-empty-all';
  btn.style.cssText = 'align-self:flex-start;padding:5px 10px;border:1px solid var(--border);border-radius:4px;background:var(--bg3);color:var(--fg);cursor:pointer;';
  btn.addEventListener('click', () => {
    const scope = document.getElementById('rp-ann-scope');
    const status = document.getElementById('rp-ann-status');
    const search = document.getElementById('rp-ann-search');
    if (scope) scope.value = 'all';
    if (status) status.value = 'all';
    if (search) {
      search.value = '';
      delete search.dataset.targetFilter;
      delete search.dataset.currentTarget;
    }
    loadRpAnnotationList();
  });
  wrap.appendChild(btn);
  list.appendChild(wrap);
}

// /annotations 行の正規化: data / target_ref を JSON.parse、フラグを bool 化
function _normalizeAnnotationRow(a) {
  const out = Object.assign({}, a);
  try { out.data = typeof a.data === 'string' ? JSON.parse(a.data) : (a.data || {}); } catch { out.data = {}; }
  try { out.target_ref = a.target_ref ? (typeof a.target_ref === 'string' ? JSON.parse(a.target_ref) : a.target_ref) : null; } catch { out.target_ref = null; }
  out.orphan = !!a.orphan;
  out.resolved = !!a.resolved;
  out.type = a.type || out.data?.type || '';
  out.shape = a.shape || out.data?.shape || '';
  out.body = (a.body != null && a.body !== '') ? a.body : (out.data?.text || '');
  out.deleted = !!out.data?.deleted;
  out.created_at = a.created_at || a.created || '';
  out.modified_at = a.modified_at || a.modified || out.created_at;
  out.uiKind = _rpAnnotationUiKind(out);
  return out;
}

function _rpAnnotationUiKind(a) {
  const type = a?.type || '';
  const data = a?.data || {};
  // ハイライトは選んだ文字に付けたもの（文字の範囲を持つ）。以前に範囲のドラッグで付けた矩形（文字なし）は
  // マーキング（矩形塗り）として表示する（表示と色の変更・削除はそのまま。2026-11-27）
  if (type === 'highlight' || (data.highlight && Array.isArray(data.boxes) && data.boxes.length)) return 'highlight';
  if (type === 'screenshot') return 'screenshot';
  if (type === 'sticky') return 'sticky';
  const isSticky = ['comment', 'note', 'sticky'].includes(type)
    && ((a.shape || '') === 'sticky' || data.noteType === 'sticky' || data.x != null || data.y != null || data.width != null || data.height != null);
  if (isSticky) return 'sticky';
  if (type === 'comment' || type === 'note') return 'comment';
  if (type === 'marker') return 'marker';
  if (type === 'lasso') return 'lasso';
  if (type === 'rect') return 'rect';
  return 'stroke';
}

function _rpAnnotationTypeLabel(kind) {
  return ({
    stroke: 'ストローク',
    marker: 'マーカー',
    highlight: 'ハイライト',
    lasso: '投げ縄',
    rect: '矩形塗り',
    comment: 'コメント',
    sticky: '付箋',
    screenshot: 'スクリーンショット',
  })[kind] || kind || 'アノテート';
}

function _rpAnnotationIcon(kind, size) {
  const icon = ({ stroke: 'pencil', marker: 'highlighter', highlight: 'highlighter', lasso: 'lasso', rect: 'square', comment: 'messageSquareText', sticky: 'stickyNote', screenshot: 'camera' })[kind] || 'messageSquare';
  return typeof lucide === 'function' ? lucide(icon, size || 14) : '';
}

// アノテート管理のタブ（2026-11-27）。マーキング＝ストローク・図形・投げ縄・矩形塗り
// （旧マーカーも含む）。値は #rp-ann-type に保持し、他の画面からの絞り込み指定と共用する。
const _RP_ANNOTATION_TYPE_TABS = [
  { value: '', label: '全タイプ', icon: 'layers' },
  { value: 'comment', label: 'コメント', icon: 'messageSquareText' },
  { value: 'marking', label: 'マーキング', icon: 'pencil' },
  { value: 'highlight', label: 'ハイライト', icon: 'highlighter' },
  { value: 'screenshot', label: 'スクリーンショット', icon: 'camera' },
  { value: 'sticky', label: '付箋', icon: 'stickyNote' },
];
const _RP_ANNOTATION_TYPE_TAB_KEY = 'rp-ann-type-tab';
const _RP_ANNOTATION_WRITING_KEY = 'rp-ann-writing-mode';

function _rpNormalizeAnnotationTypeTab(value) {
  const raw = String(value || '');
  // 以前の絞り込みの値（ストローク・マーカー・投げ縄・矩形塗り）はマーキングへ読み替える
  if (['stroke', 'marker', 'lasso', 'rect', 'marking'].includes(raw)) return 'marking';
  return _RP_ANNOTATION_TYPE_TABS.some(tab => tab.value === raw) ? raw : '';
}

function _rpAnnotationTypeTabLabel(value) {
  return _RP_ANNOTATION_TYPE_TABS.find(tab => tab.value === _rpNormalizeAnnotationTypeTab(value))?.label || 'すべて';
}

function _rpAnnotationMatchesTypeTab(a, value) {
  const tab = _rpNormalizeAnnotationTypeTab(value);
  if (!tab) return true;
  const kind = a?.uiKind || '';
  if (tab === 'marking') return !['comment', 'highlight', 'screenshot', 'sticky'].includes(kind);
  return kind === tab;
}

function _syncRpAnnotationTypeTabs(value) {
  const bar = document.getElementById('rp-ann-tabs');
  if (!bar) return;
  const tab = _rpNormalizeAnnotationTypeTab(value);
  bar.querySelectorAll('[data-rp-ann-type-tab]').forEach(button => {
    const active = button.dataset.rpAnnTypeTab === tab;
    button.classList.toggle('gb-inner-tab-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
  });
}

function _rpAnnotationWritingMode() {
  try { return localStorage.getItem(_RP_ANNOTATION_WRITING_KEY) === 'vertical' ? 'vertical' : 'horizontal'; } catch { return 'horizontal'; }
}

function _applyRpAnnotationWritingMode(mode) {
  const vertical = mode === 'vertical';
  document.getElementById('rp-ann-list')?.classList.toggle('rp-ann-vertical', vertical);
  const select = document.getElementById('rp-ann-writing');
  if (select && select.value !== (vertical ? 'vertical' : 'horizontal')) select.value = vertical ? 'vertical' : 'horizontal';
}

// タブ列。幅が足りない時は改行せず、ラベルを隠してアイコンだけにする（タブ共通の方針）。
function _installRpAnnotationTypeTabs() {
  const list = document.getElementById('rp-ann-list');
  if (!list || document.getElementById('rp-ann-tabs')) return;
  const tabs = _RP_ANNOTATION_TYPE_TABS.map(entry => {
    const iconHtml = typeof lucide === 'function' ? lucide(entry.icon, 14) : '';
    const iconNode = document.createElement('span');
    iconNode.innerHTML = iconHtml;
    const button = window.GBUI?.createTab
      ? window.GBUI.createTab({ kind: 'inner', label: entry.label, icon: iconNode.firstElementChild || iconNode })
      : Object.assign(document.createElement('button'), { type: 'button', className: 'gb-inner-tab', textContent: entry.label });
    button.dataset.rpAnnTypeTab = entry.value;
    button.dataset.e2eId = 'rp-ann-tab-' + (entry.value || 'all');
    button.title = entry.label;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-label', entry.label);
    button.addEventListener('click', () => {
      const select = document.getElementById('rp-ann-type');
      if (select) {
        if (![...select.options].some(option => option.value === entry.value)) select.add(new Option(entry.label, entry.value));
        select.value = entry.value;
      }
      try { localStorage.setItem(_RP_ANNOTATION_TYPE_TAB_KEY, entry.value); } catch {}
      const search = document.getElementById('rp-ann-search');
      if (search) delete search.dataset.targetFilter;
      loadRpAnnotationList({ reuseItems: true });
    });
    return button;
  });
  const bar = window.GBUI?.createTabBar ? window.GBUI.createTabBar(tabs) : document.createElement('div');
  if (!window.GBUI?.createTabBar) { bar.className = 'gb-tabbar'; tabs.forEach(tab => bar.appendChild(tab)); }
  bar.id = 'rp-ann-tabs';
  bar.classList.add('rp-ann-tabs');
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', 'アノテートのタイプ');
  bar.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const all = [...bar.querySelectorAll('[data-rp-ann-type-tab]')];
    const index = all.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length;
    all[next].focus();
    all[next].click();
  });
  list.before(bar);
  const fit = () => {
    bar.classList.remove('rp-ann-tabs-compact');
    // 隠れた分を scrollWidth が数えない画面があるため、タブの幅の合計で判定する
    const needed = [...bar.children].reduce((sum, tab) => sum + tab.getBoundingClientRect().width, 0);
    const available = bar.getBoundingClientRect().width - (parseFloat(getComputedStyle(bar).paddingLeft) || 0) - (parseFloat(getComputedStyle(bar).paddingRight) || 0);
    if (needed > available + 1) bar.classList.add('rp-ann-tabs-compact');
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(bar);
  requestAnimationFrame(fit);
  const select = document.getElementById('rp-ann-type');
  if (select) {
    const current = _rpNormalizeAnnotationTypeTab(select.value);
    select.replaceChildren(..._RP_ANNOTATION_TYPE_TABS.map(entry => new Option(entry.label, entry.value)));
    let saved = '';
    try { saved = _rpNormalizeAnnotationTypeTab(localStorage.getItem(_RP_ANNOTATION_TYPE_TAB_KEY) || ''); } catch {}
    select.value = current || saved;
  }
  _syncRpAnnotationTypeTabs(select?.value || '');
  _applyRpAnnotationWritingMode(_rpAnnotationWritingMode());
}

function _stripRpAnnotationHtml(html) {
  if (!html) return '';
  const el = document.createElement('div');
  el.innerHTML = html;
  return el.textContent || '';
}

function _rpAnnotationPreviewText(a) {
  if (a.uiKind === 'screenshot') {
    if (a.data?.source_file) return `${a.data.source_file} のスクリーンショット`;
    if (a.data?.path) return a.data.path.split(/[\\/]/).pop() || 'スクリーンショット';
    return 'スクリーンショット';
  }
  const text = a.body || a.data?.text || _stripRpAnnotationHtml(a.data?.html || '');
  return text || _rpAnnotationTypeLabel(a.uiKind);
}

function _rpAnnotationTime(a, key) {
  const raw = key === 'created' ? a.created_at : (a.modified_at || a.created_at);
  if (!raw) return '';
  const cache = _rpAnnotationTime._batchCache;
  if (cache?.has(raw)) return cache.get(raw);
  let value;
  try { value = new Date(raw).toLocaleString('ja'); } catch { value = String(raw).substring(0, 16).replace('T', ' '); }
  cache?.set(raw, value);
  return value;
}

function _sortRpAnnotations(items, sortMode) {
  const str = v => String(v || '').toLowerCase();
  const time = v => Date.parse(v || '') || 0;
  const comparators = {
    'modified-desc': (a, b) => time(b.modified_at || b.created_at) - time(a.modified_at || a.created_at),
    'created-desc': (a, b) => time(b.created_at) - time(a.created_at),
    'created-asc': (a, b) => time(a.created_at) - time(b.created_at),
    'path-asc': (a, b) => str(a.target_path || a.target_file_name).localeCompare(str(b.target_path || b.target_file_name), 'ja'),
    'type-asc': (a, b) => _rpAnnotationTypeLabel(a.uiKind).localeCompare(_rpAnnotationTypeLabel(b.uiKind), 'ja'),
    'user-asc': (a, b) => str(a.user).localeCompare(str(b.user), 'ja'),
  };
  items.sort(comparators[sortMode] || comparators['modified-desc']);
}

function _populateRpAnnotationUsers(items, selected) {
  const sel = document.getElementById('rp-ann-user');
  if (!sel) return;
  const users = [...new Set([...(items || []).map(a => a.user), selected].filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), 'ja'));
  sel.innerHTML = '<option value="">全ユーザー</option>';
  users.forEach(user => {
    const opt = document.createElement('option');
    opt.value = user;
    opt.textContent = user;
    sel.appendChild(opt);
  });
  if (selected && users.includes(selected)) sel.value = selected;
  _augmentRpAnnotationUsersWithRoster(selected);
}

// Phase 6: ユーザー絞り込みを「今読み込めたアノテートに登場したユーザー」だけでなく、
// ワークスペースの参加者名簿(スタッフ管理シート)からも作る。まだアノテートを
// 書いていないメンバーも選べるようにする。MeldexUserRegistry が使えない環境
// (単独ボードアプリ等)では黙って何もしない(既存のアノテート由来の一覧のまま)。
// 非同期のため、直前に呼ばれた要求だけを反映する(連続フィルタ変更での
// 古い応答による上書きを防ぐ)。
let _rpAnnotationRosterRequestSeq = 0;
async function _augmentRpAnnotationUsersWithRoster(selected) {
  if (typeof MeldexUserRegistry === 'undefined' || typeof MeldexUserRegistry.listStaff !== 'function') return;
  const requestId = ++_rpAnnotationRosterRequestSeq;
  let staff = [];
  try { staff = await MeldexUserRegistry.listStaff(); } catch { return; }
  if (requestId !== _rpAnnotationRosterRequestSeq) return;
  const sel = document.getElementById('rp-ann-user');
  if (!sel) return;
  const existing = new Set([...sel.options].map(o => o.value).filter(Boolean));
  const additions = (staff || [])
    .map(row => String(row?.user || '').trim())
    .filter(name => name && !existing.has(name));
  if (!additions.length) return;
  const currentValue = sel.value;
  const allUsers = [...existing, ...additions].sort((a, b) => String(a).localeCompare(String(b), 'ja'));
  sel.innerHTML = '<option value="">全ユーザー</option>';
  allUsers.forEach(user => {
    const opt = document.createElement('option');
    opt.value = user;
    opt.textContent = user;
    sel.appendChild(opt);
  });
  const restore = selected || currentValue;
  if (restore && allUsers.includes(restore)) sel.value = restore;
}

function _renderRpAnnotationListView(container, items) {
  _renderRpAnnotationBatches(container, items, _buildRpAnnotationListItem);
}

function _renderRpAnnotationPreviewView(container, items) {
  _renderRpAnnotationBatches(container, items, _buildRpAnnotationPreviewCard);
}

function _renderRpAnnotationBatches(container, items, build) {
  let count = 0;
  container.dataset.annotationTotal = String(items.length);
  const more = document.createElement('button'); more.type = 'button'; more.className = 'gb-btn';
  more.dataset.annotationMore = '';
  const append = () => {
    const fragment = document.createDocumentFragment(), end = Math.min(items.length, count + 80);
    // Repeated cards share dates and file labels. Reuse only during this
    // synchronous batch so a rename/time-zone change is visible next time.
    const previousTimes = _rpAnnotationTime._batchCache, previousLabels = _rpAnnotationFileLabel._batchCache;
    _rpAnnotationTime._batchCache = new Map(); _rpAnnotationFileLabel._batchCache = new Map();
    try {
      while (count < end) fragment.appendChild(build(items[count++]));
    } finally {
      _rpAnnotationTime._batchCache = previousTimes; _rpAnnotationFileLabel._batchCache = previousLabels;
    }
    more.before(fragment);
    _activateRpDeferredAnnotationImages(container);
    if (count === items.length) { more.remove(); container._rpAnnotationObserver?.disconnect(); container._rpAnnotationObserver = null; }
    else more.textContent = `さらに表示（残り ${items.length - count}件）`;
  };
  more.addEventListener('click', append); container.appendChild(more); append();
  if (count < items.length && typeof IntersectionObserver !== 'undefined') {
    container._rpAnnotationObserver = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) append(); }, { root: container, rootMargin: '100px' });
    container._rpAnnotationObserver.observe(more);
  }
}

function _activateRpDeferredAnnotationImages(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  if (typeof IntersectionObserver === 'undefined') {
    container.querySelectorAll('[data-rp-deferred-src]').forEach(element => {
      const source = element.dataset.rpDeferredSrc || '';
      if (element.tagName?.toLowerCase() === 'image') element.setAttribute('href', source);
      else element.src = source;
      delete element.dataset.rpDeferredSrc;
    });
    return;
  }
  if (!container._rpAnnotationImageObserver) {
    container._rpAnnotationImageObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const element = entry.target;
        const source = element.dataset.rpDeferredSrc || '';
        if (!source) continue;
        if (element.tagName?.toLowerCase() === 'image') element.setAttribute('href', source);
        else {
          element.src = source;
          if (typeof MeldexImageLoading !== 'undefined' && !element._rpImageTracked) {
            element._rpImageTracked = true;
            MeldexImageLoading.track?.(element, { host: element.parentElement, errorMode: 'silent' });
          }
        }
        delete element.dataset.rpDeferredSrc;
        container._rpAnnotationImageObserver.unobserve(element);
      }
    }, { root: container, rootMargin: '120px' });
  }
  container.querySelectorAll('[data-rp-deferred-src]').forEach(element => container._rpAnnotationImageObserver.observe(element));
}

// Phase 5-b: ファイル名・ユーザー名(生値。ローカル利用時は「local」)に続けて、
// 作成者アイコン+名前を追加する。DOM要素を返す(文字列だとアイコンを差し込め
// ないため)。呼び出し側は要素へ appendChild する。
function _rpAnnotationFileLabel(a) {
  const path = String(a.target_ref?.file || a.target_path || '').replace(/(\.pdf)#page=\d+$/i, '$1');
  const cache = _rpAnnotationFileLabel._batchCache, key = path || 'fallback:' + (a.target_file_name || '');
  if (cache?.has(key)) return cache.get(key);
  const panes = typeof GBLayout !== 'undefined' && GBLayout.root ? GBLayout.getAllPanes(GBLayout.root) : [];
  const tabs = panes.flatMap(pane => pane.tabs || []);
  const sub = window.GBSubPanel?.getCurrentTarget?.();
  if (sub) tabs.push(sub);
  const tab = tabs.find(tab => _rpAnnotationPathsMatch(tab.path, path));
  const label = tab?.label || path.split(/[\\/]/).pop() || a.target_file_name || '(不明)';
  cache?.set(key, label);
  return label;
}

function _rpAnnotationMeta(a) {
  const rawPath = a.target_ref?.file || a.target_path || '';
  const path = _rpAnnotationFileLabel(a);
  const time = _rpAnnotationTime(a, 'modified') || _rpAnnotationTime(a, 'created');
  const flags = [a.resolved ? '解決済み' : '', a.orphan ? '孤児' : '', a.deleted ? '削除済み' : ''].filter(Boolean);
  const frag = document.createDocumentFragment();
  frag.append(path);
  const pdfPage = /\.pdf#page=(\d+)$/i.exec(rawPath)?.[1];
  if (pdfPage) frag.append(` ・ ${pdfPage}ページ`);
  const badge = _rpAnnotationUserBadge(a.user);
  if (badge) frag.append(' ・ ', badge);
  if (time) frag.append(' ・ ' + time);
  if (flags.length) frag.append(' ・ ' + flags.join(' ・ '));
  return frag;
}

// 作成者アイコン+名前のバッジ。getUserAvatarHtml が読めない環境(単独ボード
// アプリ等でも standalone-profile.js のフォールバックがあれば動くが、念のため
// 存在確認する)では名前だけのフォールバックにし、例外で一覧を止めない。
function _rpAnnotationUserBadge(user) {
  const name = String(user || '').trim();
  if (!name) return null;
  const span = document.createElement('span');
  span.className = 'rp-ann-user-badge';
  if (typeof getUserAvatarHtml === 'function') {
    try {
      const icon = document.createElement('span');
      icon.className = 'rp-ann-user-badge-icon';
      icon.innerHTML = getUserAvatarHtml(name, 14);
      const img = icon.querySelector('img');
      if (img && !img.alt) img.alt = name;
      span.appendChild(icon);
    } catch { /* アイコン描画失敗時は名前だけ表示にフォールバック */ }
  }
  const label = document.createElement('span');
  label.className = 'rp-ann-user-badge-name';
  label.textContent = name;
  span.appendChild(label);
  return span;
}

// Phase 5-a: アノテートカードのドラッグでクリックの誤爆(ジャンプ)を防ぐ。
// ネイティブD&Dはドラッグ完了後にclickを発火させないのが通例だが、環境差の
// 保険として、直前にドラッグしたその要素自身のクリックだけを1回無視する。
// (グローバルなタイムスタンプにすると、あるカードのドラッグ直後に別の行を
// クリックしただけでジャンプが無効化されてしまうため、要素単位で持つ。)
const _rpAnnDraggingElements = new WeakSet();
function _rpAnnotationDragSkipClick(el) {
  return _rpAnnDraggingElements.has(el);
}

// アノテートの対象ファイル(target_path / target_ref.file)を、Meldex内D&D・OS書き出し・
// 保存ボタンの共通の「ドラッグ対象」として解決する。対象ファイルを持たない
// アノテート(対象未解決等)は null を返し、呼び出し側はD&D対応をスキップする。
function _rpAnnotationDragTarget(a) {
  const path = String(a?.target_ref?.file || a?.target_path || '').trim();
  if (!path) return null;
  const name = a.target_file_name || path.split(/[\\/]/).pop() || path;
  return { path, name };
}

const _RP_ANN_DOWNLOAD_MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain',
  csv: 'text/csv', json: 'application/json',
};

function _rpAnnotationDownloadMime(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return _RP_ANN_DOWNLOAD_MIME_BY_EXT[ext] || 'application/octet-stream';
}

function _rpAnnotationFileRawUrl(path) {
  if (typeof MeldexResourceUrl !== 'undefined' && typeof MeldexResourceUrl.apiUrl === 'function') {
    try { return MeldexResourceUrl.apiUrl('/file-raw', { path }); } catch { /* フォールバックへ */ }
  }
  const base = (typeof API_BASE !== 'undefined' && API_BASE) ? API_BASE : '/api';
  return new URL(String(base).replace(/\/+$/, '') + '/file-raw?path=' + encodeURIComponent(path), window.location.href).toString();
}

function _rpAnnotationThumbnailUrl(path, size = 640) {
  if (typeof MeldexResourceUrl !== 'undefined' && typeof MeldexResourceUrl.apiUrl === 'function') {
    try { return MeldexResourceUrl.apiUrl('/thumbnail', { path, size }); } catch { /* フォールバックへ */ }
  }
  const base = (typeof API_BASE !== 'undefined' && API_BASE) ? API_BASE : '/api';
  return new URL(String(base).replace(/\/+$/, '') + '/thumbnail?path=' + encodeURIComponent(path) + '&size=' + encodeURIComponent(size), window.location.href).toString();
}

// Meldex内D&D(gb-dnd の共通ペイロード。フォルダツリー等の既存の受け手が
// そのまま解釈できる)と、OSへの書き出し用データ(Chrome/Edge系のみ有効な
// DownloadURL形式)を同時に載せる。他ブラウザ向けの代替は「保存」ボタン
// (_appendRpAnnotationActions)で提供する。
function _installRpAnnotationDrag(el, a) {
  const target = _rpAnnotationDragTarget(a);
  if (!target || !el || typeof MeldexDnD === 'undefined' || typeof MeldexDnD.writeNodePayload !== 'function') return;
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    const payload = MeldexDnD.writeNodePayload(e.dataTransfer, { path: target.path, name: target.name }, 'rp-annotation');
    if (!payload) { e.preventDefault(); return; }
    _rpAnnDraggingElements.add(el);
    e.stopPropagation();
    try {
      const url = _rpAnnotationFileRawUrl(target.path);
      const mime = _rpAnnotationDownloadMime(target.name);
      e.dataTransfer.setData('DownloadURL', `${mime}:${target.name}:${url}`);
    } catch { /* OS書き出し用データの付与失敗は致命的でないため握りつぶす */ }
  });
  el.addEventListener('dragend', () => {
    // ドラッグ完了直後に来得るclickだけを無視したいので、同期的な click
    // ディスパッチが終わった後の次のタスクでクリアする(即時削除だと
    // dragend直後に来るclickより先に消えてしまい保険にならない)。
    setTimeout(() => { _rpAnnDraggingElements.delete(el); }, 0);
  });
}

// 「保存」ボタン: DownloadURLに対応しないブラウザ・環境向けの代替導線。
// /api/file はテキストをJSONに包んで返す(バイナリは400)ため、生バイト
// そのままを返す /api/file-raw を使う(DownloadURLの書き出しと同じ経路)。
function _saveRpAnnotationTargetFile(target) {
  if (!target) return;
  try {
    const url = _rpAnnotationFileRawUrl(target.path);
    const link = document.createElement('a');
    link.href = url;
    link.download = target.name || '';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } catch { if (typeof showStatus === 'function') showStatus('保存に失敗しました', true); }
}

function _buildRpAnnotationListItem(a) {
  const row = document.createElement('div');
  row.className = 'rp-ann-row';
  row.dataset.annCardId = a.id || '';
  row.dataset.e2eId = 'rp-ann-row-' + (a.id || 'unknown');
  row.addEventListener('click', () => { if (_rpAnnotationDragSkipClick(row)) return; _jumpFromRpAnnotation(a); });
  const text = _rpAnnotationPreviewText(a);
  row.innerHTML = `
    <span class="rp-ann-row-icon">${_rpAnnotationIcon(a.uiKind, 14)}</span>
    <span class="rp-ann-row-main">
      <span class="rp-ann-row-title">${esc(text.substring(0, 120))}</span>
      <span class="rp-ann-row-meta"></span>
    </span>
    <span class="rp-ann-row-actions"></span>`;
  const metaEl = row.querySelector('.rp-ann-row-meta');
  metaEl.append(_rpAnnotationTypeLabel(a.uiKind) + ' ・ ', _rpAnnotationMeta(a));
  row.querySelector('.rp-ann-row-icon').style.color = a.color || 'var(--fg2)';
  _appendRpAnnotationActions(row.querySelector('.rp-ann-row-actions'), a);
  _installRpAnnotationDrag(row, a);
  return row;
}

function _buildRpAnnotationPreviewCard(a) {
  const card = document.createElement('div');
  card.className = 'rp-ann-preview-card';
  card.tabIndex = 0;
  card.dataset.annCardId = a.id || '';
  card.dataset.e2eId = 'rp-ann-card-' + (a.id || 'unknown');
  card.dataset.annKind = a.uiKind || '';
  card.addEventListener('keydown', event => { if (event.target === card && ['Enter', ' '].includes(event.key)) { event.preventDefault(); _jumpFromRpAnnotation(a); } });
  card.addEventListener('click', () => { if (_rpAnnotationDragSkipClick(card)) return; _jumpFromRpAnnotation(a); });
  card.append(_buildRpAnnotationPreviewHead(a));
  const body = document.createElement('div');
  body.className = 'rp-ann-preview-body';
  body.appendChild(_buildRpAnnotationPreviewBody(a));
  card.append(body);
  _installRpAnnotationDrag(card, a);
  return card;
}

// アノテート先の表示名（ファイル名・PDFのページ・シートのトピック名・状態）。
function _rpAnnotationTargetText(a) {
  const rawPath = a.target_ref?.file || a.target_path || '';
  const parts = [_rpAnnotationFileLabel(a)];
  const pdfPage = /\.pdf#page=(\d+)$/i.exec(rawPath)?.[1] || (a.data?.pageIndex != null && /\.pdf$/i.test(rawPath) ? String(Number(a.data.pageIndex) + 1) : '');
  if (pdfPage) parts.push(`${pdfPage}ページ`);
  if (a.target_kind === 'sheet_entry' && a.target_ref?.entryId) parts.push(String(a.target_ref.entryId));
  const flags = [a.resolved ? '解決済み' : '', a.orphan ? '孤児' : '', a.deleted ? '削除済み' : ''].filter(Boolean);
  return parts.join(' · ') + (flags.length ? ` (${flags.join('・')})` : '');
}

// カードの見出しに出す短い日時。今年は「月/日 時:分」、それ以外は年も付ける。全体はツールチップへ。
function _rpAnnotationShortTime(a) {
  const raw = a.modified_at || a.created_at || '';
  const date = raw ? new Date(raw) : null;
  if (!date || !Number.isFinite(date.getTime())) return '';
  const pad = value => String(value).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === new Date().getFullYear() ? `${day} ${clock}` : `${date.getFullYear()}/${day} ${clock}`;
}

// 見出しは1行: タイプのアイコン・アノテート先・作成者・日時・右端の「…」。
// 幅が足りない時はアノテート先を省略記号で縮め、2行へ折り返さない。
function _buildRpAnnotationPreviewHead(a) {
  const head = document.createElement('div');
  head.className = 'rp-ann-preview-head';
  const typeLabel = _rpAnnotationTypeLabel(a.uiKind);
  const kind = document.createElement('span');
  kind.className = 'rp-ann-preview-kind';
  kind.innerHTML = _rpAnnotationIcon(a.uiKind, 14);
  kind.setAttribute('role', 'img');
  kind.setAttribute('aria-label', typeLabel);
  kind.title = typeLabel;
  const targetText = _rpAnnotationTargetText(a);
  const target = document.createElement('span');
  target.className = 'rp-ann-preview-target';
  target.textContent = targetText;
  const time = document.createElement('span');
  time.className = 'rp-ann-preview-time';
  time.textContent = _rpAnnotationShortTime(a);
  const fullTime = _rpAnnotationTime(a, 'modified') || _rpAnnotationTime(a, 'created');
  const actions = document.createElement('span');
  actions.className = 'rp-ann-preview-actions';
  head.append(kind, target);
  const badge = _rpAnnotationUserBadge(a.user);
  if (badge) head.append(badge);
  head.append(time, actions);
  const summary = [typeLabel, targetText, a.user || '', fullTime].filter(Boolean).join(' · ');
  target.title = summary;
  time.title = summary;
  if (badge) badge.title = summary;
  _appendRpAnnotationActions(actions, a);
  return head;
}

function _buildRpAnnotationPreviewBody(a) {
  if (a.uiKind === 'highlight' && a.data?.thumbnail) {
    const preview = document.createElement('div');
    preview.className = 'rp-ann-highlight-preview';
    const image = document.createElement('img'); image.src = a.data.thumbnail; image.alt = 'ハイライトした範囲';
    image.className = 'rp-ann-preview-image';
    if (a.data.text) { const quote = document.createElement('div'); quote.className = 'rp-ann-highlight-quote rp-ann-text-body'; quote.textContent = a.data.text; preview.append(quote); }
    preview.append(image); return preview;
  }
  if (a.uiKind === 'screenshot') return _buildRpScreenshotPreview(a);
  if (['stroke', 'marker', 'lasso', 'rect'].includes(a.uiKind)) return _buildRpStrokePreview(a);
  if (a.uiKind === 'sticky') return _buildRpStickyPreview(a);
  const el = document.createElement('div');
  el.className = 'rp-ann-comment-preview rp-ann-text-body';
  el.textContent = _rpAnnotationPreviewText(a) || '(空)';
  return el;
}

function _buildRpScreenshotPreview(a) {
  const wrap = document.createElement('div');
  wrap.className = 'rp-ann-screenshot-preview';
  const imagePath = a.data?.path || a.target_path || '';
  if (!imagePath) {
    wrap.textContent = 'スクリーンショット';
    return wrap;
  }
  const img = document.createElement('img');
  img.className = 'rp-ann-screenshot-thumb rp-ann-preview-image';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.dataset.rpDeferredSrc = _rpAnnotationThumbnailUrl(imagePath);
  img.dataset.rpDeferredFallback = _rpAnnotationFileRawUrl(imagePath);
  img.alt = a.data?.source_file || imagePath.split(/[\\/]/).pop() || 'スクリーンショット';
  img.onerror = () => {
    if (img.dataset.rpDeferredFallback && !img.dataset.rpRawFallbackUsed) {
      img.dataset.rpRawFallbackUsed = '1';
      img.src = img.dataset.rpDeferredFallback;
      return;
    }
    img.style.display = 'none';
    const fallback = document.createElement('div');
    fallback.className = 'rp-ann-screenshot-fallback';
    fallback.textContent = img.alt + ' (画像読み込み失敗)';
    fallback.style.fontSize = '11px';
    fallback.style.color = 'var(--fg2)';
    wrap.appendChild(fallback);
  };
  wrap.appendChild(img);
  return wrap;
}

function _buildRpStickyPreview(a) {
  const note = document.createElement('div');
  note.className = 'rp-ann-sticky-preview rp-ann-text-body';
  note.style.background = a.color || '#c48080';
  const html = a.data?.html || '';
  if (html && typeof _sanitizeAnnotationHtml === 'function') note.innerHTML = _sanitizeAnnotationHtml(html);
  else note.textContent = a.data?.text || a.body || '(空)';
  return note;
}

const _RP_ANN_IMAGE_TARGET_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const _RP_SVG_NS = 'http://www.w3.org/2000/svg';

// ビューワーで画像へ描いた描線・図形は、描いた範囲の画像を下敷きにして縮小表示する。
// 座標が画像の画素（media-pixel-v1）で保存されている時だけ対象にする（古い形式は描線だけ）。
function _buildRpImageBackedShapePreview(a) {
  const data = a.data || {};
  const imagePath = String(a.target_ref?.file || a.target_path || '');
  const mediaWidth = Number(data.mediaWidth), mediaHeight = Number(data.mediaHeight);
  if (!_RP_ANN_IMAGE_TARGET_RE.test(imagePath) || data.coordinateSpace !== 'media-pixel-v1'
      || !(mediaWidth > 0) || !(mediaHeight > 0)) return null;
  const color = a.color || '#ffeb3b';
  const lineWidth = Math.max(1, Number(data.width) || Number(data.lineWidth) || 4);
  const points = (Array.isArray(data.points) ? data.points : [])
    .map(p => [Number(p?.[0]), Number(p?.[1])]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  let shape = null, box = null;
  if (data.cx != null && data.rx != null) {
    const cx = Number(data.cx) || 0, cy = Number(data.cy) || 0, rx = Math.abs(Number(data.rx) || 0), ry = Math.abs(Number(data.ry) || 0);
    shape = document.createElementNS(_RP_SVG_NS, 'ellipse');
    Object.entries({ cx, cy, rx, ry }).forEach(([k, v]) => shape.setAttribute(k, String(v)));
    box = [cx - rx, cy - ry, cx + rx, cy + ry];
  } else if (data.x != null && data.width != null && !points.length) {
    const x = Number(data.x) || 0, y = Number(data.y) || 0, w = Math.abs(Number(data.width) || 0), h = Math.abs(Number(data.height) || 0);
    shape = document.createElementNS(_RP_SVG_NS, 'rect');
    Object.entries({ x, y, width: w, height: h }).forEach(([k, v]) => shape.setAttribute(k, String(v)));
    box = [x, y, x + w, y + h];
  } else if (points.length >= 2) {
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    shape = document.createElementNS(_RP_SVG_NS, a.uiKind === 'lasso' ? 'polygon' : 'path');
    if (a.uiKind === 'lasso') shape.setAttribute('points', points.map(p => p.join(',')).join(' '));
    else shape.setAttribute('d', 'M ' + points.map(p => p.join(' ')).join(' L '));
  }
  if (!shape || !box) return null;
  const filled = a.uiKind === 'lasso' || a.uiKind === 'rect' || /fill/.test(String(a.type || ''));
  shape.setAttribute('fill', filled ? color : 'none');
  if (filled) shape.setAttribute('fill-opacity', _rpAnnotationPreviewFillOpacity(a));
  shape.setAttribute('stroke', color);
  shape.setAttribute('stroke-width', String(a.uiKind === 'rect' ? Math.max(2, lineWidth / 2) : lineWidth));
  shape.setAttribute('stroke-opacity', a.uiKind === 'marker' ? '0.5' : String(a.opacity || 1));
  shape.setAttribute('stroke-linecap', a.uiKind === 'marker' ? 'butt' : 'round');
  shape.setAttribute('stroke-linejoin', 'round');
  // 描いた範囲の周りも少し見せ、カードの横長の比率に合わせて画像の内側へ収める。
  const pad = Math.max(lineWidth * 2, Math.max(box[2] - box[0], box[3] - box[1]) * 0.15, 24);
  let x0 = box[0] - pad, y0 = box[1] - pad, x1 = box[2] + pad, y1 = box[3] + pad;
  const aspect = 120 / 58;
  if ((x1 - x0) / (y1 - y0) < aspect) { const grow = ((y1 - y0) * aspect - (x1 - x0)) / 2; x0 -= grow; x1 += grow; }
  else { const grow = ((x1 - x0) / aspect - (y1 - y0)) / 2; y0 -= grow; y1 += grow; }
  const fit = (lo, hi, max) => {
    const size = Math.min(hi - lo, max);
    const start = Math.min(Math.max(lo, 0), Math.max(0, max - size));
    return [start, size];
  };
  const [vx, vw] = fit(x0, x1, mediaWidth), [vy, vh] = fit(y0, y1, mediaHeight);
  const svg = document.createElementNS(_RP_SVG_NS, 'svg');
  svg.setAttribute('viewBox', [vx, vy, Math.max(1, vw), Math.max(1, vh)].map(v => Number(v.toFixed(2))).join(' '));
  svg.setAttribute('aria-hidden', 'true');
  // 共通の描線表示は overflow:visible。下敷きの画像が枠の外へはみ出さないよう切り取る。
  svg.style.overflow = 'hidden';
  const image = document.createElementNS(_RP_SVG_NS, 'image');
  const imageSourcePath = imagePath.replace(/#.*$/, '');
  image.dataset.rpDeferredSrc = _rpAnnotationThumbnailUrl(imageSourcePath);
  image.dataset.rpDeferredFallback = _rpAnnotationFileRawUrl(imageSourcePath);
  image.addEventListener('error', () => {
    if (image.dataset.rpDeferredFallback && !image.dataset.rpRawFallbackUsed) {
      image.dataset.rpRawFallbackUsed = '1';
      image.setAttribute('href', image.dataset.rpDeferredFallback);
    }
  });
  image.setAttribute('x', '0');
  image.setAttribute('y', '0');
  image.setAttribute('width', String(mediaWidth));
  image.setAttribute('height', String(mediaHeight));
  image.setAttribute('preserveAspectRatio', 'none');
  svg.append(image, shape);
  const wrap = document.createElement('div');
  wrap.className = 'rp-ann-stroke-preview rp-ann-stroke-preview-image';
  wrap.appendChild(svg);
  return wrap;
}

// カードの縮小表示の塗り。新しい塗りは色の不透明度だけ、以前の塗りは従来どおり薄く描く。
function _rpAnnotationPreviewFillOpacity(a) {
  return typeof _annotationUsesColorAlpha === 'function' && _annotationUsesColorAlpha(a?.data)
    ? String(typeof _normalizeCoreAnnotationOpacity === 'function' ? _normalizeCoreAnnotationOpacity(a.opacity, 1) : 1)
    : '0.22';
}

function _buildRpStrokePreview(a) {
  const imageBacked = _buildRpImageBackedShapePreview(a);
  if (imageBacked) return imageBacked;
  const points = Array.isArray(a.data?.points) ? a.data.points : [];
  const wrap = document.createElement('div');
  wrap.className = 'rp-ann-stroke-preview';
  if (a.uiKind === 'rect') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 120 58');
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', '16');
    rect.setAttribute('y', '10');
    rect.setAttribute('width', '88');
    rect.setAttribute('height', '38');
    rect.setAttribute('fill', a.color || '#ffeb3b');
    rect.setAttribute('fill-opacity', _rpAnnotationPreviewFillOpacity(a));
    rect.setAttribute('stroke', a.color || '#ffeb3b');
    rect.setAttribute('stroke-width', '2');
    svg.appendChild(rect);
    wrap.appendChild(svg);
    return wrap;
  }
  if (points.length < 2) {
    wrap.textContent = _rpAnnotationTypeLabel(a.uiKind);
    return wrap;
  }
  const xs = points.map(p => Number(p[0]) || 0);
  const ys = points.map(p => Number(p[1]) || 0);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const scaled = points.map(p => [
    8 + (((Number(p[0]) || 0) - minX) / w) * 104,
    8 + (((Number(p[1]) || 0) - minY) / h) * 42,
  ]);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 120 58');
  svg.setAttribute('aria-hidden', 'true');
  if (a.uiKind === 'lasso') {
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    poly.setAttribute('points', scaled.map(p => p.map(v => v.toFixed(1)).join(',')).join(' '));
    poly.setAttribute('fill', a.color || '#ffeb3b');
    poly.setAttribute('fill-opacity', _rpAnnotationPreviewFillOpacity(a));
    poly.setAttribute('stroke', a.color || '#ffeb3b');
    poly.setAttribute('stroke-width', '2');
    svg.appendChild(poly);
  } else {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M ' + scaled.map(p => p.map(v => v.toFixed(1)).join(' ')).join(' L '));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', a.color || '#ffeb3b');
    path.setAttribute('stroke-width', a.uiKind === 'marker' ? '9' : '4');
    path.setAttribute('stroke-opacity', a.uiKind === 'marker' ? '0.5' : String(a.opacity || 1));
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
  }
  wrap.appendChild(svg);
  return wrap;
}

function _rpCopiedAnnotationRefs(a) {
  const value = a?.copied_to_refs;
  if (Array.isArray(value)) return value.filter(item => item && typeof item === 'object');
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : [];
    } catch (_) {}
  }
  return [];
}

function _rpCurrentTypedAnnotationTarget() {
  if (typeof CommentBadges === 'undefined' || typeof CommentBadges.detectCommentContext !== 'function') return null;
  const ctx = CommentBadges.detectCommentContext();
  if (!ctx?.filePath || !ctx?.targetKind || ctx.targetKind === 'none' || !ctx.targetRef) return null;
  return ctx;
}

function _rpAnnotationTargetSummary(kind, ref, path) {
  const detail = ref?.lineId || ref?.cardId || ref?.eventId || ref?.container?.id
    || [ref?.entryId, ref?.colId].filter(Boolean).join(' / ');
  return `${_kindLabel(kind || '対象')} · ${path || ref?.file || '(不明)'}` + (detail ? ` · ${detail}` : '');
}

async function _reanchorAnnotationFromPanel(a) {
  const ctx = _rpCurrentTypedAnnotationTarget();
  if (!ctx) {
    showStatus('付け直す対象を本文、行、カード、ライン、セル、またはイベントで選択してください', true);
    return;
  }
  const oldSummary = _rpAnnotationTargetSummary(a.target_kind, a.target_ref || {}, a.target_path || '');
  const newSummary = _rpAnnotationTargetSummary(ctx.targetKind, ctx.targetRef, ctx.filePath);
  if (typeof cfConfirm === 'function' && !await cfConfirm(`アノテートの対象を付け直します。\n\n変更前: ${oldSummary}\n変更後: ${newSummary}\n\n元の対象は成功するまで保持されます。続行しますか？`)) return;
  try {
    const body = {
      target_path: ctx.filePath,
      target_kind: ctx.targetKind,
      target_ref: ctx.targetRef,
      target_snapshot: ctx.snapshot || '',
      orphan: 0,
      orphaned_at: '',
    };
    if (a.modified) body.expected_modified = a.modified;
    await apiPut('/annotations/' + encodeURIComponent(a.id), body);
    _invalidateCommentBadgesFor(a);
    _invalidateCommentBadgesFor({ target_path: ctx.filePath, target_ref: ctx.targetRef });
    loadRpAnnotationList();
    showStatus('アノテートの対象を付け直しました');
  } catch (error) {
    showStatus(Number(error?.status || 0) === 409 ? 'アノテートが更新されたため、付け直しを中止しました' : '対象を付け直せませんでした。元の対象は保持されています', true);
  }
}

async function _linkAnnotationToCurrentTarget(a) {
  const ctx = _rpCurrentTypedAnnotationTarget();
  if (!ctx) {
    showStatus('リンク先を本文、行、カード、ライン、セル、またはイベントで選択してください', true);
    return;
  }
  const refs = _rpCopiedAnnotationRefs(a);
  const candidate = {
    target_path: ctx.filePath,
    target_kind: ctx.targetKind,
    target_ref: ctx.targetRef,
    target_snapshot: ctx.snapshot || '',
  };
  const key = JSON.stringify([candidate.target_path, candidate.target_kind, candidate.target_ref]);
  if (refs.some(item => JSON.stringify([item.target_path, item.target_kind, item.target_ref]) === key)) {
    showStatus('この対象はすでにリンクされています');
    return;
  }
  try {
    const body = { copied_to_refs: [...refs, candidate] };
    if (a.modified) body.expected_modified = a.modified;
    await apiPut('/annotations/' + encodeURIComponent(a.id), body);
    loadRpAnnotationList();
    showStatus('アノテートのリンク先を追加しました');
  } catch (error) {
    showStatus(Number(error?.status || 0) === 409 ? 'アノテートが更新されたため、リンク追加を中止しました' : 'リンク先を追加できませんでした', true);
  }
}

async function _unlinkAnnotationTargets(a) {
  const refs = _rpCopiedAnnotationRefs(a);
  if (!refs.length) return;
  if (typeof cfConfirm === 'function' && !await cfConfirm(`${refs.length}件の追加リンクを解除します。元のアノテートと対象は削除されません。続行しますか？`)) return;
  try {
    const body = { copied_to_refs: [] };
    if (a.modified) body.expected_modified = a.modified;
    await apiPut('/annotations/' + encodeURIComponent(a.id), body);
    loadRpAnnotationList();
    showStatus('追加リンクを解除しました');
  } catch (error) {
    showStatus(Number(error?.status || 0) === 409 ? 'アノテートが更新されたため、リンク解除を中止しました' : 'リンクを解除できませんでした', true);
  }
}

function _jumpToFirstAnnotationLink(a) {
  const link = _rpCopiedAnnotationRefs(a)[0];
  if (!link) return;
  _jumpToCommentTarget({ target_path: link.target_path, target_kind: link.target_kind, target_ref: link.target_ref || {} });
}

function _appendRpAnnotationActions(container, a) {
  if (!container) return;
  const more = _rpAnnotationActionButton('list', 'アノテートの操作');
  more.dataset.e2eId = 'rp-ann-more-' + (a.id || 'unknown');
  more.dataset.rpAnnAction = 'more';
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', event => {
    event.stopPropagation();
    const actions = document.createElement('div');
    _appendRpAnnotationActionItems(actions, a);
    more.setAttribute('aria-expanded', 'true');
    MeldexContextMenuUI.openAt({ anchorRect: more.getBoundingClientRect(), restoreFocus: more,
      ariaLabel: 'アノテートの操作', onClose: () => more.setAttribute('aria-expanded', 'false'),
      items: [...actions.children].map(button => ({ label: button.title, ariaLabel: button.title, disabled: button.disabled,
        e2eId: button.dataset.testid, action: () => button.click() })) });
  });
  container.appendChild(more);
}

function _appendRpAnnotationActionItems(container, a) {
  if (!container) return;
  if (a.uiKind === 'screenshot' && a.data?.source_link) {
    const source = _rpAnnotationActionButton('externalLink', '撮影元の位置へ移動');
    source.addEventListener('click',event=>{event.stopPropagation();void GBPanelScreenshot.openSourceLink(a.data.source_link);});
    container.append(source);
  }
  if (a.uiKind === 'highlight') {
    // ハイライトの色も共通カラーパレット（不透明度つき）で選ぶ。閉じた時に1回保存する。
    const color = _rpAnnotationActionButton('palette', 'ハイライトの色を変更');
    color.dataset.rpAnnAction = 'highlight-color';
    color.addEventListener('click', event => {
      event.stopPropagation();
      const card = document.querySelector(`[data-ann-card-id="${MeldexEscape.cssIdent(String(a.id || ''))}"]`);
      const rect = (card || document.querySelector('[data-annotation-toolbar]'))?.getBoundingClientRect();
      if (!window.GBAnnotationRecolor) return;
      void window.GBAnnotationRecolor.open({ id: a.id, targetPath: a.target_path, label: 'アノテート: ハイライトの色',
        anchor: window.GBAnnotationRecolor.anchorAt(rect ? rect.left : 0, rect ? rect.top : 0),
        refresh: () => window.GBAnnotationSurfaces?.reloadTarget?.(a.target_path) });
    });
    container.append(color);
    const remove = _rpAnnotationActionButton('trash2', 'ハイライトを削除');
    remove.disabled = !_rpCanDeleteAnnotation(a);
    remove.addEventListener('click', async event => {
      event.stopPropagation();
      await GBAnnotationHighlights.mutate(a, null);
    });
    container.append(remove);
    return;
  }
  if (_rpAnnotationMatchesTypeTab(a, 'marking') && window.GBAnnotationRecolor && !a.deleted) {
    // 描いた線・塗りの色（共通カラーパレット。不透明度も選べる）
    const colorBtn = _rpAnnotationActionButton('palette', '色を変更...');
    colorBtn.dataset.rpAnnAction = 'recolor';
    colorBtn.dataset.testid = `rp-ann-recolor-${a.id || 'unknown'}`;
    colorBtn.addEventListener('click', event => {
      event.stopPropagation();
      const card = document.querySelector(`[data-ann-card-id="${MeldexEscape.cssIdent(String(a.id || ''))}"]`);
      const rect = (card || document.getElementById('rp-ann-list'))?.getBoundingClientRect();
      const surfaces = window.GBAnnotationSurfaces;
      void window.GBAnnotationRecolor.open({ id: a.id, targetPath: a.target_path,
        anchor: window.GBAnnotationRecolor.anchorAt(rect ? rect.left : 0, rect ? rect.top : 0),
        refresh: () => surfaces?.reloadTarget?.(a.target_path) });
    });
    container.appendChild(colorBtn);
  }
  if (a.uiKind === 'comment') {
    const editBtn = _rpAnnotationActionButton('pencil', '編集');
    editBtn.dataset.rpAnnAction = 'edit';
    editBtn.dataset.annId = a.id || '';
    editBtn.dataset.testid = `rp-ann-edit-${a.id || 'unknown'}`;
    editBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _editCommentFromPanel(a); });
    container.appendChild(editBtn);
    const resolveBtn = _rpAnnotationActionButton('check', a.resolved ? '未解決に戻す' : '解決にする');
    resolveBtn.dataset.rpAnnAction = 'resolve';
    resolveBtn.dataset.annId = a.id || '';
    resolveBtn.dataset.testid = `rp-ann-resolve-${a.id || 'unknown'}`;
    resolveBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _toggleResolveComment(a); });
    container.appendChild(resolveBtn);
  }
  const reanchorBtn = _rpAnnotationActionButton('locateFixed', a.orphan ? '対象を付け直す' : '現在の選択へ対象を付け直す');
  reanchorBtn.dataset.rpAnnAction = 'reanchor';
  reanchorBtn.dataset.annId = a.id || '';
  reanchorBtn.dataset.testid = `rp-ann-reanchor-${a.id || 'unknown'}`;
  reanchorBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _reanchorAnnotationFromPanel(a); });
  container.appendChild(reanchorBtn);
  const linkBtn = _rpAnnotationActionButton('link2', '現在の選択を追加リンク');
  linkBtn.dataset.rpAnnAction = 'link';
  linkBtn.dataset.annId = a.id || '';
  linkBtn.dataset.testid = `rp-ann-link-${a.id || 'unknown'}`;
  linkBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _linkAnnotationToCurrentTarget(a); });
  container.appendChild(linkBtn);
  if (_rpCopiedAnnotationRefs(a).length) {
    const jumpLinkBtn = _rpAnnotationActionButton('externalLink', '最初の追加リンクへ移動');
    jumpLinkBtn.dataset.rpAnnAction = 'jump-link';
    jumpLinkBtn.dataset.annId = a.id || '';
    jumpLinkBtn.dataset.testid = `rp-ann-jump-link-${a.id || 'unknown'}`;
    jumpLinkBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _jumpToFirstAnnotationLink(a); });
    container.appendChild(jumpLinkBtn);
    const unlinkBtn = _rpAnnotationActionButton('unlink', '追加リンクを解除');
    unlinkBtn.dataset.rpAnnAction = 'unlink';
    unlinkBtn.dataset.annId = a.id || '';
    unlinkBtn.dataset.testid = `rp-ann-unlink-${a.id || 'unknown'}`;
    unlinkBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _unlinkAnnotationTargets(a); });
    container.appendChild(unlinkBtn);
  }
  const dragTarget = _rpAnnotationDragTarget(a);
  if (dragTarget) {
    // Phase 5-a: OSへのドラッグ書き出しはChrome/Edge系のみ有効なため、
    // どのブラウザでも対象ファイルを取り出せる代替導線として必ず併設する。
    const saveBtn = _rpAnnotationActionButton('download', 'ファイルとして保存');
    saveBtn.dataset.rpAnnAction = 'save';
    saveBtn.dataset.annId = a.id || '';
    saveBtn.dataset.testid = `rp-ann-save-${a.id || 'unknown'}`;
    saveBtn.dataset.annId = a.id || '';
    saveBtn.dataset.testid = `rp-ann-save-${a.id || 'unknown'}`;
    saveBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _saveRpAnnotationTargetFile(dragTarget); });
    container.appendChild(saveBtn);
  }
  const delBtn = _rpAnnotationActionButton('trash2', _rpCanDeleteAnnotation(a) ? '削除' : 'ソースフォルダの管理者だけが削除できます');
  delBtn.dataset.rpAnnAction = 'delete';
  delBtn.dataset.annId = a.id || '';
  delBtn.dataset.testid = `rp-ann-delete-${a.id || 'unknown'}`;
  delBtn.disabled = !_rpCanDeleteAnnotation(a);
  delBtn.addEventListener('click', (ev) => { ev.stopPropagation(); _deleteAnnotationFromPanel(a); });
  container.appendChild(delBtn);
}

function _rpAnnotationActionButton(icon, title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rp-ann-action-btn';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.innerHTML = typeof lucide === 'function' ? lucide(icon, 12) : '';
  return btn;
}

(function installRightPanelTabKeyboardActivation() {
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const tab = event.target?.closest?.('.rp-tab[role="tab"][data-action]');
    if (!tab) return;
    event.preventDefault();
    tab.click();
  });
})();

function _rpAnnotationCenter(a) {
  const data = a?.data || {};
  if (a?.uiKind === 'sticky') return { x: (Number(data.x) || 0) + (Number(data.width) || 0) / 2, y: (Number(data.y) || 0) + (Number(data.height) || 0) / 2 };
  if (a?.uiKind === 'rect' && data.width != null && data.height != null) {
    return { x: (Number(data.x) || 0) + (Number(data.width) || 0) / 2, y: (Number(data.y) || 0) + (Number(data.height) || 0) / 2 };
  }
  const points = Array.isArray(data.points) ? data.points : [];
  if (points.length) {
    const xs = points.map(p => Number(p[0]) || 0);
    const ys = points.map(p => Number(p[1]) || 0);
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
  }
  return null;
}

function _flashRpAnnotationElement(a) {
  const safeId = MeldexEscape.cssIdent(a.id);
  const target = safeId ? document.querySelector(`[data-ann-id="${safeId}"]`) : null;
  if (!target) return;
  const prevOutline = target.style.outline;
  const prevFilter = target.style.filter;
  target.style.outline = target instanceof SVGElement ? prevOutline : '2px solid var(--annotation-accent, var(--accent))';
  target.style.filter = 'drop-shadow(0 0 6px var(--annotation-accent, var(--accent)))';
  setTimeout(() => {
    target.style.outline = prevOutline;
    target.style.filter = prevFilter;
  }, 1600);
}

function _scrollToRpAnnotationGeometry(a) {
  const center = _rpAnnotationCenter(a);
  if (!center) return;
  const sc = (typeof _annScrollContainer !== 'undefined' && _annScrollContainer)
    ? _annScrollContainer
    : document.getElementById('page-content');
  if (sc && typeof sc.scrollTo === 'function') {
    sc.scrollTo({
      left: Math.max(0, center.x - sc.clientWidth / 2),
      top: Math.max(0, center.y - sc.clientHeight / 2),
      behavior: 'smooth',
    });
  }
  _flashRpAnnotationElement(a);
}

async function _jumpFromRpAnnotation(a) {
  if (window.MeldexCloudMobileSideDrawer?.isEnabled?.() &&
      window.GBDockPopup?.getCurrentPopupTarget?.()?.tabType === 'annotation') {
    GBDockPopup.close();
  }
  const kind = _rpCommentTargetKind(a);
  if (['calendar_event', 'map_feature', 'form_field'].includes(kind) || a.target_ref?.container?.kind === 'calendar_event') {
    _jumpToCommentTarget(a); return;
  }
  if (a.uiKind !== 'screenshot' && window.GBAnnotationSurfaces?.enabled() && await GBAnnotationSurfaces.reveal(a)) return;
  if (a.uiKind === 'comment') {
    _jumpToCommentTarget(a);
    return;
  }
  if (a.uiKind === 'screenshot') {
    const imagePath = a.data?.path || a.target_path || '';
    if (!imagePath) {
      showStatus('スクリーンショット画像が見つかりません', true);
      return;
    }
    if (typeof openInViewer === 'function') {
      openInViewer(imagePath);
      return;
    }
    if (typeof jumpToAnnotation === 'function') {
      jumpToAnnotation(imagePath);
      return;
    }
  }
  const targetPath = a.target_ref?.file || a.target_path || '';
  if (!targetPath) {
    showStatus('アノテートの対象ファイルが見つかりません', true);
    return;
  }
  if (typeof jumpToAnnotation === 'function') jumpToAnnotation(targetPath);
  // 画像・PDF等はビューワーで開く（jumpToAnnotation が振り分ける）。ノート用のスクロールは当てない。
  if (typeof _annotationViewerMediaTarget === 'function' && _annotationViewerMediaTarget(targetPath)) return;
  setTimeout(() => _scrollToRpAnnotationGeometry(a), 450);
}

async function _editCommentFromPanel(c) {
  const text = await cfPrompt('コメント本文を編集:', c.body || '');
  if (text == null) return;
  try {
    const body = {
      body: text,
      data: { ...(c.data || {}), type: c.type || c.data?.type || 'comment', text },
    };
    if (typeof _putAnnotationWithHistory === 'function') {
      await _putAnnotationWithHistory(c.id, body, 'アノテート: コメント更新', c.id);
    } else {
      await apiPut('/annotations/' + encodeURIComponent(c.id), body);
    }
    _invalidateCommentBadgesFor(c);
    loadRpAnnotationList();
  } catch { showStatus('保存に失敗', true); }
}

async function _deleteAnnotationFromPanel(a) {
  if (!_rpCanDeleteAnnotation(a)) {
    showStatus('アノテートの削除はソースフォルダの管理者だけが行えます', true);
    return;
  }
  const confirmMsg = a.uiKind === 'screenshot'
    ? 'このスクリーンショットアノテートを削除しますか？\n（アノテートレコードのみ削除され、画像ファイルは残ります）'
    : 'このアノテートを削除しますか？';
  if (typeof _pushAnnotationHistory !== 'function' && typeof cfConfirm === 'function' && !await cfConfirm(confirmMsg)) return;
  try {
    const before = typeof _fetchAnnotationHistoryRow === 'function'
      ? await _fetchAnnotationHistoryRow(a.id).catch(() => null)
      : null;
    await apiDelete('/annotations/' + encodeURIComponent(a.id));
    if (typeof _pushAnnotationHistory === 'function') _pushAnnotationHistory('アノテート: 削除', before, null, a.id);
    const safeId = MeldexEscape.cssIdent(a.id);
    document.querySelectorAll(`[data-ann-id="${safeId}"]`).forEach(el => el.remove());
    _invalidateCommentBadgesFor(a);
    loadRpAnnotationList();
    showStatus('削除しました');
  } catch { showStatus('削除に失敗', true); }
}

// コメントを target_kind + アンカーキー でグルーピング
function _renderCommentGroups(container, comments) {
  const groups = new Map(); // key → { label, items: [] }
  comments.forEach(c => {
    const { key, label } = _commentGroupKey(c);
    if (!groups.has(key)) groups.set(key, { label, items: [] });
    groups.get(key).items.push(c);
  });
  // 更新日時の新しいグループを上に
  const sorted = Array.from(groups.entries()).sort((a, b) => {
    const ta = Math.max(...a[1].items.map(x => Date.parse(x.updated_at || x.created_at || '') || 0));
    const tb = Math.max(...b[1].items.map(x => Date.parse(x.updated_at || x.created_at || '') || 0));
    return tb - ta;
  });
  sorted.forEach(([key, g]) => {
    const grp = document.createElement('div');
    grp.style.cssText = 'margin-bottom:10px;border:1px solid var(--border);border-radius:4px;overflow:hidden;background:var(--bg2);';
    const header = document.createElement('div');
    header.className = 'rp-ann-group-header';
    header.style.cssText = 'padding:6px 8px;background:var(--bg3);font-size:11px;color:var(--fg2);display:flex;align-items:center;gap:6px;cursor:pointer;';
    header.innerHTML = `<span style="flex:1;color:var(--fg);">${esc(g.label)}</span><span>${g.items.length}件</span>`;
    header.addEventListener('click', () => _jumpToCommentTarget(g.items[0]));
    grp.appendChild(header);
    // 作成日時昇順（スレッド順）
    g.items.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    g.items.forEach(c => grp.appendChild(_buildCommentItem(c)));
    container.appendChild(grp);
  });
}

function _commentGroupKey(c) {
  const kind = c.target_kind || 'none';
  const ref = c.target_ref || {};
  const file = (ref.file || c.target_path || '').split('/').pop() || '(未紐付)';
  const snap = (c.target_snapshot || '').slice(0, 40);
  const orphanPrefix = c.orphan ? '🗑 ' : '';
  if (kind === 'note_line' || kind === 'scriptnote_line') {
    const key = `${kind}:${ref.file || ''}:${ref.lineId || ''}`;
    const label = `${orphanPrefix}${_kindLabel(kind)} · ${file}` + (snap ? ` · "${snap}"` : '');
    return { key, label };
  }
  if (kind === 'board_card') {
    const key = `board_card:${ref.file || ''}:${ref.cardId || ''}`;
    return { key, label: `${orphanPrefix}カード · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'board_line') {
    const key = `board_line:${ref.file || ''}:${ref.lineId || ''}`;
    return { key, label: `${orphanPrefix}ライン · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'sheet_cell') {
    const key = `sheet_cell:${ref.file || ''}:${ref.entryId || ''}:${ref.colId || ''}`;
    return { key, label: `${orphanPrefix}セル · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'sheet_entry') {
    const key = `sheet_entry:${ref.file || ''}:${ref.entryId || ''}`;
    return { key, label: `${orphanPrefix}トピック · ${file}` + (ref.entryId ? ` · "${ref.entryId}"` : '') };
  }
  if (kind === 'calendar_event') {
    // Audit-P1 H-6: カレンダーイベントコメントをグルーピング
    const key = `calendar_event:${ref.file || ''}:${ref.eventId || ''}`;
    return { key, label: `${orphanPrefix}イベント · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'map_feature') {
    const key = `map_feature:${ref.file || ''}:${ref.featureId || ''}`;
    return { key, label: `${orphanPrefix}地点・図形 · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'form_field') {
    const key = `form_field:${ref.file || ''}:${ref.field || ''}`;
    return { key, label: `${orphanPrefix}フォームの項目 · ${file}` + (snap ? ` · "${snap}"` : '') };
  }
  if (kind === 'text_range') {
    const cont = ref.container || null;
    const cKey = cont ? `${cont.kind}:${cont.id || cont.entryId || ''}:${cont.colId || ''}` : 'doc';
    const key = `text_range:${ref.file || ''}:${cKey}:${ref.startOffset || 0}-${ref.endOffset || 0}`;
    const snip = (ref.snippet || snap || '').slice(0, 40);
    return { key, label: `${orphanPrefix}選択範囲 · ${file}` + (snip ? ` · "${snip}"` : '') };
  }
  // none / legacy
  const key = `none:${c.id}`;
  return { key, label: `${orphanPrefix}未紐付コメント` };
}

function _kindLabel(kind) {
  return ({
    note_line: 'ノート行', scriptnote_line: 'シナリオ行',
    board_card: 'カード', sheet_cell: 'セル', text_range: '選択範囲',
    board_line: 'ライン',
    calendar_event: 'イベント',
    map_feature: '地点・図形', form_field: 'フォームの項目',
  })[kind] || kind;
}

// 1コメントの描画（本文 + 著者/時刻 + 操作ボタン）
function _buildCommentItem(c) {
  const el = document.createElement('div');
  el.style.cssText = 'padding:6px 8px;border-top:1px solid var(--border);font-size:12px;';
  if (c.resolved) el.style.opacity = '0.6';
  const time = c.created_at ? new Date(c.created_at).toLocaleString('ja') : '';
  const bodyHtml = esc(c.body || '(空)').replace(/\n/g, '<br>');
  const canDelete = _rpCanDeleteAnnotation(c);
  el.innerHTML = `
    <div style="color:var(--fg);white-space:pre-wrap;margin-bottom:4px;">${bodyHtml}</div>
    <div style="display:flex;align-items:center;gap:6px;color:var(--fg2);font-size:10px;">
      <span style="flex:1;">${esc(c.user || '')} · ${time}${c.resolved ? ' · 解決済み' : ''}${c.orphan ? ' · 孤児' : ''}${c.deleted ? ' · 削除済み' : ''}</span>
      <button class="rp-ann-edit" data-rp-ann-action="inline-edit" data-e2e-id="rp-ann-inline-edit-${esc(c.id || 'unknown')}" title="編集" aria-label="編集" style="background:transparent;border:none;cursor:pointer;color:var(--fg2);padding:2px;"><span class="ico ico-pencil" style="width:12px;height:12px;"></span></button>
      <button class="rp-ann-resolve" data-rp-ann-action="inline-resolve" data-e2e-id="rp-ann-inline-resolve-${esc(c.id || 'unknown')}" title="${c.resolved ? '未解決に戻す' : '解決にする'}" aria-label="${c.resolved ? '未解決に戻す' : '解決にする'}" style="background:transparent;border:none;cursor:pointer;color:var(--fg2);padding:2px;"><span class="ico ico-check" style="width:12px;height:12px;"></span></button>
      <button class="rp-ann-delete" data-rp-ann-action="inline-delete" data-e2e-id="rp-ann-inline-delete-${esc(c.id || 'unknown')}" title="${canDelete ? '削除' : 'ソースフォルダの管理者だけが削除できます'}" aria-label="${canDelete ? '削除' : 'ソースフォルダの管理者だけが削除できます'}" ${canDelete ? '' : 'disabled'} style="background:transparent;border:none;cursor:${canDelete ? 'pointer' : 'not-allowed'};color:var(--fg2);padding:2px;opacity:${canDelete ? '1' : '0.45'};"><span class="ico ico-trash2" style="width:12px;height:12px;"></span></button>
    </div>`;
  el.querySelector('.rp-ann-edit').addEventListener('click', (ev) => { ev.stopPropagation(); _editCommentInline(el, c); });
  el.querySelector('.rp-ann-resolve').addEventListener('click', (ev) => { ev.stopPropagation(); _toggleResolveComment(c); });
  el.querySelector('.rp-ann-delete').addEventListener('click', (ev) => { ev.stopPropagation(); _deleteComment(c); });
  return el;
}

function _rpCanDeleteAnnotation(c) {
  const file = c?.target_ref?.file || c?.target_path || '';
  const role = typeof getMyRoleForPath === 'function' ? getMyRoleForPath(file) : '';
  return role === 'owner' || role === 'admin';
}

function _editCommentInline(el, c) {
  const curBody = c.body || '';
  const ta = document.createElement('textarea');
  ta.className = 'rp-ann-inline-edit-textarea';
  ta.value = curBody;
  ta.style.cssText = 'width:100%;min-height:60px;padding:4px;font-size:12px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:3px;resize:vertical;font-family:inherit;box-sizing:border-box;';
  const bar = document.createElement('div');
  bar.className = 'rp-ann-inline-edit-actions';
  bar.style.cssText = 'display:flex;gap:4px;margin-top:4px;justify-content:flex-end;';
  bar.innerHTML = `<button class="rp-ann-cancel" data-rp-ann-inline-action="cancel" data-e2e-id="rp-ann-inline-cancel-${esc(c.id || 'unknown')}" aria-label="キャンセル" style="font-size:11px;padding:2px 8px;background:var(--bg3);color:var(--fg2);border:1px solid var(--border);border-radius:3px;cursor:pointer;">キャンセル</button>
    <button class="rp-ann-save" data-rp-ann-inline-action="save" data-e2e-id="rp-ann-inline-save-${esc(c.id || 'unknown')}" aria-label="保存" style="font-size:11px;padding:2px 8px;background:var(--accent);color:var(--ui-accent-fg, var(--ui-fg-strong));border:none;border-radius:3px;cursor:pointer;">保存</button>`;
  el.innerHTML = '';
  el.appendChild(ta);
  el.appendChild(bar);
  ta.focus();
  bar.querySelector('.rp-ann-cancel').addEventListener('click', () => loadRpAnnotationList());
  bar.querySelector('.rp-ann-save').addEventListener('click', async () => {
    try {
      const body = {
        body: ta.value,
        data: { ...(c.data || {}), type: c.type || c.data?.type || 'comment', text: ta.value },
      };
      if (typeof _putAnnotationWithHistory === 'function') {
        await _putAnnotationWithHistory(c.id, body, 'アノテート: コメント更新', c.id);
      } else {
        await apiPut('/annotations/' + encodeURIComponent(c.id), body);
      }
      _invalidateCommentBadgesFor(c);
      loadRpAnnotationList();
    } catch (e) { showStatus('保存に失敗', true); }
  });
}

// コメント対象ファイルのバッジキャッシュを無効化 + 開いているエディタのバッジを再描画
function _invalidateCommentBadgesFor(c) {
  if (typeof CommentBadges === 'undefined') return;
  const file = c?.target_ref?.file || c?.target_path || '';
  if (!file) return;
  CommentBadges.invalidate(file);
  // ノート
  try {
    const pc = document.getElementById('page-content');
    if (pc && pc.dataset.path === file) CommentBadges.refreshNote(file, pc);
  } catch {}
