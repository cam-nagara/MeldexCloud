// セルのコピーと貼り付け（v0.7.538）: 内部値と表示が違う列（リレーション・タグ）は、
// コピーの文字（OSのクリップボード・TSV）を表示名にする。内部値は同じ種類の列へ貼る時だけ使い、
// それ以外の列へは表示名を貼る。リレーション列へは表示名から相手のトピックへ戻す。
const DB_CLIPBOARD_RELATION_TYPES = ['relation', 'multi-relation'];
const DB_CLIPBOARD_DERIVED_TYPES = ['formula', 'rollup', 'button', 'multi-source-relation', 'chat'];

function _dbClipboardColumnInfo(td, ctx) {
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const propName = td?.dataset?.propName || '';
  const ptc = dbPath && propName && typeof getPropertyTypes === 'function'
    ? (getPropertyTypes(dbPath, ctx) || {})[propName] || null : null;
  const type = String(ptc?.type || 'text').replace(/_/g, '-');
  const relationDb = DB_CLIPBOARD_RELATION_TYPES.includes(type) && typeof _dbResolveRelationDbPath === 'function'
    ? _dbResolveRelationDbPath(dbPath, ptc) : '';
  return { dbPath, propName, ptc, type, relationDb };
}

function _dbClipboardSplitTokens(raw) {
  return String(raw ?? '').split(/[,、]/).map(token => token.trim()).filter(Boolean);
}

function _dbClipboardRelationText(raw, relationDb) {
  const tokens = _dbClipboardSplitTokens(raw);
  if (!tokens.length) return '';
  return tokens.map(token => {
    if (typeof _getRelationDisplayInfo !== 'function') return token;
    return _getRelationDisplayInfo(token, relationDb).label || token;
  }).join(', ');
}

function _dbClipboardTagSourceFolder(dbPath) {
  try { return String(window.MeldexAutoTagSourceFolder?.(dbPath) || '').trim(); } catch { return ''; }
}

function _dbClipboardCommonTagsText(raw, dbPath) {
  const tokens = _dbClipboardSplitTokens(raw);
  if (!tokens.length) return '';
  const cached = window.MeldexGlobalTags?.getCachedTagsSync?.(_dbClipboardTagSourceFolder(dbPath));
  const byId = new Map((Array.isArray(cached?.tags) ? cached.tags : []).map(tag => [String(tag.id), String(tag.name || '')]));
  return tokens.map(token => byId.get(token) || token).join(', ');
}

function _dbClipboardVisibleCellText(td) {
  if (!td) return '';
  const holder = td.cloneNode(true);
  holder.querySelectorAll('button,[aria-hidden="true"],.cell-add-btn').forEach(el => el.remove());
  const text = String(holder.textContent || '').replace(/\s+/g, ' ').trim();
  return text === '—' ? '' : text;
}

// コピーの文字（表示名）を求める。
function _dbCellClipboardText(td, ctx, valueRef, info = _dbClipboardColumnInfo(td, ctx)) {
  const raw = valueRef && valueRef.value != null ? String(valueRef.value) : '';
  if (DB_CLIPBOARD_DERIVED_TYPES.includes(info.type)) return _dbClipboardVisibleCellText(td);
  if (DB_CLIPBOARD_RELATION_TYPES.includes(info.type)) return _dbClipboardRelationText(raw, info.relationDb);
  if (info.type === 'common-tags') return _dbClipboardCommonTagsText(raw, info.dbPath);
  return raw;
}

function _dbClipboardRelationNameIndex(relationDb) {
  const map = typeof _getCachedRelationMap === 'function' ? _getCachedRelationMap(relationDb) : null;
  if (!map) return null;
  // 同じ名前のトピックが複数ある時は曖昧として変換しない（名前のまま残し、未解決として表示される）。
  const counts = new Map();
  Object.values(map.idToName || {}).forEach(name => counts.set(name, (counts.get(name) || 0) + 1));
  return { map, counts };
}

// 表示名（またはID）をリレーション列の保存値へ戻す。見つからない・曖昧な名前はそのまま残す。
function _dbClipboardRelationValueFromText(text, relationDb, multi) {
  const index = _dbClipboardRelationNameIndex(relationDb);
  const tokens = multi ? _dbClipboardSplitTokens(text) : [String(text ?? '').trim()].filter(Boolean);
  return tokens.map(token => {
    if (!index) return token;
    if (Object.prototype.hasOwnProperty.call(index.map.idToName, token)) return token;
    if ((index.counts.get(token) || 0) === 1 && Object.prototype.hasOwnProperty.call(index.map.nameToId, token)) {
      return index.map.nameToId[token];
    }
    return token;
  }).join(', ');
}

function _dbClipboardCommonTagsValueFromText(text, dbPath) {
  const cached = window.MeldexGlobalTags?.getCachedTagsSync?.(_dbClipboardTagSourceFolder(dbPath));
  const tags = Array.isArray(cached?.tags) ? cached.tags : [];
  const ids = new Set(tags.map(tag => String(tag.id)));
  return _dbClipboardSplitTokens(text).map(token => {
    if (ids.has(token)) return token;
    const matches = tags.filter(tag => String(tag.name || '').trim() === token);
    return matches.length === 1 ? String(matches[0].id) : token;
  }).join(', ');
}

// 貼り付け先の列に合わせた保存値を求める。
function _dbClipboardValueForTarget(src, td, ctx) {
  const info = _dbClipboardColumnInfo(td, ctx);
  const text = src?.text != null ? String(src.text) : String(src?.value ?? '');
  const raw = String(src?.value ?? '');
  const sourceType = src?.sourceType || '';
  const sameRelationTarget = DB_CLIPBOARD_RELATION_TYPES.includes(sourceType)
    && DB_CLIPBOARD_RELATION_TYPES.includes(info.type) && (src.relationDb || '') === (info.relationDb || '');
  if (sameRelationTarget) return info.type === 'relation' ? (_dbClipboardSplitTokens(raw)[0] || '') : raw;
  if (sourceType === 'common-tags' && info.type === 'common-tags' && (src.dbPath || '') === (info.dbPath || '')) return raw;
  if (sourceType && sourceType === info.type && !DB_CLIPBOARD_RELATION_TYPES.includes(info.type) && info.type !== 'common-tags') return raw;
  if (DB_CLIPBOARD_RELATION_TYPES.includes(info.type)) {
    return _dbClipboardRelationValueFromText(text, info.relationDb, info.type === 'multi-relation');
  }
  if (info.type === 'common-tags') return _dbClipboardCommonTagsValueFromText(text, info.dbPath);
  return text;
}

// 貼り付け先のリレーション列・タグ列の名前の対応表を先に読み込む（貼り付けの変換を同期で行うため）。
// 読み込む物が無い時（文字の列への貼り付け等）は null を返し、待ちを挟まない（保存の開始を遅らせない）。
function _dbPreloadClipboardTargetMaps(targets, ctx) {
  const relationDbs = new Set();
  const tagFolders = new Set();
  (targets || []).forEach(item => {
    const info = _dbClipboardColumnInfo(item.target, ctx);
    if (DB_CLIPBOARD_RELATION_TYPES.includes(info.type) && info.relationDb
        && !(typeof _getCachedRelationMap === 'function' && _getCachedRelationMap(info.relationDb)
          && typeof _dbCacheIsFresh === 'function' && _dbCacheIsFresh(_getCachedRelationMap(info.relationDb), 'relation'))) {
      relationDbs.add(info.relationDb);
    }
    if (info.type === 'common-tags') {
      const folder = _dbClipboardTagSourceFolder(info.dbPath);
      if (!window.MeldexGlobalTags?.getCachedTagsSync?.(folder)) tagFolders.add(folder);
    }
  });
  if (!relationDbs.size && !tagFolders.size) return null;
  return Promise.all([
    ...[...relationDbs].map(relationDb => (typeof _getRelationMap === 'function'
      ? Promise.resolve(_getRelationMap(relationDb)).catch(() => null) : null)),
    ...[...tagFolders].map(folder => Promise.resolve(window.MeldexGlobalTags?.loadTagsCached?.(folder)).catch(() => null)),
  ]);
}

function _dbCellClipboardValue(td, ctx) {
  return _dbCellClipboardText(td, ctx, _dbCellPrimaryValue(td, ctx));
}

function _dbMakeClipboardFromCells(table, cells, ctx) {
  const coords = cells.map(cell => ({ cell, coords: _dbCellCoords(table, cell) })).filter(item => item.coords);
  if (!coords.length) return null;
  const minRow = Math.min(...coords.map(item => item.coords.row));
  const minCol = Math.min(...coords.map(item => item.coords.col));
  const payloadCells = coords.map(({ cell, coords }) => {
    const valueRef = _dbCellPrimaryValue(cell, ctx);
    const info = _dbClipboardColumnInfo(cell, ctx);
    const text = _dbCellClipboardText(cell, ctx, valueRef, info);
    return {
      rowOffset: coords.row - minRow,
      colOffset: coords.col - minCol,
      propName: cell.dataset.propName || '',
      value: valueRef && valueRef.value != null && !DB_CLIPBOARD_DERIVED_TYPES.includes(info.type) ? String(valueRef.value) : text,
      text,
      sourceType: info.type,
      relationDb: info.relationDb,
      dbPath: info.dbPath,
      status: valueRef?.status || '採用',
      note: valueRef?.note || '',
    };
  });
  const rowCount = Math.max(...payloadCells.map(cell => cell.rowOffset)) + 1;
  const colCount = Math.max(...payloadCells.map(cell => cell.colOffset)) + 1;
  const rows = Array.from({ length: rowCount }, () => Array.from({ length: colCount }, () => ''));
  payloadCells.forEach(cell => { rows[cell.rowOffset][cell.colOffset] = String(cell.text ?? cell.value ?? '').replace(/[\t\r\n]+/g, ' '); });
  return { cells: payloadCells, rowCount, colCount, text: rows.map(row => row.join('\t')).join('\n') };
}

