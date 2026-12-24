/* ==============================
   gb-db-search.js: シート横断キーワード検索
   全シートのエントリ名+プロパティ値をフリーワードで横断検索
   ============================== */

/**
 * シート横断検索を実行する
 * @param {string} query - 検索キーワード
 * @param {string} scope - 特定シートパス（空=全シート）
 * @returns {Promise<object>} シート検索レスポンス
 */
async function doDbSearch(query, scope) {
  if (!query) return { entities: [] };
  const params = new URLSearchParams({ q: query });
  if (scope) {
    params.set('scope', scope);
  }
  return await apiFetch('/sheet-search?' + params.toString());
}

/* --- 現在のシート内検索/置換バー --- */

let _dbFindState = {
  bar: null,
  ctx: null,
  dbPath: '',
  query: '',
  matches: [],
  index: -1,
};

function _dbFindCssEscape(value) {
  return MeldexEscape.cssIdent(value);
}

function _dbFindCurrentCtx() {
  return (typeof _currentPaneState === 'function' ? _currentPaneState() : null) || {};
}

function _dbFindOwnsSheet(ctx, dbPath, requireActive = true) {
  if (!dbPath || ctx?.destroyed || ctx?.containerEl?.isConnected === false) return false;
  if ((ctx && 'dbPath' in ctx ? ctx.dbPath : state.currentDbPath) !== dbPath) return false;
  // 読取専用の検索は明示されたパネルでも使う。保存・履歴の表示更新は操作中のパネルだけ。
  if (!requireActive) return true;
  if (typeof _currentPaneState === 'function' && _currentPaneState() !== ctx) return false;
  // タブは同期的に切り替わるが、ペインの dbPath は次の読込開始まで前のまま。
  if (ctx?.paneId && !ctx.embedded && ctx.surface !== 'subpanel'
      && typeof _meldexResolveActiveTabHistoryScope === 'function' && typeof _dbScope === 'function') {
    const scope = _meldexResolveActiveTabHistoryScope(ctx.paneId);
    if (scope != null && scope !== _dbScope(dbPath)) return false;
  }
  return true;
}

function _dbFindData(ctx, dbPath) {
  // 明示されたペインで読込中・読込失敗なら、他のペインのデータで補わない。
  if (ctx && 'pivotData' in ctx) return ctx.dbPath === dbPath ? ctx.pivotData : null;
  return state.currentDbPath === dbPath ? state.pivotData : null;
}

function _dbFindSnapshot(ctx, dbPath) {
  const data = _dbFindData(ctx, dbPath);
  return { ctx, dbPath, loadSeq: ctx?._dbLoadSeq, pivot: data && new WeakRef(data) };
}

function _dbFindIsCurrent(snapshot, requireActive = true) {
  return !!snapshot?.pivot && snapshot.loadSeq === snapshot.ctx?._dbLoadSeq
    && _dbFindOwnsSheet(snapshot.ctx, snapshot.dbPath, requireActive)
    && snapshot.pivot.deref() === _dbFindData(snapshot.ctx, snapshot.dbPath);
}

function _dbFindRoot(ctx) {
  return (typeof _paneEl === 'function' && (_paneEl(ctx, '.pivot-view') || _paneEl(ctx, '#db-view-container')))
    || ctx?.containerEl
    || document.getElementById('pivot-view')
    || document.getElementById('db-view-container')
    || document.body;
}

function _positionDbFindBar() {
  const bar = _dbFindState.bar;
  if (!bar) return;
  const root = _dbFindRoot(_dbFindState.ctx);
  const rect = root.getBoundingClientRect?.() || { top: 0, right: document.documentElement.clientWidth };
  const width = bar.offsetWidth || 420;
  const top = Math.max(8, rect.top + 8);
  const left = Math.max(8, rect.right - width - 16);
  bar.style.top = top + 'px';
  bar.style.left = left + 'px';
  bar.style.right = '';
  if (typeof clampPopupToViewport === 'function') clampPopupToViewport(bar);
}

