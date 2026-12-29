(function () {
  'use strict';

  // Eagle風タグ管理: 階層ツリー、複数選択、D&D、自動タグプリセット、タグ検索。
  const UNCATEGORIZED_COLLAPSE_KEY = 'meldex-tag-management-uncategorized-collapsed';
  const DRAG_MIME = 'application/x-meldex-tag-tree';
  let _container = null;
  let _dragRows = [];
  let _fetchRevision = 0;
  let _scopeRevision = 0;
  let _searchRevision = 0;
  const _groupCollapseSaves = new Map();
  let _groupOrderSaving = false;
  let _catalogRefreshTimer = 0;
  let _catalogDomSyncFrame = 0;
  let _summarySyncFrame = 0;
  let _deferredSourceRefresh = false;
  let _deferredTargetSync = false;

  function isTagPanelActivelyVisible() {
    if (!_container || !_container.isConnected) return false;
    if (_container.closest?.('#mn-right-drawer:not(.open)')) return false;
    const rightPanel = typeof document !== 'undefined' ? document.getElementById('right-panel') : null;
    if (rightPanel && rightPanel.contains?.(_container)) {
      if (!rightPanel.classList?.contains('open')) return false;
      const rpContent = _container.closest?.('.rp-content') || (_container.classList?.contains('rp-content') ? _container : null);
      if (rpContent && rpContent.classList && (!rpContent.classList.contains('active') || rpContent.style?.display === 'none')) {
        return false;
      }
    }
    if (typeof _container.getClientRects === 'function' && !_container.getClientRects().length) return false;
    return true;
  }

  function flushDeferredTargetSync() {
    if (!_container) return;
    if (_deferredSourceRefresh) {
      _deferredSourceRefresh = false;
      _deferredTargetSync = false;
      render();
      void refresh(false);
      return;
    }
    if (_deferredTargetSync) {
      _deferredTargetSync = false;
      const activePanelTab = window.MeldexTagPanelTabs?.activeTab?.() || 'tag-tree';
      if (activePanelTab === 'tag-tree') {
        window.MeldexTagPanelTabs?.setTreeContext?.({
          target: currentAutoTagTarget(),
          sourceFolder: _state.sourceFolder,
          tags: _state.tags,
          mutationBlocked: _state.mutationBlocked,
          warning: _state.syncWarning,
        });
        window.MeldexTagGroupSummary?.ensure?.(() => {
          if (isTagPanelActivelyVisible()) refreshGroupSummaryCounts();
        });
        refreshGroupSummaryCounts();
      } else if (activePanelTab === 'auto-tag') {
        mountAutoTagSection(_container.querySelector('[data-tag-auto-run-section]'));
      }
    }
  }
  let _state = {
    tags: [],
    groups: [],
    presetNames: [],
    builtinPresets: [],
    selectedPresetNames: [],
    filterText: '',
    installingPresetId: '',
    builtinPresetsOpen: false,
    presetFiltersOpen: false,
    loading: false,
    error: '',
    syncWarning: '',
    mutationBlocked: false,
    conflictResolutionAvailable: false,
    conflictId: '',
    selectedKeys: [],
    anchorKey: '',
    flatRows: [],
    searchTag: null,
    searchResults: null,
    autoTagTargetPath: '',
    autoTagTargetRecursive: false,
    autoTagTargets: [],
    sourceFolder: '',
  };
  function api() { return window.MeldexGlobalTags || null; }
  function mutationContext() {
    return { sourceFolder: _state.sourceFolder, revision: _scopeRevision, api: api() };
  }
  function isMutationCurrent(context) {
    return !!context.api && context.revision === _scopeRevision
      && context.sourceFolder === _state.sourceFolder && !_state.mutationBlocked;
  }
  function sourceFolderForPath(path) {
    return String(path && window.MeldexAutoTagSourceFolder?.(path) || '').trim();
  }
  function treeScopeKey() {
    return window.MeldexTagTreeRuntime?.normalizedScopeKey?.(_state.sourceFolder)
      || String(_state.sourceFolder || '__default__');
  }
  function resetTreeRenderLimit() {
    window.MeldexTagTreeRuntime?.resetRenderLimit?.(treeScopeKey());
  }
  function ic(name, size) { return typeof lucide === 'function' ? lucide(name, size || 14) : ''; }
  function esc(value) {
    return window.MeldexEscape.html(value);
  }
  function rowKey(kind, id) { return String(kind || '') + ':' + String(id || ''); }
  function safeKeyPart(value) { return String(value || '').replace(/[^\p{L}\p{N}_:-]+/gu, '-').replace(/^-+|-+$/g, '') || 'item'; }
  function selectedSet() { return new Set(_state.selectedKeys || []); }
  function isSelected(key) { return selectedSet().has(key); }
  function isUncategorizedCollapsed() {
    try { return localStorage.getItem(UNCATEGORIZED_COLLAPSE_KEY) === '1'; } catch (_) { return false; }
  }
  function setUncategorizedCollapsed(value) {
    try { localStorage.setItem(UNCATEGORIZED_COLLAPSE_KEY, value ? '1' : '0'); } catch (_) {}
  }
  function reportError(err, fallback) {
    const msg = err && (err.userMessage || err.message) ? (err.userMessage || err.message) : (fallback || String(err || ''));
    if (typeof showStatus === 'function') showStatus(msg, true);
    return msg;
  }
  function confirmAsync(message) {
    if (typeof cfConfirm === 'function') return cfConfirm(message);
    return Promise.resolve(window.confirm(message));
  }
  function promptAsync(message, value) {
    if (typeof cfPrompt === 'function') return cfPrompt(message, value || '');
    return Promise.resolve(window.prompt(message, value || ''));
  }
  function effectiveTagColor(tag, groupsById) {
    if (api() && typeof api().effectiveTagColor === 'function') return api().effectiveTagColor(tag, groupsById);
    const groupColor = tag?.group_id && groupsById?.[tag.group_id]?.color ? String(groupsById[tag.group_id].color).trim() : '';
    const own = String(tag?.color || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(groupColor)) return groupColor;
    return /^#[0-9a-f]{6}$/i.test(own) ? own : 'var(--accent)';
  }

  const _jaCollator = typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('ja')
    : null;

  function compareByOrder(a, b) {
    return Number(a?.sort_index || 0) - Number(b?.sort_index || 0)
      || (_jaCollator
        ? _jaCollator.compare(String(a?.name || ''), String(b?.name || ''))
        : String(a?.name || '').localeCompare(String(b?.name || ''), 'ja'));
  }

  function orderedSiblingGroups(parentId) {
    const normalizedParent = parentId || null;
    return _state.groups
      .filter(group => (group.parent_id || null) === normalizedParent)
      .sort(compareByOrder);
  }

  function groupColor(group, groupsById) {
    return effectiveTagColor({ group_id: group?.id }, groupsById);
  }

  async function fetchAll() {
    if (!api()) return;
    const revision = ++_fetchRevision;
    const sourceFolder = _state.sourceFolder;
    _state.loading = true;
    _state.error = '';
    try {
      const [tagData, presetData] = await Promise.all([
        api().loadTagsCached ? api().loadTagsCached(sourceFolder) : api().loadTags(sourceFolder),
        api().loadAutoTagPresets
          ? api().loadAutoTagPresets(sourceFolder)
          : Promise.resolve({ preset_names: [], builtins: [] }),
      ]);
      if (revision !== _fetchRevision || sourceFolder !== _state.sourceFolder) return;
      _state.tags = Array.isArray(tagData?.tags) ? tagData.tags : [];
      _state.groups = Array.isArray(tagData?.groups) ? tagData.groups : [];
      _state.presetNames = Array.isArray(presetData?.preset_names)
        ? presetData.preset_names
        : (Array.isArray(tagData?.preset_names) ? tagData.preset_names : []);
      _state.builtinPresets = Array.isArray(presetData?.builtins) ? presetData.builtins : [];
      _state.syncWarning = String(tagData?.warning || '');
      _state.mutationBlocked = !!tagData?.mutation_blocked;
      _state.conflictResolutionAvailable = !!tagData?.conflict_resolution_available;
      _state.conflictId = String(tagData?.conflict_id || '');
      resetTreeRenderLimit();
      const available = new Set(_state.presetNames.map(name => String(name).toLowerCase()));
      _state.selectedPresetNames = (_state.selectedPresetNames || [])
        .filter(name => available.has(String(name).toLowerCase()));
      pruneSelection();
    } catch (err) {
      if (revision !== _fetchRevision || sourceFolder !== _state.sourceFolder) return;
      _state.error = err && (err.userMessage || err.message) ? (err.userMessage || err.message) : String(err);
    } finally {
      if (revision === _fetchRevision && sourceFolder === _state.sourceFolder) _state.loading = false;
    }
  }

  function filteredTags() {
    return window.MeldexTagPresetUI?.filteredTags?.(_state)
      || { all: _state.tags, visible: _state.tags };
  }

  function buildTreeData() {
    const filtered = filteredTags();
    const groupsById = Object.fromEntries(_state.groups.map(group => [group.id, { ...group, children: [], tags: [] }]));
    const roots = [];
    _state.groups.forEach(group => {
      const node = groupsById[group.id];
      if (group.parent_id && groupsById[group.parent_id]) groupsById[group.parent_id].children.push(node);
      else roots.push(node);
    });
    const uncategorized = [];
    filtered.visible.forEach(tag => {
      if (tag.group_id && groupsById[tag.group_id]) groupsById[tag.group_id].tags.push(tag);
      else uncategorized.push(tag);
    });
    const sortGroup = node => {
      node.children.sort(compareByOrder);
      node.tags.sort(compareByOrder);
      node.children.forEach(sortGroup);
    };
    roots.sort(compareByOrder);
    roots.forEach(sortGroup);
    uncategorized.sort(compareByOrder);
    if (_state.filterText || _state.selectedPresetNames.length || filtered.visible.length < _state.tags.length) {
      const hasContent = node => {
        node.children = node.children.filter(hasContent);
        return node.tags.length > 0 || node.children.length > 0;
      };
      for (let index = roots.length - 1; index >= 0; index -= 1) {
        if (!hasContent(roots[index])) roots.splice(index, 1);
      }
    }
    return { roots, uncategorized, groupsById, filtered };
  }

  function flattenTree(roots, uncategorized) {
    const rows = [];
    if (!isUncategorizedCollapsed()) {
      uncategorized.forEach(tag => rows.push({ key: rowKey('tag', tag.id), kind: 'tag', item: tag }));
    }
    const walk = group => {
      rows.push({ key: rowKey('group', group.id), kind: 'group', item: group });
      if (group.collapsed) return;
      group.tags.forEach(tag => rows.push({ key: rowKey('tag', tag.id), kind: 'tag', item: tag }));
      group.children.forEach(walk);
    };
    roots.forEach(walk);
    _state.flatRows = rows;
    return rows;
  }

  function pruneSelection() {
    const valid = new Set([
      ..._state.tags.map(tag => rowKey('tag', tag.id)),
      ..._state.groups.map(group => rowKey('group', group.id)),
    ]);
    _state.selectedKeys = (_state.selectedKeys || []).filter(key => valid.has(key));
    if (!valid.has(_state.anchorKey)) _state.anchorKey = _state.selectedKeys[0] || '';
  }

  function selectedRows() {
    const byKey = new Map([
      ..._state.tags.map(tag => [rowKey('tag', tag.id), { kind: 'tag', id: tag.id, item: tag }]),
      ..._state.groups.map(group => [rowKey('group', group.id), { kind: 'group', id: group.id, item: group }]),
    ]);
    return (_state.selectedKeys || []).map(key => byKey.get(key)).filter(Boolean);
  }

  function setSelectionFromEvent(event, key) {
    const keys = (_state.flatRows || []).map(row => row.key);
    if (event?.shiftKey && _state.anchorKey && keys.includes(_state.anchorKey) && keys.includes(key)) {
      const start = keys.indexOf(_state.anchorKey);
      const end = keys.indexOf(key);
      const [from, to] = start < end ? [start, end] : [end, start];
      const base = (event.ctrlKey || event.metaKey) ? selectedSet() : new Set();
      keys.slice(from, to + 1).forEach(itemKey => base.add(itemKey));
      _state.selectedKeys = Array.from(base);
    } else if (event?.ctrlKey || event?.metaKey) {
      const set = selectedSet();
      if (set.has(key)) set.delete(key);
      else set.add(key);
      _state.selectedKeys = Array.from(set);
      _state.anchorKey = key;
    } else {
      _state.selectedKeys = [key];
      _state.anchorKey = key;
    }
  }

  function applyTagFilter(tag) {
    if (!tag) return;
    if (typeof applyFolderTagFilter === 'function' && applyFolderTagFilter(tag) !== false) {
      if (typeof showStatus === 'function') showStatus('タグで絞り込み: ' + (tag.name || ''));
      return;
    }
    showSearchForTag(tag);
  }

  async function resolveDictionaryConflict(strategy, label) {
    if (!api()?.resolveTagDictionaryConflict) return;
    const context = mutationContext();
    const conflictId = _state.conflictId;
    const confirmed = await confirmAsync(
      `${label}のタグ辞書を採用しますか？\n両方の内容は競合バックアップへ保存してから統一します。`,
    );
    if (!confirmed || context.revision !== _scopeRevision || conflictId !== _state.conflictId) return;
    try {
      const result = await api().resolveTagDictionaryConflict(
        strategy,
        conflictId,
        context.sourceFolder,
      );
      if (typeof showStatus === 'function') {
        showStatus(`タグ辞書を${label}の内容へ統一しました（競合バックアップ: ${result?.backup_path || '保存済み'}）`);
      }
      await refresh(false);
    } catch (err) {
      reportError(err, 'タグ辞書の同期競合を解消できませんでした');
    }
  }

  function render() {
    if (!_container) return;
    const activePanelTab = window.MeldexTagPanelTabs?.activeTab?.() || 'tag-tree';
    const reusableAutoTagSection = _container.querySelector?.('[data-tag-auto-run-section]');
    reusableAutoTagSection?.remove();
    const reusableSearchInput = activePanelTab === 'tag-tree'
      ? _container.querySelector?.('[data-e2e-id="tag-management-filter"]')
      : null;
    const searchWasFocused = !!(reusableSearchInput && typeof document !== 'undefined' && document.activeElement === reusableSearchInput);
    const searchCaretStart = searchWasFocused ? reusableSearchInput.selectionStart : null;
    const searchCaretEnd = searchWasFocused ? reusableSearchInput.selectionEnd : null;
    reusableSearchInput?.remove();
    _container.classList.add('gb-tag-management-panel');
    _container.setAttribute('aria-label', 'タグ管理');
    _container.dataset.tagPanelView = activePanelTab;
    _container.textContent = '';
    _container.style.display = 'flex';
    _container.style.flexDirection = 'column';
    _container.style.minHeight = '0';
    window.GBOptionTargetContext?.renderHeader?.(_container);

    const panelTabs = window.MeldexTagPanelTabs?.createTabBar?.(() => render());
    if (panelTabs) _container.appendChild(panelTabs);

    const body = document.createElement('div');
    body.className = 'gb-tag-management-body';
    body.style.cssText = 'flex:1;min-height:0;overflow:auto;padding:8px;';
    body.dataset.tagPanelView = activePanelTab;
    _container.appendChild(body);
    if (_state.loading && !_state.tags.length && !_state.groups.length) {
      body.insertAdjacentHTML('beforeend', '<div class="gb-section-desc" style="padding:12px;">タグを読み込んでいます...</div>');
      return;
    }
    if (_state.error) {
      body.insertAdjacentHTML('beforeend', '<div class="gb-section-desc" style="padding:12px;color:var(--danger);">タグを読み込めませんでした: ' + esc(_state.error) + '</div>');
      body.appendChild(textButton('再試行', 'refresh-cw', () => {
        api()?.invalidateTagsCatalogCache?.(_state.sourceFolder);
        void refresh();
      }, 'tag-management-retry'));
      if (_state.error && !_state.tags.length && !_state.groups.length) return;
    }
    if (_state.syncWarning) {
      const warning = document.createElement('div');
      warning.className = 'gb-section gb-section--boxed';
      warning.dataset.e2eId = 'tag-management-sync-warning';
      warning.style.cssText = 'padding:8px;margin-bottom:8px;color:var(--warning,#d8a22e);font-size:12px;line-height:1.5;';
      warning.textContent = _state.syncWarning;
      if (
        _state.mutationBlocked
        && _state.conflictResolutionAvailable
        && api()?.resolveTagDictionaryConflict
      ) {
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;';
        actions.append(
          textButton(
            'クラウド版を採用',
            'cloud',
            () => resolveDictionaryConflict('cloud', 'クラウド版'),
            'tag-management-resolve-cloud',
          ),
          textButton(
            'デスクトップ版を採用',
            'monitor',
            () => resolveDictionaryConflict('desktop', 'デスクトップ版'),
            'tag-management-resolve-desktop',
          ),
        );
        warning.appendChild(actions);
      }
      body.appendChild(warning);
    }

    const panelControls = renderPanelControls(activePanelTab);
    if (panelControls) body.appendChild(panelControls);
    if (activePanelTab === 'auto-tag') {
      mountAutoTagSection(reusableAutoTagSection);
      if (_state.builtinPresets.length) {
        body.appendChild(window.MeldexTagPresetUI.renderBuiltinPresets({
          state: _state,
          textButton,
          safeKeyPart,
          onInstall: installBuiltinPreset,
        }));
      }
      return;
    }

    const target = currentAutoTagTarget();
    window.MeldexTagPanelTabs?.setTreeContext?.({
      target,
      sourceFolder: _state.sourceFolder,
      tags: _state.tags,
      mutationBlocked: _state.mutationBlocked,
      warning: _state.syncWarning,
    });
    body.appendChild(window.MeldexTagPanelTabs?.createTargetStatus?.() || document.createTextNode(''));
    const filterSummary = document.createElement('div');
    filterSummary.dataset.tagTreeFilterSummary = '1';
    body.appendChild(filterSummary);
    const filterControls = renderTreeFilterControls(reusableSearchInput);
    if (filterControls) body.appendChild(filterControls);
    if (searchWasFocused && reusableSearchInput?.isConnected) {
      reusableSearchInput.focus();
      if (searchCaretStart != null && reusableSearchInput.dataset?.composing !== '1') {
        try { reusableSearchInput.setSelectionRange(searchCaretStart, searchCaretEnd ?? searchCaretStart); } catch (_) {}
      }
    }
    body.appendChild(renderTreeToolbar());
    const dynamic = document.createElement('div');
    dynamic.dataset.tagTreeDynamic = '1';
    dynamic.setAttribute('role', 'tree');
    body.appendChild(dynamic);
    renderTreeDynamic(dynamic);
    bindDropTarget(dynamic, null, 'root');
    window.MeldexTagPanelTabs?.mountTree?.(body);
  }

  function syncTreeFilterControls(body, filtered) {
    const summaryHost = body?.querySelector('[data-tag-tree-filter-summary]');
    if (summaryHost) {
      summaryHost.replaceChildren(
        window.MeldexTagPresetUI?.renderFilterSummary?.(_state, filtered)
          || document.createTextNode(''),
      );
    }
    const details = body?.querySelector('[data-e2e-id="tag-management-preset-filter-section"]');
    const summary = details?.querySelector('summary');
    if (summary) {
      const selected = _state.selectedPresetNames || [];
      summary.textContent = selected.length
        ? `タグ一覧の絞り込み（${selected.join('＋')}）`
        : `タグ一覧の絞り込み（全${(_state.presetNames || []).length}プリセット）`;
    }
  }

  function renderTreeDynamic(host) {
    if (!host) return;
    window.MeldexTagGroupSummary?.ensure?.(() => {
      if (_container?.isConnected) refreshGroupSummaryCounts();
    });
    const { roots, uncategorized, groupsById, filtered } = buildTreeData();
    const flatRows = flattenTree(roots, uncategorized);
    const visibleTagCount = flatRows.filter(row => row.kind === 'tag').length;
    const runtime = window.MeldexTagTreeRuntime;
    const budget = runtime?.createBudget?.(treeScopeKey(), visibleTagCount)
      || { limit: Number.MAX_SAFE_INTEGER, total: visibleTagCount, rendered: 0, skipped: 0 };
    const build = () => {
      const fragment = document.createDocumentFragment();
      fragment.appendChild(renderBulkBar());
      fragment.appendChild(renderUncategorizedSection(uncategorized, groupsById, budget));
      roots.forEach(group => fragment.appendChild(renderGroupNode(group, groupsById, 0, budget)));
      const loadMore = runtime?.createLoadMoreButton?.(budget, () => refreshTreeContent());
      if (loadMore) fragment.appendChild(loadMore);
      if (!roots.length && !uncategorized.length) {
        const empty = document.createElement('div');
        empty.className = 'gb-section gb-section--boxed gb-tag-empty';
        empty.style.cssText = 'padding:10px;margin-top:8px;color:var(--fg2);font-size:12px;';
        empty.textContent = filtered.all.length
          ? '表示条件に一致するタグがありません。'
          : 'タグがありません。タグを追加するか、同梱プリセットを導入してください。';
        fragment.appendChild(empty);
      }
      if (_state.searchResults != null) {
        fragment.appendChild(window.MeldexTagManagementOverlays.renderSearchResults({
          results: _state.searchResults,
          tagName: _state.searchTag?.name || _state.searchTag || '',
          icon: ic,
          closeButton: () => iconButton('x', '結果を閉じる', () => {
            _state.searchTag = null;
            _state.searchResults = null;
            refreshTreeContent();
          }, '', 'tag-management-search-close'),
          emptyRow,
          onOpen: item => api()?.openTaggedTarget?.(item),
        }));
      }
      return fragment;
    };
    if (runtime?.replaceDynamic) runtime.replaceDynamic(host, build, 'tag-tree-dynamic');
    else host.replaceChildren(build());
    syncTreeFilterControls(host.closest('.gb-tag-management-body'), filtered);
  }

  function refreshTreeContent() {
    const body = _container?.querySelector('.gb-tag-management-body');
    const dynamic = body?.querySelector('[data-tag-tree-dynamic]');
    if (!dynamic) {
      render();
      return;
    }
    const scrollTop = body.scrollTop;
    renderTreeDynamic(dynamic);
    body.scrollTop = scrollTop;
    window.MeldexTagPanelTabs?.mountTree?.(body);
  }

  function normalizeAutoTagPath(value) {
    return window.MeldexTagPresetUI?.normalizeAutoTagTargetPath?.(value)
      || (typeof value === 'string' ? value.trim() : '');
  }

  function normalizeAutoTagTargets(rawTargets) {
    const seen = new Set();
    return (Array.isArray(rawTargets) ? rawTargets : []).map(item => {
      const path = normalizeAutoTagPath(item);
      const recursive = typeof item === 'object'
        ? (item?.recursive == null ? item?.type === 'folder' : !!item.recursive)
        : false;
      return { path, recursive };
    }).filter(item => {
      if (!item.path || seen.has(item.path)) return false;
      seen.add(item.path);
      return true;
    });
  }

  function currentAutoTagTarget() {
    let targets = normalizeAutoTagTargets(_state.autoTagTargets);
    if (!targets.length && _state.autoTagTargetPath) {
      targets = [{ path: _state.autoTagTargetPath, recursive: _state.autoTagTargetRecursive }];
    }
    if (!targets.length && typeof _folderSelectedItems !== 'undefined') {
      targets = normalizeAutoTagTargets(_folderSelectedItems);
    }
    if (!targets.length && typeof _folderSelected !== 'undefined' && _folderSelected?.path) {
      targets = normalizeAutoTagTargets([_folderSelected]);
    }
    if (!targets.length && typeof _folderPath !== 'undefined' && _folderPath) {
      targets = [{ path: String(_folderPath), recursive: true }];
    }
    const first = targets[0] || { path: '', recursive: false };
    return { path: first.path, recursive: first.recursive, targets };
  }

  function mountAutoTagSection(existing, force) {
    if (!_container) return;
    const target = currentAutoTagTarget();
    const section = window.MeldexTagPresetUI?.renderAutoTagExecutionSection?.({
      existing,
      path: target.path,
      recursive: target.recursive,
      targets: target.targets,
      mutationBlocked: _state.mutationBlocked,
      mutationWarning: _state.syncWarning,
      force: !!force,
    });
    if (!section) {
      existing?.remove();
      return;
    }
    const body = _container.querySelector('.gb-tag-management-body');
    if (body) body.appendChild(section);
    else _container.appendChild(section);
  }

  function setAutoTagTargets(targets) {
    const nextTargets = normalizeAutoTagTargets(targets);
    const currentSignature = JSON.stringify(normalizeAutoTagTargets(_state.autoTagTargets));
    const nextSignature = JSON.stringify(nextTargets);
    const first = nextTargets[0] || { path: '', recursive: false };
    const nextSourceFolder = first.path ? sourceFolderForPath(first.path) : '';
    const sourceChanged = nextSourceFolder !== _state.sourceFolder;
    const changed = currentSignature !== nextSignature
      || first.path !== _state.autoTagTargetPath
      || first.recursive !== _state.autoTagTargetRecursive;
    _state.autoTagTargets = nextTargets;
    _state.autoTagTargetPath = first.path;
    _state.autoTagTargetRecursive = first.recursive;
    _state.sourceFolder = nextSourceFolder;
    if (changed) window.MeldexTagGroupSummary?.invalidate?.();
    const resetButton = _container?.querySelector(
      '[data-e2e-id="tag-management-reset-target-tags"]',
    );
    if (resetButton) {
      resetButton.disabled = _state.mutationBlocked || !first.path;
    }
    if (sourceChanged) {
      _scopeRevision += 1;
      _searchRevision += 1;
      resetTreeRenderLimit();
      _fetchRevision += 1;
      _state.tags = [];
      _state.groups = [];
      _state.presetNames = [];
      _state.builtinPresets = [];
      _state.selectedPresetNames = [];
      _state.selectedKeys = [];
      _state.searchTag = null;
      _state.searchResults = null;
      _state.error = '';
      _state.syncWarning = '';
      _state.mutationBlocked = false;
      _state.conflictResolutionAvailable = false;
      _state.conflictId = '';
      _state.loading = true;
    }
    if (!_container || !changed) return;
    if (!isTagPanelActivelyVisible()) {
      if (sourceChanged) _deferredSourceRefresh = true;
      else _deferredTargetSync = true;
      return;
    }
    if (sourceChanged) {
      _deferredSourceRefresh = false;
      _deferredTargetSync = false;
      render();
      refresh(false);
      return;
    }
    _deferredTargetSync = false;
    const activePanelTab = window.MeldexTagPanelTabs?.activeTab?.() || 'tag-tree';
    if (activePanelTab === 'tag-tree') {
      window.MeldexTagPanelTabs?.setTreeContext?.({
        target: currentAutoTagTarget(),
        sourceFolder: _state.sourceFolder,
        tags: _state.tags,
        mutationBlocked: _state.mutationBlocked,
        warning: _state.syncWarning,
      });
      window.MeldexTagGroupSummary?.ensure?.(() => {
        if (isTagPanelActivelyVisible()) refreshGroupSummaryCounts();
      });
      refreshGroupSummaryCounts();
    }
    const existing = _container.querySelector('[data-tag-auto-run-section]');
    if (activePanelTab === 'auto-tag') {
      mountAutoTagSection(existing);
    }
  }

  function setAutoTagTarget(path, recursive) {
    const nextPath = normalizeAutoTagPath(path);
    setAutoTagTargets(nextPath ? [{ path: nextPath, recursive: !!recursive }] : []);
  }

  function renderTreeFilterControls(existingSearchInput) {
    return window.MeldexTagPresetUI?.renderPresetControls?.({
      state: _state,
      existingSearchInput: existingSearchInput || null,
      onFilterInput(search, event) {
        if (event?.isComposing || search?.dataset?.composing === '1') return;
        const changed = _state.filterText !== search.value;
        _state.filterText = search.value;
        if (changed) resetTreeRenderLimit();
        const caret = search.selectionStart;
        const rerender = () => {
          refreshTreeContent();
          const next = _container?.querySelector('[data-e2e-id="tag-management-filter"]');
          if (next && next !== search) {
            next.focus();
            if (caret != null) next.setSelectionRange(caret, caret);
          } else if (next && typeof document !== 'undefined' && document.activeElement !== next) {
            next.focus();
            if (caret != null) next.setSelectionRange(caret, caret);
          }
        };
        if (window.MeldexTagPanelTabs?.scheduleTreeFilterRender) {
          window.MeldexTagPanelTabs.scheduleTreeFilterRender(rerender);
        } else rerender();
      },
      onPresetToggle(name, checked) {
        const selected = new Set(_state.selectedPresetNames);
        if (checked) selected.add(name);
        else selected.delete(name);
        _state.selectedPresetNames = [...selected];
        resetTreeRenderLimit();
        refreshTreeContent();
      },
      async onManagePreset(action) {
        const context = mutationContext();
        if (!isMutationCurrent(context) || !context.api.manageAutoTagPreset) return;
        const selected = _state.selectedPresetNames[0] || _state.presetNames[0] || '標準';
        let name = '';
        let newName = '';
        if (action === 'add') {
          name = String(await promptAsync('追加するプリセット名', '') || '').trim();
          if (!name) return;
        } else if (action === 'rename') {
          name = String(await promptAsync('変更元のプリセット名', selected) || '').trim();
          if (!name) return;
          newName = String(await promptAsync('変更後のプリセット名', name) || '').trim();
          if (!newName || newName === name) return;
        } else if (action === 'delete') {
          name = String(await promptAsync('削除するプリセット名', selected) || '').trim();
          if (!name) return;
          if (!await confirmAsync(`プリセット「${name}」をすべてのタグから外しますか？`)) return;
        } else return;
        if (!isMutationCurrent(context)) return;
        const reservation = context.api.reserveTagHistory?.(`プリセット「${name}」を${action === 'add' ? '追加' : action === 'rename' ? '名称変更' : '削除'}`);
        try {
          const result = await context.api.manageAutoTagPreset(action, {
            name,
            ...(newName ? { new_name: newName } : {}),
            ...(action === 'add' && _state.selectedKeys.length ? {
              tag_ids: _state.selectedKeys.filter(k => k.startsWith('tag:')).map(k => k.slice(4)),
            } : {}),
          }, context.sourceFolder);
          const beforeTags = result?.before_tags || [];
          const beforeGroups = result?.before_groups || [];
          const afterTags = result?.tags || [];
          const afterGroups = result?.groups || [];
          reservation?.fill(
            async () => { await context.api.restoreCatalogSnapshot(beforeTags, beforeGroups, context.sourceFolder); await refresh(false); },
            async () => { await context.api.restoreCatalogSnapshot(afterTags, afterGroups, context.sourceFolder); await refresh(false); },
          );
          await refresh(false);
        } catch (err) {
          reservation?.cancel?.();
          reportError(err, 'プリセットを更新できませんでした');
        }
      },
    });
  }

  function renderPanelControls(activePanelTab) {
    const controls = document.createElement('div');
    controls.className = 'gb-tag-management-controls';
    controls.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:6px;';
    const actionRow = document.createElement('div');
    actionRow.className = 'gb-tag-management-action-row';
    actionRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;';
    if (activePanelTab === 'tag-tree' && window.isTagDictionaryEditingAvailable?.() !== false) {
      if (window.isTagDictionarySheetOpenAvailable?.() === true) {
        actionRow.appendChild(textButton('タグ辞書シート', 'table-properties', () => (
          window.ensureAutoTagDictionarySheet?.(_state.autoTagTargetPath, _state.sourceFolder)
        ), 'tag-management-open-dictionary'));
      }
      const importCsv = textButton('CSV取込', 'upload', () => (
        window.importAutoTagDictionaryCsv?.(_state.autoTagTargetPath, _state.sourceFolder)
      ), 'tag-management-import-csv');
      importCsv.disabled = _state.mutationBlocked;
      actionRow.appendChild(importCsv);
      actionRow.appendChild(textButton('CSV書出', 'download', () => (
        window.exportAutoTagDictionaryCsv?.(_state.autoTagTargetPath, _state.sourceFolder)
      ), 'tag-management-export-csv'));
    }
    if (activePanelTab === 'auto-tag' && window.isAutoTagRuntimeAvailable?.() === true) {
      const autoTagFolder = textButton('現在のフォルダを自動タグ付け', 'sparkles', () => runAutoTagForCurrentFolder(), 'tag-management-auto-tag-folder');
      autoTagFolder.disabled = _state.mutationBlocked;
      actionRow.appendChild(autoTagFolder);
    }
    if (activePanelTab === 'auto-tag' && window.isAutoTagRuntimeAvailable?.() === true && window.MeldexAutoTagJobs?.startReset) {
      const resetTags = textButton('対象のタグを一括リセット', 'tags', () => resetCurrentTargetTags(), 'tag-management-reset-target-tags');
      resetTags.disabled = _state.mutationBlocked || !currentAutoTagTarget().path;
      resetTags.classList.add('gb-btn-danger');
      actionRow.appendChild(resetTags);
    }
    if (actionRow.childElementCount) controls.appendChild(actionRow);

    if (activePanelTab !== 'tag-tree') return controls.childElementCount ? controls : null;
    return controls;
  }

  function renderTreeToolbar() {
    const toolbar = document.createElement('div');
    toolbar.className = 'gb-tag-tree-toolbar';
    toolbar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 2px 4px;';
    const label = document.createElement('strong');
    label.className = 'gb-section-title';
    label.textContent = 'タグツリー';
    const addRootItem = iconButton(
      'plus',
      'タグまたは最上位グループを追加',
      event => openAddMenu(event.currentTarget, null),
      '',
      'tag-management-add',
      { menu: true },
    );
    addRootItem.disabled = _state.mutationBlocked;
    toolbar.append(label, addRootItem);
    return toolbar;
  }

  function textButton(label, icon, onClick, role) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm gb-tag-text-btn';
    btn.innerHTML = ic(icon, 13) + ' ' + esc(label);
    btn.setAttribute('aria-label', label);
    if (role) {
      btn.dataset.e2eId = role;
      btn.dataset.tagManagementRole = role;
    }
    btn.addEventListener('click', onClick);
    return btn;
  }

  function iconButton(icon, title, onClick, tone, role, options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-xs gb-btn-quiet gb-btn-icon gb-tag-icon-btn';
    btn.style.cssText = 'min-width:28px;min-height:26px;padding:2px 6px;' + (tone === 'danger' ? 'color:var(--danger);' : '');
    btn.innerHTML = ic(icon, 13);
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (role) {
      btn.dataset.e2eId = role;
      btn.dataset.tagManagementRole = role;
    }
    if (options?.menu) {
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');
    }
    btn.addEventListener('click', event => { event.stopPropagation(); onClick(event); });
    return btn;
  }

  function renderBulkBar() {
    const bar = document.createElement('div');
    const count = _state.selectedKeys.length;
    bar.className = 'gb-tag-bulk-bar';
    bar.dataset.e2eId = 'tag-management-bulk-bar';
    bar.style.cssText = 'display:' + (count > 1 ? 'flex' : 'none') + ';align-items:center;gap:6px;margin-bottom:8px;padding:6px;background:var(--bg3);border:1px solid var(--border);border-radius:6px;';
    const label = document.createElement('span');
    label.style.cssText = 'flex:1;font-size:12px;color:var(--fg2);';
    label.textContent = count + '件選択中';
    bar.appendChild(label);
    bar.appendChild(textButton('削除', 'trash-2', onDeleteSelected, 'tag-management-bulk-delete'));
    bar.appendChild(textButton('選択解除', 'x', () => {
      _state.selectedKeys = [];
      refreshTreeContent();
    }, 'tag-management-bulk-clear'));
    return bar;
  }

  function renderUncategorizedSection(tags, groupsById, budget) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin-bottom:6px;';
    const collapsed = isUncategorizedCollapsed();
    const head = treeRowBase('group', rowKey('group', '__uncategorized__'), 0);
    head.draggable = false;
    const caret = iconButton(collapsed ? 'chevron-right' : 'chevron-down', collapsed ? '展開' : '折りたたみ', () => {
      setUncategorizedCollapsed(!collapsed);
      refreshTreeContent();
    }, '', 'tag-management-uncategorized-toggle');
    caret.style.minWidth = '22px';
    head.appendChild(caret);
    head.appendChild(rowLabel('未分類', true));
    const uncategorizedSummary = window.MeldexTagGroupSummary?.get?.(_state.tags, _state.groups, '')
      || { assigned: 0, total: tags.length };
    head.appendChild(rowCount(uncategorizedSummary.total, uncategorizedSummary.assigned, '__uncategorized__'));
    head.appendChild(iconButton('plus', '未分類にタグを追加', () => onAddTag(null), '', 'tag-management-uncategorized-add-tag'));
    bindDropTarget(head, null, 'root');
    wrap.appendChild(head);
    if (!collapsed) {
      if (!tags.length) {
        const emptyWrap = document.createElement('div');
        emptyWrap.style.marginLeft = 'var(--ui-row-indent)';
        emptyWrap.appendChild(emptyRow('タグなし'));
        wrap.appendChild(emptyWrap);
      } else {
        if (budget && budget.rendered >= budget.limit) {
          budget.skipped += tags.length;
        } else {
          const tagsGrid = document.createElement('div');
          tagsGrid.className = 'gb-tag-tree-grid';
          tagsGrid.style.marginLeft = 'var(--ui-row-indent)';
          tags.forEach(tag => {
            if (!window.MeldexTagTreeRuntime?.takeTag
              || window.MeldexTagTreeRuntime.takeTag(budget)) {
              tagsGrid.appendChild(renderTagRow(tag, groupsById));
            }
          });
          if (tagsGrid.childElementCount) wrap.appendChild(tagsGrid);
        }
      }
    }
    return wrap;
  }

  function renderGroupNode(group, groupsById, depth, budget) {
    const adminGroup = group?._dictionary_scope === 'admin';
    const wrap = document.createElement('div');
    const key = rowKey('group', group.id);
    const head = treeRowBase('group', key, depth);
    head.appendChild(iconButton(group.collapsed ? 'chevron-right' : 'chevron-down', group.collapsed ? '展開' : '折りたたみ', () => toggleGroupCollapsed(group), '', 'tag-management-group-toggle-' + safeKeyPart(group.id)));
    head.appendChild(rowLabel(group.name, true, groupColor(group, groupsById)));
    const summary = window.MeldexTagGroupSummary?.get?.(_state.tags, _state.groups, group.id)
      || { assigned: 0, total: countTagsRecursive(group) };
    head.appendChild(rowCount(summary.total, summary.assigned, group.id));
    const actions = document.createElement('span');
    actions.className = 'gb-tag-group-actions';
    const displayPreferences = window.MeldexTagDisplayPreferences;
    const explicitlyHidden = displayPreferences?.isGroupExplicitlyHidden?.(group.id, _state.sourceFolder) === true;
    if (adminGroup) {
      const marker = document.createElement('span');
      marker.className = 'gb-tag-source-marker is-admin';
      marker.textContent = '管';
      marker.title = '管理者辞書のグループ（この画面では読み取り専用）';
      marker.setAttribute('aria-label', marker.title);
      actions.appendChild(marker);
    } else actions.append(
      iconButton(
        explicitlyHidden ? 'eye-off' : 'eye',
        explicitlyHidden ? 'このタググループをメインパネルに表示' : 'このタググループをメインパネルで非表示',
        () => {
          displayPreferences?.toggleGroup?.(group.id, _state.sourceFolder);
          refreshTreeContent();
        },
        '',
        'tag-management-group-visibility-' + safeKeyPart(group.id),
      ),
      iconButton('plus', 'タグまたはサブグループを追加', event => openAddMenu(event.currentTarget, group.id), '', 'tag-management-group-add-' + safeKeyPart(group.id), { menu: true }),
      iconButton('list', 'グループの操作', event => openGroupMenu(event.currentTarget, group), '', 'tag-management-group-menu-' + safeKeyPart(group.id), { menu: true }),
    );
    head.appendChild(actions);
    head.addEventListener('click', event => {
      if (event.target.closest('button')) return;
      setSelectionFromEvent(event, key);
      refreshTreeContent();
    });
    bindRowKeyboard(head, event => {
      setSelectionFromEvent(event, key);
      refreshTreeContent();
    }, adminGroup ? null : event => openGroupMenu(event.currentTarget, group));
    if (!adminGroup) {
      bindRowMenu(head, event => openGroupMenu(event.currentTarget, group));
      bindDragSource(head, 'group', group.id);
      bindDropTarget(head, group.id, 'group');
    }
    wrap.appendChild(head);
    if (!group.collapsed) {
      // タグ用の入れ物（格子並び）と子グループ用の入れ物（全幅の縦並び）を分ける。
      // 表示順は従来どおり「タグ → 子グループ」。
      if (group.tags.length) {
        if (budget && budget.rendered >= budget.limit) {
          budget.skipped += group.tags.length;
        } else {
          const tagsGrid = document.createElement('div');
          tagsGrid.className = 'gb-tag-tree-grid';
          tagsGrid.style.marginLeft = 'var(--ui-row-indent)';
          group.tags.forEach(tag => {
            if (!window.MeldexTagTreeRuntime?.takeTag
              || window.MeldexTagTreeRuntime.takeTag(budget)) {
              tagsGrid.appendChild(renderTagRow(tag, groupsById));
            }
          });
          if (tagsGrid.childElementCount) wrap.appendChild(tagsGrid);
        }
      }
      if (group.children.length) {
        const childrenBox = document.createElement('div');
        childrenBox.style.cssText = 'margin-left:var(--ui-row-indent);display:flex;flex-direction:column;gap:2px;';
        group.children.forEach(child => childrenBox.appendChild(
          renderGroupNode(child, groupsById, depth + 1, budget),
        ));
        wrap.appendChild(childrenBox);
      }
      if (!group.tags.length && !group.children.length) {
        const emptyWrap = document.createElement('div');
        emptyWrap.style.marginLeft = 'var(--ui-row-indent)';
        emptyWrap.appendChild(emptyRow('空のグループ'));
        wrap.appendChild(emptyWrap);
      }
    }
    return wrap;
  }

  function tagChipTitle(tag) {
    const name = tag.name || '';
    const aliases = Array.isArray(tag.aliases) ? tag.aliases.filter(Boolean) : [];
    return aliases.length ? `${name} / 別名: ${aliases.join(', ')}` : name;
  }

  function renderTagRow(tag, groupsById) {
    const key = rowKey('tag', tag.id);
    const row = treeRowBase('tag', key, 0);
    row.appendChild(api()?.createTagChip?.(tag, {
      groupsById,
      compact: true,
      className: 'gb-tag-tree-chip',
      title: tagChipTitle(tag),
      dataset: {
        tagAssignmentId: String(tag?.id || ''),
        tagAssignmentName: String(tag?.name || ''),
      },
    }) || rowLabel(tag.name || '', false, effectiveTagColor(tag, groupsById)));
    const sourceCount = typeof tag.source_count === 'number' && tag.source_count > 0 ? tag.source_count : 0;
    if (sourceCount) row.appendChild(rowCount(sourceCount));
    row.appendChild(iconButton('list', 'タグの操作', event => openTagMenu(event.currentTarget, tag), '', 'tag-management-tag-menu-' + safeKeyPart(tag.id), { menu: true }));
    row.addEventListener('click', event => {
      if (event.target.closest('button')) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        setSelectionFromEvent(event, key);
        refreshTreeContent();
        return;
      }
      window.MeldexTagPanelTabs?.toggleTagAssignment?.(tag);
    });
    bindRowKeyboard(row, () => {
      window.MeldexTagPanelTabs?.toggleTagAssignment?.(tag);
    }, event => openTagMenu(event.currentTarget, tag));
    bindRowMenu(row, event => openTagMenu(event.currentTarget, tag));
    bindDragSource(row, 'tag', tag.id);
    window.MeldexTagTreeDnD?.bindTagDropTarget?.(row, tag, tagDndOptions());
    return row;
  }

  function treeRowBase(kind, key) {
    const row = document.createElement('div');
    row.className = 'gb-tag-tree-row';
    row.dataset.tagTreeKey = key;
    row.dataset.tagTreeKind = kind;
    row.dataset.e2eId = 'tag-management-row-' + safeKeyPart(key);
    row.setAttribute('role', 'treeitem');
    row.setAttribute('tabindex', '0');
    row.setAttribute('aria-selected', isSelected(key) ? 'true' : 'false');
    // 行の寸法・選択表示は共通トークン（--ui-row-*）を使う CSS 側で決める（aria-selected で切替）
    return row;
  }

  function bindRowKeyboard(row, activate, openMenuForRow) {
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        activate(event);
      } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        if (typeof openMenuForRow !== 'function') return;
        event.preventDefault();
        event.stopPropagation();
        openMenuForRow(event);
      }
    });
  }

  function bindRowMenu(row, openMenuForRow) {
    row.addEventListener('contextmenu', event => {
      if (event.target?.closest?.('button')) return;
      event.preventDefault();
      event.stopPropagation();
      openMenuForRow(event);
    });
    if (typeof addLongPressHandler === 'function') {
      addLongPressHandler(row, event => {
        if (event.target?.closest?.('button')) return;
        event.preventDefault?.();
        event.stopPropagation?.();
        openMenuForRow(event);
      });
    }
  }

  function rowLabel(text, strong, color) {
    const label = document.createElement('span');
    label.className = 'gb-tag-tree-label';
    label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg);' + (strong ? 'font-weight:600;' : '');
    if (color) {
      label.classList.add('gb-tag-tree-label--colored');
      label.style.setProperty('--gb-tag-color', color);
    }
    label.textContent = text || '';
    label.title = text || '';
    return label;
  }

  function updateRowCount(count, total, assigned) {
    if (assigned == null) {
      count.textContent = total == null ? '' : String(total);
      return count;
    }
    count.replaceChildren();
    const assignedEl = document.createElement('span');
    assignedEl.className = 'gb-tag-group-count-assigned';
    assignedEl.textContent = String(assigned);
    const separator = document.createElement('span');
    separator.textContent = '/';
    const totalEl = document.createElement('span');
    totalEl.textContent = String(total == null ? 0 : total);
    count.append(assignedEl, separator, totalEl);
    const selectedCount = typeof _folderSelectedItems !== 'undefined' && Array.isArray(_folderSelectedItems)
      ? _folderSelectedItems.filter(item => item?.path && item.type !== 'folder').length
      : 0;
    const targetDescription = selectedCount
      ? `選択中${selectedCount}件のいずれかに付いているタグ`
      : '現在のフォルダに付いているタグ';
    count.setAttribute('aria-label', `${targetDescription} ${assigned}件、グループ内 ${total == null ? 0 : total}件`);
    count.title = `${targetDescription}: ${assigned}/${total == null ? 0 : total}`;
    return count;
  }

  function rowCount(total, assigned, groupId) {
    const count = document.createElement('span');
    count.className = 'gb-section-desc gb-tag-group-count';
    if (groupId != null) count.dataset.tagGroupCountId = String(groupId);
    count.style.cssText = 'min-width:18px;text-align:right;';
    return updateRowCount(count, total, assigned);
  }

  function refreshGroupSummaryCounts() {
    const summaryApi = window.MeldexTagGroupSummary;
    if (!summaryApi?.get || !_container) return;
    _container.querySelectorAll('[data-tag-group-count-id]').forEach(count => {
      const storedId = String(count.dataset.tagGroupCountId || '');
      const groupId = storedId === '__uncategorized__' ? '' : storedId;
      const summary = summaryApi.get(_state.tags, _state.groups, groupId);
      updateRowCount(count, summary.total, summary.assigned);
    });
  }

  function emptyRow(text) {
    const div = document.createElement('div');
    div.className = 'gb-section-desc';
    div.style.cssText = 'padding:4px 8px;';
    div.textContent = '（' + text + '）';
    return div;
  }

  function countTagsRecursive(group) {
    let count = (group.tags || []).length;
    (group.children || []).forEach(child => { count += countTagsRecursive(child); });
    return count;
  }

  function bindDragSource(row, kind, id) {
    row.draggable = true;
    row.addEventListener('dragstart', event => {
      const key = rowKey(kind, id);
      if (!isSelected(key)) {
        _state.selectedKeys = [key];
        _state.anchorKey = key;
      }
      _dragRows = selectedRows().map(item => ({ kind: item.kind, id: item.id }));
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(DRAG_MIME, JSON.stringify({ items: _dragRows }));
      event.dataTransfer.setData('text/plain', _dragRows.map(item => item.id).join(','));
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      _dragRows = [];
      row.classList.remove('dragging');
      document.querySelectorAll(
        '.gb-tag-tree-row.is-drop-target, .gb-tag-tree-row.is-drop-before, .gb-tag-tree-row.is-drop-after, '
        + '.gb-tag-tree-row.is-drop-before-h, .gb-tag-tree-row.is-drop-after-h',
      ).forEach(clearDropTargetState);
    });
  }

  function clearDropTargetState(el) {
    el.classList.remove('is-drop-target', 'is-drop-before', 'is-drop-after', 'is-drop-before-h', 'is-drop-after-h');
    el.style.boxShadow = '';
    delete el.dataset.tagDropPlacement;
    delete el.dataset.tagDropAxis;
  }

  function groupDropPlacement(el, event, items, targetGroupId, targetKind) {
    if (targetKind !== 'group' || !targetGroupId) return 'inside';
    const groups = (items || []).filter(item => item?.kind === 'group' && item?.id !== targetGroupId);
    if (groups.length !== 1 || groups.length !== (items || []).length) return 'inside';
    const rect = el.getBoundingClientRect();
    if (!rect.height || !Number.isFinite(event?.clientY)) return 'inside';
    const ratio = (event.clientY - rect.top) / rect.height;
    if (ratio < 0.32) return 'before';
    if (ratio > 0.68) return 'after';
    return 'inside';
  }

  function bindDropTarget(el, targetGroupId, targetKind) {
    el.addEventListener('dragover', event => {
      const items = readDragItems(event);
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      clearDropTargetState(el);
      const placement = groupDropPlacement(el, event, items, targetGroupId, targetKind);
      el.dataset.tagDropPlacement = placement;
      el.classList.add(placement === 'before'
        ? 'is-drop-before'
        : (placement === 'after' ? 'is-drop-after' : 'is-drop-target'));
      if (placement === 'inside') el.style.boxShadow = 'inset 0 0 0 1px var(--accent)';
    });
    el.addEventListener('dragleave', () => clearDropTargetState(el));
    el.addEventListener('drop', async event => {
      const items = readDragItems(event);
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();
      const placement = el.dataset.tagDropPlacement || groupDropPlacement(el, event, items, targetGroupId, targetKind);
      clearDropTargetState(el);
      if ((placement === 'before' || placement === 'after') && items.length === 1 && items[0]?.kind === 'group') {
        await moveGroupRelative(items[0].id, targetGroupId, placement);
      } else {
        await moveItemsToGroup(items, targetGroupId || null, targetKind);
      }
    });
  }

  function readDragItems(event) {
    try {
      const raw = event?.dataTransfer?.getData?.(DRAG_MIME) || '';
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed?.items)) return parsed.items;
    } catch (_) {}
    return _dragRows || [];
  }

  function tagDndOptions() {
    return {
      getState: () => _state,
      getApi: api,
      readItems: readDragItems,
      render,
      reportError,
    };
  }

  function groupUpdatesForParent(items, targetGroupId) {
    const targetParentId = targetGroupId || null;
    const movingIds = new Set(
      (items || [])
        .filter(item => item?.kind === 'group' && item?.id)
        .map(item => String(item.id)),
    );
    if (!movingIds.size || (targetGroupId && movingIds.has(String(targetGroupId)))) return [];
    const movingGroups = _state.groups
      .filter(group => movingIds.has(String(group.id)))
      .sort(compareByOrder);
    if (movingGroups.length !== movingIds.size) return [];
    if (movingGroups.some(group => wouldCreateGroupCycle(group.id, targetParentId))) return null;
    const siblings = orderedSiblingGroups(targetParentId)
      .filter(group => !movingIds.has(String(group.id)));
    siblings.push(...movingGroups);
    return siblings.map((group, index) => ({
      id: group.id,
      parent_id: targetParentId,
      sort_index: (index + 1) * 10,
    })).filter(update => {
      const current = _state.groups.find(group => group.id === update.id);
      return (current?.parent_id || null) !== targetParentId
        || Number(current?.sort_index || 0) !== update.sort_index;
    });
  }

  async function moveGroupsToParent(items, targetGroupId) {
    if (!api() || _state.mutationBlocked || _groupOrderSaving) return false;
    const updates = groupUpdatesForParent(items, targetGroupId);
    if (updates === null) {
      if (typeof showStatus === 'function') showStatus('子グループの階層へは移動できません', true);
      return false;
    }
    if (!updates.length) return false;
    const sourceFolder = _state.sourceFolder;
    const previousGroups = _state.groups.map(group => ({ ...group }));
    const previousById = new Map(previousGroups.map(group => [String(group.id), group]));
    const revertUpdates = updates.map(update => {
      const prev = previousById.get(String(update.id));
      return {
        id: update.id,
        parent_id: prev?.parent_id || null,
        sort_index: Number(prev?.sort_index || 0),
      };
    });
    const reservation = api().reserveTagHistory?.('タググループの所属階層と表示順を変更');
    const updatesById = new Map(updates.map(update => [String(update.id), update]));
    _state.groups = _state.groups.map(group => {
      const update = updatesById.get(String(group.id));
      return update ? { ...group, ...update } : group;
    });
    _groupOrderSaving = true;
    render();
    try {
      const result = await api().updateGroupOrder(updates, sourceFolder);
      reservation?.fill(
        async () => { await api().updateGroupOrder(revertUpdates, sourceFolder); await refresh(false); },
        async () => { await api().updateGroupOrder(updates, sourceFolder); await refresh(false); },
      );
      if (sourceFolder !== _state.sourceFolder) return true;
      if (Array.isArray(result?.tags)) _state.tags = result.tags;
      if (Array.isArray(result?.groups)) _state.groups = result.groups;
      render();
      if (typeof showStatus === 'function') showStatus('タググループの所属階層と表示順を保存しました');
      return true;
    } catch (error) {
      reservation?.cancel?.();
      if (sourceFolder === _state.sourceFolder) {
        _state.groups = previousGroups;
        render();
        reportError(error, 'タググループの所属階層と表示順を保存できませんでした');
      }
      return false;
    } finally {
      _groupOrderSaving = false;
    }
  }

  async function moveItemsToGroup(items, targetGroupId) {
    if (!api()) return;
    const unique = [];
    const seen = new Set();
    (items || []).forEach(item => {
      const key = rowKey(item.kind, item.id);
      if (!item.kind || !item.id || seen.has(key)) return;
      seen.add(key);
      unique.push(item);
    });
    if (
      unique.length
      && unique.every(item => item.kind === 'tag')
      && window.MeldexTagTreeDnD?.moveTagsToGroup
    ) {
      await window.MeldexTagTreeDnD.moveTagsToGroup(unique, targetGroupId, tagDndOptions());
      return;
    }
    if (unique.length && unique.every(item => item.kind === 'group')) {
      await moveGroupsToParent(unique, targetGroupId);
      return;
    }
    if (unique.length && typeof showStatus === 'function') {
      showStatus('タグとタググループは同時に移動できません', true);
    }
  }

  function wouldCreateGroupCycle(groupId, nextParentId) {
    const byId = Object.fromEntries(_state.groups.map(group => [group.id, group]));
    const seen = new Set();
    let cursor = nextParentId || null;
    while (cursor && !seen.has(cursor)) {
      if (cursor === groupId) return true;
      seen.add(cursor);
      cursor = byId[cursor]?.parent_id || null;
    }
    return false;
  }

  async function moveGroupRelative(groupId, targetGroupId, placement) {
    if (!api() || _state.mutationBlocked || _groupOrderSaving || groupId === targetGroupId) return;
    const sourceFolder = _state.sourceFolder;
    const group = _state.groups.find(item => item.id === groupId);
    const target = _state.groups.find(item => item.id === targetGroupId);
    if (!group || !target) return;
    const nextParentId = target.parent_id || null;
    if (wouldCreateGroupCycle(group.id, nextParentId)) {
      if (typeof showStatus === 'function') showStatus('子グループの階層へは移動できません', true);
      return;
    }
    const siblings = orderedSiblingGroups(nextParentId).filter(item => item.id !== group.id);
    const targetIndex = siblings.findIndex(item => item.id === target.id);
    if (targetIndex < 0) return;
    siblings.splice(targetIndex + (placement === 'after' ? 1 : 0), 0, group);
    const previousGroups = _state.groups.map(item => ({ ...item }));
    const previousById = new Map(previousGroups.map(item => [String(item.id), item]));
    const groupsById = new Map(_state.groups.map(item => [item.id, item]));
    const updates = [];
    for (let index = 0; index < siblings.length; index += 1) {
      const sibling = siblings[index];
      const sortIndex = (index + 1) * 10;
      const patch = {};
      if ((sibling.parent_id || null) !== nextParentId) patch.parent_id = nextParentId;
      if (Number(sibling.sort_index || 0) !== sortIndex) patch.sort_index = sortIndex;
      if (Object.keys(patch).length) {
        updates.push({ id: sibling.id, ...patch });
        Object.assign(groupsById.get(sibling.id), patch);
      }
    }
    if (!updates.length) return;
    const revertUpdates = updates.map(update => {
      const prev = previousById.get(String(update.id));
      const revert = { id: update.id };
      if (Object.prototype.hasOwnProperty.call(update, 'parent_id')) revert.parent_id = prev?.parent_id || null;
      if (Object.prototype.hasOwnProperty.call(update, 'sort_index')) revert.sort_index = Number(prev?.sort_index || 0);
      return revert;
    });
    const reservation = api().reserveTagHistory?.('タググループの表示順を変更');
    _groupOrderSaving = true;
    _state.error = '';
    render();
    try {
      const result = await api().updateGroupOrder(updates, sourceFolder);
      reservation?.fill(
        async () => { await api().updateGroupOrder(revertUpdates, sourceFolder); await refresh(false); },
        async () => { await api().updateGroupOrder(updates, sourceFolder); await refresh(false); },
      );
      if (sourceFolder !== _state.sourceFolder) return;
      if (Array.isArray(result?.tags)) _state.tags = result.tags;
      if (Array.isArray(result?.groups)) _state.groups = result.groups;
      render();
      if (typeof showStatus === 'function') showStatus('タググループの表示順を保存しました');
    } catch (err) {
      reservation?.cancel?.();
      if (sourceFolder !== _state.sourceFolder) return;
      _state.groups = previousGroups;
      render();
      reportError(err, 'タググループの表示順を保存できませんでした');
    } finally {
      _groupOrderSaving = false;
    }
  }

  async function toggleGroupCollapsed(group) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const current = _state.groups.find(item => String(item?.id) === String(group?.id));
    const previous = !!(current || group)?.collapsed;
    const next = !previous;
    if (current) current.collapsed = next;
    group.collapsed = next;
    refreshTreeContent();
    const key = `${context.revision}:${group.id}`;
    const entry = _groupCollapseSaves.get(key) || { tail: Promise.resolve(), savedCollapsed: previous };
    _groupCollapseSaves.set(key, entry);
    const request = entry.tail.then(async () => {
      if (!isMutationCurrent(context)) return;
      try {
        const saved = await context.api.updateGroup(group.id, { collapsed: next }, context.sourceFolder);
        entry.savedCollapsed = saved?.collapsed == null ? next : !!saved.collapsed;
        if (!isMutationCurrent(context) || entry.tail !== request) return;
        const target = _state.groups.find(item => String(item?.id) === String(group.id)) || group;
        if (saved) Object.assign(target, saved);
        target.collapsed = entry.savedCollapsed;
        refreshTreeContent();
      } catch (err) {
        if (!isMutationCurrent(context)) return;
        if (entry.tail === request) {
          const target = _state.groups.find(item => String(item?.id) === String(group.id)) || group;
          target.collapsed = entry.savedCollapsed;
          refreshTreeContent();
        }
        reportError(err, 'グループを更新できませんでした');
      }
    }).finally(() => {
      if (entry.tail === request) _groupCollapseSaves.delete(key);
    });
    entry.tail = request;
    await request;
  }

  function groupPath(groupId) {
    const byId = new Map(_state.groups.map(group => [String(group.id), group]));
    const names = [];
    const seen = new Set();
    let cursor = String(groupId || '');
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const group = byId.get(cursor);
      if (!group) break;
      names.push(String(group.name || ''));
      cursor = String(group.parent_id || '');
    }
    return names.reverse().filter(Boolean).join(' > ');
  }

  function currentCatalogCandidates(kind) {
    if (kind === 'group') {
      return _state.groups.map(group => ({
        id: group.id,
        kind: 'group',
        name: group.name,
        aliases: [],
        group_path: groupPath(group.id),
      }));
    }
    return _state.tags.map(tag => ({
      id: tag.id,
      kind: 'tag',
      name: tag.name,
      aliases: tag.aliases || [],
      group_path: groupPath(tag.group_id),
    }));
  }

  async function addChoice(kind, defaultValue) {
    const suggestions = window.MeldexTagCatalogSuggestions;
    if (typeof suggestions?.open === 'function') {
      return suggestions.open({
        kind,
        defaultValue,
        current: currentCatalogCandidates(kind),
        sourceFolder: _state.sourceFolder,
        restoreFocus: document.activeElement,
      });
    }
    const label = kind === 'group' ? 'グループ名' : 'タグ名';
    const value = await promptAsync(label, defaultValue);
    return String(value || '').trim()
      ? { action: 'custom', value: String(value).trim() }
      : null;
  }

  function focusExistingChoice(choice) {
    const item = choice?.item;
    if (!item?.id) return;
    _state.selectedKeys = [rowKey(item.kind, item.id)];
    _state.anchorKey = _state.selectedKeys[0];
    refreshTreeContent();
    if (typeof showStatus === 'function') {
      showStatus(`「${item.name}」は現在のタグ辞書にあります`);
    }
  }

  async function onAddGroup(parentId) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    try {
      const choice = await addChoice(
        'group',
        uniqueName('新しいグループ', _state.groups.filter(g => (g.parent_id || null) === (parentId || null)).map(g => g.name)),
      );
      if (!choice || !isMutationCurrent(context)) return;
      if (choice.action === 'existing') {
        focusExistingChoice(choice);
        return;
      }
      if (choice.action === 'external') {
        await context.api.materializeExternalSuggestion(choice.item, context.sourceFolder);
      } else {
        const reservation = context.api.reserveTagHistory?.(`グループ「${choice.value}」を追加`);
        try {
          const created = await context.api.createGroup({ name: choice.value, parent_id: parentId || null }, context.sourceFolder);
          let groupId = created?.group?.id || '';
          reservation?.fill(
            async () => { if (groupId) await context.api.deleteGroup(groupId, context.sourceFolder); await refresh(false); },
            async () => {
              const restored = await context.api.createGroup({ name: choice.value, parent_id: parentId || null }, context.sourceFolder);
              groupId = restored?.group?.id || groupId;
              await refresh(false);
            },
          );
        } catch (err) { reservation?.cancel?.(); throw err; }
      }
      await refresh(false);
    } catch (err) {
      reportError(err, 'グループを追加できませんでした');
    }
  }

  async function onAddTag(groupId) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    try {
      const choice = await addChoice(
        'tag',
        uniqueName('新しいタグ', _state.tags.map(t => t.name)),
      );
      if (!choice || !isMutationCurrent(context)) return;
      if (choice.action === 'existing') {
        focusExistingChoice(choice);
        return;
      }
      if (choice.action === 'external') {
        await context.api.materializeExternalSuggestion(choice.item, context.sourceFolder);
      } else {
        const reservation = context.api.reserveTagHistory?.(`タグ「${choice.value}」を追加`);
        try {
          const created = await context.api.createTag({ name: choice.value, group_id: groupId || null }, context.sourceFolder);
          let tagId = created?.tag?.id || '';
          reservation?.fill(
            async () => { if (tagId) await context.api.deleteTag(tagId, context.sourceFolder); await refresh(false); },
            async () => {
              const restored = await context.api.createTag({ name: choice.value, group_id: groupId || null }, context.sourceFolder);
              tagId = restored?.tag?.id || tagId;
              await refresh(false);
            },
          );
        } catch (err) { reservation?.cancel?.(); throw err; }
      }
      await refresh(false);
    } catch (err) {
      reportError(err, 'タグを追加できませんでした');
    }
  }

  function uniqueName(base, names) {
    const used = new Set((names || []).map(name => String(name || '').toLowerCase()));
    let name = base;
    let index = 2;
    while (used.has(name.toLowerCase())) {
      name = base + ' ' + index;
      index += 1;
    }
    return name;
  }

  async function promptRenameGroup(group) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = group.name || '';
    const next = await promptAsync('グループ名', prev);
    const trimmed = String(next || '').trim();
    if (!trimmed || trimmed === prev || !isMutationCurrent(context)) return;
    const reservation = context.api.reserveTagHistory?.(`グループ名「${prev}」を変更`);
    try {
      await context.api.updateGroup(group.id, { name: trimmed }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateGroup(group.id, { name: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateGroup(group.id, { name: trimmed }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'グループ名を変更できませんでした'); }
  }

  async function promptColorGroup(group) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = String(group.color || '').trim();
    const next = await promptAsync('グループの色 (#RRGGBB / 空欄で解除)', prev || '#00b894');
    if (next == null || !isMutationCurrent(context)) return;
    const trimmed = String(next || '').trim();
    const reservation = context.api.reserveTagHistory?.(`グループ「${group.name}」の色を変更`);
    try {
      await context.api.updateGroup(group.id, { color: trimmed }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateGroup(group.id, { color: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateGroup(group.id, { color: trimmed }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, '色を変更できませんでした'); }
  }

  async function promptRenameTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = tag.name || '';
    const next = await promptAsync('タグ名', prev);
    const trimmed = String(next || '').trim();
    if (!trimmed || trimmed === prev || !isMutationCurrent(context)) return;
    const reservation = context.api.reserveTagHistory?.(`タグ名「${prev}」を変更`);
    try {
      await context.api.updateTag(tag.id, { name: trimmed }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateTag(tag.id, { name: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateTag(tag.id, { name: trimmed }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'タグ名を変更できませんでした'); }
  }

  async function promptAliasesTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const current = Array.isArray(tag.aliases) ? tag.aliases.join(', ') : '';
    const next = await promptAsync('別名（カンマまたは改行で区切ります）', current);
    if (next == null || !isMutationCurrent(context)) return;
    const nextStr = String(next || '');
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」の別名を変更`);
    try {
      await context.api.updateTag(tag.id, { aliases: nextStr }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateTag(tag.id, { aliases: current }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateTag(tag.id, { aliases: nextStr }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) {
      reservation?.cancel?.();
      reportError(err, '別名を更新できませんでした');
    }
  }

  async function toggleAutoAssignTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = !!tag.auto_assign;
    const next = !prev;
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」の自動付与を変更`);
    try {
      await context.api.updateTag(tag.id, { auto_assign: next }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateTag(tag.id, { auto_assign: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateTag(tag.id, { auto_assign: next }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
      if (typeof showStatus === 'function') {
        showStatus(prev ? '自動付与の許可を外しました' : '自動付与を許可しました');
      }
    } catch (err) {
      reservation?.cancel?.();
      reportError(err, '自動付与の設定を更新できませんでした');
    }
  }

  async function onDeleteGroup(group) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    if (!await confirmAsync('グループ「' + group.name + '」を削除しますか？\n直下のタグは未分類に戻ります。')) return;
    if (!isMutationCurrent(context)) return;
    const snap = { name: group.name, parent_id: group.parent_id || null, color: group.color || '' };
    let currentId = group.id;
    const reservation = context.api.reserveTagHistory?.(`グループ「${group.name}」を削除`);
    try {
      await context.api.deleteGroup(currentId, context.sourceFolder);
      reservation?.fill(
        async () => {
          const restored = await context.api.createGroup(snap, context.sourceFolder);
          currentId = restored?.group?.id || currentId;
          await refresh(false);
        },
        async () => { await context.api.deleteGroup(currentId, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'グループを削除できませんでした'); }
  }

  async function onDeleteTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const duplicateMessage = tag?._dictionary_scope === 'duplicate'
      ? '\n自分の分だけ削除します。管理者タグとしては残るため、表示は残ります。'
      : '\nこのタグを付けたファイルからもタグが外れます。';
    if (!await confirmAsync('タグ「' + tag.name + '」を削除しますか？' + duplicateMessage)) return;
    if (!isMutationCurrent(context)) return;
    const snap = { name: tag.name, group_id: tag.group_id || null, color: tag.color || '', aliases: tag.aliases || [] };
    let currentId = tag.id;
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」を削除`);
    try {
      await context.api.deleteTag(currentId, context.sourceFolder);
      reservation?.fill(
        async () => {
          const restored = await context.api.createTag(snap, context.sourceFolder);
          currentId = restored?.tag?.id || currentId;
          await refresh(false);
        },
        async () => { await context.api.deleteTag(currentId, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'タグを削除できませんでした'); }
  }

  async function promptColorTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = String(tag.color || '').trim();
    const next = await promptAsync('タグの色 (#RRGGBB / 空欄で解除)', prev || '#00b894');
    if (next == null || !isMutationCurrent(context)) return;
    const trimmed = String(next || '').trim();
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」の色を変更`);
    try {
      await context.api.updateTag(tag.id, { color: trimmed }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateTag(tag.id, { color: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateTag(tag.id, { color: trimmed }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'タグの色を変更できませんでした'); }
  }

  async function promptDescriptionTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const prev = String(tag.description || '');
    const next = await promptAsync('タグの説明', prev);
    if (next == null || !isMutationCurrent(context)) return;
    const nextStr = String(next);
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」の説明を変更`);
    try {
      await context.api.updateTag(tag.id, { description: nextStr }, context.sourceFolder);
      reservation?.fill(
        async () => { await context.api.updateTag(tag.id, { description: prev }, context.sourceFolder); await refresh(false); },
        async () => { await context.api.updateTag(tag.id, { description: nextStr }, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'タグの説明を更新できませんでした'); }
  }

  async function promptMergeTag(tag) {
    const context = mutationContext();
    if (!isMutationCurrent(context) || !context.api.mergeTag) return;
    const candidates = _state.tags.filter(item => String(item.id) !== String(tag.id));
    if (!candidates.length) {
      if (typeof showStatus === 'function') showStatus('統合先のタグがありません', true);
      return;
    }
    const targetName = await promptAsync('統合先のタグ名またはID', candidates[0].name || '');
    const query = String(targetName || '').trim();
    if (!query || !isMutationCurrent(context)) return;
    const target = candidates.find(item => String(item.id) === query || String(item.name || '').toLowerCase() === query.toLowerCase());
    if (!target) {
      if (typeof showStatus === 'function') showStatus('統合先のタグが見つかりません', true);
      return;
    }
    const reservation = context.api.reserveTagHistory?.(`タグ「${tag.name}」を「${target.name}」へ統合`);
    try {
      const merged = await context.api.mergeTag(tag.id, target.id, context.sourceFolder);
      const snapshot = {
        source_snapshot: merged?.source_snapshot,
        target_before: merged?.target_before,
        affected: merged?.affected || {},
      };
      reservation?.fill(
        async () => { await context.api.restoreMergedTag(snapshot, context.sourceFolder); await refresh(false); },
        async () => { await context.api.mergeTag(tag.id, target.id, context.sourceFolder); await refresh(false); },
      );
      await refresh(false);
    } catch (err) { reservation?.cancel?.(); reportError(err, 'タグを統合できませんでした'); }
  }

  async function onDeleteSelected() {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const rows = selectedRows();
    if (!rows.length) return;
    if (!await confirmAsync(rows.length + '件のタグ/グループを削除しますか？')) return;
    if (!isMutationCurrent(context)) return;
    const beforeTags = _state.tags.map(item => structuredClone(item));
    const beforeGroups = _state.groups.map(item => structuredClone(item));
    const reservation = context.api.restoreCatalogSnapshot
      ? context.api.reserveTagHistory?.(`${rows.length}件のタグ/グループを削除`)
      : null;
    let failed = 0;
    const failedKeys = [];
    for (const row of rows.filter(item => item.kind === 'tag')) {
      try { await context.api.deleteTag(row.id, context.sourceFolder); }
      catch (_) { failed += 1; failedKeys.push(rowKey(row.kind, row.id)); }
    }
    for (const row of rows.filter(item => item.kind === 'group')) {
      try { await context.api.deleteGroup(row.id, context.sourceFolder); }
      catch (_) { failed += 1; failedKeys.push(rowKey(row.kind, row.id)); }
    }
    if (!isMutationCurrent(context)) { reservation?.cancel?.(); return; }
    _state.selectedKeys = failedKeys;
    await refresh(false);
    if (failed < rows.length && reservation) {
      const afterTags = _state.tags.map(item => structuredClone(item));
      const afterGroups = _state.groups.map(item => structuredClone(item));
      reservation.fill(
        async () => { await context.api.restoreCatalogSnapshot(beforeTags, beforeGroups, context.sourceFolder); await refresh(false); },
        async () => { await context.api.restoreCatalogSnapshot(afterTags, afterGroups, context.sourceFolder); await refresh(false); },
      );
    } else {
      reservation?.cancel?.();
    }
    if (typeof showStatus === 'function') showStatus(rows.length - failed + '件を削除しました' + (failed ? '（' + failed + '件失敗）' : ''), failed > 0);
  }

  function openAddMenu(anchor, groupId) {
    const items = [
      ['tag', 'タグを追加', () => onAddTag(groupId)],
      ['folder-plus', groupId ? 'サブグループを追加' : '最上位グループを追加', () => onAddGroup(groupId)],
    ];
    if (!groupId && window.MeldexAdminTagDictionary?.roleState?.().canManage) {
      items.push(['shield-plus', '管理者タグを追加', () => onAddAdminTag()]);
    }
    window.MeldexTagManagementOverlays.openMenu(anchor, items, { icon: ic, escapeHtml: esc, safeKey: safeKeyPart });
  }

  async function onAddAdminTag() {
    const name = String(await promptAsync('管理者タグ名', '') || '').trim();
    if (!name) return;
    try {
      await window.MeldexAdminTagDictionary.createTag({ name });
      api()?.invalidateTagsCatalogCache?.(_state.sourceFolder);
      await refresh(false);
    } catch (err) { reportError(err, '管理者タグを追加できませんでした'); }
  }

  function openGroupMenu(anchor, group) {
    window.MeldexTagManagementOverlays.openMenu(anchor, [
      ['pencil', '名前を変更', () => promptRenameGroup(group)],
      ['palette', '色を変更', () => promptColorGroup(group)],
      ['trash-2', '削除', () => onDeleteGroup(group), true],
    ], { icon: ic, escapeHtml: esc, safeKey: safeKeyPart });
  }

  function openTagMenu(anchor, tag) {
    const base = [
      ['filter', '現在のフォルダをこのタグで絞り込み', () => applyTagFilter(tag)],
      ['search', 'このタグの項目を全検索', () => showSearchForTag(tag)],
    ];
    const adminOnly = tag?._dictionary_scope === 'admin';
    if (adminOnly && !window.MeldexAdminTagDictionary?.roleState?.().canManage) {
      base.push(['shield', '管理者タグ（読み取り専用）', () => {
        if (typeof showStatus === 'function') showStatus('管理者タグを編集・削除できるのはowner／adminだけです');
      }]);
    } else {
      base.push(
        ['pencil', '名前を変更', () => promptRenameTag(tag)],
        ['palette', '色を変更', () => promptColorTag(tag)],
        ['file-text', '説明を編集', () => promptDescriptionTag(tag)],
        ['languages', '別名を編集', () => promptAliasesTag(tag)],
        ['git-merge', '他のタグへ統合', () => promptMergeTag(tag)],
        ['sparkles', tag.auto_assign ? '自動付与の許可を外す' : '自動付与を許可', () => toggleAutoAssignTag(tag)],
        ['trash-2', '削除', () => onDeleteTag(tag), true],
      );
    }
    window.MeldexTagManagementOverlays.openMenu(anchor, base, { icon: ic, escapeHtml: esc, safeKey: safeKeyPart });
  }

  async function showSearchForTag(tag) {
    if (!api()) return;
    const revision = ++_searchRevision;
    const sourceFolder = _state.sourceFolder;
    try {
      _state.searchTag = tag;
      _state.searchResults = [];
      render();
      window.MeldexTagManagementOverlays.scrollSearchResultsIntoView(_container);
      const data = await api().searchByTag(tag, sourceFolder);
      if (revision !== _searchRevision || sourceFolder !== _state.sourceFolder || _state.searchTag !== tag) return;
      _state.searchResults = Array.isArray(data?.results) ? data.results : [];
      render();
      window.MeldexTagManagementOverlays.scrollSearchResultsIntoView(_container);
    } catch (err) {
      if (revision !== _searchRevision || sourceFolder !== _state.sourceFolder || _state.searchTag !== tag) return;
      _state.searchResults = [];
      reportError(err, 'タグ検索に失敗しました');
      render();
    }
  }

  async function installBuiltinPreset(item) {
    if (!item?.id || _state.installingPresetId) return;
    const sourceFolder = _state.sourceFolder;
    _state.installingPresetId = item.id;
    render();
    try {
      const payload = sourceFolder ? { source_folder: sourceFolder } : {};
      const startPath = '/auto-tag/presets/' + encodeURIComponent(item.id) + '/install';
      const result = typeof runBackgroundJob === 'function'
        ? await runBackgroundJob(startPath, payload, {
          onProgress(progress) {
            if (typeof showStatus === 'function' && progress?.message) showStatus(progress.message);
          },
        })
        : await api()?.installAutoTagPreset?.(item.id, {}, sourceFolder);
      api()?.invalidateTagsCatalogCache?.(sourceFolder);
      window.invalidateAutoTagBundleCache?.();
      await refresh(false);
      if (typeof showStatus === 'function') {
        showStatus(result?.message || `「${item.name}」を自動タグ辞書へ統合しました`);
      }
    } catch (error) {
      reportError(error, `「${item.name}」を導入できませんでした`);
    } finally {
      _state.installingPresetId = '';
      render();
    }
  }

  async function runAutoTagForCurrentFolder() {
    const path = typeof _folderPath !== 'undefined' ? _folderPath : '';
    const sourceFolder = _state.sourceFolder || sourceFolderForPath(path);
    return window.MeldexTagPresetUI?.runAutoTagForFolder?.(path, {
      confirmAsync,
      api: () => ({
        autoTag: payload => api().autoTag({
          ...(payload || {}),
          ...(sourceFolder ? { source_folder: sourceFolder } : {}),
        }),
      }),
      refresh,
      reportError,
    });
  }

  async function resetCurrentTargetTags() {
    const context = mutationContext();
    if (!isMutationCurrent(context)) return;
    const target = currentAutoTagTarget();
    if (!target.path || !target.targets.length) {
      if (typeof showStatus === 'function') showStatus('ファイルまたはフォルダを選択してください', true);
      return;
    }
    const label = target.targets.length > 1
      ? `${target.targets.length.toLocaleString('ja-JP')}件の選択項目`
      : (target.recursive ? 'フォルダ内すべてのファイル' : '選択ファイル');
    const message = `${label}から、手動タグと自動タグを含むすべてのタグを外します。\nこの操作は元に戻せません。続行しますか？`;
    const confirmed = typeof cfConfirm === 'function'
      ? await cfConfirm(message, { danger: true, okLabel: 'すべて外す' })
      : window.confirm(message);
    if (!confirmed || !isMutationCurrent(context)) return;
    const targetPayload = target.targets.length > 1
      ? { targets: target.targets, label }
      : { path: target.path, recursive: target.recursive, label };
    try {
      await window.MeldexAutoTagJobs.startReset({
        ...targetPayload,
        source_folder: context.sourceFolder || sourceFolderForPath(target.path),
        reset_mode: 'all',
      }, { label });
    } catch (error) {
      reportError(error, 'タグの一括リセットを開始できませんでした');
    }
  }

  function _scheduleFrame(callback) {
    if (typeof requestAnimationFrame === 'function') return { raf: true, id: requestAnimationFrame(callback) };
    return { raf: false, id: setTimeout(callback, 0) };
  }

  function _cancelFrame(handle) {
    if (!handle) return;
    if (handle.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle.id);
    else clearTimeout(handle.id);
  }

  function _syncVisibleCatalogDom() {
    if (!isTagPanelActivelyVisible()) {
      _deferredSourceRefresh = true;
      return;
    }
    const activePanelTab = window.MeldexTagPanelTabs?.activeTab?.() || 'tag-tree';
    if (
      activePanelTab === 'tag-tree'
      && !_state.error
      && !_state.syncWarning
      && _container?.querySelector?.('.gb-tag-management-body [data-tag-tree-dynamic]')
    ) {
      window.MeldexTagPanelTabs?.setTreeContext?.({
        target: currentAutoTagTarget(),
        sourceFolder: _state.sourceFolder,
        tags: _state.tags,
        mutationBlocked: _state.mutationBlocked,
        warning: _state.syncWarning,
      });
      refreshTreeContent();
      return;
    }
    render();
  }

  function _scheduleCatalogDomSync() {
    if (_catalogDomSyncFrame) return;
    _catalogDomSyncFrame = _scheduleFrame(() => {
      _catalogDomSyncFrame = 0;
      _syncVisibleCatalogDom();
    });
  }

  async function refresh(showLoading) {
    _cancelFrame(_catalogDomSyncFrame);
    _catalogDomSyncFrame = 0;
    if (showLoading !== false) {
      _state.loading = true;
      render();
    }
    await fetchAll();
    render();
  }

  function handleTagDictionaryChanged(event) {
    const detail = event?.detail || {};
    const changedSource = String(detail.source_folder || '').trim();
    if (changedSource !== String(_state.sourceFolder || '').trim()) return;
    if (Array.isArray(detail.result?.tags) && Array.isArray(detail.result?.groups)) {
      _state.tags = detail.result.tags;
      _state.groups = detail.result.groups;
      pruneSelection();
      if (!isTagPanelActivelyVisible()) {
        _deferredSourceRefresh = true;
        return;
      }
      _scheduleCatalogDomSync();
      return;
    }
    clearTimeout(_catalogRefreshTimer);
    _catalogRefreshTimer = setTimeout(() => {
      _catalogRefreshTimer = 0;
      void refresh(false);
    }, 80);
  }

  function handleTagSummaryChanged() {
    window.MeldexTagGroupSummary?.invalidate?.();
    if (!isTagPanelActivelyVisible()) {
      _deferredTargetSync = true;
      return;
    }
    if (_summarySyncFrame) return;
    _summarySyncFrame = _scheduleFrame(() => {
      _summarySyncFrame = 0;
      if (!isTagPanelActivelyVisible()) {
        _deferredTargetSync = true;
        return;
      }
      window.MeldexTagGroupSummary?.ensure?.(() => {
        if (isTagPanelActivelyVisible()) refreshGroupSummaryCounts();
      });
      refreshGroupSummaryCounts();
    });
  }

  function renderTagManagementTab(container, options) {
    const nextContainer = container || null;
    const canReuse = !options?.force
      && nextContainer === _container
      && nextContainer?.dataset?.tagManagementMounted === '1'
      && !!nextContainer.querySelector?.('.gb-tag-management-body');
    _container = nextContainer;
    if (!_container) return;
    if (canReuse) {
      if (_deferredSourceRefresh || _deferredTargetSync) {
        flushDeferredTargetSync();
      }
      const existing = _container.querySelector('[data-tag-auto-run-section]');
      if ((window.MeldexTagPanelTabs?.activeTab?.() || 'tag-tree') === 'auto-tag') {
        mountAutoTagSection(existing);
      } else {
        existing?.remove();
      }
      return;
    }
    _container.dataset.tagManagementMounted = '1';
    if (!_state.tags.length && !_state.groups.length && !_state.error) {
      _state.loading = true;
      render();
      refresh(false);
    } else {
      render();
      refresh(false);
    }
  }

  window.addEventListener?.('meldex:tag-dictionary-changed', handleTagDictionaryChanged);
  window.addEventListener?.('meldex:target-tags-changed', handleTagSummaryChanged);
  document.addEventListener?.('meldex:auto-tag-job-finished', handleTagSummaryChanged);
  window.renderTagManagementTab = renderTagManagementTab;
  window.MeldexTagManagement = {
    render: () => render(),
    refresh,
    showSearchForTag,
    setAutoTagTarget,
    setAutoTagTargets,
    flushDeferredTargetSync,
    setContainer: container => { _container = container; },
    sourceFolder: () => _state.sourceFolder,
    targetContext: () => currentAutoTagTarget(),
    selectedRows,
  };
})();