async function _dbCopySelectedCells(table) {
  const ctx = _dbContextForCell(activeCell || table);
  const cells = _dbSelectedDataCells(table, true);
  const clipboard = _dbMakeClipboardFromCells(table, cells, ctx);
  if (!clipboard) return false;
  dbCellClipboard = clipboard;
  dbCellClipboardAt = Date.now();
  // OSのクリップボードへ書けたかを覚える。書けた時だけ、貼り付けの時に「中身が同じままか」を照らせる。
  dbCellClipboardSystemWritten = false;
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(clipboard.text);
      if (dbCellClipboard === clipboard) dbCellClipboardSystemWritten = true;
    }
  } catch {}
  if (typeof showStatus === 'function') showStatus(`${clipboard.cells.length} 件のセルをコピーしました`);
  return true;
}

function _dbClipboardFromText(text, propName) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const rows = lines.map(line => String(line).split('\t'));
  const colCount = Math.max(1, ...rows.map(row => row.length));
  const cells = [];
  rows.forEach((row, rowOffset) => {
    for (let colOffset = 0; colOffset < colCount; colOffset += 1) {
      cells.push({
        rowOffset,
        colOffset,
        propName,
        value: row[colOffset] || '',
        status: '採用',
        note: '',
      });
    }
  });
  return { cells, rowCount: rows.length, colCount, text: rows.map(row => {
    const normalized = [...row];
    while (normalized.length < colCount) normalized.push('');
    return normalized.join('\t');
  }).join('\n') };
}

function _dbCellAllowsPaste(td, ctx) {
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const propName = td?.dataset?.propName || '';
  const ptc = dbPath && propName && typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath)[propName] : null;
  if (!td || !propName || ptc?.source) return false;
  if (ptc && ['formula', 'rollup', 'button', 'multi-source-relation', 'chat'].includes(ptc.type)) return false;
  return !(typeof checkColumnEditable === 'function' && checkColumnEditable(dbPath, propName));
}

function _dbSnapshotCellValues(entityData, propName) {
  return Array.isArray(entityData?.[propName])
    ? entityData[propName].map(v => ({ ...v }))
    : [];
}

function _dbRestoreCellValues(entityData, propName, snapshot) {
  if (!entityData || !propName) return;
  entityData[propName] = (snapshot || []).map(v => ({ ...v }));
}

function _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx) {
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const ptc = dbPath && propName && typeof getPropertyTypes === 'function' ? getPropertyTypes(dbPath)[propName] : null;
  if (typeof _refreshPivotRelationCell === 'function'
      && _refreshPivotRelationCell(td, entityPath, propName, ptc, { dbPath, ctx })) {
    if (typeof _refreshDerivedCellsInRow === 'function') {
      _refreshDerivedCellsInRow(td, entityPath, { dbPath, ctx });
    }
    return true;
  }
  return typeof _tryRefreshPivotCellLocal === 'function'
    && _tryRefreshPivotCellLocal(td, entityPath, propName, { dbPath, ctx });
}

function _dbCanPersistCellValueRef(valueRef) {
  if (valueRef?._pendingCreate) return true;
  const file = String(valueRef?.file || '').trim().replace(/\\/g, '/').toLowerCase();
  return !!file && file.endsWith('.md');
}

async function _dbDeleteValueRef(valueRef, propName) {
  if (!valueRef?.file && !valueRef?._pendingCreate) return;
  const ref = { ...valueRef, property: valueRef.property || propName };
  if (!_dbCanPersistCellValueRef(ref)) return;
  if (ref.candidate_index != null || ref._pendingCreate) {
    await _apiPutValue(ref, { _delete: true });
  } else {
    await apiPost('/outliner/delete', { path: ref.file });
  }
}

function _dbDeleteOrderForCellSnapshot(snapshot) {
  return [...(snapshot || [])].sort((a, b) => {
    const af = a?.file || '';
    const bf = b?.file || '';
    const ap = a?.property || '';
    const bp = b?.property || '';
    if (af !== bf) return af.localeCompare(bf);
    if (ap !== bp) return ap.localeCompare(bp);
    const ai = Number.isInteger(a?.candidate_index) ? a.candidate_index : -1;
    const bi = Number.isInteger(b?.candidate_index) ? b.candidate_index : -1;
    return bi - ai;
  });
}

function _dbCellMutationGroupKey(target, ctx) {
  const td = target?.target || target;
  const { entityName } = _dbCellEntityAndProp(td);
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  return `${dbPath}\n${entityName || ''}`;
}

// 一括セル保存で同時に飛ばす /api/value リクエスト数の上限。エントリ（行）が異なる
// セルは本来並列に保存できるが、無制限に並列化すると単一ライターのシート SQLite へ
// 書き込みが殺到し、ロック待ちが積み上がってかえって遅く・タイムアウトしやすくなる。
const DB_CELL_SAVE_CONCURRENCY = 3;

// items を最大 limit 並列で worker に通し、結果を元の順序で返す簡易プール。
async function _dbRunWithConcurrencyLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function runner() {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }
  const poolSize = Math.min(Math.max(1, limit), items.length);
  const runners = [];
  for (let i = 0; i < poolSize; i++) runners.push(runner());
  await Promise.all(runners);
  return results;
}

async function _dbRunCellMutationsByEntity(targets, ctx, mutate, concurrency = DB_CELL_SAVE_CONCURRENCY) {
  const groups = new Map();
  (targets || []).forEach(item => {
    const key = _dbCellMutationGroupKey(item, ctx);

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });
  // 群（同一エントリ）内は従来どおり直列。群どうしは並列だが同時実行数を上限で平準化する。
  const groupedResults = await _dbRunWithConcurrencyLimit(
    Array.from(groups.values()),
    concurrency,
    async group => {
      const results = [];
      for (const item of group) {
        results.push(await mutate(item));
      }
      return results;
    },
  );
  return groupedResults.flat();
}