function _dbFindRegex(query) {
  const escaped = String(query || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return escaped ? new RegExp(escaped, 'gi') : null;
}

function _dbFindValueRef(dbPath, entityName, propName, val, rawIndex, pivotData) {
  return {
    file: val?.file || _entityPath(dbPath, entityName, pivotData),
    property: val?.property || propName,
    entry_path: val?.entry_path || pivotData?.entities?.[entityName]?._entry_path,
    entry_id: val?.entry_id || pivotData?.entities?.[entityName]?._id,
    candidate_id: val?.candidate_id, candidate_index: val?.candidate_index != null ? val.candidate_index : rawIndex,
    value: val?.value,
    status: val?.status,
  };
}

function _dbFindVisibleProps(dbPath, pivotData) {
  let props = Array.isArray(pivotData?.properties) ? pivotData.properties : [];
  if (typeof filterDeletedDbProperties === 'function') props = filterDeletedDbProperties(dbPath, props);
  const hidden = typeof getHiddenCols === 'function'
    ? getHiddenCols(dbPath, { ctx: _dbFindState.ctx })
    : [];
  return props.filter(propName => !hidden.includes(propName));
}

function _dbFindCollectMatches(query, ctx, dbPath) {
  const pivotData = _dbFindData(ctx, dbPath);
  const entities = pivotData?.entities || {};
  const props = _dbFindVisibleProps(dbPath, pivotData);
  const needle = String(query || '').toLowerCase();
  if (!needle) return [];
  const matches = [];
  const propTypes = typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath, ctx) : {};
  const advFilters = typeof getAdvancedFilters === 'function' ? getAdvancedFilters(dbPath, { ctx }) : [];
  const columnValueFilters = typeof getColumnValueFilters === 'function' ? getColumnValueFilters(dbPath, { ctx }) : {};
  const entityNames = typeof _dbSortedEntityNames === 'function'
    ? _dbSortedEntityNames(pivotData, dbPath, ctx, {
        applyAdvancedFilters: true,
        propTypes,
        advFilters,
        columnValueFilters,
        filterMode: ctx?.filter,
      })
    : Object.keys(entities);
  entityNames.forEach(entityName => {
    const entityData = entities[entityName] || {};
    const entityText = String(entityName || '');
    const lowerName = entityText.toLowerCase();
    let pos = 0;
    while ((pos = lowerName.indexOf(needle, pos)) >= 0) {
      matches.push({ kind: 'entity', entityName, text: entityText, start: pos, end: pos + query.length,
        entryId: entityData._id || entityData.entry_id, entryPath: entityData._entry_path });
      pos += query.length;
    }
    props.forEach(propName => {
      const rawValues = Array.isArray(entityData[propName]) ? entityData[propName] : [];
      const values = typeof filterValues === 'function' ? filterValues(rawValues, undefined, ctx?.filter) : rawValues;
      values.forEach(val => {
        const text = _dbSearchValueText(val?.value);
        if (!text) return;
        const lowerText = text.toLowerCase();
        let valuePos = lowerText.indexOf(needle);
        if (valuePos < 0) return;
        const rawIndex = Math.max(0, rawValues.indexOf(val));
        while (valuePos >= 0) {
          matches.push({
            kind: 'value',
            rawIndex,
            entityName,
            propName,
            text,
            start: valuePos,
            end: valuePos + query.length,
            valObj: _dbFindValueRef(dbPath, entityName, propName, val, rawIndex, pivotData),
          });
          valuePos = lowerText.indexOf(needle, valuePos + query.length);
        }
      });
    });
  });
  return matches;
}

// 同じ表のままセルを編集した場合も、保存時の最新の版に古い検索結果を載せない。
function _dbFindMatchUnchanged(match, ctx, dbPath) {
  const data = _dbFindData(ctx, dbPath);
  const row = data?.entities?.[match.entityName];
  if (!row) return false;
  if (match.kind === 'entity') {
    return (row._id || row.entry_id) === match.entryId && row._entry_path === match.entryPath;
  }
  const val = row[match.propName]?.[match.rawIndex];
  if (!val || _dbSearchValueText(val.value) !== match.text) return false;
  const ref = _dbFindValueRef(dbPath, match.entityName, match.propName, val, match.rawIndex, data);
  return ['file', 'entry_path', 'property', 'entry_id', 'candidate_id', 'candidate_index']
    .every(key => ref[key] === match.valObj[key]);
}

function _dbFindClearCurrentMark() {
  document.querySelectorAll('.db-find-current-cell').forEach(el => el.classList.remove('db-find-current-cell'));
  document.querySelectorAll('mark.db-find-current-text').forEach(mark => {
    const parent = mark.parentNode;
    mark.replaceWith(document.createTextNode(mark.textContent || ''));
    parent?.normalize?.();
  });
}

function _dbFindCellForMatch(match) {
  const root = _dbFindRoot(_dbFindState.ctx);
  const row = root.querySelector(`tbody tr[data-entity-name="${_dbFindCssEscape(match.entityName)}"]`)
    || (!_dbFindState.ctx?.containerEl && document.querySelector(`tbody tr[data-entity-name="${_dbFindCssEscape(match.entityName)}"]`));
  if (!row) return null;
  if (match.kind === 'entity') return row.querySelector('.col-entity') || row.firstElementChild;
  return row.querySelector(`td[data-prop-name="${_dbFindCssEscape(match.propName)}"]`);
}

function _dbFindEnsureMatchRendered(match) {
  const ctx = _dbFindState.ctx;
  if (!ctx || !match?.entityName || _dbFindCellForMatch(match)) return false;
  if (typeof _dbRevealVirtualEntityRow === 'function' && _dbRevealVirtualEntityRow(ctx, match.entityName)) return true;
  return false;
}

function _dbFindOccurrenceInCell(match) {
  const index = _dbFindState.index;
  let occurrence = 0;
  for (let i = 0; i < index; i++) {
    const candidate = _dbFindState.matches[i];
    if (candidate.kind !== match.kind || candidate.entityName !== match.entityName) continue;
    if (match.kind === 'value' && candidate.propName !== match.propName) continue;
    occurrence++;
  }
  return occurrence;
}

