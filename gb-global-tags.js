(function () {
  'use strict';

  // ====================================================================
  // グローバルタグ機能 (v2: タググループ対応)
  //   - API ラッパー (タグ / グループ / 対象ファイル別)
  //   - ファイル別タグ編集 UI (オプションパネル下部などに埋め込み)
  //   - タグ管理タブ本体は gb-tag-management.js 側で実装
  // ====================================================================

  let cache = [];
  let targetEditorSeq = 0;
  const targetTagsCache = new Map();
  const targetTagsLastResolved = new Map();
  const targetTagsLatestRequest = new Map();
  let targetTagsRequestSeq = 0;
  let targetEditorCatalogRefreshTimer = null;
  const TARGET_TAGS_CACHE_TTL_MS = 2000;
  const COMPACT_TAG_DISPLAY_LIMIT_KEY = 'meldex.compactTagDisplayLimit.v1';
  const DEFAULT_COMPACT_TAG_DISPLAY_LIMIT = 10;
  const MAX_COMPACT_TAG_DISPLAY_LIMIT = 999;
  let compactTagDisplayLimit = null;

  function normalizeCompactTagDisplayLimit(value) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed)) return DEFAULT_COMPACT_TAG_DISPLAY_LIMIT;
    return Math.max(1, Math.min(MAX_COMPACT_TAG_DISPLAY_LIMIT, parsed));
  }

  function getCompactTagDisplayLimit() {
    if (compactTagDisplayLimit != null) return compactTagDisplayLimit;
    try {
      compactTagDisplayLimit = normalizeCompactTagDisplayLimit(localStorage.getItem(COMPACT_TAG_DISPLAY_LIMIT_KEY));
    } catch {
      compactTagDisplayLimit = DEFAULT_COMPACT_TAG_DISPLAY_LIMIT;
    }
    return compactTagDisplayLimit;
  }

  function setCompactTagDisplayLimit(value) {
    const limit = normalizeCompactTagDisplayLimit(value);
    compactTagDisplayLimit = limit;
    try {
      localStorage.setItem(COMPACT_TAG_DISPLAY_LIMIT_KEY, String(limit));
    } catch (_) {
      // 端末内設定を保存できない環境でも、現在の画面には変更を反映する。
    }
    try {
      window.dispatchEvent(new CustomEvent('meldex:compact-tag-display-limit-changed', {
        detail: { limit },
      }));
    } catch (_) {
      // CustomEventを利用できない古い埋め込み環境でも設定値の保存は成功扱いにする。
    }
    return limit;
  }

  function icon(name, size) {
    return typeof lucide === 'function' ? lucide(name, size || 14) : '';
  }

  function tagColor(value) {
    const color = String(value || '').trim();
    return /^#[0-9a-f]{6}$/i.test(color) ? color : '';
  }

  const _groupColorCache = new WeakMap();

  function _resolveGroupInheritedColor(groupId, groupsById) {
    if (!groupId || !groupsById) return '';
    let memo = (typeof groupsById === 'object') ? _groupColorCache.get(groupsById) : null;
    if (!memo && typeof groupsById === 'object') {
      memo = new Map();
      _groupColorCache.set(groupsById, memo);
    }
    const key = String(groupId);
    if (memo && memo.has(key)) return memo.get(key);
    const visited = new Set();
    const groupForId = id => (
      groupsById instanceof Map ? groupsById.get(id) : groupsById?.[id]
    );
    let resolved = '';
    while (groupId && groupForId(groupId) && !visited.has(groupId)) {
      visited.add(groupId);
      const group = groupForId(groupId);
      const gc = tagColor(group.color);
      if (gc) {
        resolved = gc;
        break;
      }
      groupId = group.parent_id || null;
    }
    if (memo) memo.set(key, resolved);
    return resolved;
  }

  function effectiveTagColor(tag, groupsById) {
    // タグの実効色 = 所属グループから親へ遡った色を優先し、
    // グループに色がなければタグ自身の色、最後にアクセント色を使う。
    const inherited = tag?.group_id ? _resolveGroupInheritedColor(tag.group_id, groupsById) : '';
    if (inherited) return inherited;
    const own = tagColor(tag && tag.color);
    return own || 'var(--accent)';
  }

  const _jaCollator = typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('ja')
    : null;

  function compareCatalogRows(a, b) {
    return Number(a?.sort_index || 0) - Number(b?.sort_index || 0)
      || (_jaCollator
        ? _jaCollator.compare(String(a?.name || ''), String(b?.name || ''))
        : String(a?.name || '').localeCompare(String(b?.name || ''), 'ja'));
  }

  function groupOrderMap(groups) {
    const rows = Array.isArray(groups) ? groups : [];
    const byParent = new Map();
    rows.forEach(group => {
      const parentId = group?.parent_id || '';
      if (!byParent.has(parentId)) byParent.set(parentId, []);
      byParent.get(parentId).push(group);
    });
    byParent.forEach(siblings => siblings.sort(compareCatalogRows));
    const order = new Map();
    const visited = new Set();
    let index = 0;
    const visit = group => {
      const id = String(group?.id || '');
      if (!id || visited.has(id)) return;
      visited.add(id);
      order.set(id, index++);
      (byParent.get(id) || []).forEach(visit);
    };
    (byParent.get('') || []).forEach(visit);
    rows.filter(group => !visited.has(String(group?.id || '')))
      .sort(compareCatalogRows)
      .forEach(visit);
    return order;
  }

  function sortTagsByGroupOrder(tags, groups) {
    const rows = Array.isArray(tags) ? [...tags] : [];
    const order = groupOrderMap(groups);
    const uncategorizedRank = order.size + 1;
    return rows.sort((a, b) => {
      const aRank = order.has(String(a?.group_id || '')) ? order.get(String(a.group_id)) : uncategorizedRank;
      const bRank = order.has(String(b?.group_id || '')) ? order.get(String(b.group_id)) : uncategorizedRank;
      return aRank - bRank || compareCatalogRows(a, b);
    });
  }

  function setDataset(element, values) {
    Object.entries(values || {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') element.dataset[key] = String(value);
    });
  }

  function createTagChip(tag, options = {}) {
    const groupsById = options.groupsById || {};
    const displayName = String(options.label ?? tag?.name ?? '');
    const chip = document.createElement('span');
    chip.dataset.uiComponent = 'tag-chip';
    chip.className = 'gb-tag-chip'
      + (options.compact ? ' gb-tag-chip--compact' : '')
      + (options.summary ? ' gb-tag-chip--summary' : '')
      + (options.onRemove ? ' gb-tag-chip--removable' : '')
      + (options.className ? ' ' + options.className : '');
    chip.style.setProperty('--gb-tag-color', options.summary ? 'var(--fg2)' : effectiveTagColor(tag, groupsById));
    chip.title = options.title || displayName;
    setDataset(chip, options.dataset);

    const label = document.createElement(typeof options.onActivate === 'function' ? 'button' : 'span');
    if (label.tagName === 'BUTTON') label.type = 'button';
    label.className = 'gb-tag-chip__label';
    const text = document.createElement('span');
    text.className = 'gb-tag-chip__text';
    text.textContent = displayName;
    label.appendChild(text);
    label.title = options.labelTitle || options.title || displayName;
    if (options.ariaLabel) label.setAttribute('aria-label', options.ariaLabel);
    setDataset(label, options.labelDataset);
    if (typeof options.onActivate === 'function') {
      label.addEventListener('click', event => options.onActivate(event, tag));
    }
    chip.appendChild(label);

    const dictionaryScope = String(tag?._dictionary_scope || '');
    if (dictionaryScope === 'admin' || dictionaryScope === 'duplicate') {
      const badge = document.createElement('span');
      badge.className = `gb-tag-chip__scope gb-tag-chip__scope--${dictionaryScope}`;
      badge.tabIndex = 0;
      badge.setAttribute('role', 'button');
      const description = dictionaryScope === 'duplicate'
        ? '管理者タグと個人タグの完全一致。自分の分だけ外しても管理者タグは残ります'
        : '管理者タグ。メンバーは編集・削除できません';
      badge.textContent = dictionaryScope === 'duplicate' ? '重' : '管';
      badge.title = description;
      badge.setAttribute('aria-label', description);
      const explain = event => {
        if (event?.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        if (typeof showStatus === 'function') showStatus(description);
      };
      badge.addEventListener('click', explain);
      badge.addEventListener('keydown', explain);
      chip.appendChild(badge);
      chip.classList.add(`gb-tag-chip--${dictionaryScope}`);
    } else if (tag?.origin?.scope === 'admin-copy' || tag?._tag_origin?.scope === 'admin-copy') {
      chip.title = options.title || `${displayName}（管理者辞書から個人辞書へコピー）`;
    }

    if (typeof options.onRemove === 'function') {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'gb-tag-chip__remove';
      remove.title = options.removeTitle || 'タグを外す';
      remove.setAttribute('aria-label', options.removeAriaLabel || `${displayName || 'タグ'}を外す`);
      setDataset(remove, options.removeDataset);
      remove.innerHTML = icon('x', 12) || '×';
      remove.disabled = !!options.removeDisabled;
      remove.addEventListener('click', async event => {
        event.stopPropagation();
        if (remove.disabled) return;
        remove.disabled = true;
        try {
          await options.onRemove(event, tag);
        } finally {
          if (remove.isConnected) remove.disabled = !!options.removeDisabled;
        }
      });
      chip.appendChild(remove);
    }
    return chip;
  }

  // ============================================================
  // API ラッパー (タグ)
  // ============================================================
  function normalizedSourceFolder(value) {
    return String(value || '').trim();
  }

  function sourceCacheKey(value) {
    return normalizedSourceFolder(value) || '__default__';
  }

  function sourceFolderForTarget(path) {
    return normalizedSourceFolder(window.MeldexAutoTagSourceFolder?.(path));
  }

  function withSourceQuery(path, sourceFolder) {
    const source = normalizedSourceFolder(sourceFolder);
    if (!source) return path;
    return path + (path.includes('?') ? '&' : '?') + 'source_folder=' + encodeURIComponent(source);
  }

  function withSourcePayload(payload, sourceFolder) {
    const source = normalizedSourceFolder(sourceFolder);
    return source ? { ...(payload || {}), source_folder: source } : { ...(payload || {}) };
  }

  async function loadTags(sourceFolder) {
    if (typeof apiFetch !== 'function') return { tags: [], groups: [] };
    const personal = await apiFetch(withSourceQuery('/global-tags', sourceFolder), { silentError: true, timeoutMs: 120000 });
    return window.MeldexAdminTagDictionary?.mergeWithPersonalCatalog
      ? window.MeldexAdminTagDictionary.mergeWithPersonalCatalog(personal)
      : personal;
  }

  // シートの共通タグ列など、大量のセル描画で同一データを繰り返し参照する用途向けの
  // 短期キャッシュ付きラッパー。タグ/グループの変更操作（作成・更新・削除）で即座に破棄される。
  const _tagsCatalogCache = new Map(); // source_folder -> { at: number, promise: Promise }
  const _tagsCatalogLastResolved = new Map(); // source_folder -> 直近で解決済みの値
  // 明示的な辞書更新で失効するため、通常のフォルダ切替では再取得しない。
  const TAGS_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
  function invalidateTagsCatalogCache(sourceFolder) {
    if (arguments.length === 0) {
      _tagsCatalogCache.clear();
      _tagsCatalogLastResolved.clear();
      return;
    }
    // 同じ辞書を、保存先を省略した呼び出し（既定）と保存先を明示した呼び出し（シートの共通タグ列など）が
    // 別のキーで持つ。どのキーが同じ辞書かは画面側で判定できないので、変更の時は全キーの取得結果を捨てる
    // （1キーだけ捨てると、タグの名前を変えても別キーで描画するシートのセルが古い名前のまま残る）。
    void sourceFolder;
    _tagsCatalogCache.clear();
  }
  function notifyTagsCatalogChanged(reason, result, sourceFolder) {
    try {
      window.dispatchEvent(new CustomEvent('meldex:tag-dictionary-changed', {
        detail: {
          reason: String(reason || ''),
          result: result || null,
          source_folder: normalizedSourceFolder(sourceFolder),
        },
      }));
    } catch {}
  }
  function notifyDictionaryChanged(reason, sourceFolder) {
    invalidateTagsCatalogCache(sourceFolder);
    notifyTagsCatalogChanged(reason || 'dictionary-sheet-updated', null, sourceFolder);
  }
  // タグ1件の変更を、別のキーで持っている同じ辞書の取得結果へその1件だけ当てる。
  // 以前は全キーの取得結果を捨てていたため、シートの共通タグ列（保存先を明示したキー）が
  // 名前変更のたびに辞書の全件（標準辞書込みで約1,800タグ）を取り直していた。
  // 同じ辞書かどうかは「変更したタグのIDをその取得結果が持っているか」で分かる（IDは辞書ごとに別）。
  // 当てられない時（プリセットの変更でプリセット一覧が変わりうる、件数が合わない等）は null を返し、従来どおり取り直す。
  function catalogWithUpdatedTag(previous, result) {
    const updated = result?.tag;
    const id = String(updated?.id || '');
    if (!id || !Array.isArray(previous?.tags) || !Array.isArray(result?.tags)) return null;
    const index = previous.tags.findIndex(tag => String(tag?.id || '') === id);
    if (index < 0) return null;
    const before = previous.tags[index];
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (!same(before.presets, updated.presets) || !same(before.group_id ?? null, updated.group_id ?? null)) return null;
    const order = new Map(result.tags.map((tag, position) => [String(tag?.id || ''), position]));
    const tags = previous.tags.slice();
    tags[index] = { ...before, ...updated };
    // 並びは変更の応答（サーバーの並び順）に合わせる。応答にないタグ（管理者タグなど）は元の位置のまま。
    const slots = [];
    tags.forEach((tag, position) => { if (order.has(String(tag?.id || ''))) slots.push(position); });
    if (slots.length !== order.size) return null;
    const personal = slots.map(position => tags[position])
      .sort((a, b) => order.get(String(a.id)) - order.get(String(b.id)));
    slots.forEach((position, i) => { tags[position] = personal[i]; });
    return { ...previous, tags };
  }
  function publishTagsCatalogMutation(reason, result, sourceFolder) {
    const key = sourceCacheKey(sourceFolder);
    const carried = [];
    if (reason === 'tag-updated') {
      for (const [otherKey, entry] of _tagsCatalogCache) {
        const previous = _tagsCatalogLastResolved.get(otherKey);
        // 取得の途中（結果がまだ無い）のものには当てない。捨てて取り直す。
        if (otherKey === key || !entry.settled || !previous || (Date.now() - entry.at) >= TAGS_CATALOG_CACHE_TTL_MS) continue;
        const next = catalogWithUpdatedTag(previous, result);
        if (next) carried.push([otherKey, entry.at, next]);
      }
    }
    // 別のキーで持っている同じ辞書の取得結果も捨てる（invalidateTagsCatalogCache の説明を参照）
    _tagsCatalogCache.clear();
    for (const [otherKey, at, next] of carried) {
      _tagsCatalogLastResolved.set(otherKey, next);
      _tagsCatalogCache.set(otherKey, { at, promise: Promise.resolve(next), settled: true });
    }
    if (Array.isArray(result?.tags) && Array.isArray(result?.groups)) {
      _tagsCatalogLastResolved.set(key, result);
      _tagsCatalogCache.set(key, { at: Date.now(), promise: Promise.resolve(result), settled: true });
    }
    notifyTagsCatalogChanged(reason, result, sourceFolder);
    return result;
  }
  function loadTagsCached(sourceFolder) {
    const key = sourceCacheKey(sourceFolder);
    const cached = _tagsCatalogCache.get(key);
    if (cached && (Date.now() - cached.at) < TAGS_CATALOG_CACHE_TTL_MS) {
      return cached.promise;
    }
    const entry = { at: Date.now(), promise: null, settled: false };
    const promise = loadTags(sourceFolder).then(data => {
      // 取得の途中で辞書が変わって別の結果へ置き換わっていたら、古い取得結果で上書きしない。
      const current = _tagsCatalogCache.get(key);
      if (!current || current === entry) _tagsCatalogLastResolved.set(key, data);
      if (current === entry) entry.settled = true;
      return data;
    }).catch(err => {
      if (_tagsCatalogCache.get(key) === entry) _tagsCatalogCache.delete(key);
      throw err;
    });
    entry.promise = promise;
    _tagsCatalogCache.set(key, entry);
    return promise;
  }
  // 同期参照用: 直近で解決済みのタグカタログ（未取得なら null）。フィルタ適用など
  // 「非同期を待てない場面で、できれば最新値を使いたい」用途向けのベストエフォート参照。
  function getCachedTagsSync(sourceFolder) {
    return _tagsCatalogLastResolved.get(sourceCacheKey(sourceFolder)) || null;
  }

  // 複数条件フィルタ向け: 共通タグ列の「含む/含まない」に入力された文字列がタグ名の
  // 完全一致であれば、保存値（タグID）に変換する。キャッシュ未取得やヒット無しの場合は
  // 入力をそのまま返す（IDそのものを直接入力した場合や、キャッシュ未温まりでも
  // クラッシュせず、単に一致しない = 0件として扱われるだけの安全側フォールバック）。
  function resolveCommonTagsFilterValueSync(dbPath, propName, rawValue) {
    const text = String(rawValue || '').trim();
    if (!text) return rawValue;
    try {
      const ptc = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath)?.[propName] : null;
      if (!ptc || ptc.type !== 'common-tags') return rawValue;
    } catch { return rawValue; }
    const cached = getCachedTagsSync(sourceFolderForTarget(dbPath));
    const allTags = Array.isArray(cached?.tags) ? cached.tags : [];
    const match = allTags.find(tag => String(tag.name || '').trim().toLowerCase() === text.toLowerCase());
    return match ? String(match.id) : rawValue;
  }

  async function createTag(payload, sourceFolder) {
    const result = await apiPost('/global-tags', withSourcePayload(payload, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('tag-created', result, sourceFolder);
  }

  async function updateTag(tagId, payload, sourceFolder) {
    if (String(tagId || '').startsWith('admin:') && window.MeldexAdminTagDictionary?.updateTag) {
      const result = await window.MeldexAdminTagDictionary.updateTag(tagId, payload);
      invalidateTagsCatalogCache(sourceFolder);
      notifyTagsCatalogChanged('admin-tag-updated', result, sourceFolder);
      return result;
    }
    const result = await apiFetch('/global-tags/' + encodeURIComponent(tagId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload(payload, sourceFolder)),
      silentError: true,
    });
    return publishTagsCatalogMutation('tag-updated', result, sourceFolder);
  }

  async function updateTagOrder(updates, sourceFolder) {
    const result = await apiFetch('/global-tags/order', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload({ updates }, sourceFolder)),
      silentError: true, timeoutMs: 120000,
    });
    return publishTagsCatalogMutation('tag-order-updated', result, sourceFolder);
  }

  async function deleteTag(tagId, sourceFolder) {
    if (String(tagId || '').startsWith('admin:') && window.MeldexAdminTagDictionary?.deleteTag) {
      const result = await window.MeldexAdminTagDictionary.deleteTag(tagId);
      invalidateTagsCatalogCache(sourceFolder);
      notifyTagsCatalogChanged('admin-tag-deleted', result, sourceFolder);
      return result;
    }
    const result = await apiFetch(withSourceQuery('/global-tags/' + encodeURIComponent(tagId), sourceFolder), { method: 'DELETE', silentError: true });
    return publishTagsCatalogMutation('tag-deleted', result, sourceFolder);
  }

  async function mergeTag(sourceId, targetId, sourceFolder) {
    const result = await apiPost('/global-tags/merge', withSourcePayload({
      source_id: sourceId,
      target_id: targetId,
    }, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('tag-merged', result, sourceFolder);
  }

  async function restoreMergedTag(snapshot, sourceFolder) {
    const result = await apiPost('/global-tags/merge/restore', withSourcePayload(snapshot || {}, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('tag-merge-restored', result, sourceFolder);
  }

  async function restoreCatalogSnapshot(tags, groups, sourceFolder) {
    const result = await apiPost('/global-tags/catalog/restore', withSourcePayload({ tags, groups }, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('catalog-restored', result, sourceFolder);
  }

  async function manageAutoTagPreset(action, payload, sourceFolder) {
    const result = await apiPost('/auto-tag/presets/manage', withSourcePayload({
      action,
      ...(payload || {}),
    }, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('preset-managed', result, sourceFolder);
  }

  // ============================================================
  // API ラッパー (タググループ)
  // ============================================================
  async function loadGroups(sourceFolder) {
    if (typeof apiFetch !== 'function') return { groups: [], tags: [] };
    return apiFetch(withSourceQuery('/global-tag-groups', sourceFolder), { silentError: true });
  }

  async function createGroup(payload, sourceFolder) {
    const result = await apiPost('/global-tag-groups', withSourcePayload(payload, sourceFolder), { silentError: true });
    return publishTagsCatalogMutation('group-created', result, sourceFolder);
  }

  async function materializeExternalSuggestion(candidate, sourceFolder) {
    const result = await apiPost(
      '/external-tag-catalog/materialize',
      withSourcePayload(
        {
          kind: candidate?.kind,
          catalog_id: candidate?.catalog_id,
          candidate,
        },
        sourceFolder,
      ),
      { silentError: true },
    );
    return publishTagsCatalogMutation(
      'external-catalog-materialized',
      result,
      sourceFolder,
    );
  }

  async function updateGroup(groupId, payload, sourceFolder) {
    const result = await apiFetch('/global-tag-groups/' + encodeURIComponent(groupId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload(payload, sourceFolder)),
      silentError: true,
    });
    return publishTagsCatalogMutation('group-updated', result, sourceFolder);
  }

  async function updateGroupOrder(updates, sourceFolder) {
    const result = await apiFetch('/global-tag-groups/order', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload({ updates }, sourceFolder)),
      silentError: true, timeoutMs: 120000,
    });
    return publishTagsCatalogMutation('group-order-updated', result, sourceFolder);
  }

  async function deleteGroup(groupId, sourceFolder) {
    const result = await apiFetch(withSourceQuery('/global-tag-groups/' + encodeURIComponent(groupId), sourceFolder), { method: 'DELETE', silentError: true });
    return publishTagsCatalogMutation('group-deleted', result, sourceFolder);
  }

  // ============================================================
  // API ラッパー (自動タグ辞書のプリセット所属 / 自動タグ付け)
  // ============================================================
  async function loadAutoTagPresets(sourceFolder) {
    if (typeof apiFetch !== 'function') return { preset_names: [], builtins: [] };
    return apiFetch(withSourceQuery('/auto-tag/presets', sourceFolder), { silentError: true });
  }

  async function installAutoTagPreset(presetId, payload, sourceFolder) {
    const result = await apiPost(
      '/auto-tag/presets/' + encodeURIComponent(presetId) + '/install',
      withSourcePayload(payload, sourceFolder),
      { silentError: true },
    );
    invalidateTagsCatalogCache(sourceFolder);
    notifyTagsCatalogChanged('preset-installed', result, sourceFolder);
    return result;
  }

  async function resolveTagDictionaryConflict(strategy, conflictId, sourceFolder) {
    const result = await apiPost(
      '/auto-tag/dictionary/resolve',
      withSourcePayload({
        strategy: String(strategy || ''),
        conflict_id: String(conflictId || ''),
      }, sourceFolder),
      { silentError: true },
    );
    invalidateTagsCatalogCache(sourceFolder);
    notifyTagsCatalogChanged('dictionary-conflict-resolved', result, sourceFolder);
    return result;
  }

  async function autoTag(payload) {
    if (window.MeldexAutoTagJobs?.start) {
      return window.MeldexAutoTagJobs.start(payload || {});
    }
    const result = await apiPost('/global-tags/auto-tag', payload || {}, { silentError: true });
    invalidateTagsCatalogCache(payload?.source_folder);
    return result;
  }

  // ============================================================
  // API ラッパー (対象ファイル別タグ)
  // ============================================================
  function normalizeTargetPath(path) {
    return String(path || '').trim();
  }

  function targetTagsUrl(path, sourceFolder) {
    return withSourceQuery(
      '/global-tags/target?path=' + encodeURIComponent(normalizeTargetPath(path)),
      sourceFolder,
    );
  }

  function targetTagsCacheKey(path, sourceFolder) {
    return sourceCacheKey(sourceFolder) + '\n' + normalizeTargetPath(path);
  }

  function invalidateTargetTagsCache(path, sourceFolder) {
    const targetPath = normalizeTargetPath(path);
    if (!targetPath) {
      targetTagsCache.clear();
      targetTagsLastResolved.clear();
      targetTagsLatestRequest.clear();
      return;
    }
    const resolvedSourceFolder = normalizedSourceFolder(sourceFolder) || sourceFolderForTarget(targetPath);
    const key = targetTagsCacheKey(targetPath, resolvedSourceFolder);
    targetTagsCache.delete(key);
    targetTagsLastResolved.delete(key);
    targetTagsLatestRequest.delete(key);
  }

  function primeTargetTagsCache(path, rows, options) {
    const targetPath = normalizeTargetPath(path);
    if (!targetPath) return null;
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(targetPath);
    const tags = Array.isArray(rows) ? rows : (Array.isArray(rows?.tags) ? rows.tags : []);
    const data = {
      ...(rows && !Array.isArray(rows) && typeof rows === 'object' ? rows : {}),
      tags,
      _provisional: true,
    };
    const key = targetTagsCacheKey(targetPath, sourceFolder);
    const existing = targetTagsLastResolved.get(key);
    if (existing && existing._provisional === false) return existing;
    targetTagsLastResolved.set(key, data);
    return data;
  }

  function getCachedTargetTagsSync(path, options) {
    const targetPath = normalizeTargetPath(path);
    if (!targetPath) return null;
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(targetPath);
    return targetTagsLastResolved.get(targetTagsCacheKey(targetPath, sourceFolder)) || null;
  }

  function refreshFolderTagsAfterTargetMutation(path) {
    try {
      if (typeof _folderInvalidateTagsForPath === 'function') _folderInvalidateTagsForPath(path);
      const cfg = typeof getFolderDisplayConfig === 'function' ? getFolderDisplayConfig() : {};
      const needsFolderRefresh = cfg.showTags !== false
        || (typeof _folderHasActiveTagFilter === 'function' && _folderHasActiveTagFilter(cfg));
      if (needsFolderRefresh && typeof _folderEnsureTags === 'function') {
        _folderEnsureTags(typeof _folderItems !== 'undefined' ? _folderItems : [], { rerender: true });
      }
    } catch (_) {}
  }

  function dispatchTargetTagsChanged(path, sourceFolder, data) {
    try {
      window.dispatchEvent(new CustomEvent('meldex:target-tags-changed', {
        detail: {
          path: normalizeTargetPath(path),
          sourceFolder: normalizedSourceFolder(sourceFolder) || sourceFolderForTarget(path),
          data: data || null,
        },
      }));
    } catch (_) {
      // CustomEventを利用できない古い埋め込み環境でもタグ更新自体は成功扱いにする。
    }
    refreshFolderTagsAfterTargetMutation(path);
  }

  function notifyTargetTagsChanged(path, sourceFolder) {
    invalidateTargetTagsCache(path, sourceFolder);
    dispatchTargetTagsChanged(path, sourceFolder, null);
  }

  function publishTargetTagsMutation(path, data, sourceFolder) {
    const targetPath = normalizeTargetPath(path);
    const resolvedSourceFolder = normalizedSourceFolder(sourceFolder) || sourceFolderForTarget(targetPath);
    const key = targetTagsCacheKey(targetPath, resolvedSourceFolder);
    const authoritative = { ...(data || {}), _provisional: false };
    const requestRevision = ++targetTagsRequestSeq;
    targetTagsLatestRequest.set(key, requestRevision);
    targetTagsLastResolved.set(key, authoritative);
    targetTagsCache.set(key, { at: Date.now(), promise: Promise.resolve(authoritative) });
    dispatchTargetTagsChanged(targetPath, resolvedSourceFolder, authoritative);
    return authoritative;
  }

  async function loadTargetTags(path, options) {
    if (typeof apiFetch !== 'function') return { tags: [] };
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(path);
    const key = targetTagsCacheKey(path, sourceFolder);
    const cached = targetTagsCache.get(key);
    if (!options?.force && cached && (Date.now() - cached.at) < TARGET_TAGS_CACHE_TTL_MS) {
      return cached.promise;
    }
    const requestRevision = ++targetTagsRequestSeq;
    targetTagsLatestRequest.set(key, requestRevision);
    const promise = apiFetch(targetTagsUrl(path, sourceFolder), { silentError: true })
      .then(data => window.MeldexAdminTagDictionary?.mergeTargetTags
        ? window.MeldexAdminTagDictionary.mergeTargetTags(path, data) : data)
      .then(data => {
        if (targetTagsLatestRequest.get(key) === requestRevision) {
          targetTagsLastResolved.set(key, { ...(data || {}), _provisional: false });
        }
        return data;
      })
      .catch(error => {
        if (targetTagsLatestRequest.get(key) === requestRevision) targetTagsCache.delete(key);
        throw error;
      });
    targetTagsCache.set(key, { at: Date.now(), promise });
    return promise;
  }

  async function addTargetTag(path, nameOrTag) {
    const sourceFolder = sourceFolderForTarget(path);
    const tag = nameOrTag && typeof nameOrTag === 'object' ? nameOrTag : null;
    const name = String(tag?.name || nameOrTag || '').trim();
    const scope = String(tag?._dictionary_scope || '');
    if ((scope === 'admin' || scope === 'duplicate') && window.MeldexAdminTagDictionary) {
      const result = await window.MeldexAdminTagDictionary.useTag(path, tag, sourceFolder);
      invalidateTagsCatalogCache(sourceFolder);
      notifyTargetTagsChanged(path, sourceFolder);
      return result;
    }
    const result = await apiPost('/global-tags/target', withSourcePayload({
      path: normalizeTargetPath(path),
      name,
    }, sourceFolder), { silentError: true });
    invalidateTagsCatalogCache(sourceFolder);
    const merged = window.MeldexAdminTagDictionary?.mergeTargetTags
      ? await window.MeldexAdminTagDictionary.mergeTargetTags(path, result) : result;
    return publishTargetTagsMutation(path, merged, sourceFolder);
  }

  async function removeTargetTag(path, tag) {
    const scope = String(tag?._dictionary_scope || '');
    if (scope === 'admin' && window.MeldexAdminTagDictionary?.setAdminAssignment) {
      const result = await window.MeldexAdminTagDictionary.setAdminAssignment(path, tag, false);
      notifyTargetTagsChanged(path, sourceFolderForTarget(path));
      return result;
    }
    if (scope === 'duplicate') {
      const message = '自分の分だけ外します。管理者タグとしても付いているため表示は残ります。続けますか？';
      const accepted = typeof cfConfirm === 'function' ? await cfConfirm(message) : window.confirm(message);
      if (!accepted) return { ok: false, cancelled: true };
    }
    const tagKey = tag?.id || tag?.name || tag || '';
    const sourceFolder = sourceFolderForTarget(path);
    const result = await apiFetch(targetTagsUrl(path, sourceFolder) + '&tag=' + encodeURIComponent(tagKey), { method: 'DELETE', silentError: true });
    const merged = window.MeldexAdminTagDictionary?.mergeTargetTags
      ? await window.MeldexAdminTagDictionary.mergeTargetTags(path, result) : result;
    return publishTargetTagsMutation(path, merged, sourceFolder);
  }

  async function updateTargetTags(path, changes, options) {
    const targetPath = normalizeTargetPath(path);
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(targetPath);
    const result = await apiFetch('/global-tags/target', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload({
        path: targetPath,
        add: Array.isArray(changes?.add) ? changes.add : [],
        remove: Array.isArray(changes?.remove) ? changes.remove : [],
      }, sourceFolder)),
      keepalive: true,
      silentError: true,
    });
    const merged = window.MeldexAdminTagDictionary?.mergeTargetTags
      ? await window.MeldexAdminTagDictionary.mergeTargetTags(targetPath, result)
      : result;
    return publishTargetTagsMutation(targetPath, merged, sourceFolder);
  }

  async function bulkUpdateTargetTags(paths, changes, options) {
    const normalizedPaths = [...new Set((Array.isArray(paths) ? paths : []).map(normalizeTargetPath).filter(Boolean))];
    if (!normalizedPaths.length) return { ok: true, results: [] };
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(normalizedPaths[0]);
    const result = await apiFetch('/global-tags/targets/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload({
        paths: normalizedPaths,
        add: Array.isArray(changes?.add) ? changes.add : [],
        remove: Array.isArray(changes?.remove) ? changes.remove : [],
      }, sourceFolder)),
      keepalive: true,
      silentError: true,
    });
    const rows = Array.isArray(result?.results) ? result.results : [];
    rows.forEach(row => {
      if (row?.path) publishTargetTagsMutation(row.path, { ok: true, ...row, source_folder: result.source_folder || sourceFolder }, sourceFolder);
    });
    return result;
  }

  async function setTargetTags(path, tagValues, options) {
    const targetPath = normalizeTargetPath(path);
    const sourceFolder = normalizedSourceFolder(options?.sourceFolder) || sourceFolderForTarget(targetPath);
    const previousTags = options?.previousTags || (await loadTargetTags(targetPath, sourceFolder).catch(() => null))?.tags || [];
    const prevValues = previousTags.map(tag => tag?.id || tag?.name || tag).filter(Boolean);
    const nextList = Array.isArray(tagValues) ? tagValues : [];
    const lane = tagHistoryLane(targetPath);
    const reservation = options?.skipHistory ? null : reserveTagHistory('タグを付け替える', lane);
    const put = values => apiFetch('/global-tags/target', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSourcePayload({ path: targetPath, tags: values }, sourceFolder)),
      silentError: true,
    }).then(res => publishTargetTagsMutation(targetPath, res, sourceFolder));
    try {
      const result = await put(nextList);
      const nextIds = (Array.isArray(result?.tags) ? result.tags : []).map(tag => tag?.id || tag?.name).filter(Boolean);
      reservation?.fill(
        async () => { await put(prevValues); },
        async () => { await put(nextIds); },
      );
      return result;
    } catch (err) {
      reservation?.cancel?.();
      throw err;
    }
  }

  function tagHistoryLane(path = '') {
    if (!path) return '';
    const scope = window.GBAnnotationSurfaces?.historyScope?.() || '';
    const normalized = typeof _normalizeAnnotationTargetPath === 'function'
      ? _normalizeAnnotationTargetPath(path) : String(path || '').replace(/\\/g, '/');
    return normalized && scope.startsWith('annotation:' + normalized + '#') ? scope : '';
  }

  function reserveTagHistory(label, scope = tagHistoryLane()) {
    if (typeof historyReserve === 'function') {
      return historyReserve(label, scope, '', { preserveRedoOnCancel: true });
    }
    const local = window.MeldexViewerHistory?.reserve?.(label);
    if (!local) return null;
    return {
      fill(undoFn, redoFn) {
        return local.capture(() => window.MeldexViewerHistory.push(label, undoFn, redoFn));
      },
      cancel() { return local.cancel(); },
    };
  }

  function pushTagHistory(label, undoFn, redoFn, scope = tagHistoryLane()) {
    if (typeof historyPush === 'function') return historyPush(label, undoFn, redoFn, scope);
    return window.MeldexViewerHistory?.push?.(label, undoFn, redoFn) || false;
  }

  // Reuse exact existing definitions. Memo saves explicitly opt in to creating
  // missing names; unrelated assignments and dictionary settings are preserved.
  async function mergeExistingTagNames(path, names, options = {}) {
    const wanted = new Set((Array.isArray(names) ? names : []).map(name => String(name).trim()).filter(Boolean));
    if (!wanted.size) return [];
    if (!path) throw new Error('共通タグを統合するメモの保存先を確認できません');
    const sourceFolder = sourceFolderForTarget(path);
    const catalog = await loadTags(sourceFolder);
    if (!Array.isArray(catalog?.tags)) throw new Error('共通タグ辞書を確認できませんでした');
    const seen = new Set();
    const matched = catalog.tags.filter(tag => {
      const name = String(tag?.name || '').trim();
      if (!tag?.id || !wanted.has(name) || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
    const personal = [];
    for (const tag of matched) {
      if (['admin', 'duplicate'].includes(tag._dictionary_scope) && window.MeldexAdminTagDictionary) {
        const result = await window.MeldexAdminTagDictionary.useTag(path, tag, sourceFolder);
        if (result?.ok !== true) throw new Error('共通タグの統合を完了できませんでした');
      } else personal.push({ id: tag.id, existing_only: true });
    }
    // クイックメモへ明示的に付けた名前は共通辞書にも登録する。
    // 候補一覧の読込・端末内の登録だけでは辞書を変更しない。
    const missing = options.createMissing === true
      ? [...wanted].filter(name => !seen.has(name)).map(name => ({ name })) : [];
    personal.push(...missing);
    if (personal.length) {
      const result = await updateTargetTags(path, { add: personal, remove: [] }, { sourceFolder });
      if (result?.ok !== true) throw new Error('共通タグの統合を完了できませんでした');
      if (missing.length) notifyDictionaryChanged('quick-memo-tags-created', sourceFolder);
    }
    return matched;
  }

  let quickMemoTagRetry = null;
  let quickMemoTagRetryRequested = false;

  function retryQuickMemoAssignments(readQueue, writeQueue, onResult) {
    if (quickMemoTagRetry) {
      quickMemoTagRetryRequested = true;
      return quickMemoTagRetry;
    }
    const run = async lock => {
      if (lock === null) return;
      do {
        quickMemoTagRetryRequested = false;
        for (const item of readQueue().filter(entry => entry.tag_sync_pending)) {
          const signature = JSON.stringify(item);
          try {
            await mergeExistingTagNames(item.server_path, item.tags, { createMissing: true });
            // The editor can enqueue a newer body while the tag request is in flight.
            const latest = readQueue();
            const remaining = latest.filter(entry => entry.memo_id !== item.memo_id || JSON.stringify(entry) !== signature);
            if (remaining.length !== latest.length && writeQueue(remaining)) onResult?.(item);
          } catch (error) {
            onResult?.(item, error);
          }
        }
      } while (quickMemoTagRetryRequested);
    };
    const operation = navigator.locks?.request
      ? navigator.locks.request('meldex:quick-memo:tags', { ifAvailable: true }, run) : run();
    quickMemoTagRetry = operation.finally(() => { quickMemoTagRetry = null; });
    return quickMemoTagRetry;
  }

  async function searchByTag(tag, sourceFolder) {
    const name = tag?.name || tag || '';
    if (!name) return { results: [] };
    return apiFetch(withSourceQuery('/global-tags/search?tag=' + encodeURIComponent(name), sourceFolder), { silentError: true });
  }

  function openTaggedTarget(item) {
    if (!item?.path) return;
    if (typeof openFolderItem === 'function') {
      openFolderItem(item);
      return;
    }
    if (item.type === 'folder' && typeof openFolder === 'function') openFolder(item.name || item.path, item.path);
    else if (typeof openSearchResult === 'function') openSearchResult(item.path, item.type || '');
  }

  // ============================================================
  // ファイル別タグ編集 UI (オプションパネルのファイル詳細などに埋め込み)
  // ============================================================
  async function refreshTargetTagOptions(datalist, targetPath, explicitSourceFolder) {
    if (!datalist) return;
    try {
      const sourceFolder = explicitSourceFolder == null
        ? sourceFolderForTarget(targetPath) : explicitSourceFolder;
      const data = await loadTagsCached(sourceFolder);
      cache = Array.isArray(data?.tags) ? data.tags : [];
      datalist.textContent = '';
      cache.forEach(tag => {
        const option = document.createElement('option');
        option.value = tag.name || '';
        datalist.appendChild(option);
      });
    } catch (_) {
      // 候補が取れなくても、タグの直接入力はそのまま使える。
    }
  }

  function buildTargetTagEditorUi(container, options) {
    const section = document.createElement('div');
    section.className = options?.boxed === false ? '' : 'gb-section gb-section--boxed';
    section.classList.add('gb-global-tags-target-editor');
    section.style.marginTop = options?.compact ? '8px' : '12px';

    const title = document.createElement('div');
    title.className = 'gb-section-title';
    title.innerHTML = icon('tags', 14) + ' タグ';
    section.appendChild(title);

    const chips = document.createElement('div');
    chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;';
    section.appendChild(chips);

    const row = document.createElement('div');
    row.className = 'gb-field-row';
    row.style.cssText = 'gap:4px;margin-top:6px;';
    const editorId = 'global-tags-target-editor-' + (++targetEditorSeq);
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'タグ名';
    input.className = 'gb-input';
    input.style.minWidth = '0';
    input.style.flex = '1';
    input.dataset.e2eId = editorId + '-input';
    input.dataset.globalTagsRole = 'target-input';
    input.setAttribute('aria-label', 'タグ名');
    const datalist = document.createElement('datalist');
    datalist.id = editorId + '-options';
    input.setAttribute('list', datalist.id);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'gb-btn gb-btn-sm';
    add.dataset.e2eId = editorId + '-add';
    add.dataset.globalTagsRole = 'target-add';
    add.setAttribute('aria-label', 'タグを追加');
    add.innerHTML = icon('plus', 14) + ' 追加';
    row.append(input, add);
    section.appendChild(row);
    section.appendChild(datalist);

    const msg = document.createElement('div');
    msg.className = 'gb-section-desc';
    msg.style.marginTop = '4px';
    section.appendChild(msg);

    const osSyncRow = document.createElement('div');
    osSyncRow.style.cssText = 'display:none;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;';
    const osSync = document.createElement('button');
    osSync.type = 'button';
    osSync.className = 'gb-btn gb-btn-sm gb-btn-quiet';
    osSync.dataset.e2eId = editorId + '-os-sync';
    osSync.dataset.globalTagsRole = 'os-sync';
    osSync.setAttribute('aria-label', 'OSタグを再同期');
    osSync.innerHTML = icon('refreshCw', 14) + ' OSタグを再同期';
    const osSyncStatus = document.createElement('span');
    osSyncStatus.className = 'gb-section-desc';
    osSyncRow.append(osSync, osSyncStatus);
    section.appendChild(osSyncRow);
    container.appendChild(section);
    return { chips, input, datalist, add, msg, osSyncRow, osSync, osSyncStatus, compact: options?.compact === true };
  }

  function renderOsTagSyncState(ui, state) {
    if (!ui?.osSyncRow) return;
    const applicable = !!state?.applicable;
    ui.osSyncRow.style.display = applicable ? 'flex' : 'none';
    if (!applicable) return;
    ui.osSync.disabled = !!ui.mutationBlocked || !state?.supported;
    if (state?.warning) {
      ui.osSyncStatus.textContent = state.warning;
    } else if (state?.supported) {
      ui.osSyncStatus.textContent = state.mode === 'explicit-only'
        ? '必要なときだけWindowsの画像タグと照合します'
        : 'Windowsの画像タグと同期済み';
    } else {
      ui.osSyncStatus.textContent = 'この画像形式ではOSタグを利用できません';
    }
  }

  function renderTargetEditorTagsData(targetPath, ui, refresh, data) {
    const tags = Array.isArray(data?.tags) ? data.tags : [];
    const provisional = !!data?._provisional;
    ui.mutationBlocked = provisional || !!data?.mutation_blocked;
    ui.input.disabled = ui.mutationBlocked;
    ui.add.disabled = ui.mutationBlocked;
    ui.chips.textContent = '';
    const cachedCatalog = getCachedTagsSync(sourceFolderForTarget(targetPath));
    const groups = Array.isArray(cachedCatalog?.groups) ? cachedCatalog.groups : [];
    const groupsById = Object.fromEntries(groups.map(group => [group.id, group]));
    const orderedTags = sortTagsByGroupOrder(tags, groups);
    if (!orderedTags.length) {
      const empty = document.createElement('span');
      empty.className = 'gb-section-desc';
      empty.textContent = 'タグはありません。';
      ui.chips.appendChild(empty);
    }
    const blockedReason = provisional
      ? '編集状態を確認しています'
      : (data?.warning || 'タグ辞書の同期競合を解消してからタグを編集してください。');
    orderedTags.forEach(tag => ui.chips.appendChild(targetTagChip(
      targetPath,
      tag,
      refresh,
      message => { ui.msg.textContent = message; },
      groupsById,
      ui.mutationBlocked,
      blockedReason,
      ui.compact,
    )));
    ui.msg.textContent = provisional
      ? '編集状態を確認しています...'
      : (ui.mutationBlocked ? blockedReason : '');
    renderOsTagSyncState(ui, provisional ? null : data?.os_sync);
    ui.renderedTagData = data;
    if (!cachedCatalog && !ui.catalogRefreshPending) {
      ui.catalogRefreshPending = true;
      loadTagsCached(sourceFolderForTarget(targetPath)).then(() => {
        ui.catalogRefreshPending = false;
        if (ui.chips.isConnected) renderTargetEditorTagsData(targetPath, ui, refresh, ui.renderedTagData);
      }).catch(() => {
        ui.catalogRefreshPending = false;
      });
    }
  }

  async function refreshTargetEditorTags(targetPath, ui, refresh, options) {
    const revision = (ui.refreshRevision || 0) + 1;
    ui.refreshRevision = revision;
    // フォルダ側の無効化でキャッシュが消えても、保存完了した対象の応答はすぐ表示する。
    // 続く再取得も行い、競合状態や辞書の更新を反映する。
    const saved = options?.saved;
    const committed = saved?.ok && saved._provisional === false && Array.isArray(saved.tags)
      && normalizeTargetPath(saved.path) === normalizeTargetPath(targetPath);
    const immediate = options?.force ? null : (committed ? saved : getCachedTargetTagsSync(targetPath));
    if (immediate) renderTargetEditorTagsData(targetPath, ui, refresh, immediate);
    else ui.msg.textContent = 'タグを読み込んでいます...';
    try {
      const data = await loadTargetTags(targetPath, options);
      if (revision !== ui.refreshRevision || !ui.chips.isConnected) return;
      renderTargetEditorTagsData(targetPath, ui, refresh, data);
    } catch (err) {
      if (revision !== ui.refreshRevision || !ui.msg.isConnected) return;
      renderTargetEditorError(ui.msg, 'タグを読み込めませんでした', err, () => refresh({ force: true }));
    }
  }

  function targetTagErrorReason(error) {
    if (error?.userMessage) return error.userMessage;
    const translated = window.MeldexErrorMessages?.translate?.(error);
    if (translated?.matched) return translated.message + ' ' + translated.action;
    return error?.message || String(error);
  }

  function renderTargetEditorError(host, label, error, retry) {
    if (!host) return;
    host.replaceChildren();
    const text = document.createElement('span');
    text.textContent = label + ': ' + targetTagErrorReason(error);
    host.appendChild(text);
    if (typeof retry !== 'function') return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gb-btn gb-btn-xs gb-btn-quiet';
    button.style.marginLeft = '6px';
    button.textContent = '再試行';
    button.setAttribute('aria-label', 'タグを再読み込み');
    button.dataset.e2eId = 'target-tag-editor-retry';
    button.addEventListener('click', () => retry());
    host.appendChild(button);
  }

  // OSタグ再同期(POST /global-tags/target/sync)はNAS/DropboxプレースホルダーへのCOM
  // 呼び出しで数秒〜十数秒かかり得るため、バックグラウンドジョブとして実行される
  // （常に job_id を含む応答を返す）。gb-import-job-progress.js の runBackgroundJob が
  // 読み込まれていればそれで進捗ポーリングし、単独アプリ等で未読込の場合は最小限の
  // フォールバックで /api/jobs/{id} を自前ポーリングする（単純な1回のapiPostでは
  // ジョブ受付情報だけを最終結果と取り違えてしまうため、フォールバックでも
  // ポーリングは省略できない）。
  async function runOsTagSyncJob(payload, onProgress) {
    if (typeof runBackgroundJob === 'function') {
      return runBackgroundJob('/global-tags/target/sync', payload, {
        onProgress(progress) {
          if (!onProgress) return;
          onProgress(typeof formatJobProgress === 'function'
            ? formatJobProgress(progress, { defaultPhase: 'OSタグを照合しています' })
            : (progress?.message || progress?.phase || 'OSタグを照合しています...'));
        },
      });
    }
    const started = await apiPost('/global-tags/target/sync', payload, { silentError: true });
    const jobId = String(started?.job_id || '');
    if (!jobId) return started;
    const pollIntervalMs = 1000;
    // 経過時間ではなくジョブの完了状態を終了条件にする。長時間継続中のジョブを
    // 失敗扱いにして重複起動を促さない。
    for (let i = 0; ; i += 1) {
      const job = await apiFetch('/jobs/' + encodeURIComponent(jobId), { silentError: true });
      if (onProgress) onProgress(job?.progress?.message || job?.progress?.phase || 'OSタグを照合しています...');
      if (job.status === 'done') return job.result || {};
      if (job.status === 'error') throw new Error(job.error || 'OSタグの再同期に失敗しました');
      if (job.status === 'cancelled' || job.status === 'canceled') throw new Error('OSタグの再同期を中止しました');
      if (i === 119 && onProgress) onProgress('処理は継続中です。完了までこのまま待機します…');
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }
  }

  function bindTargetTagEditor(targetPath, ui, refresh) {
    if (typeof window.addEventListener === 'function') {
      const targetKey = normalizeTargetPath(targetPath).replace(/\\/g, '/').toLowerCase();
      const onChanged = event => {
        if (!ui.chips.isConnected) {
          window.removeEventListener('meldex:target-tags-changed', onChanged);
          return;
        }
        const evKey = normalizeTargetPath(event?.detail?.path).replace(/\\/g, '/').toLowerCase();
        if (evKey !== targetKey) return;
        if (event?.detail?.data) renderTargetEditorTagsData(targetPath, ui, refresh, event.detail.data);
        else refresh({ force: true });
      };
      window.addEventListener('meldex:target-tags-changed', onChanged);
    }
    const addCurrent = async () => {
      if (ui.mutationBlocked) return;
      const name = ui.input.value.trim();
      if (!name) return;
      const priorTags = Array.isArray(ui.renderedTagData?.tags) ? ui.renderedTagData.tags : [];
      const hadTag = priorTags.some(t => String(t?.name || '').trim().toLowerCase() === name.toLowerCase());
      const reservation = hadTag ? null : reserveTagHistory(`タグ「${name}」を追加`, tagHistoryLane(targetPath));
      ui.add.disabled = true;
      try {
        const saved = await addTargetTag(targetPath, name);
        const addedTag = (Array.isArray(saved?.tags) ? saved.tags : [])
          .find(t => String(t?.name || '').trim().toLowerCase() === name.toLowerCase()) || { name };
        reservation?.fill(
          async () => { await removeTargetTag(targetPath, addedTag); },
          async () => { await addTargetTag(targetPath, addedTag); },
        );
        ui.input.value = '';
        await refresh({ saved });
        await refreshTargetTagOptions(ui.datalist, targetPath);
        if (window.MeldexTagManagement && typeof window.MeldexTagManagement.refresh === 'function') {
          window.MeldexTagManagement.refresh();
        }
      } catch (err) {
        reservation?.cancel?.();
        renderTargetEditorError(ui.msg, 'タグを追加できませんでした', err, refresh);
      } finally {
        ui.add.disabled = !!ui.mutationBlocked;
      }
    };
    ui.add.addEventListener('click', addCurrent);
    ui.input.addEventListener('keydown', event => {
      if (event.key === 'Enter') addCurrent();
    });
    ui.osSync.addEventListener('click', async () => {
      if (ui.mutationBlocked) return;
      ui.osSync.disabled = true;
      ui.osSyncStatus.textContent = 'OSタグを照合しています...';
      const sourceFolder = sourceFolderForTarget(targetPath);
      try {
        invalidateTargetTagsCache(targetPath, sourceFolder);
        const data = await runOsTagSyncJob(
          withSourcePayload({ path: normalizeTargetPath(targetPath) }, sourceFolder),
          message => { ui.osSyncStatus.textContent = message; },
        );
        renderOsTagSyncState(ui, data?.os_sync);
        notifyTargetTagsChanged(targetPath, sourceFolder);
        await refresh({ force: true });
      } catch (err) {
        const reason = err && err.name === 'LongRunningJobError'
          ? '処理に時間がかかっています。しばらくしてから再度お試しください。'
          : targetTagErrorReason(err);
        ui.osSyncStatus.textContent = 'OSタグを再同期できませんでした: ' + reason;
      } finally {
        ui.osSync.disabled = !!ui.mutationBlocked;
      }
    });
  }

  function renderTargetTagEditor(container, path, options) {
    if (!container) return;
    const targetPath = normalizeTargetPath(path || container.dataset.globalTagsTargetPath);
    container.textContent = '';
    if (!targetPath) return;
    const ui = buildTargetTagEditorUi(container, options);
    const refresh = options => refreshTargetEditorTags(targetPath, ui, refresh, options);
    bindTargetTagEditor(targetPath, ui, refresh);
    refreshTargetTagOptions(ui.datalist, targetPath);
    refresh();
  }

  function targetTagChip(path, tag, refresh, onError, groupsById, mutationBlocked, blockedReason, compact) {
    const displayName = tag.name || '';
    const targetKey = normalizeTargetPath(path);
    const tagKey = String(tag?.id || tag?.name || 'tag');
    return createTagChip(tag, {
      compact: compact === true,
      groupsById: groupsById || {},
      labelTitle: 'このタグの項目を検索',
      ariaLabel: (displayName || 'タグ') + 'の項目を検索',
      labelDataset: {
        e2eId: `global-tags-target-search:${targetKey}:${tagKey}`,
        globalTagsRole: 'target-search',
      },
      onActivate() {
        if (window.MeldexTagManagement && typeof window.MeldexTagManagement.showSearchForTag === 'function') {
          window.MeldexTagManagement.showSearchForTag(tag);
        } else {
          searchByTag(tag, sourceFolderForTarget(path));
        }
      },
      removeDisabled: !!mutationBlocked,
      removeTitle: mutationBlocked
        ? (blockedReason || 'タグ辞書の同期競合を解消してから編集してください')
        : 'タグを外す',
      removeDataset: {
        e2eId: `global-tags-target-remove:${targetKey}:${tagKey}`,
        globalTagsRole: 'target-remove',
      },
      async onRemove() {
        const reservation = reserveTagHistory(`タグ「${displayName || tagKey}」を外す`, tagHistoryLane(path));
        try {
          const saved = await removeTargetTag(path, tag);
          if (saved?.cancelled) { reservation?.cancel?.(); return; }
          reservation?.fill(
            async () => { await addTargetTag(path, tag); },
            async () => { await removeTargetTag(path, tag); },
          );
          await refresh({ saved });
        } catch (err) {
          reservation?.cancel?.();
          if (typeof onError === 'function') onError('タグを外せませんでした: ' + targetTagErrorReason(err));
        }
      },
    });
  }

  function hydrateTargetEditors(root) {
    const scope = root || document;
    scope.querySelectorAll?.('[data-global-tags-target-path]').forEach(el => {
      if (el.dataset.globalTagsHydrated === '1') return;
      el.dataset.globalTagsHydrated = '1';
      renderTargetTagEditor(el, el.dataset.globalTagsTargetPath || '', { compact: true });
    });
  }

  // ============================================================
  // 汎用タグエディタ（get/set コールバック対象向け）
  //   ボードのカード・シートの行・クイックメモなど、ファイルパスを持たず
  //   データ本体へタグID配列を直接埋め込む対象向け。表示は buildTargetTagEditorUi を共用する。
  //   options: { getIds(): string[], setIds(ids: string[]): Promise<void>|void,
  //     onChange?(): void, compact?: boolean, boxed?: boolean, readOnly?: boolean, sourceFolder?: string }
  // ============================================================
  function renderInlineTagEditor(container, options) {
    if (!container) return;
    if (typeof options?.getIds !== 'function' || typeof options?.setIds !== 'function') return;
    container.textContent = '';
    const ui = buildTargetTagEditorUi(container, options);
    const refresh = () => refreshInlineTagEditorTags(options, ui, refresh);
    bindInlineTagEditor(options, ui, refresh);
    refreshTargetTagOptions(ui.datalist, '', options.sourceFolder);
    refresh();
  }

  async function refreshInlineTagEditorTags(options, ui, refresh) {
    ui.msg.textContent = 'タグを読み込んでいます...';
    try {
      const data = await loadTagsCached(options.sourceFolder);
      const allTags = Array.isArray(data?.tags) ? data.tags : [];
      ui.mutationBlocked = options.readOnly === true || !!data?.mutation_blocked;
      ui.input.disabled = ui.mutationBlocked;
      ui.add.disabled = ui.mutationBlocked;
      const groups = Array.isArray(data?.groups) ? data.groups : [];
      const groupsById = Object.fromEntries(groups.map(g => [g.id, g]));
      const idSet = new Set((options.getIds() || []).map(id => String(id)));
      const tags = sortTagsByGroupOrder(
        allTags.filter(tag => idSet.has(String(tag.id))),
        groups,
      );
      ui.chips.textContent = '';
      if (!tags.length) {
        const empty = document.createElement('span');
        empty.className = 'gb-section-desc';
        empty.textContent = 'タグはありません。';
        ui.chips.appendChild(empty);
      }
      tags.forEach(tag => ui.chips.appendChild(inlineTagChip(
        tag,
        options,
        refresh,
        message => { ui.msg.textContent = message; },
        groupsById,
        ui.mutationBlocked,
      )));
      ui.msg.textContent = ui.mutationBlocked
        ? (options.readOnly === true
          ? 'このトピックは読み取り専用です。'
          : (data?.warning || 'タグ辞書の同期競合を解消してからタグを編集してください。'))
        : '';
    } catch (err) {
      ui.msg.textContent = 'タグを読み込めませんでした: ' + (err.userMessage || err.message || err);
    }
  }

  function inlineTagChip(tag, options, refresh, onError, groupsById, mutationBlocked) {
    const displayName = tag.name || '';
    const tagKey = String(tag?.id || tag?.name || 'tag');
    return createTagChip(tag, {
      groupsById: groupsById || {},
      labelTitle: 'このタグの項目を検索',
      ariaLabel: (displayName || 'タグ') + 'の項目を検索',
      labelDataset: {
        e2eId: `global-tags-inline-search:${tagKey}`,
        globalTagsRole: 'inline-search',
      },
      onActivate() {
        if (window.MeldexTagManagement && typeof window.MeldexTagManagement.showSearchForTag === 'function') {
          window.MeldexTagManagement.showSearchForTag(tag);
        } else {
          searchByTag(tag);
        }
      },
      removeDisabled: !!mutationBlocked,
      removeTitle: mutationBlocked
        ? 'タグ辞書の同期競合を解消してから編集してください'
        : 'タグを外す',
      removeDataset: {
        e2eId: `global-tags-inline-remove:${tagKey}`,
        globalTagsRole: 'inline-remove',
      },
      async onRemove() {
        try {
          const nextIds = (options.getIds() || []).filter(id => String(id) !== String(tag.id));
          await Promise.resolve(options.setIds(nextIds));
          if (typeof options.onChange === 'function') options.onChange();
          await refresh();
        } catch (err) {
          if (typeof onError === 'function') onError('タグを外せませんでした: ' + (err.userMessage || err.message || err));
          await refresh();
        }
      },
    });
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('meldex:tag-dictionary-changed', () => {
      clearTimeout(targetEditorCatalogRefreshTimer);
      targetEditorCatalogRefreshTimer = setTimeout(() => {
        document.querySelectorAll('[data-global-tags-target-path]').forEach(container => {
          renderTargetTagEditor(container, container.dataset.globalTagsTargetPath || '', { compact: true });
        });
      }, 80);
    });
  }

  function bindInlineTagEditor(options, ui, refresh) {
    const addCurrent = async () => {
      if (ui.mutationBlocked) return;
      const name = ui.input.value.trim();
      if (!name) return;
      try {
        const data = await loadTagsCached(options.sourceFolder);
        const allTags = Array.isArray(data?.tags) ? data.tags : [];
        let tag = allTags.find(t => String(t.name || '').trim().toLowerCase() === name.toLowerCase());
        if (!tag) {
          try {
            const created = await createTag({ name }, options.sourceFolder);
            tag = created?.tag || null;
          } catch (createErr) {
            // 競合(同名タグが既に作成済み)などで失敗した場合は再取得してフォールバック
            const retryData = await loadTagsCached(options.sourceFolder);
            tag = (Array.isArray(retryData?.tags) ? retryData.tags : []).find(t => String(t.name || '').trim().toLowerCase() === name.toLowerCase());
            if (!tag) throw createErr;
          }
        }
        if (!tag?.id) return;
        const ids = new Set((options.getIds() || []).map(id => String(id)));
        ids.add(String(tag.id));
        await Promise.resolve(options.setIds([...ids]));
        ui.input.value = '';
        if (typeof options.onChange === 'function') options.onChange();
        await refresh();
        await refreshTargetTagOptions(ui.datalist, '', options.sourceFolder);
        if (window.MeldexTagManagement && typeof window.MeldexTagManagement.refresh === 'function') {
          window.MeldexTagManagement.refresh();
        }
      } catch (err) {
        ui.msg.textContent = 'タグを追加できませんでした: ' + (err.userMessage || err.message || err);
      }
    };
    ui.add.addEventListener('click', addCurrent);
    ui.input.addEventListener('keydown', event => {
      if (event.key === 'Enter') addCurrent();
    });
  }

  // ============================================================
  // エクスポート
  // ============================================================
  window.renderGlobalTagTargetEditor = renderTargetTagEditor;
  window.hydrateGlobalTagTargetEditors = hydrateTargetEditors;
  window.searchGlobalTagTargets = searchByTag;
  window.renderInlineTagEditor = renderInlineTagEditor;

  // タグ管理タブやファイル別エディタから使う API/ユーティリティ群を一括公開
  window.MeldexGlobalTags = {
    // タグ
    loadTags,
    loadTagsCached,
    getCachedTagsSync,
    resolveCommonTagsFilterValueSync,
    invalidateTagsCatalogCache,
    notifyDictionaryChanged,
    createTag,
    updateTag,
    updateTagOrder,
    deleteTag,
    mergeTag,
    restoreMergedTag,
    restoreCatalogSnapshot,
    // グループ
    loadGroups,
    createGroup,
    materializeExternalSuggestion,
    updateGroup,
    updateGroupOrder,
    deleteGroup,
    // プリセット / 自動タグ
    loadAutoTagPresets,
    installAutoTagPreset,
    manageAutoTagPreset,
    resolveTagDictionaryConflict,
    autoTag,
    // 対象ファイル別
    loadTargetTags,
    primeTargetTagsCache,
    getCachedTargetTagsSync,
    invalidateTargetTagsCache,
    addTargetTag,
    removeTargetTag,
    setTargetTags,
    updateTargetTags,
    bulkUpdateTargetTags,
    tagHistoryLane,
    reserveTagHistory,
    pushTagHistory,
    mergeExistingTagNames,
    retryQuickMemoAssignments,
    searchByTag,
    openTaggedTarget,
    // コンパクト表示
    getCompactTagDisplayLimit,
    setCompactTagDisplayLimit,
    // 色
    tagColor,
    effectiveTagColor,
    groupOrderMap,
    sortTagsByGroupOrder,
    createTagChip,
  };
})();