function _dbYieldCellBatchPaint() {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

async function _dbPersistAtomicCellCandidates(entityPath, propName, candidates, ctx, entryId, rawSnapshot = false, entryRevision) {
  const payload = await Promise.all(candidates.map(async value => {
    let candidate = value;
    if (value._pendingCreate) candidate = { ...value, ..._dbCandidateIdentityFields(await value._pendingCreate) };
    if (rawSnapshot) return { ...candidate };
    if (candidate.candidate_id && !candidate._dbAtomicEdited) return { candidate_id: candidate.candidate_id };
    const result = { value: candidate.value ?? '', status: candidate.status || '案', note: candidate.note || '', rich_html: candidate.rich_html || '' };
    for (const key of ['candidate_id', 'link']) {
      if (candidate[key] !== undefined) result[key] = candidate[key];
    }
    return result;
  }));
  const operationId = globalThis.crypto?.randomUUID?.() || ('cell-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  // 読み込んだ時のセルの中身を添える（同じ行の別のセルが別の画面・AIで変わっても、このセルが同じなら保存できる）。
  const cellBase = typeof _dbCellBaseForSave === 'function' ? _dbCellBaseForSave(entityPath, propName) : null;
  // 初回貼付では行の論理パスと表示中の絶対パスが異なり、版キャッシュを引けないことがある。
  // 操作開始時の同じ行から得た版だけを渡す。未取得を版0とみなさない。
  const revision = Number.isInteger(entryRevision) && entryRevision >= 0 ? { entry_revision: entryRevision } : {};
  return _apiPutValue({ file: entityPath, entry_path: entityPath, entry_id: entryId, property: propName, ...revision }, {
    property: propName, _replace_candidates: payload, operation_id: operationId, _candidate_snapshot: rawSnapshot,
    ...(cellBase ? { cell_base: cellBase } : {}),
  });
}

function _dbSaveClipboardHistoryRecord(record, result) {
  if (!record) return;
  record.before = result?.previous_candidates;
  record.after = result?.candidates;
  record.entityPath = result?.new_path || record.entityPath;
}

function _dbRestoreClipboardHistory(record, desired, expected, ctx) {
  if (!record.cloud) {
    return _dbPersistAtomicCellCandidates(record.entityPath, record.propName, desired, ctx, record.entryId, true);
  }
  return _apiPutValue({ file: record.entityPath, entry_path: record.entityPath, entry_id: record.entryId, property: record.propName }, {
    _restore_cell_candidates: desired, expected_cell_candidates: expected, property: record.propName,
    operation_id: globalThis.crypto.randomUUID(),
  });
}

async function _dbRefreshCandidateHistory(dbPath, ctx, record) {
  if (!dbPath || typeof selectDatabase !== 'function') return;
  // 保存中のタブ切替で、元のシートを別の画面に開き直さない。
  const switched = () => ctx?.destroyed || (ctx?.dbPath && typeof _dbNormalizePath === 'function'
    && _dbNormalizePath(ctx.dbPath) !== _dbNormalizePath(dbPath));
  if (switched()) return;
  if (record?.entryId && typeof _dbRefreshEntityAfterHistory === 'function'
      && await _dbRefreshEntityAfterHistory(dbPath, ctx, record.entityPath, record.propName, record.entryId)) return;
  if (!switched()) await selectDatabase(dbPath, ctx, { silent: true, forceReload: true });
}

function _dbPushAtomicCellHistory(ops, ctx) {
  const records = ops.map(op => op.cloudHistory || op.atomic).filter(value => Array.isArray(value?.before) && Array.isArray(value?.after));
  if (!records.length || typeof historyPush !== 'function') return;
  const dbPath = ctx?.dbPath || state.currentDbPath || '';
  const single = ops.length === 1 && records.length === 1;
  const apply = async before => {
    const applied = [];
    try {
      for (const record of (before ? [...records].reverse() : records)) {
        const result = await _dbRestoreClipboardHistory(record,
          before ? record.before : record.after, before ? record.after : record.before, ctx);
        record.entityPath = result.new_path || record.entityPath;
        applied.push({ record, previous: result.previous_candidates, current: result.candidates });
      }
    } catch (error) {
      for (const { record, previous, current } of applied.reverse()) {
        await _dbRestoreClipboardHistory(record, previous, current, ctx);
      }
      throw error;
    } finally {
      // 複数セルと保存拒否・巻戻しの後は全体を読み直す。
      await _dbRefreshCandidateHistory(dbPath, ctx, single && applied.length === 1 ? records[0] : null);
    }
  };
  historyPush(records[0].label + ': ' + records.length + ' セル', () => apply(true), () => apply(false), _dbScopeForPath(dbPath));
}

function _dbPrepareClearCellValues(td, ctx) {
  const { entityName, propName } = _dbCellEntityAndProp(td);
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const data = (ctx && ctx.pivotData) || state.pivotData;
  if (!entityName || !propName || !dbPath || !_dbCellAllowsPaste(td, ctx)) return null;
  const entityPath = typeof _entityPath === 'function' ? _entityPath(dbPath, entityName, data) : `${dbPath}/${entityName}.md`;
  const entityData = data?.entities?.[entityName];
  if (!entityData || !Array.isArray(entityData[propName]) || entityData[propName].length === 0) return null;
  const snapshot = _dbSnapshotCellValues(entityData, propName);
  const atomic = ctx?.pivotData?.atomic_candidate_replace && entityData._id
    ? { entityPath, propName, entryId: entityData._id, entryRevision: entityData._revision, label: 'セル消去' } : null;
  const cloudHistory = data?.cloud_sheet_store && entityData._id
    ? { entityPath, propName, entryId: entityData._id, label: 'セル消去', cloud: true } : null;
  const mutationSession = {};
  td._dbInlineEditorSession = mutationSession;
  entityData[propName] = [];
  const refreshed = _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
  if (!refreshed && ctx) ctx._clipboardPasteNeedsRefresh = true;
  return {
    atomic,
    cloudHistory,
    target: td,
    entityPath,
    propName,
    persist: async () => {
      if (atomic) {
        const result = await _dbPersistAtomicCellCandidates(entityPath, propName, [], ctx, atomic.entryId, false, atomic.entryRevision);
        atomic.before = result.previous_candidates;
        atomic.after = result.candidates;
        return;
      }
      // 作成待ちの候補番号を確定してから降順にする。未確定の0番から消すと
      // 後続候補が前へ詰まり、次の削除が別の値を指す。
      const savedSnapshot = await Promise.all(snapshot.map(async value => {
        if (!value._pendingCreate) return value;
        const saved = await value._pendingCreate;
        return { ...value, file: saved?.path || saved?.file || value.file,
          candidate_id: saved?.candidate_id, entry_id: saved?.entry_id, candidate_index: saved?.candidate_index ?? value.candidate_index };
      }));
      if (cloudHistory) {
        const result = await _apiPutValue({ file: entityPath, entry_path: entityPath, entry_id: cloudHistory.entryId, property: propName }, {
          property: propName,
          _clear_cell_candidates: savedSnapshot.map(value => ({
            candidate_id: value.candidate_id, candidate_index: value.candidate_index, value: value.value, status: value.status,
          })),
          operation_id: globalThis.crypto.randomUUID(),
        });
        _dbSaveClipboardHistoryRecord(cloudHistory, result);
        return;
      }
      for (const valueRef of _dbDeleteOrderForCellSnapshot(savedSnapshot)) {
        await _dbDeleteValueRef(valueRef, propName);
      }
    },
    rollback: () => {
      if (td._dbInlineEditorSession !== mutationSession) return;
      _dbRestoreCellValues(entityData, propName, snapshot.filter(value => !value._pendingCreate?._dbCreateFailed));
      _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
    },
  };
}

async function _dbClearCellValues(td, ctx) {
  const op = _dbPrepareClearCellValues(td, ctx);
  if (!op) return false;
  try {
    await op.persist();
    return true;
  } catch (err) {
    op.rollback();
    throw err;
  }
}

function _dbPrepareWriteClipboardCellValue(td, value, ctx, meta = {}) {
  const { entityName, propName } = _dbCellEntityAndProp(td);
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const data = (ctx && ctx.pivotData) || state.pivotData;
  if (!entityName || !propName || !dbPath || !_dbCellAllowsPaste(td, ctx)) return null;
  const entityPath = typeof _entityPath === 'function' ? _entityPath(dbPath, entityName, data) : `${dbPath}/${entityName}.md`;
  const entityData = data?.entities?.[entityName];
  if (!entityData) return null;
  if (!Array.isArray(entityData[propName])) entityData[propName] = [];
  if (String(value ?? '') === '') return _dbPrepareClearCellValues(td, ctx);
  const snapshot = _dbSnapshotCellValues(entityData, propName);
  const existing = _dbCellPrimaryValue(td, ctx);
  const existingRef = existing ? { ...existing, property: existing.property || propName } : null;
  const status = meta.status || existing?.status || '採用';
  const note = meta.note || existing?.note || '';
  const mutationSession = {};
  td._dbInlineEditorSession = mutationSession;
  let localValue = null;
  if (typeof _upsertLocalPivotValue === 'function') {
    localValue = _upsertLocalPivotValue(entityPath, propName, existing, value, {
      file: existing?.file || '',
      property: propName,
      candidate_id: existing?.candidate_id, entry_id: existing?.entry_id, candidate_index: existing?.candidate_index,
      status,
      note,
    }, ctx);
  } else if (existing) {
    existing.value = value;
    existing.status = status;
    existing.note = note;
    localValue = existing;
  } else {
    localValue = { property: propName, value, status, note, file: '', candidate_index: null };
    entityData[propName].push(localValue);
  }
  if (localValue) delete localValue.rich_html;
  let resolveCreated, rejectCreated;
  const pendingCreate = !existing || !_dbCanPersistCellValueRef(existingRef)
    ? new Promise((resolve, reject) => { resolveCreated = resolve; rejectCreated = reject; }) : null;
  if (pendingCreate) {
    pendingCreate.catch(() => {});
    if (localValue) localValue._pendingCreate = pendingCreate;
  }
  const refreshed = _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
  if (!refreshed && ctx) ctx._clipboardPasteNeedsRefresh = true;
  const atomic = ctx?.pivotData?.atomic_candidate_replace && entityData._id
    ? { entityPath, propName, entryId: entityData._id, entryRevision: entityData._revision, label: 'セル貼り付け' } : null;
  const cloudHistory = data?.cloud_sheet_store && entityData._id
    ? { entityPath, propName, entryId: entityData._id, label: 'セル貼り付け', cloud: true } : null;
  const atomicDesired = atomic ? entityData[propName].map(candidate => ({ ...candidate, _dbAtomicEdited: candidate === localValue }))
    .sort((a, b) => (a.candidate_index ?? Number.MAX_SAFE_INTEGER) - (b.candidate_index ?? Number.MAX_SAFE_INTEGER))
    .map(candidate => {
      if (candidate._pendingCreate !== pendingCreate) return candidate;
      const copy = { ...candidate }; delete copy._pendingCreate; return copy;
    }) : null;
  return {
    atomic,
    cloudHistory,
    target: td,
    entityPath,
    propName,
    persist: async () => {
      if (atomic) {
        try {
          const result = await _dbPersistAtomicCellCandidates(entityPath, propName, atomicDesired, ctx, atomic.entryId, false, atomic.entryRevision);
          atomic.before = result.previous_candidates;
          atomic.after = result.candidates;
          const index = existing?.candidate_id ? result.candidates.findIndex(c => c.candidate_id === existing.candidate_id) : 0;
          const reference = { path: result.new_path || entityPath, file: result.new_path || entityPath,
            property: propName, entry_id: result.entry_id, candidate_id: result.candidates[index]?.candidate_id,
            candidate_index: index, entry_revision: result.revision, revision: result.revision };
          if (localValue) _syncValueRefAfterSave(reference, localValue);
          resolveCreated?.(reference);
          return;
        } catch (error) {
          if (pendingCreate) pendingCreate._dbCreateFailed = true;
          rejectCreated?.(error);
          throw error;
        } finally {
          if (pendingCreate && localValue?._pendingCreate === pendingCreate) delete localValue._pendingCreate;
        }
      }
      if (existing && _dbCanPersistCellValueRef(existingRef)) {
        const result = await _apiPutValue(existingRef, { new_value: value,
          ...(cloudHistory ? { _return_cell_history: true } : {}),
        });
        _dbSaveClipboardHistoryRecord(cloudHistory, result);
        existing.property = propName;
        if (existingRef?.file) existing.file = existingRef.file;
        if (existingRef?.candidate_index !== undefined) existing.candidate_index = existingRef.candidate_index;
        if (localValue && localValue !== existing) {
          localValue.file = existing.file;
          localValue.candidate_index = existing.candidate_index;
        }
        if (td._dbInlineEditorSession === mutationSession) _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
        return;
      }
      try {
        const result = await _apiPostValue(entityPath, propName, value, status, note, undefined,
          cloudHistory ? { entry_id: cloudHistory.entryId, _return_cell_history: true } : undefined);
        _dbSaveClipboardHistoryRecord(cloudHistory, result);
        if (localValue) {
          localValue.file = result?.path || entityPath;
          localValue.candidate_index = result?.candidate_index;
          localValue.property = propName;
        }
        resolveCreated?.(result);
        if (td._dbInlineEditorSession === mutationSession) _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
      } catch (error) {
        if (pendingCreate) pendingCreate._dbCreateFailed = true;
        rejectCreated?.(error);
        throw error;
      } finally {
        if (pendingCreate && localValue?._pendingCreate === pendingCreate) delete localValue._pendingCreate;
      }
    },
    rollback: () => {
      if (td._dbInlineEditorSession !== mutationSession) return;
      _dbRestoreCellValues(entityData, propName, snapshot.filter(value => !value._pendingCreate?._dbCreateFailed));
      _dbRefreshClipboardTargetCell(td, entityPath, propName, ctx);
    },
  };
}

async function _dbWriteClipboardCellValue(td, value, ctx, meta = {}) {
  const op = _dbPrepareWriteClipboardCellValue(td, value, ctx, meta);
  if (!op) return false;
  try {
    await op.persist();
    return true;
  } catch (err) {
    op.rollback();
    throw err;
  }
}

const _dbDropboxClipboardSaves = new Map();

function _dbPersistPreparedCellMutations(ops, ctx, debug) {
  const dbPath = ctx?.dbPath || state.currentDbPath || '';
  const cloud = window.MeldexRuntimeAdapter?.isDropboxMode?.();
  const save = async () => {
    await _dbYieldCellBatchPaint();
    const results = await _dbRunCellMutationsByEntity(ops, ctx, async op => {
      try {
        await op.persist();
        return 1;
      } catch (err) {
        try { op.rollback(); } catch {}
        if (debug?.errors) {
          debug.errors.push({
            target: _dbCellPasteDebugRef(op.target),
            message: err?.message || String(err || ''),
          });
        }
        return -1;
      }
    }, cloud ? 1 : DB_CELL_SAVE_CONCURRENCY);
    _dbPushAtomicCellHistory(ops, ctx);
    return results;
  };
  if (!cloud) return _dbTrackValueMutation(dbPath, save());
  // Dropbox writes share a sheet store. Paint each paste immediately and
  // register its write in order before yielding the browser frame.
  const key = _dbNormalizePath(dbPath);
  const previous = _dbDropboxClipboardSaves.get(key);
  const work = _dbTrackValueMutation(dbPath, Promise.resolve(previous).catch(() => {}).then(save));
  _dbDropboxClipboardSaves.set(key, work);
  work.finally(() => {
    if (_dbDropboxClipboardSaves.get(key) === work) _dbDropboxClipboardSaves.delete(key);
  }).catch(() => {});
  return work;
}

function _dbPasteTargetsFromClipboard(table, startCell, clipboard) {
  const start = _dbCellCoords(table, startCell);
  if (!start || !clipboard?.cells?.length) return [];
  return clipboard.cells.map(src => {
    const target = _dbCellAt(table, start.row + src.rowOffset, start.col + src.colOffset);
    if (!target || !target.dataset?.propName) return null;
    return { target, value: src.value, status: src.status, note: src.note, source: src };
  }).filter(Boolean);
}

function _dbCellPasteDebugRef(td) {
  if (!td) return null;
  return {
    entityName: td.closest?.('tr')?.dataset?.entityName || '',
    propName: td.dataset?.propName || '',
    text: td.textContent || '',
  };
}

function _dbRecordCellPasteKeydownDebug(phase, e, table, keyCell, extra = {}) {
  try {
    window.__meldexLastCellPasteKeydownDebug = {
      phase,
      defaultPrevented: !!e?.defaultPrevented,
      key: e?.key || '',
      target: _dbCellPasteDebugRef(e?.target?.closest?.('td.col-entity,td[data-prop-name]')),
      keyCell: _dbCellPasteDebugRef(keyCell),
      visualCell: _dbCellPasteDebugRef(_dbCurrentVisualActiveCell()),
      activeCell: _dbCellPasteDebugRef(activeCell),
      focusedCell: _dbCellPasteDebugRef(document.activeElement?.closest?.('td.col-entity,td[data-prop-name]')),
      tableFound: !!table,
      ...extra,
    };
  } catch {}
}

async function _dbPasteClipboardCells(table, startCellOverride = null) {
  const visualStartCell = _dbCurrentVisualActiveCell();
  const pasteStartCell = startCellOverride?.dataset?.propName
    ? startCellOverride
    : (visualStartCell?.dataset?.propName ? visualStartCell : activeCell);
  if (!pasteStartCell?.dataset?.propName || !table) return false;
  if (pasteStartCell !== activeCell) setActiveCell(pasteStartCell, { preserveRange: true, scroll: false });
  const ctx = _dbContextForCell(pasteStartCell);
  const selected = _dbSelectedDataCells(table, false);
  const pivotAtPaste = ctx?.pivotData || state.pivotData;
  // ほかのアプリやシート以外の場所で新しくコピーしていたら、そちらを貼る（_dbResolvePasteClipboard）。
  const clipboard = await _dbResolvePasteClipboard(pasteStartCell.dataset.propName);
  if (!clipboard) return false;
  let targets = [];
  if (clipboard?.cells?.length === 1 && selected.length > 1) {
    targets = selected.map(target => ({
      target,
      value: clipboard.cells[0].value,
      status: clipboard.cells[0].status,
      note: clipboard.cells[0].note,
      source: clipboard.cells[0],
    }));
  } else {
    targets = _dbPasteTargetsFromClipboard(table, pasteStartCell, clipboard);
  }
  const pasteDebug = {
    startedAt: Date.now(),
    startCell: _dbCellPasteDebugRef(pasteStartCell),
    clipboardCells: Array.isArray(clipboard?.cells) ? clipboard.cells.map(cell => ({
      rowOffset: cell.rowOffset,
      colOffset: cell.colOffset,
      propName: cell.propName || '',
      value: cell.value || '',
      status: cell.status || '',
    })) : [],
    rawTargets: targets.map(item => ({ target: _dbCellPasteDebugRef(item.target), value: item.value || '', status: item.status || '' })),
    allowedTargets: [],
    written: 0,
    errors: [],
  };
  targets = targets.filter(item => _dbCellAllowsPaste(item.target, ctx));
  pasteDebug.allowedTargets = targets.map(item => ({ target: _dbCellPasteDebugRef(item.target), value: item.value || '', status: item.status || '' }));
  try { window.__meldexLastCellPasteDebug = pasteDebug; } catch {}
  if (!targets.length) {
    if (typeof showStatus === 'function') showStatus('貼り付けできるセルがありません', true);
    return false;
  }
  const preload = _dbPreloadClipboardTargetMaps(targets, ctx);
  if (preload) await preload;
  if (!table.isConnected || (ctx?.pivotData || state.pivotData) !== pivotAtPaste) return false;
  targets.forEach(item => { item.value = _dbClipboardValueForTarget(item.source || item, item.target, ctx); });
  const ops = [];
  for (const item of targets) {
    try {
      const op = _dbPrepareWriteClipboardCellValue(item.target, item.value, ctx, item);
      if (op) ops.push(op);
    } catch (err) {
      pasteDebug.errors.push({
        target: _dbCellPasteDebugRef(item.target),
        message: err?.message || String(err || ''),
      });
    }
  }
  const written = ops.length;
  pasteDebug.written = written;
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const needsRefresh = !!ctx?._clipboardPasteNeedsRefresh;
  if (ctx) delete ctx._clipboardPasteNeedsRefresh;
  const saveResults = await _dbPersistPreparedCellMutations(ops, ctx, pasteDebug);
  const failed = saveResults.filter(value => value < 0).length;
  if (needsRefresh && dbPath && table.isConnected && activeCell === pasteStartCell
      && !_dbIsNativeEditingElement(document.activeElement) && typeof selectDatabase === 'function') {
    selectDatabase(dbPath, ctx, { silent: true }).catch(() => {});
  }
  if (typeof showStatus === 'function') {
    showStatus(`${written - failed} 件のセルに貼り付けました${failed > 0 ? '（失敗 ' + failed + ' 件）' : ''}`, failed > 0);
  }
  return written > 0;
}

async function _dbClearSelectedCells(table) {
  const selected = _dbSelectedDataCells(table, true);
  if (!selected.length) return false;
  const ctx = _dbContextForCell(activeCell || selected[0] || table);
  const targets = selected.filter(cell => _dbCellAllowsPaste(cell, ctx));
  if (!targets.length) {
    if (typeof showStatus === 'function') showStatus('削除できるセルがありません', true);
    return false;
  }
  const ops = [];
  for (const target of targets) {
    try {
      const op = _dbPrepareClearCellValues(target, ctx);
      if (op) ops.push(op);
    } catch {
      // ローカル準備に失敗したセルは保存対象に含めない
    }
  }
  const cleared = ops.length;
  const dbPath = (ctx && ctx.dbPath) || state.currentDbPath || '';
  const needsRefresh = !!ctx?._clipboardPasteNeedsRefresh;
  if (ctx) delete ctx._clipboardPasteNeedsRefresh;
  const clearResults = await _dbPersistPreparedCellMutations(ops, ctx, null);
  const failed = clearResults.filter(value => value < 0).length;
  if (needsRefresh && dbPath && typeof selectDatabase === 'function') {
    selectDatabase(dbPath, ctx, { silent: true }).catch(() => {});
  }
  if (typeof showStatus === 'function') {
    showStatus(`${cleared - failed} 件のセルを削除しました${failed > 0 ? '（失敗 ' + failed + ' 件）' : ''}`, failed > 0);
  }
  return cleared > 0;
}

// 表の外のボタン等（ツールバーのメインメニューボタンなど）にフォーカスがある時の Enter / Space は、
// そのボタン自身の操作に任せる。選択中のセルの編集開始として横取りしない。
function _dbKeyActivatesControlOutsideTable(e) {
  if (e.target?.closest?.('[data-db-reorder-handle]')) return true;
  if (e.key !== 'Enter' && e.key !== ' ') return false;
  const target = e.target?.closest?.('button, [role="button"], a[href], [role="menuitem"], [role="tab"]');
  return !!target && !target.closest('table');
}

// シートの外（チャットの発言・ノート等）で文字を選んでいる時の Ctrl+C / Ctrl+X は、その文字のコピーに任せる。
// 以前は選択中のセルが残っているだけでシートが横取りし、セルの内部値（識別番号）をコピーしていた（v0.7.538）。
function _dbForeignTextSelectionOwnsCopy(e) {
  if (!((e.ctrlKey || e.metaKey) && !e.altKey)) return false;
  const key = String(e.key || '').toLowerCase();
  if (key !== 'c' && key !== 'x') return false;
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (!selection || !selection.rangeCount || selection.isCollapsed) return false;
  if (!String(selection.toString() || '').trim()) return false;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const element = node?.nodeType === 1 ? node : node?.parentElement;
  if (!element) return false;
  return !element.closest?.('table td[data-prop-name], table td.col-entity, table td.col-row-controls');
}

document.addEventListener('keydown', (e) => {
  if (_dbKeyEventOwnedByOtherSurface(e)) return;
  if (_dbForeignTextSelectionOwnsCopy(e)) return;
  if (typeof _dbInlineIsComposing === 'function' && _dbInlineIsComposing(e)) {
    // IMEへ既定動作は渡したまま、シート内外のキー処理へ伝播させない。
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    return;
  }
  if (typeof _dbInlineConsumeImeBoundaryKey === 'function' && _dbInlineConsumeImeBoundaryKey(e)) return;
  const bypassNativeSheetShortcut = _dbShouldBypassNativeEditorForSheetShortcut(e);
  const nativeInTransientUi = _dbActiveNativeElementInTransientUi();
  const routedStaleNativeEditor = _dbCancelStaleNativeEditorForSheetShortcut(e);
  if (_dbIsNativeEditingElement(document.activeElement) && !nativeInTransientUi && !bypassNativeSheetShortcut && !routedStaleNativeEditor) return;
  if (_dbBlockForTransientUi(e)) return;
  if (bypassNativeSheetShortcut) _dbCancelNativeEditorForSheetShortcut(e);
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v' && _dbHasInternalCellClipboard()) {
    const table = _dbKeyboardActiveTable();
    const keyCell = _dbKeyboardActiveCell(table, e.target);
    _dbRecordCellPasteKeydownDebug('inline-priority', e, table, keyCell);
    if (table && keyCell?.dataset?.propName) {
      e.preventDefault();
      if (keyCell !== activeCell) setActiveCell(keyCell, { preserveRange: true, scroll: false });
      try {
        _dbCancelCellInlineEditors(keyCell);
      } catch (err) {
        _dbRecordCellPasteKeydownDebug('inline-priority-cancel-editor-error', e, table, keyCell, {
          error: err?.message || String(err || ''),
        });
      }
      const pastePromise = _dbPasteClipboardCells(table, keyCell);
      _dbRecordCellPasteKeydownDebug('inline-priority-dispatched', e, table, keyCell, {
        pastePromise: !!pastePromise,
      });
      pastePromise.catch((err) => {
        _dbRecordCellPasteKeydownDebug('inline-priority-error', e, table, keyCell, {
          error: err?.message || String(err || ''),
        });
        if (typeof showStatus === 'function') showStatus('セルの貼り付けに失敗しました', true);
      });
      return;
    }
  }
  if (e.defaultPrevented) return;
  if (_dbKeyActivatesControlOutsideTable(e)) return;
  // 列ヘッダーは下段の専用ナビゲーションへ渡す。直前のセル選択が残っていても、
  // Enter を古いセルの編集開始として誤処理しない。
  if (e.target?.closest?.('thead th.db-keyboard-header')) return;
  const table = _dbKeyboardActiveTable();
  // 選択中の行がスクロールで画面の外へ出ている時は、その行を見える所へ出してからキーを処理する。
  const keyCell = _dbKeyboardActiveCell(table, e.target)
    || (typeof _dbRevealOffscreenActiveCellForKey === 'function' ? _dbRevealOffscreenActiveCellForKey(table, e) : null);
  if (!table || !keyCell) return;
  if (keyCell !== activeCell) setActiveCell(keyCell, { preserveRange: true, scroll: false });
  const tr = keyCell.parentElement;
  if (!tr || !table.contains(tr)) return;
  const colIdx = Array.from(tr.children).indexOf(keyCell);
  // ハンドル列の行選択・並べ替えは、通常セルの範囲選択やアプリ共通ショートカット
  // より先に確定する。後段だけに置くと Shift+矢印が先行ハンドラに消費される。
  if (keyCell.classList.contains('col-row-controls') && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    const rows = _dbVisibleDataRows(table);
    const rowIdx = rows.indexOf(tr);
    if (rowIdx >= 0 && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault(); e.stopPropagation();
      _dbMoveRowsByKeyboard(table, keyCell, e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (rowIdx >= 0 && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault(); e.stopPropagation();
      _dbSelectRowRangeByKeyboard(table, keyCell, Math.max(0, Math.min(rows.length - 1, rowIdx + (e.key === 'ArrowUp' ? -1 : 1))));
      return;
    }
  }
  // トピック名はショートカット設定に従い、db.enter で開き db.edit で改名する。
  // 候補値の選択中の Enter・F2 は、先頭の候補値ではなく選んだ候補値の編集にする（Alt+Enter・Alt+↑↓もここで受ける）。
  if (typeof _dbHandleCandidateKey === 'function' && _dbHandleCandidateKey(e, table, keyCell)) {
    e.stopPropagation();
    return;
  }
  _dbHandleCellEditorKey(e, colIdx, keyCell);
}, true);

function _dbSetActiveHeader(th) {
  if (!th) return;
  const table = th.closest('table');
  table?.querySelectorAll('thead th.active-cell').forEach(node => node.classList.remove('active-cell'));
  if (activeCell) _dbDeactivateActiveCell(activeCell);
  // 描き直しの戻しなどで残ったセルの枠も外す（強調は常に1か所。2026-11-22 探索）。
  document.querySelectorAll('td.active-cell').forEach(cell => _dbDeactivateActiveCell(cell));
  activeCell = null;
  _dbActiveCellIdentity = null;
  rangeAnchorCell = null;
  th.classList.add('active-cell');
  th.focus({ preventScroll: true });
  th.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function _dbStartEntityHeaderInlineRename(th) {
  const label = th?.querySelector('.th-label');
  if (!label || th.querySelector('.th-rename-input')) return;
  const ctx = typeof _dbPaneContextFromEvent === 'function' ? _dbPaneContextFromEvent(th, { dbPath: state.currentDbPath }) : _currentPaneState();
  const dbPath = ctx?.dbPath || state.currentDbPath || '';
  const oldName = label.textContent || 'トピック名';
  const input = document.createElement('input');
  input.className = 'th-rename-input';
  input.value = oldName;
  label.hidden = true;
  th.appendChild(input);
  input.focus(); input.select();
  let done = false;
  const finish = (cancel) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    input.remove(); label.hidden = false;
    if (!cancel && next && next !== oldName && typeof setEntityColumnLabel === 'function') {
      setEntityColumnLabel(dbPath, next, { ctx });
      renderPivot(ctx);
    } else {
      _dbSetActiveHeader(th);
    }
  };
  input.addEventListener('blur', () => finish(false));
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); finish(false); }
    else if (event.key === 'Escape') { event.preventDefault(); finish(true); }
  });
}