function _dbFindMarkText(cell, query, occurrence) {
  const needle = String(query || '').toLocaleLowerCase('ja');
  if (!cell || !needle) return null;
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || !node.nodeValue) return NodeFilter.FILTER_REJECT;
      if (parent.closest('mark.db-find-current-text,button,input,textarea,select,script,style')) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let remaining = Math.max(0, Number(occurrence) || 0);
  let node;
  while ((node = walker.nextNode())) {
    const text = String(node.nodeValue || '');
    const lower = text.toLocaleLowerCase('ja');
    let offset = 0;
    while (offset <= lower.length - needle.length) {
      const found = lower.indexOf(needle, offset);
      if (found < 0) break;
      if (remaining > 0) {
        remaining--;
        offset = found + Math.max(1, needle.length);
        continue;
      }
      const before = text.slice(0, found);
      const matchText = text.slice(found, found + needle.length);
      const after = text.slice(found + needle.length);
      const mark = document.createElement('mark');
      mark.className = 'db-find-current-text';
      mark.textContent = matchText;
      mark.setAttribute('aria-current', 'true');
      const fragment = document.createDocumentFragment();
      if (before) fragment.appendChild(document.createTextNode(before));
      fragment.appendChild(mark);
      if (after) fragment.appendChild(document.createTextNode(after));
      node.replaceWith(fragment);
      return mark;
    }
  }
  return null;
}

function _dbFindRevealCell(match) {
  const cell = match ? _dbFindCellForMatch(match) : null;
  if (!cell) return false;
  cell.classList.add('db-find-current-cell');
  const mark = _dbFindMarkText(cell, _dbFindState.query, _dbFindOccurrenceInCell(match));
  (mark || cell).scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
  if (typeof setActiveCell === 'function' && match.kind === 'value') setActiveCell(cell, { scroll: false });
  return true;
}

function _dbFindRevealWhenRendered(match, attempt = 0) {
  const current = _dbFindState.matches[_dbFindState.index];
  if (!current || current !== match || !_dbFindState.bar?.isConnected) return;
  if (_dbFindState.snapshot && !_dbFindIsCurrent(_dbFindState.snapshot, false)) return;
  if (_dbFindRevealCell(match)) return;
  if (attempt < 40) setTimeout(() => _dbFindRevealWhenRendered(match, attempt + 1), attempt < 5 ? 0 : 30);
}

function _dbFindUpdateStatus() {
  const count = _dbFindState.bar?.querySelector?.('[data-db-find-count]');
  if (!count) return;
  const total = _dbFindState.matches.length;
  count.textContent = total ? `${_dbFindState.index + 1}/${total}` : '0/0';
}

function _dbFindShowCurrent() {
  _dbFindClearCurrentMark();
  const match = _dbFindState.matches[_dbFindState.index];
  if (match && _dbFindEnsureMatchRendered(match)) _dbFindRevealWhenRendered(match);
  else if (match && !_dbFindRevealCell(match)) _dbFindRevealWhenRendered(match);
  _dbFindUpdateStatus();
}

function _dbFindRun(direction = 1) {
  if (!_dbFindOwnsSheet(_dbFindState.ctx, _dbFindState.dbPath, false)) return;
  const input = _dbFindState.bar?.querySelector?.('[data-db-find-query]');
  const query = String(input?.value || '');
  const sameQuery = query === _dbFindState.query && _dbFindState.matches.length > 0
    && _dbFindIsCurrent(_dbFindState.snapshot, false);
  if (!query) {
    _dbFindState.query = '';
    _dbFindState.matches = [];
    _dbFindState.index = -1;
    _dbFindClearCurrentMark();
    _dbFindUpdateStatus();
    return;
  }
  if (!sameQuery) {
    const findCtx = _dbFindState.ctx;
    const findDbPath = _dbFindState.dbPath;
    const snapshot = _dbFindSnapshot(findCtx, findDbPath);
    const skipHydration = _dbFindState._skipHydrationOnce === true;
    _dbFindState._skipHydrationOnce = false;
    if (!skipHydration && typeof _dbPivotHasUnhydratedRows === 'function' && _dbPivotHasUnhydratedRows(findCtx)
        && typeof _dbAwaitFullPivotValues === 'function') {
      // 大きなシートの未読込の行も検索対象にするため、全件を読み込んでから探し直す。
      // 読込に失敗した時は読込済みの行だけで探す（同じ読込を繰り返さない）。
      const startedState = _dbFindState;
      _dbAwaitFullPivotValues(findCtx, findDbPath).then(ok => {
        if (_dbFindState !== startedState || _dbFindState.ctx !== findCtx
            || !_dbFindIsCurrent(snapshot, false) || input.value !== query) return;
        if (!ok) _dbFindState._skipHydrationOnce = true;
        _dbFindRun(direction);
      });
      return;
    }
    _dbFindState.query = query;
    _dbFindState.snapshot = snapshot;
    _dbFindState.matches = _dbFindCollectMatches(query, _dbFindState.ctx, _dbFindState.dbPath);
    _dbFindState.index = direction >= 0 ? 0 : _dbFindState.matches.length - 1;
  } else {
    _dbFindState.index = (_dbFindState.index + (direction >= 0 ? 1 : -1) + _dbFindState.matches.length) % _dbFindState.matches.length;
  }
  if (!_dbFindState.matches.length) _dbFindState.index = -1;
  _dbFindShowCurrent();
}

function closeDbFindReplace() {
  _dbFindClearCurrentMark();
  _dbFindState.bar?.remove?.();
  window.removeEventListener('resize', _positionDbFindBar);
  _dbFindState = { bar: null, ctx: null, dbPath: '', query: '', matches: [], index: -1 };
}

function _setDbFindMode(mode) {
  const replaceMode = String(mode || '').toLowerCase() === 'replace';
  _dbFindState.bar?.classList.toggle('replace-open', replaceMode);
}

function openDbFindReplace(mode = 'find') {
  const ctx = _dbFindCurrentCtx();
  const dbPath = ctx?.dbPath || state.currentDbPath || '';
  if (!dbPath) return false;
  if (_dbFindState.bar) {
    if (_dbFindState.ctx !== ctx || _dbFindState.dbPath !== dbPath) {
      // 入力欄は再利用しても、前のシートの一致箇所や読込待ちは引き継がない。
      _dbFindClearCurrentMark();
      _dbFindState = { bar: _dbFindState.bar, ctx, dbPath, query: '', matches: [], index: -1 };
      _dbFindUpdateStatus();
    }
    _setDbFindMode(mode);
    _positionDbFindBar();
    _dbFindState.bar.querySelector('[data-db-find-query]')?.focus();
    return true;
  }

  const bar = document.createElement('div');
  bar.className = 'db-find-bar';
  bar.innerHTML = `
    <textarea data-db-find-query data-e2e-id="db-find-query" rows="1" placeholder="検索..."></textarea>
    <span data-db-find-count class="db-find-count">0/0</span>
    <button type="button" data-db-find-prev data-e2e-id="db-find-prev" title="前へ">↑</button>
    <button type="button" data-db-find-next data-e2e-id="db-find-next" title="次へ">↓</button>
    <textarea data-db-find-replace data-e2e-id="db-find-replace" rows="1" placeholder="置換..."></textarea>
    <button type="button" data-db-find-replace-one data-e2e-id="db-find-replace-one" title="置換">置換</button>
    <button type="button" data-db-find-replace-all data-e2e-id="db-find-replace-all" title="全置換">全置換</button>
    <button type="button" data-db-find-close data-e2e-id="db-find-close" title="検索を閉じる">×</button>
  `;
  document.body.appendChild(bar);
  _dbFindState = { bar, ctx, dbPath, query: '', matches: [], index: -1 };
  _setDbFindMode(mode);
  _positionDbFindBar();

  const queryInput = bar.querySelector('[data-db-find-query]');
  const replaceInput = bar.querySelector('[data-db-find-replace]');
  const autoResize = (ta) => {
    const lines = String(ta.value || '').split('\n').length;
    ta.rows = Math.min(Math.max(1, lines), 5);
    ta.classList.toggle('multiline', lines > 1);
  };
  let queryComposing = false;
  queryInput.addEventListener('input', () => {
    autoResize(queryInput);
    if (!queryInput.value) _dbFindRun(1);
  });
  queryInput.addEventListener('compositionstart', () => { queryComposing = true; });
  queryInput.addEventListener('compositionend', () => {
    queryComposing = false;
    autoResize(queryInput);
    _dbFindRun(1);
  });
  replaceInput.addEventListener('input', () => autoResize(replaceInput));
  queryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeDbFindReplace(); return; }
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'h') { e.preventDefault(); _setDbFindMode('replace'); return; }
    if (e.key === 'Enter') {
      if (queryComposing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      _dbFindRun(e.shiftKey ? -1 : 1);
    }
  });
  replaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeDbFindReplace(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); _dbFindReplaceCurrent(); }
  });
  bar.querySelector('[data-db-find-prev]').addEventListener('click', () => _dbFindRun(-1));
  bar.querySelector('[data-db-find-next]').addEventListener('click', () => _dbFindRun(1));
  bar.querySelector('[data-db-find-replace-one]').addEventListener('click', () => _dbFindReplaceCurrent());
  bar.querySelector('[data-db-find-replace-all]').addEventListener('click', () => _dbFindReplaceAll());
  bar.querySelector('[data-db-find-close]').addEventListener('click', () => closeDbFindReplace());
  window.addEventListener('resize', _positionDbFindBar, { passive: true });
  setTimeout(() => queryInput.focus(), 0);
  return true;
}

// target は置換を始めた時のシートとパネル。置換の保存中に検索バーを閉じると _dbFindState が空に戻るので、
// 今の状態ではなく始めた時の対象で読み直す（空のシートを開いてシートが消えていた、exe、2026-11-21）。
async function _dbFindRefreshAfterChange(preferredIndex = 0, target = null) {
  const startedState = target?.state || _dbFindState;
  const dbPath = target?.dbPath ?? _dbFindState.dbPath;
  const ctx = target?.ctx ?? _dbFindState.ctx;
  const query = target?.query ?? _dbFindState.query;
  if (!_dbFindOwnsSheet(ctx, dbPath) || (target?.snapshot && !_dbFindIsCurrent(target.snapshot))) return;
  if (typeof selectDatabase === 'function') {
    const loaded = await selectDatabase(dbPath, ctx, {
      silent: true,
      skipRecent: true,
      skipNavPush: true,
      skipSaveLastView: true,
    });
    if (loaded?.ok === false || loaded?.stale) return;
  } else if (typeof renderPivot === 'function') {
    renderPivot(ctx);
  }
  if (_dbFindState !== startedState || !_dbFindOwnsSheet(ctx, dbPath)) return;
  const snapshot = _dbFindSnapshot(ctx, dbPath);
  if (typeof _dbAwaitFullPivotValues === 'function') await _dbAwaitFullPivotValues(ctx, dbPath);
  // 検索バーが閉じられた・別のシートで開き直された後は、一致の一覧を書き換えない
  if (_dbFindState !== startedState || _dbFindState.dbPath !== dbPath || !_dbFindIsCurrent(snapshot)
      || _dbFindState.bar?.querySelector('[data-db-find-query]')?.value !== query) return;
  _dbFindState.snapshot = snapshot;
  _dbFindState.matches = _dbFindCollectMatches(query, ctx, dbPath);
  _dbFindState.index = _dbFindState.matches.length ? Math.min(Math.max(0, preferredIndex), _dbFindState.matches.length - 1) : -1;
  _dbFindShowCurrent();
}