function _dbHandleHeaderNavigation(e, table) {
  const th = e.target?.closest?.('thead th.db-keyboard-header') || document.activeElement?.closest?.('thead th.db-keyboard-header');
  if (!th || !table.contains(th)) return false;
  if (e.target?.closest?.('input,select,textarea,[contenteditable="true"]')) return false;
  if (e.target?.closest?.('.col-resize-handle, .th-more-btn') || document.activeElement?.closest?.('.col-resize-handle, .th-more-btn')) return false;
  const headers = [...table.querySelectorAll('thead th.db-keyboard-header:not(.col-add-prop)')];
  const index = headers.indexOf(th);
  if (index < 0) return false;
  if ((e.key === 'Enter' || e.key === 'F2') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault(); e.stopPropagation();
    if (th.classList.contains('col-entity-header')) _dbStartEntityHeaderInlineRename(th);
    else if (th.dataset.prop && typeof startHeaderInlineRename === 'function') {
      const ctx = typeof _dbPaneContextFromEvent === 'function' ? _dbPaneContextFromEvent(th, { dbPath: state.currentDbPath }) : _currentPaneState();
      startHeaderInlineRename(th, th.dataset.prop, ctx?.dbPath || state.currentDbPath, ctx);
    }
    return true;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    _dbSetActiveHeader(headers[Math.max(0, Math.min(headers.length - 1, index + (e.key === 'ArrowRight' ? 1 : -1)))]);
    return true;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const row = _dbVisibleDataRows(table)[0];
    if (row?.children[index]) setActiveCell(row.children[index]);
    return true;
  }
  return false;
}