// 履歴が保持するのは保存先。元のペインは別シート用に再利用されるので、表示先は実行時に決める。
async function _dbFindRefreshHistory(dbPath, originalCtx, updateRow) {
  const ctx = typeof _currentPaneState === 'function' ? _currentPaneState() : originalCtx;
  if (!_dbFindOwnsSheet(ctx, dbPath)) return;
  if (updateRow && await updateRow(ctx)) return;
  if (_dbFindOwnsSheet(ctx, dbPath) && typeof selectDatabase === 'function') {
    await selectDatabase(dbPath, ctx, { silent: true, skipRecent: true, skipNavPush: true, skipSaveLastView: true });
  }
}

async function _dbFindRenameEntity(match, nextName, target = null) {
  const dbPath = target?.dbPath ?? _dbFindState.dbPath;
  const ctx = target?.ctx ?? _dbFindState.ctx;
  if (!_dbFindOwnsSheet(ctx, dbPath)) throw new Error('シートが切り替わったためトピックの改名を中止しました');
  const pivotData = _dbFindData(ctx, dbPath);
  const cleanName = String(nextName || '').trim();
  if (!cleanName) throw new Error('トピック名を空にはできません');
  if (cleanName !== match.entityName && pivotData?.entities && Object.prototype.hasOwnProperty.call(pivotData.entities, cleanName)) {
    throw new Error('同じトピック名が既にあります: ' + cleanName);
  }
  const oldName = match.entityName;
  const path = _entityPath(dbPath, oldName, pivotData);
  const entryId = match.entryId || '';
  const result = await window.GbDbEntryIdentity.rename({ dbPath, oldName, newName: cleanName, path, ctx, entryId });
  // IDのない旧形式も含め、取り消し時に別シートの同名行からIDや保存先を拾わせない。
  const savedId = result?.entry_id || entryId;
  if (typeof _dbUndoRename === 'function') _dbUndoRename(dbPath, oldName, cleanName, undefined, {
    entryId: savedId,
    path: result?.new_path || path,
    onRestored: () => _dbFindRefreshHistory(dbPath, ctx, live => {
      if (!savedId || typeof _dbRefreshTopicHistoryRow !== 'function') return false;
      const undo = live.pivotData?.entities?.[oldName]?._id === savedId;
      return _dbRefreshTopicHistoryRow(live, dbPath, undo ? oldName : cleanName, savedId, undo ? cleanName : oldName);
    }),
  });
}

async function _dbFindReplaceCurrent() {
  if (!_dbFindOwnsSheet(_dbFindState.ctx, _dbFindState.dbPath)) return;
  const query = String(_dbFindState.bar?.querySelector?.('[data-db-find-query]')?.value || '');
  if (query !== _dbFindState.query || !_dbFindState.matches.length) _dbFindRun(1);
  if (query !== _dbFindState.query) return;
  const index = _dbFindState.index;
  const match = _dbFindState.matches[index];
  if (!match) return;
  const { ctx, dbPath, snapshot } = _dbFindState;
  if (!_dbFindIsCurrent(snapshot) || !_dbFindMatchUnchanged(match, ctx, dbPath)) {
    _dbFindState.matches = [];
    _dbFindRun(1);
    if (typeof showStatus === 'function') showStatus('シートの内容が変わったため、検索結果を更新しました');
    return;
  }
  const replacement = String(_dbFindState.bar?.querySelector?.('[data-db-find-replace]')?.value || '');
  const refreshTarget = { state: _dbFindState, dbPath, ctx, query, snapshot };
  const nextText = match.text.slice(0, match.start) + replacement + match.text.slice(match.end);
  try {
    if (match.kind === 'entity') {
      await _dbFindRenameEntity(match, nextText, refreshTarget);
    } else {
      const oldValue = String(match.valObj.value ?? '');
      await _apiPutValue(match.valObj, { new_value: nextText, __source: 'sheet-find-replace' });
      if (typeof _dbUndoValue === 'function') {
        _dbUndoValue('シート置換: ' + match.propName, match.valObj, oldValue, nextText, undefined, undefined, {
          dbPath, ctx: _dbFindOwnsSheet(ctx, dbPath) ? ctx : undefined,
          onHistoryChanged: () => _dbFindRefreshHistory(dbPath, ctx, live => {
            if (typeof _dbRefreshEntityAfterHistory !== 'function') return false;
            const ref = match.valObj;
            const path = typeof _resolveEntityPathFromValObj === 'function' ? _resolveEntityPathFromValObj(ref) : ref.file;
            return _dbRefreshEntityAfterHistory(dbPath, live, path, ref.property, ref.entry_id);
          }),
        });
      }
    }
    await _dbFindRefreshAfterChange(index, refreshTarget);
  } catch (e) {
    if (typeof showStatus === 'function') showStatus(e?.message || '置換に失敗しました', true);
  }
}