function _dbSelectRowRangeByKeyboard(table, keyCell, targetIndex) {
  const rows = _dbVisibleDataRows(table);
  const current = rows.indexOf(keyCell.closest('tr'));
  if (current < 0 || targetIndex < 0 || targetIndex >= rows.length) return;
  const anchor = Number.isInteger(table._dbKeyboardRowAnchor) ? table._dbKeyboardRowAnchor : current;
  table._dbKeyboardRowAnchor = anchor;
  const ctx = typeof _dbPaneContextFromEvent === 'function' ? _dbPaneContextFromEvent(table, { dbPath: state.currentDbPath }) : _currentPaneState();
  const selected = typeof _ensureSelectedEntities === 'function' ? _ensureSelectedEntities(ctx) : ctx._selectedEntities;
  selected?.clear?.();
  const lo = Math.min(anchor, targetIndex), hi = Math.max(anchor, targetIndex);
  rows.forEach((row, index) => {
    const checked = index >= lo && index <= hi;
    const name = row.dataset.entityName;
    if (checked && name) selected?.add?.(name);
    row.classList.toggle('row-selected', checked);
    const cb = row.querySelector('.row-select-cb');
    if (cb) cb.checked = checked;
  });
  if (typeof _updateBulkEditBar === 'function') _updateBulkEditBar(ctx);
  setActiveCell(rows[targetIndex].querySelector('td.col-row-controls'), { preserveRange: true });
}