async function _dbFindReplaceAll() {
  const started = _dbFindState;
  const { ctx, dbPath, bar } = started;
  const snapshot = _dbFindSnapshot(ctx, dbPath);
  const queryInput = bar?.querySelector('[data-db-find-query]');
  const replaceInput = bar?.querySelector('[data-db-find-replace]');
  const query = String(queryInput?.value || '');
  const replacement = String(replaceInput?.value || '');
  const regex = _dbFindRegex(query);
  if (!regex || !_dbFindIsCurrent(snapshot)) return;
  // 未読込行を取得する間に別のシートや新しい入力へ置換を転送しない。
  if (typeof _dbAwaitFullPivotValues === 'function' && !(await _dbAwaitFullPivotValues(ctx, dbPath))) return;
  if (_dbFindState !== started || !_dbFindIsCurrent(snapshot)
      || queryInput.value !== query || replaceInput?.value !== replacement) return;
  const matches = _dbFindCollectMatches(query, ctx, dbPath);
  if (query !== started.query || !started.matches.length || !_dbFindIsCurrent(started.snapshot)) {
    started.query = query;
    started.snapshot = snapshot;
    started.matches = matches;
    started.index = matches.length ? 0 : -1;
    _dbFindShowCurrent();
  }
  const refreshTarget = { state: started, dbPath, ctx, query, snapshot };
  const valueTasks = new Map();
  const entityTasks = new Map();

  matches.forEach(match => {
    if (match.kind === 'entity') {
      entityTasks.set(match.entityName, { match, newName: match.text.replace(regex, replacement) });
      return;
    }
    const key = [match.valObj.file, match.valObj.property, match.valObj.candidate_index].join('\n');
    if (!valueTasks.has(key)) {
      const oldValue = String(match.valObj.value ?? '');
      valueTasks.set(key, { match, oldValue, nextValue: oldValue.replace(regex, replacement) });
    }
  });

  let count = 0;
  // 全置換は1回の操作なので、置換した値をまとめて1件の履歴にする（1回の取り消しで全部戻す）。
  const appliedValues = [];
  const historyDbPath = dbPath;
  const historyCtx = ctx;
  const pushReplaceHistory = () => {
    if (!appliedValues.length || typeof historyPush !== 'function') return;
    const items = appliedValues.slice();
    const scope = typeof _dbScope === 'function' ? _dbScope(historyDbPath) : undefined;
    const reload = () => _dbFindRefreshHistory(historyDbPath, historyCtx);
    historyPush('シート全置換: ' + items.length + '件',
      async () => {
        for (const item of items.slice().reverse()) await _apiPutValue(item.match.valObj, { new_value: item.oldValue });
        await reload();
      },
      async () => {
        for (const item of items) await _apiPutValue(item.match.valObj, { new_value: item.nextValue });
        await reload();
      },
      scope);
  };
  try {
    const pivotData = _dbFindData(ctx, dbPath);
    const entityNames = new Set(Object.keys(pivotData?.entities || {}));
    const plannedEntityNames = new Set();
    for (const [oldName, { newName: rawNewName }] of entityTasks.entries()) {
      const newName = String(rawNewName || '').trim();
      if (!newName) throw new Error('トピック名を空にはできません');
      if (oldName === newName) continue;
      if (plannedEntityNames.has(newName)) throw new Error('置換後のトピック名が重複します: ' + newName);
      if (entityNames.has(newName)) throw new Error('同じトピック名が既にあります: ' + newName);
      plannedEntityNames.add(newName);
    }
    const verifyTarget = match => {
      if (!_dbFindIsCurrent(snapshot) || !_dbFindMatchUnchanged(match, ctx, dbPath)) {
        throw new Error('対象のシートまたは内容が変わったため、残りの置換を中止しました');
      }
    };
    for (const item of valueTasks.values()) {
      if (item.oldValue === item.nextValue) continue;
      verifyTarget(item.match);
      await _apiPutValue(item.match.valObj, { new_value: item.nextValue, __source: 'sheet-find-replace-all' });
      appliedValues.push(item);
      count++;
    }
    pushReplaceHistory();
    appliedValues.length = 0;
    for (const [oldName, { match, newName }] of entityTasks.entries()) {
      if (oldName === newName) continue;
      verifyTarget(match);
      await _dbFindRenameEntity(match, newName, refreshTarget);
      count++;
    }
    await _dbFindRefreshAfterChange(0, refreshTarget);
    if (typeof showStatus === 'function') showStatus(count + '件置換しました');
  } catch (e) {
    // 途中で失敗した時も、保存できた分は取り消せるように履歴へ残す。
    pushReplaceHistory();
    if (typeof showStatus === 'function') showStatus(e?.message || '全置換に失敗しました', true);
  }
}

if (typeof window !== 'undefined') {
  window.openDbFindReplace = openDbFindReplace;
  window.closeDbFindReplace = closeDbFindReplace;
}

/* --- 検索モーダル --- */

/**
 * シート横断検索モーダルを表示
 */
function showDbSearchModal(options) {
  const opts = options || {};
  const preferredScope = opts.scope === 'current' ? (state.currentDbPath || '') : (opts.scope || '');
  const returnFocus = typeof opts.returnFocus === 'function'
    ? opts.returnFocus
    : (opts.returnFocus?.isConnected ? opts.returnFocus : null);
  const body = document.createElement('div');
  body.className = 'gb-db-search-body';

  // ヘッダー
  const header = document.createElement('div');
  header.className = 'gb-db-search-controls';

  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.e2eId = 'db-search-input';
  input.placeholder = 'シート横断検索...（トピック名・列の値）';

  const scopeSelect = document.createElement('select');
  scopeSelect.dataset.e2eId = 'db-search-scope';
  const optAll = document.createElement('option');
  optAll.value = '';
  optAll.textContent = '全シート';
  scopeSelect.appendChild(optAll);
  // 既知のDBを列挙（フォルダツリーのルートから探索）
  _populateDbScopeOptions(scopeSelect);
  if (preferredScope && !Array.from(scopeSelect.options).some(opt => opt.value === preferredScope)) {
    const optCurrent = document.createElement('option');
    optCurrent.value = preferredScope;
    optCurrent.textContent = '現在のシート';
    scopeSelect.insertBefore(optCurrent, scopeSelect.options[1] || null);
  }
  if (preferredScope) {
    scopeSelect.value = preferredScope;
  }

  header.appendChild(input);
  header.appendChild(scopeSelect);
  body.appendChild(header);

  // 結果エリア
  const resultArea = document.createElement('div');
  resultArea.className = 'gb-db-search-results';
  resultArea.dataset.e2eId = 'db-search-results';
  resultArea.innerHTML = '<div style="text-align:center;padding:40px;color:var(--fg2);">キーワードを入力してEnterで検索</div>';
  body.appendChild(resultArea);

  // フッター
  const statusSpan = document.createElement('span');
  statusSpan.className = 'gb-db-search-status';
  statusSpan.dataset.e2eId = 'db-search-status';
  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'gb-btn gb-btn-sm';
  exportBtn.dataset.e2eId = 'db-search-export';
  exportBtn.textContent = 'CSVエクスポート';
  const setExportVisible = visible => {
    exportBtn.dataset.dbSearchExportVisible = visible ? '1' : '0';
    exportBtn.style.display = visible ? '' : 'none';
    const compact = window.matchMedia?.('(max-width: 600px)')?.matches === true;
    statusSpan.style.display = compact && !visible ? 'none' : '';
    closeBtn.style.flex = compact && !visible ? '1 1 100%' : '';
    closeBtn.style.width = compact && !visible ? '100%' : '';
  };
  exportBtn.addEventListener('click', () => _exportDbSearchCsv(lastResults));
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gb-btn gb-btn-sm';
  closeBtn.dataset.e2eId = 'db-search-close';
  closeBtn.textContent = '閉じる';
  setExportVisible(false);

  let lastResults = [];
  let searchSeq = 0;
  const modalApi = window.GBUI.createModal({
    id: 'database-cross-sheet-search-dialog',
    title: 'シート横断検索',
    body,
    footer: [statusSpan, exportBtn, closeBtn],
    variant: 'standard',
    extraClass: 'gb-db-search-modal',
    geometryKey: 'database-cross-sheet-search',
    initialFocus: '[data-e2e-id="db-search-input"]',
    returnFocus: returnFocus || undefined,
    onClose: () => { searchSeq += 1; },
  });
  const overlay = modalApi.overlay;
  modalApi.footer.classList.add('gb-db-search-footer');
  overlay.classList.add('modal-overlay');
  overlay.dataset.dbSearchDialog = '1';
  const headerClose = modalApi.header.querySelector('.gb-modal-close');
  if (headerClose) headerClose.dataset.e2eId = 'db-search-close-icon';
  closeBtn.addEventListener('click', () => modalApi.close('close-button'));

  // 検索実行
  async function doSearch() {
    const q = input.value.trim();
    const seq = ++searchSeq;
    if (!q) {
      lastResults = [];
      setExportVisible(false);
      resultArea.innerHTML = '<div style="text-align:center;padding:40px;color:var(--fg2);">キーワードを入力してEnterで検索</div>';
      statusSpan.textContent = '';
      return;
    }
    lastResults = [];
    setExportVisible(false);
    statusSpan.textContent = '検索中...';
    resultArea.innerHTML = '';
    try {
      const data = await doDbSearch(q, scopeSelect.value);
      if (seq !== searchSeq) return;
      const searchContext = window.MeldexDynamicViewValues?.getEvaluationContext
        ? window.MeldexDynamicViewValues.getEvaluationContext() : {};
      lastResults = window.MeldexDbCrossSearchDynamic?.filterResults
        ? window.MeldexDbCrossSearchDynamic.filterResults(data.entities || [], searchContext)
        : (data.entities || []);
      _renderDbSearchResults(resultArea, lastResults, q, entry => {
        modalApi.close('result-select');
        if (entry.path) _dbOpenConfiguredTarget(entry.path, entry.name || '', { linkType: 'entity' });
      });
      statusSpan.textContent = lastResults.length + '件（' + (data.total_dbs_scanned || '?') + 'シート検索）';
      setExportVisible(lastResults.length > 0);
    } catch (e) {
      if (seq !== searchSeq) return;
      lastResults = [];
      setExportVisible(false);
      resultArea.innerHTML = '<div style="text-align:center;padding:20px;color:var(--red,#d16969);">検索エラー</div>';
      statusSpan.textContent = 'エラー';
    }
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) doSearch();
  });
  modalApi.open();
}

/* --- 結果描画 --- */