function _dbMoveRowsByKeyboard(table, keyCell, direction, targetIds) {
  const ctx = typeof _dbPaneContextFromEvent === 'function' ? _dbPaneContextFromEvent(table, { dbPath: state.currentDbPath }) : _currentPaneState();
  const dbPath = ctx?.dbPath || state.currentDbPath;
  if (!ctx || !dbPath) return;
  const rows = _dbVisibleDataRows(table);
  const currentName = keyCell.closest('tr')?.dataset?.entityName;
  const selected = ctx._selectedEntities;
  const moving = new Set(targetIds || (selected?.has?.(currentName) ? [...selected] : [currentName]));
  const cfg = getDbViewConfig(dbPath);
  const view = typeof _getCurrentDbViewConfigEntryFromConfig === 'function' ? _getCurrentDbViewConfigEntryFromConfig(cfg, { ctx }) : null;
  const target = view || cfg;
  const oldOrder = Array.isArray(target.manualOrder) ? [...target.manualOrder] : null;
  const oldSortConfig = target.sortConfig ? { ...target.sortConfig } : null;
  const visible = rows.map(row => row.dataset.entityName).filter(Boolean);
  const order = Array.isArray(target.manualOrder) ? [...target.manualOrder] : [...visible];
  Object.keys(ctx.pivotData?.entities || {}).forEach(name => { if (!order.includes(name)) order.push(name); });
  let changed = false;
  if (direction < 0) {
    for (let i = 1; i < order.length; i++) if (moving.has(order[i]) && !moving.has(order[i - 1])) { [order[i - 1], order[i]] = [order[i], order[i - 1]]; changed = true; }
  } else {
    for (let i = order.length - 2; i >= 0; i--) if (moving.has(order[i]) && !moving.has(order[i + 1])) { [order[i], order[i + 1]] = [order[i + 1], order[i]]; changed = true; }
  }
  if (!changed) return;
  target.manualOrder = order;
  target.sortConfig = { key: 'manual', dir: 'asc' };
  saveDbViewConfig(dbPath, cfg);
  renderPivot(ctx);
  if (typeof _dbUndoManualOrder === 'function') _dbUndoManualOrder(dbPath, [...moving], oldOrder, oldSortConfig, order, ctx);
  if (targetIds) return;
  setTimeout(() => {
    const nextRow = [...(_paneEl(ctx, '#' + (ctx.tableId || 'pivot-table'))?.querySelectorAll('tr[data-entity-name]') || [])]
      .find(row => row.dataset.entityName === currentName);
    const next = nextRow?.querySelector('td.col-row-controls');
    if (next) setActiveCell(next);
  }, 0);
}

// テーブルキーボードナビゲーション
// セル単位のキー操作。Enter/F2 は分割パネル中でもアクティブセルの型別エディタを直接開く。
// Ctrl+Enter / Ctrl+Shift+Enter などのコマンド系は gb-shortcuts.js に委譲する。
// ---------------------------------------------------------------------------
// セルの候補値をキーボードで操作する（2026-11-19。セルの「＋」ボタンの撤去に合わせて追加）
//   Alt+Enter          候補値を追加
//   Alt+↓ / Alt+↑      セル内の候補値を1つずつ選ぶ（端で反対側へ戻る）
//   Enter / F2         選んだ候補値を編集
//   Delete / Backspace 選んだ候補値を削除（「…」メニューの「候補値を削除」と同じ処理）
//   メニューキー / Shift+F10  選んだ候補値の「…」メニューを開く
//   Esc・矢印・Tab     候補値の選択をやめる（矢印・Tab は通常のセル移動を続ける）
// ---------------------------------------------------------------------------
const DB_CANDIDATE_EDIT_TARGETS = '.cell-select-val,.relation-link,.multi-select-tags,.user-chip,.value-text,.value-url,.msr-tags';

function _dbCellCandidateRows(td) {
  return Array.from(td?.querySelectorAll?.('.cell-values > .cell-value') || [])
    .filter(row => !row.hidden && !row.closest('[hidden]'));
}

function _dbClearCandidateFocus(table) {
  const current = table?._dbCandidateFocus;
  current?.row?.classList?.remove('db-candidate-focused');
  current?.row?.removeAttribute?.('aria-current');
  if (table) table._dbCandidateFocus = null;
}

function _dbFocusedCandidateRow(table, td) {
  const current = table?._dbCandidateFocus;
  if (!current || current.cell !== td || !current.row?.isConnected || !td.contains(current.row)) {
    if (current) _dbClearCandidateFocus(table);
    return null;
  }
  return current.row;
}

// メニューキー／Shift+F10 はブラウザが続けて contextmenu を出すため、候補値のメニューを開いた直後の1回は打ち消す
// （行の右クリックメニューまで重ねて開かない）。
let _dbCandidateMenuOpenedAt = 0;
document.addEventListener('contextmenu', event => {
  if (!_dbCandidateMenuOpenedAt || Date.now() - _dbCandidateMenuOpenedAt > 800) return;
  _dbCandidateMenuOpenedAt = 0;
  event.preventDefault();
  event.stopPropagation();
}, true);

// 値の行（.cell-value）の「…」ボタンを返す。シートの表では隠れている間は作っていないので、無ければここで作る。
function _dbEnsureCellValueMore(row) {
  if (!row) return null;
  if (typeof row._dbEnsureMore === 'function') return row._dbEnsureMore();
  return row.querySelector?.(':scope > .cell-value-more') || null;
}

// セルの中の値の行すべてに「…」ボタンを用意する（キーでセルを選んだ時。そのセルの分だけ）。
function _dbEnsureCellValueMoresIn(cell) {
  cell?.querySelectorAll?.('.cell-value').forEach(row => { if (typeof row._dbEnsureMore === 'function') row._dbEnsureMore(); });
}

// シートの表の「…」を、載せた時・中へフォーカスが入った時に作る受け口（文書に1つ。行ごとには付けない）。
// 表示の切り替えは、先に作る時（行ごとの mouseenter / mouseleave）と同じ。
function _dbLazyCellValueMoreEvent(event) {
  const target = event.target;
  if (!target || target.nodeType !== 1) return;
  // 行の先頭の部品の絵も、行に載せた時・行の中へフォーカスが入った時に入れる（gb-db-table.part02.js）。
  if (event.type === 'mouseenter' && target.tagName === 'TR') { if (typeof target._dbFillRowIcons === 'function') target._dbFillRowIcons(); return; }
  if (event.type === 'focusin') {
    const tableRow = target.closest('tr');
    if (typeof tableRow?._dbFillRowIcons === 'function') tableRow._dbFillRowIcons();
    const row = target.closest('.cell-value');
    if (row && typeof row._dbEnsureMore === 'function') row._dbEnsureMore();
    return;
  }
  if (typeof target._dbEnsureMore !== 'function') return;
  if (event.type === 'mouseenter') target._dbEnsureMore().style.display = '';
  else {
    const more = target.querySelector(':scope > .cell-value-more');
    if (more) more.style.display = 'none';
  }
}
if (!window.__dbLazyCellValueMoreBound) {
  window.__dbLazyCellValueMoreBound = true;
  for (const type of ['mouseenter', 'mouseleave', 'focusin']) document.addEventListener(type, _dbLazyCellValueMoreEvent, true);
}

function _dbOpenCandidateMenu(row) {
  const more = typeof _dbEnsureCellValueMore === 'function'
    ? _dbEnsureCellValueMore(row) : row?.querySelector?.(':scope > .cell-value-more');
  if (!more) return false;
  more.style.display = '';
  const rect = more.getBoundingClientRect();
  more.dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true, view: window,
    clientX: rect.left + rect.width / 2, clientY: rect.bottom,
  }));
  return true;
}

function _dbRunCandidateMenuAction(row, action) {
  if (!_dbOpenCandidateMenu(row)) return false;
  const menus = Array.from(document.querySelectorAll('.gb-context-menu'));
  const item = menus[menus.length - 1]?.querySelector?.(`[data-value-menu-action="${action}"]`);
  if (!item || item.getAttribute('aria-disabled') === 'true') {
    menus[menus.length - 1]?.remove();
    return false;
  }
  item.click();
  return true;
}

function _dbHandleCandidateKey(e, table, td) {
  if (!table || !td || td.classList.contains('col-entity') || td.classList.contains('col-row-controls')) {
    if (table?._dbCandidateFocus) _dbClearCandidateFocus(table);
    return false;
  }
  if (e.ctrlKey || e.metaKey) return false;
  const key = e.key;
  // Alt+Enter: 候補値を追加（空のセルでも値のあるセルでも、新しい候補値の入力を始める）
  if (e.altKey && !e.shiftKey && key === 'Enter') {
    e.preventDefault();
    _dbClearCandidateFocus(table);
    if (typeof _dbStartCellInlineEditor === 'function') _dbStartCellInlineEditor(td);
    return true;
  }
  // Alt+↓ / Alt+↑: セル内の候補値を選ぶ
  if (e.altKey && !e.shiftKey && (key === 'ArrowDown' || key === 'ArrowUp')) {
    const rows = _dbCellCandidateRows(td);
    if (!rows.length) return false;
    e.preventDefault();
    const focused = _dbFocusedCandidateRow(table, td);
    const index = focused ? rows.indexOf(focused) : -1;
    const step = key === 'ArrowDown' ? 1 : -1;
    const nextIndex = index < 0 ? (step > 0 ? 0 : rows.length - 1) : (index + step + rows.length) % rows.length;
    _dbClearCandidateFocus(table);
    const row = rows[nextIndex];
    row.classList.add('db-candidate-focused');
    row.setAttribute('aria-current', 'true');
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    table._dbCandidateFocus = { cell: td, row };
    if (typeof showStatus === 'function') showStatus(`候補値 ${nextIndex + 1} / ${rows.length}（Enter 編集・Delete 削除・メニューキー メニュー）`);
    return true;
  }
  const focused = _dbFocusedCandidateRow(table, td);
  if (!focused) return false;
  if ((key === 'Enter' || key === 'F2') && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    _dbClearCandidateFocus(table);
    const target = focused.querySelector(DB_CANDIDATE_EDIT_TARGETS);
    // URLの値はリンクなのでクリックすると外部のページが開く。編集を始める合図を送る（gb-db-cell-ui.js）。
    if (target?.matches?.('.value-url')) target.dispatchEvent(new CustomEvent('meldex:edit-value', { bubbles: false }));
    else if (target) target.click();
    else _dbOpenCandidateMenu(focused);
    return true;
  }
  if ((key === 'Delete' || key === 'Backspace') && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    _dbClearCandidateFocus(table);
    if (!_dbRunCandidateMenuAction(focused, 'delete') && typeof showStatus === 'function') {
      showStatus('この候補値は削除できません', true);
    }
    return true;
  }
  if (key === 'ContextMenu' || (key === 'F10' && e.shiftKey && !e.altKey)) {
    e.preventDefault();
    _dbClearCandidateFocus(table);
    _dbCandidateMenuOpenedAt = Date.now();
    _dbOpenCandidateMenu(focused);
    return true;
  }
  if (key === 'Escape') {
    e.preventDefault();
    _dbClearCandidateFocus(table);
    return true;
  }
  // それ以外のキー（矢印・Tab・文字入力など）は候補値の選択をやめ、通常の処理へ渡す。
  _dbClearCandidateFocus(table);
  return false;
}

document.addEventListener('keydown', (e) => {
  const setNavDebug = (extra) => {
    try {
      window.__meldexLastSheetNavDebug = {
        key: e.key,
        phase: extra?.phase || '',
        reason: extra?.reason || '',
        ...extra,
      };
    } catch {}
  };
  if (e.defaultPrevented) return;
  if (_dbKeyEventOwnedByOtherSurface(e)) {
    setNavDebug({ phase: 'before-table', reason: 'other-surface' });
    return;
  }
  if (_dbKeyActivatesControlOutsideTable(e)) return;
  if (e.target?.closest?.('.col-resize-handle, .th-more-btn') || document.activeElement?.closest?.('.col-resize-handle, .th-more-btn')) return;
  if (_dbForeignTextSelectionOwnsCopy(e)) {
    setNavDebug({ phase: 'before-table', reason: 'foreign-text-selection-copy' });
    return;
  }
  if (typeof _dbInlineIsComposing === 'function' && _dbInlineIsComposing(e)) {
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    return;
  }
  if (typeof _dbInlineConsumeImeBoundaryKey === 'function' && _dbInlineConsumeImeBoundaryKey(e)) return;
  // ドロップダウンやメニューが開いている場合はそちらのキーナビに任せる
  const nativeInTransientUi = _dbActiveNativeElementInTransientUi();
  const routedStaleNativeEditor = _dbCancelStaleNativeEditorForSheetShortcut(e);
  if (_dbIsNativeEditingElement(document.activeElement) && !nativeInTransientUi && !routedStaleNativeEditor) {
    setNavDebug({ phase: 'before-table', reason: 'native-editor-active', activeTag: document.activeElement?.tagName || '', activeClass: String(document.activeElement?.className || '') });
    return;
  }
  if (_dbBlockForTransientUi(e)) {
    setNavDebug({ phase: 'before-table', reason: 'transient-ui-blocked' });
    return;
  }
  const shortcutKey = String(e.key || '').toLowerCase();
  const preferSelectionTable = ((e.ctrlKey || e.metaKey) && !e.altKey && (shortcutKey === 'c' || shortcutKey === 'v'))
    || ((e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey && !e.altKey);
  let table = _dbKeyboardActiveTable({ preferSelection: preferSelectionTable });
  if (state.view !== 'pivot' && !table) {
    setNavDebug({ phase: 'table', reason: 'not-pivot-no-table', view: state.view || '' });
    return;
  }
  if (!table) {
    setNavDebug({ phase: 'table', reason: 'no-table', view: state.view || '' });
    return;
  }
  if (_dbHandleHeaderNavigation(e, table)) return;
  let dataRows = _dbVisibleDataRows(table);

  let keyCell = _dbKeyboardActiveCell(table, e.target);
  if (!keyCell) {
    setNavDebug({ phase: 'cell', reason: 'no-key-cell', dataRowsLength: dataRows.length });
    if (dataRows.length > 0 && dataRows[0].children.length > DB_ROW_CONTROLS_COL_COUNT) {
      setActiveCell(dataRows[0].children[DB_ROW_CONTROLS_COL_COUNT]);
    }
    return;
  }
  if (keyCell !== activeCell) setActiveCell(keyCell, { preserveRange: true, scroll: false });

  const tr = keyCell.parentElement;
  const rowIdx = dataRows.indexOf(tr);
  if (rowIdx < 0) {
    setNavDebug({
      phase: 'row',
      reason: 'row-not-visible-data-row',
      dataRowsLength: dataRows.length,
      entityName: tr?.dataset?.entityName || '',
      propName: keyCell?.dataset?.propName || '',
    });
    activeCell = null;
    rangeAnchorCell = null;
    if (dataRows.length > 0 && dataRows[0].children.length > DB_ROW_CONTROLS_COL_COUNT) setActiveCell(dataRows[0].children[DB_ROW_CONTROLS_COL_COUNT]);
    return;
  }
  const cells = Array.from(tr.children);
  const colIdx = cells.indexOf(keyCell);
  const maxCol = cells.length - 2;
  const isLastRow = rowIdx === dataRows.length - 1;
  setNavDebug({
    phase: 'ready',
    rowIdx,
    colIdx,
    maxCol,
    isLastRow,
    dataRowsLength: dataRows.length,
    entityName: tr?.dataset?.entityName || '',
    propName: keyCell?.dataset?.propName || '',
  });

  if (keyCell.classList.contains('col-row-controls')) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      _dbMoveRowsByKeyboard(table, keyCell, e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      _dbSelectRowRangeByKeyboard(table, keyCell, Math.max(0, Math.min(dataRows.length - 1, rowIdx + (e.key === 'ArrowUp' ? -1 : 1))));
      return;
    }
    table._dbKeyboardRowAnchor = rowIdx;
  } else {
    delete table._dbKeyboardRowAnchor;
  }

  // 候補値の選択中は Enter・F2 を選んだ候補値の編集に使うため、セル編集の開始より先に判定する。
  if (_dbHandleCandidateKey(e, table, keyCell)) return;
  if (_dbHandleCellEditorKey(e, colIdx, keyCell)) return;

  if (e.key === 'Escape' && _dbSelectedDataCells(table, true).length > 1) {
    e.preventDefault();
    _clearDbCellSelection(table);
    return;
  }

  if ((e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const selectedForDelete = _dbSelectedDataCells(table, true);
    if (selectedForDelete.length > 0) {
      e.preventDefault();
      _dbClearSelectedCells(table).catch(() => {
        if (typeof showStatus === 'function') showStatus('セルの削除に失敗しました', true);
      });
      return;
    }
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    _dbCopySelectedCells(table).catch(() => {
      if (typeof showStatus === 'function') showStatus('セルのコピーに失敗しました', true);
    });
    return;
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v') {
    e.preventDefault();
    _dbRecordCellPasteKeydownDebug('navigation', e, table, keyCell);
    const pastePromise = _dbPasteClipboardCells(table, keyCell);
    _dbRecordCellPasteKeydownDebug('navigation-dispatched', e, table, keyCell, {
      pastePromise: !!pastePromise,
    });
    pastePromise.catch((err) => {
      _dbRecordCellPasteKeydownDebug('navigation-error', e, table, keyCell, {
        error: err?.message || String(err || ''),
      });
      if (typeof showStatus === 'function') showStatus('セルの貼り付けに失敗しました', true);
    });
    return;
  }

  if (e.shiftKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
    e.preventDefault();
    const anchor = rangeAnchorCell || keyCell;
    rangeAnchorCell = anchor;
    let targetRow = rowIdx;
    let targetCol = colIdx;
    if (e.key === 'ArrowUp') targetRow = e.ctrlKey || e.metaKey ? 0 : rowIdx - 1;
    else if (e.key === 'ArrowDown') targetRow = e.ctrlKey || e.metaKey ? dataRows.length - 1 : rowIdx + 1;
    else if (e.key === 'ArrowLeft') targetCol = e.ctrlKey || e.metaKey ? DB_ROW_CONTROLS_COL_COUNT : Math.max(DB_ROW_CONTROLS_COL_COUNT, colIdx - 1);
    else if (e.key === 'ArrowRight') targetCol = e.ctrlKey || e.metaKey ? maxCol : colIdx + 1;
    const targetCell = _dbCellAt(table, targetRow, targetCol);
    if (targetCell && !targetCell.classList.contains('col-add-prop-cell') && !targetCell.classList.contains('col-row-controls')) {
      setActiveCell(targetCell, { preserveRange: true });
      _markDbCellRange(table, anchor, targetCell);
    }
    return;
  }

  let nextRow = rowIdx, nextCol = colIdx;

  if (e.key === 'ArrowUp') {
    if (rowIdx === 0) {
      e.preventDefault();
      const header = table.querySelector('thead tr')?.children?.[colIdx];
      if (header?.classList.contains('db-keyboard-header')) _dbSetActiveHeader(header);
      return;
    }
    nextRow = Math.max(0, rowIdx - 1);
    e.preventDefault();
  }
  else if (e.key === 'ArrowDown') {
    if (isLastRow) {
      e.preventDefault();
      if (keyCell.classList.contains('col-row-controls')) return;
      try {
        window.__meldexLastSheetNavDebug = {
          action: 'arrow-down-create',
          rowIdx,
          dataRowsLength: dataRows.length,
          entityName: tr?.dataset?.entityName || '',
          propName: keyCell?.dataset?.propName || '',
        };
      } catch {}
      triggerNewEntity(table, dataRows, colIdx);
      return;
    }
    nextRow = rowIdx + 1;
    e.preventDefault();
  }
  else if (e.key === 'ArrowLeft') { nextCol = Math.max(keyCell.classList.contains('col-row-controls') ? 0 : DB_ROW_CONTROLS_COL_COUNT, colIdx - 1); e.preventDefault(); }
  else if (e.key === 'ArrowRight') { nextCol = Math.min(maxCol, colIdx + 1); e.preventDefault(); }
  else if (e.key === 'Tab') {
    e.preventDefault();
    if (e.shiftKey) {
      nextCol = colIdx - 1;
      if (nextCol < DB_ROW_CONTROLS_COL_COUNT) { nextCol = maxCol; nextRow = rowIdx - 1; }
      nextRow = Math.max(0, nextRow);
    } else {
      nextCol = colIdx + 1;
      if (nextCol > maxCol) {
        // 行末で次の行へ折り返す際は、エントリ名列の位置に関わらず「最初のプロパティ列」へ移動する
        // （毎行エントリ名の位置で止まると Tab によるデータ連続入力の妨げになるため）。
        const firstPropCol = _dbFirstPropertyColIndex(tr);
        if (isLastRow) { triggerNewEntity(table, dataRows, firstPropCol); return; }
        nextCol = firstPropCol; nextRow = rowIdx + 1;
      }
    }
    nextRow = Math.min(dataRows.length - 1, nextRow);
  }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
  else return;

  rangeAnchorCell = null;
  _clearDbCellRangeSelection(table);
  const targetRow = dataRows[nextRow];
  if (targetRow) {
    const targetCell = targetRow.children[nextCol];
    if (targetCell && !targetCell.classList.contains('col-add-prop-cell')) setActiveCell(targetCell);
  }
}, true);

// エントリ名列がどこにあっても「最初のプロパティ列」の実DOM列インデックスを返す。
// プロパティセルは data-prop-name 属性を持つが、行先頭コントロール列・エントリ名列は持たない。
function _dbFirstPropertyColIndex(tr) {
  if (!tr) return DB_ROW_CONTROLS_COL_COUNT;
  const cells = Array.from(tr.children);
  const idx = cells.findIndex(td => td.hasAttribute('data-prop-name'));
  return idx >= 0 ? idx : DB_ROW_CONTROLS_COL_COUNT;
}

// 新規エントリ追加（キーボード用）
async function triggerNewEntity(table, dataRows, focusCol) {
  const ctx = typeof _dbPaneContextFromEvent === 'function'
    ? _dbPaneContextFromEvent(table, { dbPath: state.currentDbPath })
    : (typeof _currentPaneState === 'function' ? _currentPaneState() : null);
  const _db = (ctx && ctx.dbPath) || state.currentDbPath;
  if (!_db) return;
  const focusOwner = typeof _dbCurrentVisualActiveCell === 'function'
    ? _dbCurrentVisualActiveCell()
    : activeCell;
  const focusSeq = Number(focusOwner?.dataset?.dbActiveSeq || dbActiveCellSeq || 0);
  const focusOwnerKey = {
    entityName: focusOwner?.closest?.('tr')?.dataset?.entityName || '',
    propName: focusOwner?.dataset?.propName || '',
  };
  const shouldKeepCreateFocus = () => {
    const currentActive = typeof _dbCurrentVisualActiveCell === 'function'
      ? _dbCurrentVisualActiveCell()
      : activeCell;
    if (!currentActive?.isConnected) return false;
    const currentSeq = Number(currentActive?.dataset?.dbActiveSeq || 0);
    if (currentSeq > focusSeq && currentActive !== focusOwner) return false;
    if (focusOwner?.isConnected) return currentActive === focusOwner;
    return (currentActive.closest?.('tr')?.dataset?.entityName || '') === focusOwnerKey.entityName
      && (currentActive.dataset?.propName || '') === focusOwnerKey.propName;
  };
  const focusCreatedRow = (newRow, name, allowImmediate = false) => {
    if (!allowImmediate && !shouldKeepCreateFocus()) return;
    // エントリ名列は並べ替え可能で位置が固定でないため、クラスで探す（列インデックスに依存しない）。
    const entityTd = newRow.querySelector('.col-entity');
    const td = focusCol ? (newRow.children[focusCol] || entityTd) : entityTd;
    if (td) setActiveCell(td);
    if (!focusCol || td === entityTd) {
      const label = newRow.querySelector('.entity-name-label');
      if (label) startEntityInlineRename(td || entityTd, label, name, _db);
    }
  };
  if (typeof _dbCreateEntityOptimistic === 'function') {
    const visibleOrder = (Array.isArray(dataRows) ? dataRows : [])
      .map(row => row?.dataset?.entityName || '')
      .filter(Boolean);
    const viewBefore = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(_db) : null;
    const created = _dbCreateEntityOptimistic(ctx, _db, { baseName: '無題', position: 'append', baselineOrder: visibleOrder });
    const viewAfter = typeof captureDbViewConfigHistory === 'function' ? captureDbViewConfigHistory(_db) : null;
    const historyItems = typeof _dbTrackCreatedEntityForHistory === 'function'
      ? _dbTrackCreatedEntityForHistory(_db, created.renderCtx || ctx, created, viewBefore, viewAfter)
      : { resolve() {} };
    const immediateRow = typeof _dbFindEntityRow === 'function' ? _dbFindEntityRow(created.renderCtx || ctx, created.name) : null;
    if (immediateRow) focusCreatedRow(immediateRow, created.name, true);
    else _waitForEntityRow(created.renderCtx || ctx, created.name, (newRow) => focusCreatedRow(newRow, created.name));
    try {
      const saved = await created.promise;
      if (saved.name !== created.name && typeof _dbRenameOptimisticEntityLocally === 'function') {
        _dbRenameOptimisticEntityLocally(created.renderCtx || ctx, _db, created.name, saved.name);
      }
      historyItems.resolve([{ name: saved.name, path: saved.path, response: saved.response }]);
      if (typeof _dbScheduleEntityCreatePostSync === 'function') {
        _dbScheduleEntityCreatePostSync(_db, [{ name: saved.name, path: saved.path, response: saved.response }], created.renderCtx || ctx);
      }
    } catch (e) {
      // タイムアウト等でも作成済みのことがあるため、撤去前に確認する
      const recovered = typeof _dbRecoverEntityCreateAfterError === 'function'
        ? await _dbRecoverEntityCreateAfterError(created.renderCtx || ctx, _db, created)
        : null;
      historyItems.resolve(recovered ? [{ name: recovered.name, path: recovered.path, response: null }] : []);
      if (recovered) {
        if (typeof showStatus === 'function') showStatus('トピックを追加しました');
      } else {
        if (typeof _dbRemoveCreatedEntitiesLocally === 'function') _dbRemoveCreatedEntitiesLocally(created.renderCtx || ctx, _db, [created.name]);
        if (typeof showStatus === 'function') showStatus('トピック作成に失敗: ' + (e?.message || e), true);
      }
    }
    return;
  }
  const pivotData = (ctx && ctx.pivotData) || state.pivotData;
  const existing = pivotData ? Object.keys(pivotData.entities || {}) : [];
  try {
    const created = typeof _apiCreateEntityWithUniqueName === 'function'
      ? await _apiCreateEntityWithUniqueName(_db, existing)
      : null;
    const r = created?.response || await apiPost('/entity/create', { parent_path: _db, name: '無題' });
    const name = created?.name || '無題';
    const createdPath = created?.path || (r && (r.path || r.entry_path)) || `${_db}/${name}.md`;
    if (typeof _shouldRunFrontendAutoFillOnCreate !== 'function' || _shouldRunFrontendAutoFillOnCreate(r)) {
      try { await _autoFillOnCreate(_db, createdPath, {}); } catch {}
    }
    historyPush('トピック追加: ' + name,
      async () => {
        const result = await window.GbDbEntryIdentity.deleteEntries({
          dbPath: _db,
          ctx,
          entries: [{
            name,
            path: createdPath || _entityPath(_db, name),
            entryId: String(r?.entry_id || r?.id || ''),
          }],
          source: 'entry-create-undo',
        });
        if (result.failures.length) throw result.failures[0].error;
      },
      async () => {
        const redo = await apiPost('/entity/create', { parent_path: _db, name });
        const redoPath = (redo && (redo.path || redo.entry_path)) || `${_db}/${name}.md`;
        if (typeof _shouldRunFrontendAutoFillOnCreate !== 'function' || _shouldRunFrontendAutoFillOnCreate(redo)) {
          try { await _autoFillOnCreate(_db, redoPath, {}); } catch {}
        }
        await selectDatabase(_db, ctx);
      },
      typeof _dbScopeForPath === 'function'
        ? _dbScopeForPath(_db)
        : (typeof _dbScope === 'function' ? _dbScope(_db) : 'db:' + String(_db).replace(/\\/g, '/'))
    );
    await selectDatabase(_db, ctx);
    // Step 2: チャンク分割中は新規行が遅れて DOM に出現する可能性があるため、待機
    const _ctxNew = ctx || ((typeof _currentPaneState === 'function') ? _currentPaneState() : null);
    const immediateRow = typeof _dbFindEntityRow === 'function' ? _dbFindEntityRow(_ctxNew, name) : null;
    if (immediateRow) focusCreatedRow(immediateRow, name, true);
    else _waitForEntityRow(_ctxNew, name, (newRow) => focusCreatedRow(newRow, name));
  } catch(e) { /* error shown */ }
}

// 新規プロパティ追加（キーボード用）
function triggerNewProperty(ctxOrDbPath) {
  const ctx = (typeof ctxOrDbPath === 'object' && ctxOrDbPath)
    ? ctxOrDbPath
    : (typeof _dbPaneContextFromEvent === 'function'
      ? _dbPaneContextFromEvent(activeCell, { dbPath: typeof ctxOrDbPath === 'string' ? ctxOrDbPath : state.currentDbPath })
      : (typeof _currentPaneState === 'function' ? _currentPaneState() : null));
  const dbPath = (typeof ctxOrDbPath === 'string' ? ctxOrDbPath : '') || (ctx && ctx.dbPath) || state.currentDbPath;
  if (!dbPath) return;
  const pivotData = (ctx && ctx.pivotData) || state.pivotData;
  const fallbackOrder = typeof filterDeletedDbProperties === 'function'
    ? filterDeletedDbProperties(dbPath, pivotData?.properties || [])
    : [...(pivotData?.properties || [])];
  const order = getColOrder(dbPath, { ctx }) || fallbackOrder;
  // 新しい列の初期名は列タイプ名（この経路はテキスト列）
  const base = (typeof getPropertyTypeLabel === 'function' ? getPropertyTypeLabel('text') : '') || 'テキスト';
  let idx = 1, name = base;
  while (order.includes(name)) { idx++; name = base + idx; }
  order.push(name);
  setColOrder(dbPath, order, { skipHistory: true, ctx });
  const typeSave = setPropertyType(dbPath, name, { type: 'text' });
  if (typeof _dbPushColumnAddHistory === 'function') _dbPushColumnAddHistory(dbPath, name, { type: 'text' }, order, ctx, typeSave);
  renderPivot(ctx);
  setTimeout(() => {
    const _ctx2 = ctx || _currentPaneState();
    const th = _paneEl(_ctx2, '#' + (_ctx2.tableId || 'pivot-table') + ` thead th[data-prop="${name}"]`);
    // _ctx2 を渡さないと startHeaderInlineRename() が独自に ctx を再解決し、直前の
    // setColOrder/setPropertyType が使った ctx/dbPath と食い違う経路が生まれる
    // （embedded ctx を持つ埋め込みシートでは特に、メイン画面側へ誤爆しうる。2026-07-15 徹底チェックで発見）。
    if (th) startHeaderInlineRename(th, name, dbPath, _ctx2);
  }, 30);
}

// 列リサイズ