function _renderDbSearchResults(container, results, query, onSelect) {
  if (results.length === 0) {
    container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--fg2);">一致するトピックなし</div>';
    return;
  }

  const qLower = query.toLowerCase();

  results.forEach(entry => {
    const item = document.createElement('div');
    item.className = 'db-search-result';
    item.dataset.e2eId = 'db-search-result';
    item.tabIndex = 0;

    // エントリ名 + シート名
    const titleRow = document.createElement('div');
    titleRow.className = 'gb-db-search-result-title';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'gb-db-search-result-name';
    nameSpan.style.cssText = 'font-weight:bold;font-size:13px;';
    nameSpan.innerHTML = _highlightMatch(entry.name, qLower);
    titleRow.appendChild(nameSpan);
    const dbBadge = document.createElement('span');
    dbBadge.className = 'gb-db-search-result-badge';
    dbBadge.style.cssText = 'font-size:10px;background:var(--bg4);color:var(--fg2);padding:1px 6px;border-radius:8px;';
    dbBadge.textContent = (entry.root_name ? entry.root_name + '/' : '') + entry.db_name;
    titleRow.appendChild(dbBadge);
    item.appendChild(titleRow);

    // マッチしたプロパティプレビュー
    const props = entry.matched_props || {};
    const propKeys = Object.keys(props).slice(0, 5);
    if (propKeys.length > 0) {
      const propDiv = document.createElement('div');
      propDiv.className = 'gb-db-search-result-props';
      propDiv.style.cssText = 'font-size:11px;color:var(--fg2);margin-top:4px;line-height:1.5;';
      propKeys.forEach(pn => {
        const vals = props[pn] || [];
        const valTexts = vals.slice(0, 3).map(v => _dbSearchValueText(v?.value)).filter(v => v !== '');
        if (valTexts.length > 0) {
          const line = document.createElement('div');
          line.innerHTML = '<b>' + esc(pn) + ':</b> ' + _highlightMatch(valTexts.join(', '), qLower);
          propDiv.appendChild(line);
        }
      });
      item.appendChild(propDiv);
    }

    // クリック → 遷移
    const activate = () => {
      if (typeof onSelect === 'function') onSelect(entry);
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activate();
    });

    container.appendChild(item);
  });
}

function _highlightMatch(text, qLower) {
  const raw = String(text == null ? '' : text);
  const needle = String(qLower == null ? '' : qLower).toLowerCase();
  if (!needle) return esc(raw);
  const lower = raw.toLowerCase();
  let pos = 0;
  let out = '';
  while (pos < raw.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) break;
    out += esc(raw.slice(pos, idx));
    out += '<span style="background:var(--accent);color:var(--ui-accent-fg, var(--ui-fg-strong));padding:0 2px;border-radius:2px;">'
      + esc(raw.slice(idx, idx + needle.length))
      + '</span>';
    pos = idx + needle.length;
  }
  out += esc(raw.slice(pos));
  return out;
}

function _dbSearchValueText(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(v => _dbSearchValueText(v)).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function _dbSearchCsvSafeValue(value) {
  const text = _dbSearchValueText(value);
  return /^[\s]*[=+\-@]/.test(text) ? "'" + text : text;
}

function _dbSearchCsvCell(value) {
  const text = _dbSearchCsvSafeValue(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

/* --- DBスコープ選択肢を列挙 --- */

function _populateDbScopeOptions(select) {
  const seen = new Set();
  const add = (path, label) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    const opt = document.createElement('option');
    opt.value = path;
    opt.textContent = label || path.replace(/\\/g, '/').split('/').pop();
    select.appendChild(opt);
  };
  // ツリーが閉じている時や新規シートを開いた直後も、現在のシートは選択できる。
  if (typeof state !== 'undefined' && state.currentDbPath) {
    add(state.currentDbPath, state.dbMetadata?.display_title);
  }
  // そのほかの既知のシートを、展開済みのフォルダツリーから追加する。
  document.querySelectorAll('#outliner-tree .tree-node').forEach(node => {
    const nd = node._nodeData;
    if (!nd || nd.type !== 'database' || !nd.path) return;
    add(nd.path, nd.name);
  });
}

/* --- CSVエクスポート --- */

async function _exportDbSearchCsv(results) {
  if (!results || results.length === 0) return;

  // 全プロパティ名を収集
  const allProps = new Set();
  results.forEach(entry => {
    Object.keys(entry.matched_props || {}).forEach(p => allProps.add(p));
  });
  const propList = [...allProps];

  // CSV生成
  const rows = [];
  const header = ['トピック名', 'シート名', 'ルート', ...propList];
  rows.push(header.map(h => _dbSearchCsvCell(h)).join(','));

  results.forEach(entry => {
    const row = [
      entry.name,
      entry.db_name,
      entry.root_name || '',
    ];
    propList.forEach(p => {
      const vals = (entry.matched_props || {})[p] || [];
      row.push(vals.map(v => _dbSearchValueText(v?.value)).join('; '));
    });
    rows.push(row.map(v => _dbSearchCsvCell(v)).join(','));
  });

  if (typeof MeldexExportSave === 'undefined' || typeof MeldexExportSave.saveText !== 'function') {
    showStatus('保存ダイアログを初期化できませんでした', true);
    return;
  }
  await MeldexExportSave.saveText(rows.join('\n'), {
    filename: 'db-search-results.csv',
    extension: '.csv',
    dialogTitle: '検索結果CSVとして保存',
    filetypes: [['CSVファイル', '*.csv'], ['すべてのファイル', '*.*']],
    bom: true,
    okMessage: '検索結果CSVを保存しました',
    errorMessage: '検索結果CSVの保存に失敗しました',
  });
}
